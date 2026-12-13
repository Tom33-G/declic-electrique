"""Integrity of the DuckDB warehouse, of the SQL models and of the exports."""

from __future__ import annotations

import csv
import json

import pytest

from src.etl.build_warehouse import KM_GRID
from src.models.fallback import BENCHMARK_FIELDS
from src.models.tco_engine import breakeven
from src.schemas import SimulationParams, VehicleSpec


def test_tables_and_grid_size(con, catalog, params):
    tables = {row[0] for row in con.execute("SHOW TABLES").fetchall()}
    assert {
        "staging_vehicles",
        "dim_vehicles",
        "dim_fallback_benchmarks",
        "fact_tco_projections",
        "mart_breakeven_summary",
        "mart_market_overview",
    } <= tables
    n_profiles = len(params.tariffs.charging_profiles)
    reference = sum(r.dataset == "declic" for r in catalog.values())  # Tableau grid: reference vehicles only
    expected = reference * len(KM_GRID) * n_profiles * 2 * 16  # 2 cost modes, years 0..15
    assert con.execute("SELECT COUNT(*) FROM fact_tco_projections").fetchone()[0] == expected


def test_fact_has_no_anomalies(con):
    nulls, negatives, bad_soh = con.execute("""
        SELECT
            COUNT(*) FILTER (WHERE cumulative_tco_eur IS NULL OR energy_eur IS NULL OR residual_value_eur IS NULL),
            COUNT(*) FILTER (WHERE energy_eur < 0 OR maintenance_eur < 0 OR battery_eur < 0 OR residual_value_eur < 0),
            COUNT(*) FILTER (WHERE powertrain = 'EV' AND (soh_pct IS NULL OR soh_pct <= 0 OR soh_pct > 100))
        FROM fact_tco_projections""").fetchone()
    assert (nulls, negatives, bad_soh) == (0, 0, 0)


def test_cash_flow_and_smoothed_share_the_same_total(con):
    worst = con.execute("""
        SELECT MAX(ABS(c.cumulative_tco_eur - s.cumulative_tco_eur))
        FROM fact_tco_projections c
        JOIN fact_tco_projections s USING (vehicle_id, annual_km, charging_profile, year)
        WHERE c.cost_mode = 'CASH_FLOW' AND s.cost_mode = 'SMOOTHED' AND c.year = 15""").fetchone()[0]
    assert worst < 0.01


def test_sql_benchmarks_match_python_reference(con, benchmarks):
    sql_rows = con.execute("SELECT * FROM dim_fallback_benchmarks").fetchdf().to_dict(orient="records")
    key = lambda r: (r["level"], r["brand"] or None, r["segment"] or None, r["powertrain"])  # noqa: E731
    sql_by_key = {key({k: (None if v != v else v) for k, v in r.items()}): r for r in sql_rows}
    assert len(sql_by_key) == len(benchmarks)
    for reference in benchmarks:
        row = sql_by_key[key(reference)]
        assert row["n_models"] == reference["n_models"]
        for field in BENCHMARK_FIELDS:
            assert row[field] == pytest.approx(reference[field], abs=1e-3), field


def test_sql_energy_cost_matches_python_engine(con):
    worst = con.execute("SELECT MAX(ABS(sql_energy_eur - engine_energy_eur)) FROM mart_energy_check").fetchone()[0]
    assert worst < 0.01


def test_sql_breakeven_matches_python_engine(con):
    pairs = con.execute("""
        SELECT ev_vehicle_id, ice_vehicle_id, annual_km, charging_profile, cost_mode, cost_basis,
               breakeven_reached, breakeven_years, gap_at_horizon_eur
        FROM mart_breakeven_summary USING SAMPLE 150 ROWS (reservoir, 42)""").fetchall()
    for ev_id, ice_id, km, profile, mode, basis, reached, years, gap in pairs:
        cash, net = {}, {}
        for vid in (ev_id, ice_id):
            rows = con.execute(
                "SELECT cumulative_tco_eur, net_tco_eur FROM fact_tco_projections WHERE vehicle_id = ? "
                "AND annual_km = ? AND charging_profile = ? AND cost_mode = ? ORDER BY year",
                [vid, km, profile, mode],
            ).fetchall()
            cash[vid] = [r[0] for r in rows]
            net[vid] = [r[1] for r in rows]
        final = cash if basis == "CASH" else net
        expected = breakeven(cash[ev_id], cash[ice_id], km, final[ev_id][-1] - final[ice_id][-1])
        assert reached == expected.reached
        assert gap == pytest.approx(expected.gap_at_horizon_eur, abs=0.01)
        if reached:
            assert years == pytest.approx(expected.years, abs=1e-9)


def test_tableau_exports_are_clean(built, catalog):
    expected_rows = {"dim_vehicles.csv": len(catalog)}
    for name in ("dim_vehicles.csv", "fact_tco_projections.csv", "mart_breakeven_summary.csv"):
        path = built["tableau"] / name
        raw = path.read_bytes()
        raw.decode("utf-8")  # strict UTF-8
        with path.open(encoding="utf-8", newline="") as handle:
            reader = csv.reader(handle, delimiter=",")
            header = next(reader)
            rows = list(reader)
        assert all(len(row) == len(header) for row in rows), name
        assert len(rows) == expected_rows.get(name, len(rows)) and rows, name
        assert ";" not in header[0]
    with (built["tableau"] / "fact_tco_projections.csv").open(encoding="utf-8") as handle:
        first = next(csv.DictReader(handle))
    float(first["cumulative_tco_eur"])  # decimal point, parseable


def test_web_json_exports_are_consistent(built, catalog):
    data = json.loads((built["web"] / "catalog_and_benchmarks.json").read_text(encoding="utf-8"))
    params = json.loads((built["web"] / "simulation_params.json").read_text(encoding="utf-8"))
    market = json.loads((built["web"] / "market_overview.json").read_text(encoding="utf-8"))
    assert len(data["vehicles"]) == len(catalog)
    for vehicle in data["vehicles"]:
        VehicleSpec.model_validate({k: vehicle[k] for k in VehicleSpec.model_fields})
    SimulationParams.model_validate({k: v for k, v in params.items() if k != "ui"})
    assert params["ui"]["default_ev_id"] in {v["vehicle_id"] for v in data["vehicles"]}
    assert params["ui"]["default_ice_id"] in {v["vehicle_id"] for v in data["vehicles"]}
    assert market["rows"] and set(market["charging_profiles"]) == set(params["tariffs"]["charging_profiles"])
