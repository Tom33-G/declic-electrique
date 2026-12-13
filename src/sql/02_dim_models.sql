-- 02 · DIMENSIONS — vehicle referential + fallback benchmarks for the 'zéro blocage' rule.

CREATE OR REPLACE TABLE dim_vehicles AS
SELECT
    v.*,
    b.brand_code,
    v.purchase_price_eur - v.eco_bonus_eur + v.co2_malus_eur             AS net_purchase_cost_eur,
    CASE WHEN v.powertrain = 'EV'
         THEN ROUND(v.battery_replacement_cost_eur / v.battery_capacity_kwh, 1) END AS battery_cost_per_kwh_eur,
    -- real consumption on the MIXTE profile (charging losses included for EVs)
    CASE WHEN v.powertrain = 'EV'
         THEN v.wltp_consumption * v.real_world_factor * t_ev.factor * (1 + e.charging_losses)
         ELSE v.wltp_consumption * v.real_world_factor * t_ice.factor END    AS real_consumption_mixte,
    CASE WHEN v.powertrain = 'EV'
         THEN v.battery_capacity_kwh * 100 / (v.wltp_consumption * v.real_world_factor * t_ev.factor) END
                                                                            AS real_range_mixte_km,
    CASE WHEN v.powertrain = 'EV' THEN 'Électrique'
         WHEN v.powertrain = 'ESSENCE' THEN 'Essence' ELSE 'Diesel' END      AS powertrain_label
FROM staging_vehicles v
JOIN staging_brand_rules b ON b.brand = v.brand
CROSS JOIN staging_energy_params e
JOIN staging_trip_factors t_ev  ON t_ev.family = 'EV'  AND t_ev.trip_profile = 'MIXTE'
JOIN staging_trip_factors t_ice ON t_ice.family = 'ICE' AND t_ice.trip_profile = 'MIXTE';

-- Averages by (brand, segment, powertrain), (segment, powertrain) and (powertrain).
-- DECIMAL sums are exact: a DOUBLE sum depends on the (parallel) order of the rows,
-- which can flip the 4th decimal from one build to the next.
-- Mirrored by src/models/fallback.py::compute_benchmarks (checked in tests).
CREATE OR REPLACE TABLE dim_fallback_benchmarks AS
SELECT
    CASE WHEN GROUPING(brand) = 0   THEN 'BRAND_SEGMENT'
         WHEN GROUPING(segment) = 0 THEN 'SEGMENT'
         ELSE 'MARKET' END                                  AS level,
    brand,
    segment,
    powertrain,
    COUNT(*)                                                AS n_models,
    CAST(ROUND(AVG(CAST(wltp_consumption AS DECIMAL(38, 10))), 4) AS DOUBLE)       AS wltp_consumption,
    CAST(ROUND(AVG(CAST(real_world_factor AS DECIMAL(38, 10))), 4) AS DOUBLE)      AS real_world_factor,
    CAST(ROUND(AVG(CAST(battery_capacity_kwh AS DECIMAL(38, 10))), 4) AS DOUBLE)   AS battery_capacity_kwh,
    CAST(ROUND(AVG(CAST(battery_replacement_cost_eur AS DECIMAL(38, 10))), 4) AS DOUBLE) AS battery_replacement_cost_eur,
    CAST(ROUND(AVG(CAST(battery_warranty_years AS DECIMAL(38, 10))), 4) AS DOUBLE) AS battery_warranty_years,
    CAST(ROUND(AVG(CAST(battery_warranty_km AS DECIMAL(38, 10))), 4) AS DOUBLE)    AS battery_warranty_km,
    CAST(ROUND(AVG(CAST(annual_base_maintenance_eur AS DECIMAL(38, 10))), 4) AS DOUBLE) AS annual_base_maintenance_eur,
    CAST(ROUND(AVG(CAST(brand_maintenance_multiplier AS DECIMAL(38, 10))), 4) AS DOUBLE) AS brand_maintenance_multiplier,
    CAST(ROUND(AVG(CAST(residual_value_5y_pct AS DECIMAL(38, 10))), 4) AS DOUBLE)  AS residual_value_5y_pct,
    CAST(ROUND(AVG(CAST(co2_malus_eur AS DECIMAL(38, 10))), 4) AS DOUBLE)          AS co2_malus_eur
FROM staging_vehicles
GROUP BY GROUPING SETS ((brand, segment, powertrain), (segment, powertrain), (powertrain));
