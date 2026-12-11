"""Shared fixtures: validated sources + a warehouse/exports built once in a temp folder."""

from __future__ import annotations

from pathlib import Path

import duckdb
import pytest

from src.data_pipeline.loaders import load_catalog, load_params
from src.etl.build_warehouse import build_warehouse
from src.etl.export_assets import export_assets
from src.models.fallback import compute_benchmarks
from src.schemas import Scenario


@pytest.fixture(scope="session")
def params():
    return load_params()


@pytest.fixture(scope="session")
def catalog(params):
    return {record.vehicle_id: record for record in load_catalog(rules=params.rules)}


@pytest.fixture(scope="session")
def benchmarks(catalog):
    return compute_benchmarks(list(catalog.values()))


@pytest.fixture(scope="session")
def built(tmp_path_factory) -> dict[str, Path]:
    root = tmp_path_factory.mktemp("declic")
    db_path = build_warehouse(root / "warehouse.duckdb")
    export_assets(db_path, tableau_dir=root / "tableau", web_dir=root / "web")
    return {"db": db_path, "tableau": root / "tableau", "web": root / "web"}


@pytest.fixture()
def con(built):
    with duckdb.connect(str(built["db"]), read_only=True) as connection:
        yield connection


def make_scenario(**overrides) -> Scenario:
    values = {
        "annual_km": 15000,
        "horizon_years": 10,
        "trip_profile": "MIXTE",
        "home_share": 0.8,
        "public_ac_share": 0.1,
        "fast_dc_share": 0.1,
        "home_tariff": "OFF_PEAK",
        "soh_threshold": 70,
        "cost_mode": "CASH_FLOW",
        "cost_basis": "CASH",
    }
    values.update(overrides)
    return Scenario.model_validate(values)
