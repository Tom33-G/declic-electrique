"""Raw sources -> Pydantic validation -> DuckDB warehouse (staging, dims, fact, marts).

Run: python -m src.etl.build_warehouse
"""

from __future__ import annotations

from pathlib import Path

import duckdb
import pandas as pd

from src.config import SQL_DIR, WAREHOUSE_PATH
from src.data_pipeline.loaders import load_catalog, load_params
from src.models.tco_engine import simulate_vehicle
from src.schemas import CostMode, HomeTariff, Scenario, SimulationParams, TripProfile, VehicleSpec

KM_GRID = [5_000, 10_000, 15_000, 20_000, 25_000, 30_000]
GRID_HORIZON = 15
GRID_TRIP = TripProfile.MIXTE
SPEC_FIELDS = list(VehicleSpec.model_fields)


def run_sql_file(con: duckdb.DuckDBPyConnection, name: str) -> None:
    con.execute((SQL_DIR / name).read_text(encoding="utf-8"))


def register_raw_sources(con: duckdb.DuckDBPyConnection, params: SimulationParams, catalog: list) -> None:
    tariffs, rules = params.tariffs, params.rules
    frames = {
        "raw_vehicles": pd.DataFrame([r.model_dump(mode="json") for r in catalog]),
        "raw_brand_rules": pd.DataFrame(
            [{"brand": brand, **rule.model_dump()} for brand, rule in rules.brands.items()]
        ),
        "raw_energy_params": pd.DataFrame(
            [
                {
                    "home_off_peak": tariffs.electricity_eur_per_kwh.home_off_peak,
                    "home_base": tariffs.electricity_eur_per_kwh.home_base,
                    "public_ac": tariffs.electricity_eur_per_kwh.public_ac,
                    "fast_dc": tariffs.electricity_eur_per_kwh.fast_dc,
                    "fuel_essence": tariffs.fuel_eur_per_liter.ESSENCE,
                    "fuel_diesel": tariffs.fuel_eur_per_liter.DIESEL,
                    "energy_inflation": tariffs.inflation.energy,
                    "maintenance_inflation": tariffs.inflation.maintenance,
                    "charging_losses": tariffs.charging_losses,
                }
            ]
        ),
        "raw_charging_profiles": pd.DataFrame(
            [{"profile_key": key, **p.model_dump()} for key, p in tariffs.charging_profiles.items()]
        ),
        "raw_trip_factors": pd.DataFrame(
            [{"family": "EV", "trip_profile": t.value, "factor": f} for t, f in tariffs.trip_factors.EV.items()]
            + [{"family": "ICE", "trip_profile": t.value, "factor": f} for t, f in tariffs.trip_factors.ICE.items()]
        ),
        "raw_scenario_grid": pd.DataFrame(
            [{"annual_km": km, "charging_profile": key} for km in KM_GRID for key in tariffs.charging_profiles]
        ),
    }
    for name, frame in frames.items():
        con.register(name, frame)


def grid_scenario(params: SimulationParams, annual_km: int, profile_key: str, mode: CostMode) -> Scenario:
    profile = params.tariffs.charging_profiles[profile_key]
    return Scenario(
        annual_km=annual_km,
        horizon_years=GRID_HORIZON,
        trip_profile=GRID_TRIP,
        home_share=profile.home,
        public_ac_share=profile.public_ac,
        fast_dc_share=profile.fast_dc,
        home_tariff=HomeTariff.OFF_PEAK,
        soh_threshold=params.rules.battery.default_soh_threshold,
        cost_mode=mode,
    )


def build_fact_projections(params: SimulationParams, vehicles: list[VehicleSpec]) -> pd.DataFrame:
    """Vehicles × km/year × charging profile × cost mode × years 0..15."""
    records = []
    for vehicle in vehicles:
        for annual_km in KM_GRID:
            for profile_key, profile in params.tariffs.charging_profiles.items():
                for mode in CostMode:
                    projection = simulate_vehicle(vehicle, grid_scenario(params, annual_km, profile_key, mode), params)
                    for row in projection.rows:
                        records.append(
                            {
                                "vehicle_id": vehicle.vehicle_id,
                                "brand": vehicle.brand,
                                "segment": vehicle.segment.value,
                                "powertrain": vehicle.powertrain.value,
                                "annual_km": annual_km,
                                "charging_profile": profile_key,
                                "charging_profile_label": profile.label,
                                "trip_profile": GRID_TRIP.value,
                                "cost_mode": mode.value,
                                "year": row.year,
                                "cumulative_km": row.cumulative_km,
                                "energy_eur": row.energy_eur,
                                "maintenance_base_eur": row.maintenance_base_eur,
                                "maintenance_events_eur": row.maintenance_events_eur,
                                "maintenance_eur": row.maintenance_base_eur + row.maintenance_events_eur,
                                "battery_eur": row.battery_eur,
                                "annual_cost_eur": row.annual_cost_eur,
                                "cumulative_tco_eur": row.cumulative_tco_eur,
                                "residual_value_eur": row.residual_value_eur,
                                "net_tco_eur": row.net_tco_eur,
                                "soh_pct": row.soh_pct,
                                "battery_event": row.battery_event,
                            }
                        )
    return pd.DataFrame.from_records(records)


def build_warehouse(path: Path = WAREHOUSE_PATH) -> Path:
    params = load_params()
    catalog = load_catalog(rules=params.rules)

    path.parent.mkdir(parents=True, exist_ok=True)
    for stale in (path, path.with_suffix(path.suffix + ".wal")):
        stale.unlink(missing_ok=True)

    with duckdb.connect(str(path)) as con:
        register_raw_sources(con, params, catalog)
        run_sql_file(con, "01_staging.sql")
        run_sql_file(con, "02_dim_models.sql")

        # Tableau projections cover the 64 reference vehicles only (imported versions are for the simulator).
        dim = con.execute(
            f"SELECT {', '.join(SPEC_FIELDS)} FROM dim_vehicles WHERE dataset = 'declic' ORDER BY vehicle_id"
        ).fetchdf()
        vehicles = [VehicleSpec.model_validate(row) for row in dim.to_dict(orient="records")]
        con.register("fact_frame", build_fact_projections(params, vehicles))
        con.execute("CREATE OR REPLACE TABLE fact_tco_projections AS SELECT * FROM fact_frame")
        con.unregister("fact_frame")

        run_sql_file(con, "03_mart_tco.sql")
        counts = {
            table: con.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            for table in (
                "dim_vehicles",
                "dim_fallback_benchmarks",
                "fact_tco_projections",
                "mart_breakeven_summary",
                "mart_market_overview",
            )
        }
    for table, count in counts.items():
        print(f"  {table:<26} {count:>7} lignes")
    print(f"Entrepôt DuckDB : {path}")
    return path


if __name__ == "__main__":
    build_warehouse()
