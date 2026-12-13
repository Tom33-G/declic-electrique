"""DuckDB warehouse -> Tableau Public CSVs + lightweight JSON for the web engine.

Run: python -m src.etl.export_assets   (after build_warehouse)
"""

from __future__ import annotations

import json
import math
import shutil
from pathlib import Path

import duckdb

from src.config import RAW_DIR, TABLEAU_DIR, WAREHOUSE_PATH, WEB_DATA_DIR
from src.data_pipeline.loaders import load_params
from src.etl.build_warehouse import KM_GRID
from src.schemas import BOUNDS

TABLEAU_EXPORTS = {
    "dim_vehicles.csv": """
        SELECT vehicle_id, brand, model, trim, label, segment, powertrain, powertrain_label,
               purchase_price_eur, eco_bonus_eur, co2_malus_eur, net_purchase_cost_eur,
               wltp_consumption, real_world_factor, ROUND(real_consumption_mixte, 2) AS real_consumption_mixte,
               battery_capacity_kwh, battery_replacement_cost_eur, battery_cost_per_kwh_eur,
               ROUND(real_range_mixte_km, 0) AS real_range_mixte_km,
               battery_warranty_years, battery_warranty_km, annual_base_maintenance_eur,
               brand_maintenance_multiplier, residual_value_5y_pct
        FROM dim_vehicles ORDER BY powertrain, segment, vehicle_id""",
    "fact_tco_projections.csv": """
        SELECT vehicle_id, brand, segment, powertrain, annual_km, charging_profile, charging_profile_label,
               trip_profile, cost_mode, year, cumulative_km,
               ROUND(energy_eur, 2) AS energy_eur, ROUND(maintenance_eur, 2) AS maintenance_eur,
               ROUND(battery_eur, 2) AS battery_eur, ROUND(annual_cost_eur, 2) AS annual_cost_eur,
               ROUND(cumulative_tco_eur, 2) AS cumulative_tco_eur,
               ROUND(residual_value_eur, 2) AS residual_value_eur, ROUND(net_tco_eur, 2) AS net_tco_eur,
               ROUND(soh_pct, 2) AS soh_pct, battery_event
        FROM fact_tco_projections
        ORDER BY vehicle_id, annual_km, charging_profile, cost_mode, year""",
    "mart_breakeven_summary.csv": """
        SELECT ev_vehicle_id, ev_label, ev_brand, ice_vehicle_id, ice_label, ice_brand, ice_powertrain,
               segment, annual_km, charging_profile, cost_mode, cost_basis, horizon_years, breakeven_reached,
               ROUND(breakeven_years, 3) AS breakeven_years, ROUND(breakeven_km, 0) AS breakeven_km,
               ROUND(gap_at_horizon_eur, 2) AS gap_at_horizon_eur,
               ROUND(savings_at_horizon_eur, 2) AS savings_at_horizon_eur
        FROM mart_breakeven_summary
        ORDER BY segment, ev_vehicle_id, ice_vehicle_id, annual_km, charging_profile, cost_mode, cost_basis""",
}

WEB_VEHICLE_COLUMNS = [
    "vehicle_id",
    "label",
    "brand",
    "model",
    "trim",
    "segment",
    "powertrain",
    "purchase_price_eur",
    "eco_bonus_eur",
    "co2_malus_eur",
    "wltp_consumption",
    "real_world_factor",
    "battery_capacity_kwh",
    "battery_replacement_cost_eur",
    "battery_warranty_years",
    "battery_warranty_km",
    "annual_base_maintenance_eur",
    "brand_maintenance_multiplier",
    "residual_value_5y_pct",
    "dataset",
    "model_year",
    "source",
]


def _clean(value):
    """JSON-safe values: NaN -> None, numpy scalars -> Python scalars."""
    if hasattr(value, "item"):
        value = value.item()
    if isinstance(value, float) and math.isnan(value):
        return None
    return value


def _records(con: duckdb.DuckDBPyConnection, query: str) -> list[dict]:
    frame = con.execute(query).fetchdf()
    return [{k: _clean(v) for k, v in row.items()} for row in frame.to_dict(orient="records")]


def _write_json(path: Path, payload: dict) -> None:
    path.write_text(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")


def ui_settings(params) -> dict:
    battery = params.rules.battery
    return {
        "bounds": {k: list(v) for k, v in BOUNDS.items()},
        "annual_km": {"min": 3000, "max": 50000, "step": 500, "default": 15000},
        "horizon_years": {"min": 1, "max": 15, "default": 10},
        "chart_years": {"min": 10, "max": 30, "default": 15},
        "soh_threshold": {
            "min": battery.soh_threshold_min,
            "max": battery.soh_threshold_max,
            "default": battery.default_soh_threshold,
        },
        "battery_max_age_years": {"min": 3, "max": 20, "default": 10},
        "default_ev_id": "EV-REN-R5-52",
        "default_ice_id": "ICE-REN-CLIO-TCE90",
        "km_grid": KM_GRID,
    }


def export_assets(
    db_path: Path = WAREHOUSE_PATH, tableau_dir: Path = TABLEAU_DIR, web_dir: Path = WEB_DATA_DIR
) -> None:
    tableau_dir.mkdir(parents=True, exist_ok=True)
    web_dir.mkdir(parents=True, exist_ok=True)
    params = load_params()

    with duckdb.connect(str(db_path), read_only=True) as con:
        for filename, query in TABLEAU_EXPORTS.items():
            target = tableau_dir / filename
            escaped = target.as_posix().replace("'", "''")
            con.execute(f"COPY ({query}) TO '{escaped}' (HEADER, DELIMITER ',')")
            print(f"  Tableau  -> {target.name}")

        catalog = {
            "vehicles": _records(
                con,
                f"SELECT {', '.join(WEB_VEHICLE_COLUMNS)} FROM dim_vehicles ORDER BY powertrain, segment, brand, label",
            ),
            "benchmarks": _records(
                con, "SELECT * FROM dim_fallback_benchmarks ORDER BY level, powertrain, segment, brand"
            ),
            "brands": sorted(params.rules.brands),
        }
        market = {
            "charging_profiles": {k: p.label for k, p in params.tariffs.charging_profiles.items()},
            "rows": _records(
                con,
                """
                SELECT ev_vehicle_id, ev_label, ev_brand, segment, annual_km, charging_profile,
                       n_ice_rivals, n_rivals_beaten, share_rivals_beaten,
                       ROUND(median_breakeven_years, 2) AS median_breakeven_years
                FROM mart_market_overview ORDER BY segment, ev_label, annual_km, charging_profile""",
            ),
        }

    simulation = params.model_dump(mode="json") | {"ui": ui_settings(params)}
    for name, payload in {
        "catalog_and_benchmarks.json": catalog,
        "simulation_params.json": simulation,
        "market_overview.json": market,
    }.items():
        _write_json(web_dir / name, payload)
        print(f"  Web      -> {name}")
    # CDLA-Permissive-2.0 : le texte de la licence accompagne les données Open EV Data redistribuées.
    licence = RAW_DIR / "external" / "LICENSE-open-ev-data.txt"
    if licence.exists():
        shutil.copyfile(licence, web_dir / "LICENSE-open-ev-data.txt")
        print("  Web      -> LICENSE-open-ev-data.txt")


if __name__ == "__main__":
    export_assets()
