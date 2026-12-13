"""Zero inconsistency between the Python engine and web/js/tco_calculator.js.

The JS engine is executed inside QuickJS (pure Python package, no Node.js needed) on a set
of reference scenarios; every number must match the Python engine to 0.01 €.
"""

from __future__ import annotations

import itertools
import json

import pytest
import quickjs

from src.config import JS_ENGINE_PATH
from src.models.fallback import resolve_vehicle
from src.models.tco_engine import compare
from src.schemas import CustomVehicleInput, Scenario, SimulationParams, VehicleSpec

TOLERANCE_EUR = 0.01

PAIRS = [
    ("EV-REN-R5-52", "ICE-REN-CLIO-TCE90"),
    ("EV-DAC-SPRING-27", "ICE-DAC-SANDERO-TCE90"),
    ("EV-TES-M3-RWD", "ICE-BMW-320D"),
    ("EV-TOY-BZ4X-64", "ICE-TOY-RAV4-HEV218"),
    ("EV-PEU-E3008-73", "ICE-VWG-TIGUAN-TDI150"),
    ("EV-MER-EQA-70", "ICE-MER-A180"),
]
MIXES = [(0.9, 0.05, 0.05), (0.6, 0.2, 0.2), (0.0, 0.0, 1.0)]


def reference_scenarios() -> list[dict]:
    scenarios = []
    grid = itertools.product([0, 7_500, 15_000, 32_000, 50_000], ["CASH_FLOW", "SMOOTHED"], ["CASH", "NET_OF_RESALE"])
    for index, (km, mode, basis) in enumerate(grid):
        home, ac, dc = MIXES[index % len(MIXES)]
        scenarios.append(
            {
                "annual_km": km,
                "horizon_years": [1, 5, 10, 15, 30][index % 5],
                "trip_profile": ["URBAIN", "MIXTE", "AUTOROUTE"][index % 3],
                "home_share": home,
                "public_ac_share": ac,
                "fast_dc_share": dc,
                "home_tariff": ["OFF_PEAK", "BASE"][index % 2],
                "soh_threshold": [65, 70, 75, 80][index % 4],
                "battery_rule": ["WEAR", "AGE", "WEAR_OR_AGE"][(index // 2) % 3],
                "battery_max_age_years": [5, 8, 10, 12][(index // 3) % 4],
                "cost_mode": mode,
                "cost_basis": basis,
            }
        )
    return scenarios


@pytest.fixture(scope="module")
def web_assets(built):
    catalog = json.loads((built["web"] / "catalog_and_benchmarks.json").read_text(encoding="utf-8"))
    raw_params = json.loads((built["web"] / "simulation_params.json").read_text(encoding="utf-8"))
    return catalog, raw_params


@pytest.fixture(scope="module")
def js():
    context = quickjs.Context()
    context.eval(JS_ENGINE_PATH.read_text(encoding="utf-8"))

    def call(function: str, *args) -> dict:
        payload = ", ".join(json.dumps(arg) for arg in args)
        return json.loads(context.eval(f"JSON.stringify(TCO.{function}({payload}))"))

    return call


def assert_same(py, js_value, path="result"):
    if isinstance(py, dict):
        assert set(py) == set(js_value), f"{path}: keys differ"
        for key in py:
            assert_same(py[key], js_value[key], f"{path}.{key}")
    elif isinstance(py, list):
        assert len(py) == len(js_value), f"{path}: lengths differ"
        for i, (a, b) in enumerate(zip(py, js_value, strict=True)):
            assert_same(a, b, f"{path}[{i}]")
    elif isinstance(py, bool) or py is None or isinstance(py, str):
        assert py == js_value, f"{path}: {py!r} != {js_value!r}"
    else:
        assert abs(py - js_value) <= TOLERANCE_EUR, f"{path}: {py} != {js_value}"


def test_js_engine_matches_python_on_reference_scenarios(js, web_assets):
    catalog, raw_params = web_assets
    params = SimulationParams.model_validate({k: v for k, v in raw_params.items() if k != "ui"})
    vehicles = {v["vehicle_id"]: v for v in catalog["vehicles"]}
    checked = 0
    for (ev_id, ice_id), scenario in itertools.product(PAIRS, reference_scenarios()):
        ev = {k: vehicles[ev_id][k] for k in VehicleSpec.model_fields}
        ice = {k: vehicles[ice_id][k] for k in VehicleSpec.model_fields}
        python = compare(
            VehicleSpec.model_validate(ev), VehicleSpec.model_validate(ice), Scenario.model_validate(scenario), params
        ).model_dump(mode="json")
        assert_same(python, js("compare", ev, ice, scenario, raw_params))
        checked += 1
    assert checked == len(PAIRS) * 20


@pytest.mark.parametrize(
    "request_fields",
    [
        {"powertrain": "EV", "segment": "Citadine", "purchase_price_eur": 30000, "catalog_vehicle_id": "EV-REN-R5-52"},
        {"powertrain": "EV", "segment": "Citadine", "brand": "Renault", "purchase_price_eur": 22000, "name": "Twingo"},
        {"powertrain": "EV", "segment": "SUV_Familial", "brand": "Skoda", "purchase_price_eur": 48000},
        {"powertrain": "ESSENCE", "segment": "Berline", "brand": "Tesla", "purchase_price_eur": 40000},
        {"powertrain": "DIESEL", "segment": "Citadine", "purchase_price_eur": 21000},
    ],
)
def test_js_fallback_matches_python(js, web_assets, request_fields):
    catalog, raw_params = web_assets
    params = SimulationParams.model_validate({k: v for k, v in raw_params.items() if k != "ui"})
    records = [VehicleSpec.model_validate({k: v[k] for k in VehicleSpec.model_fields}) for v in catalog["vehicles"]]
    python = resolve_vehicle(
        CustomVehicleInput.model_validate(request_fields), _as_records(records, catalog), catalog["benchmarks"], params
    ).model_dump(mode="json")
    full_request = {"brand": None, "name": None, "catalog_vehicle_id": None} | request_fields
    assert_same(python, js("resolveVehicle", full_request, catalog["vehicles"], catalog["benchmarks"], raw_params))


def _as_records(specs, catalog):
    """Rebuild VehicleRecord objects from the web catalog (adds model/trim/source/model_year)."""
    from src.schemas import VehicleRecord

    extra = {v["vehicle_id"]: v for v in catalog["vehicles"]}
    return [
        VehicleRecord.model_validate(
            spec.model_dump()
            | {
                "model": extra[spec.vehicle_id]["model"],
                "trim": extra[spec.vehicle_id]["trim"],
                "source": "web export",
                "model_year": extra[spec.vehicle_id]["model_year"],
            }
        )
        for spec in specs
    ]
