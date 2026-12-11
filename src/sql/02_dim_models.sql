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
    ROUND(AVG(wltp_consumption), 4)                         AS wltp_consumption,
    ROUND(AVG(real_world_factor), 4)                        AS real_world_factor,
    ROUND(AVG(battery_capacity_kwh), 4)                     AS battery_capacity_kwh,
    ROUND(AVG(battery_replacement_cost_eur), 4)             AS battery_replacement_cost_eur,
    ROUND(AVG(battery_warranty_years), 4)                   AS battery_warranty_years,
    ROUND(AVG(battery_warranty_km), 4)                      AS battery_warranty_km,
    ROUND(AVG(annual_base_maintenance_eur), 4)              AS annual_base_maintenance_eur,
    ROUND(AVG(brand_maintenance_multiplier), 4)             AS brand_maintenance_multiplier,
    ROUND(AVG(residual_value_5y_pct), 4)                    AS residual_value_5y_pct,
    ROUND(AVG(co2_malus_eur), 4)                            AS co2_malus_eur
FROM staging_vehicles
GROUP BY GROUPING SETS ((brand, segment, powertrain), (segment, powertrain), (powertrain));
