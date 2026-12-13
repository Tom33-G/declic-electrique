"""Fallback cascade ('zéro blocage'): catalog model -> brand + powertrain + segment
-> segment + powertrain -> powertrain market average.

Mirrored by TCO.resolveVehicle() in web/js/tco_calculator.js.
"""

from __future__ import annotations

import math
from collections.abc import Sequence

from src.schemas import (
    CustomVehicleInput,
    FallbackLevel,
    Powertrain,
    ResolvedVehicle,
    Segment,
    SimulationParams,
    VehicleRecord,
    VehicleSpec,
)

BENCHMARK_FIELDS = [
    "wltp_consumption",
    "real_world_factor",
    "battery_capacity_kwh",
    "battery_replacement_cost_eur",
    "battery_warranty_years",
    "battery_warranty_km",
    "annual_base_maintenance_eur",
    "brand_maintenance_multiplier",
    "residual_value_5y_pct",
    "co2_malus_eur",
]
POWERTRAIN_LABELS = {Powertrain.EV: "Électrique", Powertrain.ESSENCE: "Essence", Powertrain.DIESEL: "Diesel"}
SEGMENT_PLURALS = {
    Segment.CITADINE: "citadines",
    Segment.COMPACTE: "compactes",
    Segment.BERLINE: "berlines",
    Segment.SUV_FAMILIAL: "SUV familiaux",
}
POWERTRAIN_PLURALS = {Powertrain.EV: "électriques", Powertrain.ESSENCE: "essence", Powertrain.DIESEL: "diesel"}
SEGMENT_LABELS = {
    Segment.CITADINE: "Citadine",
    Segment.COMPACTE: "Compacte",
    Segment.BERLINE: "Berline",
    Segment.SUV_FAMILIAL: "SUV familial",
}


def compute_benchmarks(catalog: Sequence[VehicleRecord]) -> list[dict]:
    """Reference implementation of dim_fallback_benchmarks (src/sql/02_dim_models.sql)."""
    groups: dict[tuple, list[VehicleRecord]] = {}
    for record in catalog:
        keys = [
            ("BRAND_SEGMENT", record.brand, record.segment.value, record.powertrain.value),
            ("SEGMENT", None, record.segment.value, record.powertrain.value),
            ("MARKET", None, None, record.powertrain.value),
        ]
        for key in keys:
            groups.setdefault(key, []).append(record)
    benchmarks = []
    for (level, brand, segment, powertrain), members in groups.items():
        row = {"level": level, "brand": brand, "segment": segment, "powertrain": powertrain, "n_models": len(members)}
        for field in BENCHMARK_FIELDS:
            row[field] = round(_mean([getattr(m, field) for m in members]), 4)
        benchmarks.append(row)
    return benchmarks


def _mean(values: list[float]) -> float:
    total = 0.0
    for value in values:
        total += value
    return total / len(values)


def _find(
    benchmarks: Sequence[dict], level: str, brand: str | None, segment: str | None, powertrain: str
) -> dict | None:
    for row in benchmarks:
        if (
            row["level"] == level
            and row["brand"] == brand
            and row["segment"] == segment
            and row["powertrain"] == powertrain
        ):
            return row
    return None


def resolve_vehicle(
    request: CustomVehicleInput,
    catalog: Sequence[VehicleRecord],
    benchmarks: Sequence[dict],
    params: SimulationParams,
) -> ResolvedVehicle:
    # Level 1 — exact catalog model (the user may still override the price).
    if request.catalog_vehicle_id:
        record = next((r for r in catalog if r.vehicle_id == request.catalog_vehicle_id), None)
        if record is not None:
            spec = VehicleSpec.model_validate(
                record.model_dump(exclude={"model", "trim", "source", "dataset", "model_year"})
                | {"purchase_price_eur": request.purchase_price_eur}
            )
            return ResolvedVehicle(
                spec=spec, fallback_level=FallbackLevel.CATALOG, source_label="Catalogue constructeur"
            )

    powertrain, segment = request.powertrain.value, request.segment.value
    brand_rule = params.rules.brands.get(request.brand) if request.brand else None
    pt_label = POWERTRAIN_LABELS[request.powertrain]
    seg_label = SEGMENT_LABELS[request.segment]
    group = f"{SEGMENT_PLURALS[request.segment]} {POWERTRAIN_PLURALS[request.powertrain]}"

    candidates = []
    if brand_rule is not None:
        candidates.append(
            (
                FallbackLevel.BRAND_SEGMENT,
                _find(benchmarks, "BRAND_SEGMENT", request.brand, segment, powertrain),
                f"moyenne des {group} {request.brand} du catalogue",
            )
        )
    candidates.append(
        (
            FallbackLevel.SEGMENT,
            _find(benchmarks, "SEGMENT", None, segment, powertrain),
            f"moyenne des {group} du catalogue",
        )
    )
    candidates.append(
        (
            FallbackLevel.MARKET,
            _find(benchmarks, "MARKET", None, None, powertrain),
            f"moyenne des voitures {POWERTRAIN_PLURALS[request.powertrain]} du catalogue",
        )
    )
    level, bench, description = next((c for c in candidates if c[1] is not None), (None, None, None))
    if bench is None:
        raise LookupError(f"no benchmark available for powertrain {powertrain}")

    is_ev = request.powertrain == Powertrain.EV
    incentives = params.tariffs.purchase_incentives
    bonus = (
        incentives.default_ev_bonus_eur
        if is_ev and request.purchase_price_eur <= incentives.ev_bonus_price_cap_eur
        else 0.0
    )
    multiplier = brand_rule.maintenance_multiplier if brand_rule is not None else bench["brand_maintenance_multiplier"]
    brand_label = request.brand if request.brand else "Autre"
    spec = VehicleSpec(
        vehicle_id="CUSTOM-EV" if is_ev else "CUSTOM-ICE",
        label=request.name or f"{brand_label} {seg_label} {pt_label} (personnalisé)",
        brand=brand_label,
        segment=request.segment,
        powertrain=request.powertrain,
        purchase_price_eur=request.purchase_price_eur,
        eco_bonus_eur=bonus,
        co2_malus_eur=0.0 if is_ev else bench["co2_malus_eur"],
        wltp_consumption=bench["wltp_consumption"],
        real_world_factor=bench["real_world_factor"],
        battery_capacity_kwh=bench["battery_capacity_kwh"],
        battery_replacement_cost_eur=bench["battery_replacement_cost_eur"],
        battery_warranty_years=math.floor(bench["battery_warranty_years"] + 0.5),
        battery_warranty_km=math.floor(bench["battery_warranty_km"] + 0.5),
        annual_base_maintenance_eur=bench["annual_base_maintenance_eur"],
        brand_maintenance_multiplier=multiplier,
        residual_value_5y_pct=bench["residual_value_5y_pct"],
    )
    return ResolvedVehicle(spec=spec, fallback_level=level, source_label=f"Estimation : {description}")
