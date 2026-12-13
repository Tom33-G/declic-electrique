"""Load and validate the raw sources. Any anomaly raises a pydantic.ValidationError."""

from __future__ import annotations

import csv
import json
from pathlib import Path

import yaml

from src.config import CATALOG_CSV, RULES_YAML, TARIFFS_JSON
from src.schemas import EnergyTariffs, MaintenanceRules, SimulationParams, VehicleRecord

CATALOG_COLUMNS = [
    "vehicle_id",
    "brand",
    "model",
    "trim",
    "label",
    "segment",
    "powertrain",
    "purchase_price_eur",
    "eco_bonus_eur",
    "co2_malus_eur",
    "wltp_consumption",
    "real_world_factor",
    "battery_capacity_kwh",
    "battery_replacement_cost_eur",
    "battery_warranty_years",
    "battery_warranty_km",
    "annual_base_maintenance_eur",
    "brand_maintenance_multiplier",
    "residual_value_5y_pct",
    "source",
    "dataset",
    "model_year",
]


def load_tariffs(path: Path = TARIFFS_JSON) -> EnergyTariffs:
    return EnergyTariffs.model_validate(json.loads(path.read_text(encoding="utf-8")))


def load_rules(path: Path = RULES_YAML) -> MaintenanceRules:
    return MaintenanceRules.model_validate(yaml.safe_load(path.read_text(encoding="utf-8")))


def load_params(tariffs_path: Path = TARIFFS_JSON, rules_path: Path = RULES_YAML) -> SimulationParams:
    return SimulationParams(tariffs=load_tariffs(tariffs_path), rules=load_rules(rules_path))


def load_catalog(path: Path = CATALOG_CSV, rules: MaintenanceRules | None = None) -> list[VehicleRecord]:
    """Validate every row, then cross-check the catalog as a whole."""
    with path.open(encoding="utf-8", newline="") as handle:
        rows = list(csv.DictReader(handle))
    records = [VehicleRecord.model_validate(row) for row in rows]

    ids = [r.vehicle_id for r in records]
    duplicates = {i for i in ids if ids.count(i) > 1}
    if duplicates:
        raise ValueError(f"duplicate vehicle_id: {sorted(duplicates)}")
    if rules is not None:
        for record in records:
            brand_rule = rules.brands.get(record.brand)
            if brand_rule is None:
                raise ValueError(f"{record.vehicle_id}: brand '{record.brand}' missing from maintenance rules")
            if abs(brand_rule.maintenance_multiplier - record.brand_maintenance_multiplier) > 1e-9:
                raise ValueError(f"{record.vehicle_id}: brand multiplier differs from maintenance rules")
    return records
