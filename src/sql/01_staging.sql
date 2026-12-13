-- 01 · STAGING — typed, normalised copies of the Pydantic-validated raw sources.
-- Inputs registered by build_warehouse.py: raw_vehicles, raw_brand_rules, raw_energy_params,
-- raw_charging_profiles, raw_trip_factors, raw_scenario_grid.

CREATE OR REPLACE TABLE staging_vehicles AS
SELECT
    TRIM(vehicle_id)                               AS vehicle_id,
    TRIM(brand)                                    AS brand,
    TRIM(model)                                    AS model,
    TRIM(trim)                                     AS trim,
    TRIM(label)                                    AS label,
    TRIM(segment)                                  AS segment,
    UPPER(TRIM(powertrain))                        AS powertrain,
    CAST(purchase_price_eur AS DOUBLE)             AS purchase_price_eur,
    CAST(eco_bonus_eur AS DOUBLE)                  AS eco_bonus_eur,
    CAST(co2_malus_eur AS DOUBLE)                  AS co2_malus_eur,
    CAST(wltp_consumption AS DOUBLE)               AS wltp_consumption,
    CAST(real_world_factor AS DOUBLE)              AS real_world_factor,
    CAST(battery_capacity_kwh AS DOUBLE)           AS battery_capacity_kwh,
    CAST(battery_replacement_cost_eur AS DOUBLE)   AS battery_replacement_cost_eur,
    CAST(battery_warranty_years AS INTEGER)        AS battery_warranty_years,
    CAST(battery_warranty_km AS INTEGER)           AS battery_warranty_km,
    CAST(annual_base_maintenance_eur AS DOUBLE)    AS annual_base_maintenance_eur,
    CAST(brand_maintenance_multiplier AS DOUBLE)   AS brand_maintenance_multiplier,
    CAST(residual_value_5y_pct AS DOUBLE)          AS residual_value_5y_pct,
    source,
    TRIM(dataset)                                  AS dataset,
    CAST(model_year AS INTEGER)                    AS model_year
FROM raw_vehicles;

CREATE OR REPLACE TABLE staging_brand_rules AS
SELECT
    TRIM(brand)                              AS brand,
    code                                     AS brand_code,
    CAST(maintenance_multiplier AS DOUBLE)   AS maintenance_multiplier,
    CAST(residual_adjustment AS DOUBLE)      AS residual_adjustment
FROM raw_brand_rules;

CREATE OR REPLACE TABLE staging_energy_params AS
SELECT * FROM raw_energy_params;

CREATE OR REPLACE TABLE staging_charging_profiles AS
SELECT profile_key, label, CAST(home AS DOUBLE) AS home,
       CAST(public_ac AS DOUBLE) AS public_ac, CAST(fast_dc AS DOUBLE) AS fast_dc
FROM raw_charging_profiles;

CREATE OR REPLACE TABLE staging_trip_factors AS
SELECT family, trip_profile, CAST(factor AS DOUBLE) AS factor
FROM raw_trip_factors;

CREATE OR REPLACE TABLE staging_scenario_grid AS
SELECT CAST(annual_km AS INTEGER) AS annual_km, charging_profile
FROM raw_scenario_grid;
