"""Pydantic validation and anomaly detection on the raw sources."""

from __future__ import annotations

import csv

import pytest
from pydantic import ValidationError

from src.config import CATALOG_CSV
from src.data_pipeline.loaders import load_catalog
from src.schemas import Powertrain, Segment, VehicleRecord
from tests.conftest import make_scenario


def test_catalog_covers_the_market(catalog):
    records = list(catalog.values())
    n_ev = sum(r.is_ev for r in records)
    assert len(records) >= 60
    assert n_ev >= 25 and len(records) - n_ev >= 25
    assert len({r.brand for r in records}) >= 12
    for segment in Segment:
        powertrains = {r.powertrain for r in records if r.segment is segment}
        assert Powertrain.EV in powertrains and powertrains - {Powertrain.EV}, segment


def test_catalog_values_are_physically_plausible(catalog):
    for r in catalog.values():
        if r.is_ev:
            assert 10 <= r.wltp_consumption <= 30
            assert 100 <= r.battery_replacement_cost_eur / r.battery_capacity_kwh <= 300
        else:
            assert r.battery_capacity_kwh == 0 and r.eco_bonus_eur == 0
        assert r.purchase_price_eur > r.eco_bonus_eur


def _valid_ev_row(catalog) -> dict:
    return catalog["EV-REN-R5-52"].model_dump(mode="json")


def test_rejects_absurd_ev_consumption(catalog):
    row = _valid_ev_row(catalog) | {"wltp_consumption": 45}
    with pytest.raises(ValidationError, match="consumption"):
        VehicleRecord.model_validate(row)


def test_resale_value_has_no_upper_cap(catalog):
    """Some cars resell above their purchase price: only a negative share is refused."""
    assert (
        VehicleRecord.model_validate(_valid_ev_row(catalog) | {"residual_value_5y_pct": 1.15}).residual_value_5y_pct
        == 1.15
    )
    with pytest.raises(ValidationError):
        VehicleRecord.model_validate(_valid_ev_row(catalog) | {"residual_value_5y_pct": -0.1})


def test_rejects_thermal_vehicle_with_battery(catalog):
    row = catalog["ICE-REN-CLIO-TCE90"].model_dump(mode="json") | {
        "battery_capacity_kwh": 40,
        "battery_replacement_cost_eur": 7000,
    }
    with pytest.raises(ValidationError, match="no traction battery"):
        VehicleRecord.model_validate(row)


def test_rejects_id_not_matching_powertrain(catalog):
    row = _valid_ev_row(catalog) | {"vehicle_id": "ICE-REN-R5-52"}
    with pytest.raises(ValidationError, match="prefix"):
        VehicleRecord.model_validate(row)


def test_rejects_implausible_battery_cost(catalog):
    row = _valid_ev_row(catalog) | {"battery_replacement_cost_eur": 1500}
    with pytest.raises(ValidationError, match="€/kWh"):
        VehicleRecord.model_validate(row)


@pytest.mark.parametrize(
    "overrides",
    [
        {"annual_km": -1},
        {"annual_km": 50_001},
        {"horizon_years": 0},
        {"horizon_years": 31},
        {"soh_threshold": 60},
        {"battery_max_age_years": 2},
        {"battery_max_age_years": 21},
        {"battery_rule": "SOMETIMES"},
        {"home_share": 0.5, "public_ac_share": 0.1, "fast_dc_share": 0.1},
    ],
)
def test_scenario_bounds_are_enforced(overrides):
    with pytest.raises(ValidationError):
        make_scenario(**overrides)


def test_scenario_extreme_bounds_are_accepted():
    assert make_scenario(annual_km=0).annual_km == 0
    assert make_scenario(annual_km=50_000, horizon_years=30).horizon_years == 30


def test_charging_profiles_sum_to_one(params):
    for profile in params.tariffs.charging_profiles.values():
        assert profile.home + profile.public_ac + profile.fast_dc == pytest.approx(1)


def test_catalog_detects_brand_multiplier_drift(params, tmp_path):
    with CATALOG_CSV.open(encoding="utf-8") as handle:
        rows = list(csv.DictReader(handle))
    rows[0]["brand_maintenance_multiplier"] = "1.5"
    broken = tmp_path / "catalog.csv"
    with broken.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)
    with pytest.raises(ValueError, match="brand multiplier"):
        load_catalog(broken, rules=params.rules)


def test_catalog_detects_duplicate_ids(params, tmp_path):
    with CATALOG_CSV.open(encoding="utf-8") as handle:
        rows = list(csv.DictReader(handle))
    duplicated = tmp_path / "catalog.csv"
    with duplicated.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows + rows[:1])
    with pytest.raises(ValueError, match="duplicate"):
        load_catalog(duplicated, rules=params.rules)
