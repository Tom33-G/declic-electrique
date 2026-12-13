"""Unit tests of the TCO engine and of the fallback cascade."""

from __future__ import annotations

import math

import pytest

from src.models.fallback import resolve_vehicle
from src.models.tco_engine import breakeven, compare, energy_unit_price, simulate_vehicle
from src.schemas import CustomVehicleInput, FallbackLevel
from tests.conftest import make_scenario

# --------------------------------------------------------------------------- break-even


def test_breakeven_linear_interpolation():
    result = breakeven([100, 80, 40], [50, 60, 70], annual_km=10_000)
    # diff = [50, 20, -30] -> crossing in year 2: 1 + 20 / 50 = 1.4 years
    assert result.reached
    assert result.years == pytest.approx(1.4)
    assert (result.whole_years, result.months) == (1, 5)
    assert result.km == pytest.approx(14_000)


def test_breakeven_not_reached_reports_remaining_gap():
    result = breakeven([100, 110, 120], [50, 60, 70], annual_km=6_000)
    assert not result.reached
    assert result.years is None and result.km is None
    assert result.gap_at_horizon_eur == pytest.approx(50)


def test_breakeven_immediate_when_ev_is_cheaper_from_day_one():
    result = breakeven([40, 45, 50], [50, 60, 70], annual_km=10_000)
    assert result.reached and result.years == 0 and result.km == 0


def test_breakeven_is_durable_after_a_battery_jump():
    # EV becomes cheaper in year 1, the battery bill pushes it back above, then it crosses again.
    result = breakeven([110, 95, 118, 128], [100, 100, 110, 130], annual_km=10_000)
    # diff = [10, -5, 8, -2] -> last crossing in year 3: 2 + 8 / 10 = 2.8
    assert result.years == pytest.approx(2.8)


def test_breakeven_at_resale_when_only_the_resale_makes_the_ev_cheaper():
    # spending curves never cross, but the resale value at the end flips the total
    result = breakeven([100, 110, 120], [50, 60, 70], annual_km=10_000, gap_at_horizon=-5)
    assert result.reached
    assert result.years == 2.0 and result.whole_years == 2 and result.months == 0
    assert result.km == 20_000
    assert result.gap_at_horizon_eur == -5


def test_breakeven_lost_when_the_resale_favours_the_thermal_car():
    result = breakeven([100, 60, 40], [50, 60, 70], annual_km=10_000, gap_at_horizon=10)
    assert not result.reached
    assert result.gap_at_horizon_eur == 10


def test_breakeven_months_rollover():
    result = breakeven([100, 0], [0, 100], annual_km=1)  # diff [100, -100] -> 0.5 year
    assert (result.whole_years, result.months) == (0, 6)
    result = breakeven([1000, 1], [0, 2], annual_km=1)  # 0.999 year -> 12 months -> 1 year 0 month
    assert (result.whole_years, result.months) == (1, 0)


# --------------------------------------------------------------------------- energy & maintenance


def test_weighted_kwh_price_follows_the_charging_mix(catalog, params):
    ev = catalog["EV-REN-R5-52"]
    scenario = make_scenario(home_share=0.6, public_ac_share=0.2, fast_dc_share=0.2)
    assert energy_unit_price(ev, scenario, params) == pytest.approx(0.6 * 0.17 + 0.2 * 0.35 + 0.2 * 0.55)
    base_tariff = make_scenario(home_share=1, public_ac_share=0, fast_dc_share=0, home_tariff="BASE")
    assert energy_unit_price(ev, base_tariff, params) == pytest.approx(0.21)


def test_thermal_maintenance_grows_with_age_and_ev_is_cheaper(catalog, params):
    scenario = make_scenario(horizon_years=15)
    ice = simulate_vehicle(catalog["ICE-REN-CLIO-TCE90"], scenario, params)
    ev = simulate_vehicle(catalog["EV-REN-R5-52"], scenario, params)
    base = [row.maintenance_base_eur for row in ice.rows[1:]]
    assert all(b2 > b1 for b1, b2 in zip(base, base[1:], strict=False))
    ice_total = sum(r.maintenance_base_eur + r.maintenance_events_eur for r in ice.rows)
    ev_total = sum(r.maintenance_base_eur + r.maintenance_events_eur for r in ev.rows)
    assert 0.40 <= ev_total / ice_total <= 0.75


def test_zero_km_bound(catalog, params):
    scenario = make_scenario(annual_km=0, horizon_years=15)
    result = compare(catalog["EV-REN-R5-52"], catalog["ICE-REN-CLIO-TCE90"], scenario, params)
    assert all(row.energy_eur == 0 for row in result.ev.rows + result.ice.rows)
    # time-based events still happen at 0 km: timing belt every 6 years, 12 V battery every 6 years
    assert result.ice.rows[6].maintenance_events_eur > 0 and result.ev.rows[6].maintenance_events_eur > 0
    assert result.ev.rows[-1].soh_pct > 85  # calendar ageing only
    assert result.breakeven.km in (None, 0)


def test_fifty_thousand_km_bound(catalog, params):
    scenario = make_scenario(annual_km=50_000, horizon_years=15)
    result = compare(catalog["EV-REN-R5-52"], catalog["ICE-REN-CLIO-TCE90"], scenario, params)
    for row in result.ev.rows + result.ice.rows:
        assert math.isfinite(row.cumulative_tco_eur) and row.annual_cost_eur >= 0
    assert result.breakeven.reached and result.breakeven.years < 5
    assert result.ev.battery_replacement_year is not None


def test_thirty_year_projection(catalog, params):
    """The chart can extend to 30 years: costs stay finite and the battery can be replaced twice."""
    scenario = make_scenario(annual_km=30_000, horizon_years=30, home_share=0.3, public_ac_share=0, fast_dc_share=0.7)
    result = compare(catalog["EV-REN-R5-52"], catalog["ICE-REN-CLIO-TCE90"], scenario, params)
    assert len(result.ev.rows) == 31
    assert all(math.isfinite(r.cumulative_tco_eur) for r in result.ev.rows + result.ice.rows)
    assert sum(r.battery_event != "none" for r in result.ev.rows) >= 2
    assert result.ice.rows[-1].maintenance_base_eur > result.ice.rows[15].maintenance_base_eur


def test_higher_fast_dc_share_ages_the_battery_faster(catalog, params):
    ev = catalog["EV-PEU-E3008-73"]
    home = simulate_vehicle(ev, make_scenario(home_share=1, public_ac_share=0, fast_dc_share=0), params)
    fast = simulate_vehicle(ev, make_scenario(home_share=0.3, public_ac_share=0, fast_dc_share=0.7), params)
    assert fast.rows[-1].soh_pct < home.rows[-1].soh_pct


# --------------------------------------------------------------------------- battery warranty


def _heavy_use():
    return make_scenario(annual_km=50_000, horizon_years=15, home_share=0, public_ac_share=0, fast_dc_share=1)


def test_battery_replaced_for_free_under_warranty(catalog, params):
    ev = catalog["EV-TOY-BZ4X-64"]  # 10 years / 1,000,000 km warranty
    projection = simulate_vehicle(ev, _heavy_use(), params)
    assert projection.battery_replacement_year is not None
    assert projection.battery_replacement_year <= ev.battery_warranty_years
    assert projection.battery_replacement_covered is True
    first = projection.rows[projection.battery_replacement_year]
    assert first.battery_event == "warranty" and first.battery_eur == 0


def test_battery_paid_out_of_warranty(catalog, params):
    ev = catalog["EV-TOY-BZ4X-64"].model_copy(update={"battery_warranty_years": 8, "battery_warranty_km": 160_000})
    projection = simulate_vehicle(ev, _heavy_use(), params)
    year = projection.battery_replacement_year
    assert projection.battery_replacement_covered is False
    assert projection.rows[year].battery_eur == ev.battery_replacement_cost_eur
    assert projection.rows[year].battery_event == "paid"
    # the new pack starts again from 100 % SOH
    assert projection.rows[year + 1].soh_pct > 90


def test_periodic_battery_swap_is_paid_even_under_warranty(catalog, params):
    ev = catalog["EV-TOY-BZ4X-64"]  # 10 years / 1,000,000 km warranty
    scenario = make_scenario(annual_km=8_000, horizon_years=15, battery_rule="AGE", battery_max_age_years=5)
    projection = simulate_vehicle(ev, scenario, params)
    swaps = [row.year for row in projection.rows if row.battery_event != "none"]
    assert swaps == [5, 10, 15]
    assert projection.battery_replacement_trigger == "age"
    assert projection.battery_replacement_covered is False
    assert all(projection.rows[y].battery_eur == ev.battery_replacement_cost_eur for y in swaps)


def test_battery_wear_or_age_whichever_comes_first(catalog, params):
    ev = catalog["EV-TOY-BZ4X-64"].model_copy(update={"battery_warranty_years": 8, "battery_warranty_km": 160_000})
    wear_only = simulate_vehicle(ev, _heavy_use(), params)
    worn_year = wear_only.battery_replacement_year
    assert wear_only.battery_replacement_trigger == "wear"
    late = simulate_vehicle(
        ev, _heavy_use().model_copy(update={"battery_rule": "WEAR_OR_AGE", "battery_max_age_years": 20}), params
    )
    assert late.battery_replacement_year == worn_year and late.battery_replacement_trigger == "wear"
    early = simulate_vehicle(
        ev, _heavy_use().model_copy(update={"battery_rule": "WEAR_OR_AGE", "battery_max_age_years": 3}), params
    )
    assert early.battery_replacement_year == 3 and early.battery_replacement_trigger == "age"


# --------------------------------------------------------------------------- cash-flow vs smoothed


def test_cash_flow_jump_vs_smoothed_costs(catalog, params):
    ev = catalog["EV-TOY-BZ4X-64"].model_copy(update={"battery_warranty_years": 8, "battery_warranty_km": 160_000})
    ice = catalog["ICE-TOY-RAV4-HEV218"]
    cash = compare(ev, ice, _heavy_use(), params)
    smooth = compare(ev, ice, _heavy_use().model_copy(update={"cost_mode": "SMOOTHED"}), params)

    year = cash.ev.battery_replacement_year
    cash_battery = [row.battery_eur for row in cash.ev.rows[1:]]
    smooth_battery = [row.battery_eur for row in smooth.ev.rows[1:]]
    assert cash_battery[year - 1] == ev.battery_replacement_cost_eur  # the visible jump
    assert max(smooth_battery) == pytest.approx(min(smooth_battery))  # flat provision
    assert smooth_battery[0] == pytest.approx(sum(cash_battery) / 15)
    # same total cost at the horizon, different path
    assert smooth.ev.rows[-1].cumulative_tco_eur == pytest.approx(cash.ev.rows[-1].cumulative_tco_eur)
    assert smooth.ice.rows[-1].cumulative_tco_eur == pytest.approx(cash.ice.rows[-1].cumulative_tco_eur)
    assert smooth.savings_at_horizon_eur == pytest.approx(cash.savings_at_horizon_eur)


def test_net_of_resale_basis(catalog, params):
    scenario = make_scenario(cost_basis="NET_OF_RESALE")
    result = compare(catalog["EV-REN-R5-52"], catalog["ICE-REN-CLIO-TCE90"], scenario, params)
    first, last = result.ev.rows[0], result.ev.rows[-1]
    assert first.residual_value_eur == pytest.approx(result.ev.net_purchase_cost_eur)
    assert first.net_tco_eur == pytest.approx(0)
    assert last.net_tco_eur == pytest.approx(last.cumulative_tco_eur - last.residual_value_eur)
    values = [row.residual_value_eur for row in result.ev.rows]
    assert all(v2 < v1 for v1, v2 in zip(values, values[1:], strict=False))


def test_resale_only_comes_off_at_the_end(catalog, params):
    ev, ice = catalog["EV-REN-R5-52"], catalog["ICE-REN-CLIO-TCE90"]
    cash = compare(ev, ice, make_scenario(horizon_years=12), params)
    net = compare(ev, ice, make_scenario(horizon_years=12, cost_basis="NET_OF_RESALE"), params)
    # the crossing of the spending curves does not move when the resale is deducted ...
    if (
        cash.breakeven.reached
        and net.breakeven.reached
        and cash.ev.rows[-1].cumulative_tco_eur <= cash.ice.rows[-1].cumulative_tco_eur
    ):
        assert net.breakeven.years == pytest.approx(cash.breakeven.years)
    # ... only the final totals do
    last_ev, last_ice = net.ev.rows[-1], net.ice.rows[-1]
    assert net.savings_at_horizon_eur == pytest.approx(last_ice.net_tco_eur - last_ev.net_tco_eur)
    assert net.monthly_cost_ev_eur == pytest.approx(last_ev.net_tco_eur / 144)


def test_compare_requires_ev_then_thermal(catalog, params):
    with pytest.raises(ValueError):
        compare(catalog["ICE-REN-CLIO-TCE90"], catalog["EV-REN-R5-52"], make_scenario(), params)


# --------------------------------------------------------------------------- fallback cascade


def _resolve(request, catalog, benchmarks, params):
    return resolve_vehicle(CustomVehicleInput.model_validate(request), list(catalog.values()), benchmarks, params)


def test_fallback_level1_catalog_model_keeps_user_price(catalog, benchmarks, params):
    resolved = _resolve(
        {"powertrain": "EV", "segment": "Citadine", "purchase_price_eur": 30000, "catalog_vehicle_id": "EV-REN-R5-52"},
        catalog,
        benchmarks,
        params,
    )
    assert resolved.fallback_level is FallbackLevel.CATALOG
    assert resolved.source_label == "Catalogue constructeur"
    assert resolved.spec.purchase_price_eur == 30000
    assert resolved.spec.battery_capacity_kwh == catalog["EV-REN-R5-52"].battery_capacity_kwh


def test_fallback_level2_known_brand_unknown_model(catalog, benchmarks, params):
    resolved = _resolve(
        {
            "powertrain": "EV",
            "segment": "Citadine",
            "brand": "Renault",
            "purchase_price_eur": 26000,
            "name": "Renault Twingo E-Tech",
        },
        catalog,
        benchmarks,
        params,
    )
    renault_city_evs = [
        r for r in catalog.values() if r.brand == "Renault" and r.is_ev and r.segment.value == "Citadine"
    ]
    assert resolved.fallback_level is FallbackLevel.BRAND_SEGMENT
    assert resolved.spec.label == "Renault Twingo E-Tech"
    assert resolved.spec.wltp_consumption == pytest.approx(
        sum(r.wltp_consumption for r in renault_city_evs) / len(renault_city_evs)
    )
    assert resolved.source_label == "Estimation : moyenne des citadines électriques Renault du catalogue"


def test_fallback_level3_unknown_brand_uses_segment_average(catalog, benchmarks, params):
    resolved = _resolve(
        {"powertrain": "EV", "segment": "SUV_Familial", "brand": "Lada", "purchase_price_eur": 45000},
        catalog,
        benchmarks,
        params,
    )
    suvs = [r for r in catalog.values() if r.is_ev and r.segment.value == "SUV_Familial"]
    assert resolved.fallback_level is FallbackLevel.SEGMENT
    assert resolved.source_label == "Estimation : moyenne des SUV familiaux électriques du catalogue"
    assert resolved.spec.battery_capacity_kwh == pytest.approx(
        sum(r.battery_capacity_kwh for r in suvs) / len(suvs), abs=1e-3
    )
    # a usable vehicle: it simulates without error
    simulate_vehicle(resolved.spec, make_scenario(), params)


def test_fallback_known_brand_absent_from_segment_keeps_brand_multiplier(catalog, benchmarks, params):
    resolved = _resolve(
        {"powertrain": "EV", "segment": "Citadine", "brand": "Tesla", "purchase_price_eur": 25000},
        catalog,
        benchmarks,
        params,
    )
    assert resolved.fallback_level is FallbackLevel.SEGMENT
    assert resolved.spec.brand_maintenance_multiplier == params.rules.brands["Tesla"].maintenance_multiplier


def test_fallback_level4_market_average_when_segment_is_empty(catalog, benchmarks, params):
    resolved = _resolve(
        {"powertrain": "DIESEL", "segment": "Citadine", "purchase_price_eur": 21000},
        catalog,
        benchmarks,
        params,
    )
    assert resolved.fallback_level is FallbackLevel.MARKET
    assert resolved.source_label == "Estimation : moyenne des voitures diesel du catalogue"
    assert resolved.spec.eco_bonus_eur == 0
    simulate_vehicle(resolved.spec, make_scenario(), params)


def test_fallback_bonus_rule(catalog, benchmarks, params):
    cap = params.tariffs.purchase_incentives.ev_bonus_price_cap_eur
    cheap = _resolve(
        {"powertrain": "EV", "segment": "Compacte", "purchase_price_eur": cap}, catalog, benchmarks, params
    )
    pricey = _resolve(
        {"powertrain": "EV", "segment": "Compacte", "purchase_price_eur": cap + 1}, catalog, benchmarks, params
    )
    assert cheap.spec.eco_bonus_eur == params.tariffs.purchase_incentives.default_ev_bonus_eur
    assert pricey.spec.eco_bonus_eur == 0
