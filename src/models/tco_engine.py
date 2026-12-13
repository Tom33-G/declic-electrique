"""TCO engine: energy, progressive maintenance, battery SOH, depreciation and break-even.

web/js/tco_calculator.js is a line-by-line mirror of this module: keep the order of
floating-point operations identical in both files (tests/test_js_parity.py checks it).
Sums use explicit loops (not sum()) because Python's sum() uses compensated summation.
"""

from __future__ import annotations

import math

from src.schemas import (
    BatteryRule,
    Breakeven,
    Comparison,
    CostBasis,
    CostMode,
    HomeTariff,
    MaintenanceEvent,
    Scenario,
    SimulationParams,
    VehicleProjection,
    VehicleSpec,
    YearRow,
)

# --------------------------------------------------------------------------- energy


def energy_unit_price(vehicle: VehicleSpec, scenario: Scenario, params: SimulationParams) -> float:
    """€/kWh (weighted charging mix) for an EV, €/L for an ICE."""
    if vehicle.is_ev:
        prices = params.tariffs.electricity_eur_per_kwh
        home = prices.home_off_peak if scenario.home_tariff == HomeTariff.OFF_PEAK else prices.home_base
        return (
            scenario.home_share * home
            + scenario.public_ac_share * prices.public_ac
            + scenario.fast_dc_share * prices.fast_dc
        )
    return getattr(params.tariffs.fuel_eur_per_liter, vehicle.powertrain.value)


def real_consumption(vehicle: VehicleSpec, scenario: Scenario, params: SimulationParams) -> float:
    """Real consumption per 100 km, charging losses included for an EV (kWh at the plug)."""
    trip = params.tariffs.trip_factors
    if vehicle.is_ev:
        factor = trip.EV[scenario.trip_profile]
        return vehicle.wltp_consumption * vehicle.real_world_factor * factor * (1 + params.tariffs.charging_losses)
    factor = trip.ICE[scenario.trip_profile]
    return vehicle.wltp_consumption * vehicle.real_world_factor * factor


def real_range_km(vehicle: VehicleSpec, scenario: Scenario, params: SimulationParams) -> float | None:
    """Real autonomy on one full charge (consumption at the wheels, without charging losses)."""
    if not vehicle.is_ev:
        return None
    factor = params.tariffs.trip_factors.EV[scenario.trip_profile]
    return vehicle.battery_capacity_kwh * 100 / (vehicle.wltp_consumption * vehicle.real_world_factor * factor)


# --------------------------------------------------------------------------- maintenance


def services_due(event: MaintenanceEvent, year: int, cumulative_km: float) -> int:
    """Services owed since purchase, 'whichever comes first' between km and years."""
    by_km = math.floor(cumulative_km / event.interval_km) if event.interval_km else 0
    by_years = math.floor(year / event.interval_years) if event.interval_years else 0
    return max(by_km, by_years)


def failure_probability(event: MaintenanceEvent, cumulative_km: float) -> float:
    """Cumulative failure probability F(K) = 1 - exp(-(K - onset) / scale) beyond the onset."""
    if cumulative_km <= event.onset_km:
        return 0.0
    return 1 - math.exp(-(cumulative_km - event.onset_km) / event.scale_km)


def event_amount(event: MaintenanceEvent, year: int, annual_km: int) -> float:
    """Raw cost of one wear event during `year` (before segment, brand and inflation)."""
    km_now = annual_km * year
    km_before = annual_km * (year - 1)
    if event.kind == "periodic":
        count = services_due(event, year, km_now) - services_due(event, year - 1, km_before)
        return count * event.cost_eur
    return event.cost_eur * (failure_probability(event, km_now) - failure_probability(event, km_before))


# --------------------------------------------------------------------------- battery & value


def soh_loss(
    age_years: float, km_since: float, range_km: float, fast_dc_share: float, params: SimulationParams
) -> float:
    """SOH points lost: alpha * age^0.85 + beta * cycles * (1 + 0.65 * p_DC)."""
    battery = params.rules.battery
    calendar = battery.alpha_cal * age_years**battery.calendar_exponent
    cycles = km_since / range_km
    return calendar + battery.beta_cyc * cycles * (1 + battery.dc_stress_factor * fast_dc_share)


def residual_value(
    net_purchase: float, residual_5y: float, year: int, cumulative_km: float, params: SimulationParams
) -> float:
    """V(t) = C × (1-d)^t × f_km(K(t)), with (1-d)^5 = residual rate at 5 years."""
    dep = params.rules.depreciation
    km_factor = 1 - dep.km_penalty_per_10k * (cumulative_km - dep.reference_km_per_year * year) / 10000
    km_factor = min(max(km_factor, dep.km_factor_min), dep.km_factor_max)
    return net_purchase * residual_5y ** (year / 5) * km_factor


# --------------------------------------------------------------------------- projection


def simulate_vehicle(vehicle: VehicleSpec, scenario: Scenario, params: SimulationParams) -> VehicleProjection:
    horizon = scenario.horizon_years
    annual_km = scenario.annual_km
    rules = params.rules
    inflation = params.tariffs.inflation

    net_purchase = vehicle.purchase_price_eur - vehicle.eco_bonus_eur + vehicle.co2_malus_eur
    unit_price = energy_unit_price(vehicle, scenario, params)
    consumption = real_consumption(vehicle, scenario, params)
    range_km = real_range_km(vehicle, scenario, params)
    slope = rules.age_slope["EV" if vehicle.is_ev else "ICE"]
    mu = vehicle.brand_maintenance_multiplier
    segment_multiplier = rules.segment_cost_multipliers[vehicle.segment]
    events = [e for e in rules.events if vehicle.powertrain in e.powertrains]

    energy, base, wear, battery, soh, battery_events = [], [], [], [], [], []
    last_replacement = 0
    replacement_year: int | None = None
    replacement_covered: bool | None = None
    replacement_trigger: str | None = None
    use_wear = scenario.battery_rule != BatteryRule.AGE
    use_age = scenario.battery_rule != BatteryRule.WEAR

    for year in range(1, horizon + 1):
        km_now = annual_km * year
        energy_inflation = (1 + inflation.energy) ** (year - 1)
        maintenance_inflation = (1 + inflation.maintenance) ** (year - 1)

        energy.append(annual_km * consumption / 100 * unit_price * energy_inflation)
        base.append(vehicle.annual_base_maintenance_eur * mu * (1 + slope * year) * maintenance_inflation)

        wear_cost = 0.0
        for event in events:
            wear_cost += event_amount(event, year, annual_km) * segment_multiplier * mu * maintenance_inflation
        wear.append(wear_cost)

        battery_cost, soh_value, battery_event = 0.0, None, "none"
        if vehicle.is_ev:
            km_since = km_now - annual_km * last_replacement
            soh_value = 100 - soh_loss(year - last_replacement, km_since, range_km, scenario.fast_dc_share, params)
            worn = use_wear and soh_value < scenario.soh_threshold
            aged = use_age and year - last_replacement >= scenario.battery_max_age_years
            if worn or aged:
                # the warranty only pays for a worn pack; a planned (periodic) swap is always at the owner's expense
                covered = worn and year <= vehicle.battery_warranty_years and km_now <= vehicle.battery_warranty_km
                battery_event = "warranty" if covered else "paid"
                battery_cost = 0.0 if covered else vehicle.battery_replacement_cost_eur
                last_replacement = year
                if replacement_year is None:
                    replacement_year, replacement_covered = year, covered
                    replacement_trigger = "wear" if worn else "age"
        battery.append(battery_cost)
        soh.append(soh_value)
        battery_events.append(battery_event)

    if scenario.cost_mode == CostMode.SMOOTHED:
        wear = [_total(wear) / horizon] * horizon
        battery = [_total(battery) / horizon] * horizon

    rows = [
        YearRow(
            year=0,
            cumulative_km=0,
            energy_eur=0,
            maintenance_base_eur=0,
            maintenance_events_eur=0,
            battery_eur=0,
            annual_cost_eur=0,
            cumulative_tco_eur=net_purchase,
            residual_value_eur=residual_value(net_purchase, vehicle.residual_value_5y_pct, 0, 0, params),
            net_tco_eur=net_purchase - residual_value(net_purchase, vehicle.residual_value_5y_pct, 0, 0, params),
            soh_pct=100.0 if vehicle.is_ev else None,
            battery_event="none",
        )
    ]
    cumulative = net_purchase
    for i in range(horizon):
        year = i + 1
        annual = energy[i] + base[i] + wear[i] + battery[i]
        cumulative += annual
        value = residual_value(net_purchase, vehicle.residual_value_5y_pct, year, annual_km * year, params)
        rows.append(
            YearRow(
                year=year,
                cumulative_km=annual_km * year,
                energy_eur=energy[i],
                maintenance_base_eur=base[i],
                maintenance_events_eur=wear[i],
                battery_eur=battery[i],
                annual_cost_eur=annual,
                cumulative_tco_eur=cumulative,
                residual_value_eur=value,
                net_tco_eur=cumulative - value,
                soh_pct=soh[i],
                battery_event=battery_events[i],
            )
        )

    return VehicleProjection(
        vehicle_id=vehicle.vehicle_id,
        powertrain=vehicle.powertrain,
        net_purchase_cost_eur=net_purchase,
        energy_unit_price=unit_price,
        real_consumption_per_100km=consumption,
        real_range_km=range_km,
        rows=rows,
        battery_replacement_year=replacement_year,
        battery_replacement_covered=replacement_covered,
        battery_replacement_trigger=replacement_trigger,
    )


def _total(values: list[float]) -> float:
    total = 0.0
    for value in values:
        total += value
    return total


# --------------------------------------------------------------------------- break-even


def tco_series(projection: VehicleProjection, basis: CostBasis) -> list[float]:
    if basis == CostBasis.NET_OF_RESALE:
        return [row.net_tco_eur for row in projection.rows]
    return [row.cumulative_tco_eur for row in projection.rows]


def breakeven(
    ev_series: list[float], ice_series: list[float], annual_km: int, gap_at_horizon: float | None = None
) -> Breakeven:
    """Durable break-even: last crossing of the EV curve below the ICE curve, by linear interpolation.

    The series are cumulative spending curves. Reached only if the EV is still cheaper (or equal) at the horizon.
    `gap_at_horizon` (EV - ICE) replaces the final gap when the resale value is deducted at the very end: if the
    spending curves have not crossed but the resale makes the EV cheaper, break-even is placed at the horizon,
    i.e. at the moment of the resale.
    """
    diff = [e - i for e, i in zip(ev_series, ice_series, strict=True)]
    horizon = len(diff) - 1
    gap = diff[horizon] if gap_at_horizon is None else gap_at_horizon
    if gap > 0:
        return Breakeven(reached=False, years=None, whole_years=None, months=None, km=None, gap_at_horizon_eur=gap)

    crossing = None
    for year in range(1, horizon + 1):
        if diff[year - 1] > 0 and diff[year] <= 0:
            crossing = year
    if diff[horizon] > 0:
        years = float(horizon)  # cheaper only once the resale value is cashed in
    elif crossing is None:
        years = 0.0
    else:
        before, after = diff[crossing - 1], diff[crossing]
        years = crossing - 1 + before / (before - after)

    total_months = math.floor(years * 12 + 0.5)
    return Breakeven(
        reached=True,
        years=years,
        whole_years=total_months // 12,
        months=total_months % 12,
        km=years * annual_km,
        gap_at_horizon_eur=gap,
    )


def compare(ev: VehicleSpec, ice: VehicleSpec, scenario: Scenario, params: SimulationParams) -> Comparison:
    if not ev.is_ev or ice.is_ev:
        raise ValueError("compare() expects an EV as vehicle A and a thermal vehicle as vehicle B")
    ev_projection = simulate_vehicle(ev, scenario, params)
    ice_projection = simulate_vehicle(ice, scenario, params)
    # Spending curves are always cumulative cash; the resale value only comes off at the very end.
    ev_cash = tco_series(ev_projection, CostBasis.CASH)
    ice_cash = tco_series(ice_projection, CostBasis.CASH)
    ev_total = tco_series(ev_projection, scenario.cost_basis)[-1]
    ice_total = tco_series(ice_projection, scenario.cost_basis)[-1]
    months = 12 * scenario.horizon_years
    return Comparison(
        scenario=scenario,
        ev=ev_projection,
        ice=ice_projection,
        breakeven=breakeven(ev_cash, ice_cash, scenario.annual_km, ev_total - ice_total),
        savings_at_horizon_eur=ice_total - ev_total,
        monthly_cost_ev_eur=ev_total / months,
        monthly_cost_ice_eur=ice_total / months,
    )
