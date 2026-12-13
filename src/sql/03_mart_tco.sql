-- 03 · MARTS — analytics on top of fact_tco_projections (computed by src/models/tco_engine.py).

-- Durable break-even for every EV × ICE pair of the same segment.
-- Same rule as tco_engine.breakeven(): last downward crossing of the cumulative spending curves,
-- linear interpolation, reached only when the EV is still cheaper at the horizon. With the resale
-- deducted, the resale value only comes off at the horizon: if it alone makes the EV cheaper,
-- break-even is the horizon itself.
CREATE OR REPLACE TABLE mart_breakeven_summary AS
WITH ev AS (
    SELECT * FROM fact_tco_projections WHERE powertrain = 'EV'
),
ice AS (
    SELECT * FROM fact_tco_projections WHERE powertrain <> 'EV'
),
bases AS (
    SELECT * FROM (VALUES ('CASH'), ('NET_OF_RESALE')) AS b(cost_basis)
),
pair_years AS (
    SELECT
        ev.vehicle_id  AS ev_vehicle_id,
        ice.vehicle_id AS ice_vehicle_id,
        ev.segment, ev.annual_km, ev.charging_profile, ev.cost_mode, b.cost_basis, ev.year,
        ev.cumulative_tco_eur - ice.cumulative_tco_eur AS cash_diff,
        CASE WHEN b.cost_basis = 'CASH'
             THEN ev.cumulative_tco_eur - ice.cumulative_tco_eur
             ELSE ev.net_tco_eur - ice.net_tco_eur END AS diff
    FROM ev
    JOIN ice
      ON  ice.segment = ev.segment
      AND ice.annual_km = ev.annual_km
      AND ice.charging_profile = ev.charging_profile
      AND ice.cost_mode = ev.cost_mode
      AND ice.year = ev.year
    CROSS JOIN bases b
),
lagged AS (
    SELECT *,
           LAG(cash_diff) OVER (
               PARTITION BY ev_vehicle_id, ice_vehicle_id, annual_km, charging_profile, cost_mode, cost_basis
               ORDER BY year) AS prev_cash_diff
    FROM pair_years
),
summary AS (
    SELECT
        ev_vehicle_id, ice_vehicle_id, segment, annual_km, charging_profile, cost_mode, cost_basis,
        MAX(year)                                                         AS horizon_years,
        arg_max(diff, year)                                               AS gap_at_horizon_eur,
        arg_max(cash_diff, year)                                          AS cash_gap_at_horizon_eur,
        MAX(year) FILTER (WHERE prev_cash_diff > 0 AND cash_diff <= 0)    AS crossing_year,
        arg_max(prev_cash_diff, year) FILTER (WHERE prev_cash_diff > 0 AND cash_diff <= 0) AS diff_before,
        arg_max(cash_diff, year) FILTER (WHERE prev_cash_diff > 0 AND cash_diff <= 0)      AS diff_after
    FROM lagged
    GROUP BY ALL
),
resolved AS (
    SELECT *,
        gap_at_horizon_eur <= 0 AS breakeven_reached,
        CASE WHEN gap_at_horizon_eur > 0 THEN NULL
             WHEN cash_gap_at_horizon_eur > 0 THEN horizon_years::DOUBLE
             WHEN crossing_year IS NULL THEN 0.0
             ELSE crossing_year - 1 + diff_before / (diff_before - diff_after) END AS breakeven_years
    FROM summary
)
SELECT
    r.ev_vehicle_id,
    e.label AS ev_label,
    e.brand AS ev_brand,
    r.ice_vehicle_id,
    i.label AS ice_label,
    i.brand AS ice_brand,
    i.powertrain AS ice_powertrain,
    r.segment,
    r.annual_km,
    r.charging_profile,
    r.cost_mode,
    r.cost_basis,
    r.horizon_years,
    r.breakeven_reached,
    r.breakeven_years,
    r.breakeven_years * r.annual_km AS breakeven_km,
    r.gap_at_horizon_eur,
    -r.gap_at_horizon_eur AS savings_at_horizon_eur
FROM resolved r
JOIN dim_vehicles e ON e.vehicle_id = r.ev_vehicle_id
JOIN dim_vehicles i ON i.vehicle_id = r.ice_vehicle_id;

-- Market overview: for each EV, how it fares against all thermal rivals of its segment.
CREATE OR REPLACE TABLE mart_market_overview AS
SELECT
    s.ev_vehicle_id,
    s.ev_label,
    s.ev_brand,
    s.segment,
    s.annual_km,
    s.charging_profile,
    COUNT(*)                                                   AS n_ice_rivals,
    COUNT(*) FILTER (WHERE s.breakeven_reached)                AS n_rivals_beaten,
    ROUND(COUNT(*) FILTER (WHERE s.breakeven_reached) / COUNT(*), 4) AS share_rivals_beaten,
    CASE WHEN quantile_disc(COALESCE(s.breakeven_years, 99), 0.5) >= 99 THEN NULL
         ELSE quantile_disc(COALESCE(s.breakeven_years, 99), 0.5) END AS median_breakeven_years
FROM mart_breakeven_summary s
WHERE s.cost_mode = 'CASH_FLOW' AND s.cost_basis = 'CASH'
GROUP BY ALL;

-- SQL re-implementation of the annual energy cost (§4.2), compared with the Python engine.
CREATE OR REPLACE TABLE mart_energy_check AS
WITH unit AS (
    SELECT
        v.vehicle_id,
        g.annual_km,
        g.charging_profile,
        CASE WHEN v.powertrain = 'EV'
             THEN v.wltp_consumption * v.real_world_factor * t_ev.factor * (1 + e.charging_losses)
             ELSE v.wltp_consumption * v.real_world_factor * t_ice.factor END AS consumption,
        CASE WHEN v.powertrain = 'EV'
             THEN cp.home * e.home_off_peak + cp.public_ac * e.public_ac + cp.fast_dc * e.fast_dc
             WHEN v.powertrain = 'ESSENCE' THEN e.fuel_essence
             ELSE e.fuel_diesel END AS unit_price,
        e.energy_inflation
    FROM dim_vehicles v
    CROSS JOIN staging_scenario_grid g
    JOIN staging_charging_profiles cp ON cp.profile_key = g.charging_profile
    CROSS JOIN staging_energy_params e
    JOIN staging_trip_factors t_ev  ON t_ev.family = 'EV'  AND t_ev.trip_profile = 'MIXTE'
    JOIN staging_trip_factors t_ice ON t_ice.family = 'ICE' AND t_ice.trip_profile = 'MIXTE'
)
SELECT
    u.vehicle_id, u.annual_km, u.charging_profile, f.year,
    u.annual_km * u.consumption / 100 * u.unit_price * POWER(1 + u.energy_inflation, f.year - 1) AS sql_energy_eur,
    f.energy_eur AS engine_energy_eur
FROM unit u
JOIN fact_tco_projections f
  ON  f.vehicle_id = u.vehicle_id
  AND f.annual_km = u.annual_km
  AND f.charging_profile = u.charging_profile
  AND f.cost_mode = 'CASH_FLOW'
  AND f.year >= 1;
