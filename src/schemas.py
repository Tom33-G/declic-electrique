"""Pydantic v2 schemas: strict validation of raw data, engine inputs and engine outputs."""

from __future__ import annotations

import re
from enum import Enum, StrEnum
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator


class Powertrain(StrEnum):
    EV = "EV"
    ESSENCE = "ESSENCE"
    DIESEL = "DIESEL"


class Segment(StrEnum):
    CITADINE = "Citadine"
    COMPACTE = "Compacte"
    BERLINE = "Berline"
    SUV_FAMILIAL = "SUV_Familial"


class TripProfile(StrEnum):
    URBAIN = "URBAIN"
    MIXTE = "MIXTE"
    AUTOROUTE = "AUTOROUTE"


class CostMode(StrEnum):
    CASH_FLOW = "CASH_FLOW"
    SMOOTHED = "SMOOTHED"


class CostBasis(StrEnum):
    CASH = "CASH"
    NET_OF_RESALE = "NET_OF_RESALE"


class BatteryRule(StrEnum):
    """When the traction battery is replaced: worn below the SOH threshold, every N years, or whichever comes first."""

    WEAR = "WEAR"
    AGE = "AGE"
    WEAR_OR_AGE = "WEAR_OR_AGE"


class HomeTariff(StrEnum):
    OFF_PEAK = "OFF_PEAK"
    BASE = "BASE"


class FallbackLevel(int, Enum):
    CATALOG = 1
    BRAND_SEGMENT = 2
    SEGMENT = 3
    MARKET = 4


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True)


# --------------------------------------------------------------------------- vehicles

# Physical / commercial bounds shared by the catalog, custom vehicles and the web UI clamps.
BOUNDS = {
    "purchase_price_eur": (5_000, 250_000),
    "eco_bonus_eur": (0, 10_000),
    "co2_malus_eur": (0, 70_000),
    "wltp_consumption_ev": (10.0, 30.0),  # kWh/100 km
    "wltp_consumption_ice": (3.0, 12.0),  # L/100 km
    "real_world_factor": (0.90, 1.30),
    "battery_capacity_kwh": (15.0, 120.0),
    "annual_base_maintenance_eur": (100, 3_000),
    "brand_maintenance_multiplier": (0.70, 1.60),
    # no upper bound: some cars resell above their purchase price (inflation, rare models)
    "residual_value_5y_pct": (0.0, None),
}


class VehicleSpec(StrictModel):
    """Everything the TCO engine needs to know about one vehicle."""

    vehicle_id: str = Field(min_length=3, max_length=40)
    label: str = Field(min_length=1, max_length=120)
    brand: str = Field(min_length=1, max_length=40)
    segment: Segment
    powertrain: Powertrain
    purchase_price_eur: float = Field(ge=BOUNDS["purchase_price_eur"][0], le=BOUNDS["purchase_price_eur"][1])
    eco_bonus_eur: float = Field(default=0, ge=0, le=BOUNDS["eco_bonus_eur"][1])
    co2_malus_eur: float = Field(default=0, ge=0, le=BOUNDS["co2_malus_eur"][1])
    wltp_consumption: float = Field(gt=0)
    real_world_factor: float = Field(ge=BOUNDS["real_world_factor"][0], le=BOUNDS["real_world_factor"][1])
    battery_capacity_kwh: float = Field(ge=0, le=BOUNDS["battery_capacity_kwh"][1])
    battery_replacement_cost_eur: float = Field(ge=0, le=60_000)
    battery_warranty_years: int = Field(ge=0, le=15)
    battery_warranty_km: int = Field(ge=0, le=1_000_000)
    annual_base_maintenance_eur: float = Field(
        ge=BOUNDS["annual_base_maintenance_eur"][0], le=BOUNDS["annual_base_maintenance_eur"][1]
    )
    brand_maintenance_multiplier: float = Field(
        ge=BOUNDS["brand_maintenance_multiplier"][0], le=BOUNDS["brand_maintenance_multiplier"][1]
    )
    residual_value_5y_pct: float = Field(ge=BOUNDS["residual_value_5y_pct"][0], le=BOUNDS["residual_value_5y_pct"][1])

    @property
    def is_ev(self) -> bool:
        return self.powertrain == Powertrain.EV

    @model_validator(mode="after")
    def _powertrain_consistency(self) -> VehicleSpec:
        if self.is_ev:
            lo, hi = BOUNDS["wltp_consumption_ev"]
            if not lo <= self.wltp_consumption <= hi:
                raise ValueError(f"EV consumption {self.wltp_consumption} kWh/100km outside [{lo}, {hi}]")
            lo, hi = BOUNDS["battery_capacity_kwh"]
            if not lo <= self.battery_capacity_kwh <= hi:
                raise ValueError(f"EV battery capacity {self.battery_capacity_kwh} kWh outside [{lo}, {hi}]")
            if self.battery_replacement_cost_eur <= 0:
                raise ValueError("EV battery replacement cost must be positive")
        else:
            lo, hi = BOUNDS["wltp_consumption_ice"]
            if not lo <= self.wltp_consumption <= hi:
                raise ValueError(f"ICE consumption {self.wltp_consumption} L/100km outside [{lo}, {hi}]")
            if self.battery_capacity_kwh or self.battery_replacement_cost_eur:
                raise ValueError("ICE vehicles carry no traction battery (capacity and cost must be 0)")
            if self.eco_bonus_eur:
                raise ValueError("ICE vehicles are not eligible to the EV purchase bonus")
        if self.eco_bonus_eur > self.purchase_price_eur:
            raise ValueError("bonus cannot exceed the purchase price")
        return self


VEHICLE_ID_PATTERN = re.compile(r"^(EV|ICE)-[A-Z]{3}-[A-Z0-9]+(-[A-Z0-9]+)*$")


class VehicleRecord(VehicleSpec):
    """One row of data/raw/vehicles_catalog.csv (stricter than a custom vehicle)."""

    model: str = Field(min_length=1)
    trim: str = Field(min_length=1)
    source: str = Field(min_length=3)
    # declic = the 64 hand-checked reference vehicles; ademe / open_ev_data = imported open data (prices estimated)
    dataset: Literal["declic", "ademe", "open_ev_data"] = "declic"
    # model year the figures refer to (declic: 2025 market prices; ademe: ~2022 edition; open_ev_data: per version)
    model_year: int = Field(ge=2010, le=2030)

    @field_validator("vehicle_id")
    @classmethod
    def _id_format(cls, value: str) -> str:
        if not VEHICLE_ID_PATTERN.match(value):
            raise ValueError(f"vehicle_id '{value}' does not match EV-XXX-MODEL / ICE-XXX-MODEL")
        return value

    @model_validator(mode="after")
    def _id_matches_powertrain(self) -> VehicleRecord:
        expected = "EV-" if self.is_ev else "ICE-"
        if not self.vehicle_id.startswith(expected):
            raise ValueError(f"{self.vehicle_id}: prefix must be '{expected}' for {self.powertrain.value}")
        if self.is_ev:
            per_kwh = self.battery_replacement_cost_eur / self.battery_capacity_kwh
            if not 100 <= per_kwh <= 300:
                raise ValueError(f"{self.vehicle_id}: battery cost {per_kwh:.0f} €/kWh is implausible")
            if self.battery_warranty_years < 5 or self.battery_warranty_km < 100_000:
                raise ValueError(f"{self.vehicle_id}: EV battery warranty below the legal market practice")
        elif self.battery_warranty_years or self.battery_warranty_km:
            raise ValueError(f"{self.vehicle_id}: ICE vehicles have no battery warranty")
        return self


# --------------------------------------------------------------------------- parameters


class ElectricityPrices(StrictModel):
    home_off_peak: float = Field(gt=0, lt=2)
    home_base: float = Field(gt=0, lt=2)
    public_ac: float = Field(gt=0, lt=2)
    fast_dc: float = Field(gt=0, lt=2)


class FuelPrices(StrictModel):
    ESSENCE: float = Field(gt=0, lt=5)
    DIESEL: float = Field(gt=0, lt=5)


class Inflation(StrictModel):
    energy: float = Field(ge=-0.05, le=0.20)
    maintenance: float = Field(ge=-0.05, le=0.20)


class TripFactors(StrictModel):
    EV: dict[TripProfile, float]
    ICE: dict[TripProfile, float]

    @model_validator(mode="after")
    def _complete(self) -> TripFactors:
        for family in (self.EV, self.ICE):
            if set(family) != set(TripProfile):
                raise ValueError("every trip profile needs a factor")
            if not all(0.5 <= f <= 2.0 for f in family.values()):
                raise ValueError("trip factors must stay within [0.5, 2.0]")
        return self


class ChargingProfile(StrictModel):
    label: str
    home: float = Field(ge=0, le=1)
    public_ac: float = Field(ge=0, le=1)
    fast_dc: float = Field(ge=0, le=1)

    @model_validator(mode="after")
    def _sums_to_one(self) -> ChargingProfile:
        if abs(self.home + self.public_ac + self.fast_dc - 1) > 1e-9:
            raise ValueError(f"charging profile '{self.label}' must sum to 100 %")
        return self


class PurchaseIncentives(StrictModel):
    default_ev_bonus_eur: float = Field(ge=0, le=10_000)
    ev_bonus_price_cap_eur: float = Field(gt=0)
    note: str


class Co2Malus(StrictModel):
    note: str
    co2_g_per_liter: dict[Literal["ESSENCE", "DIESEL"], float]
    grid_points: list[tuple[float, float]] = Field(min_length=2)

    @field_validator("grid_points")
    @classmethod
    def _increasing(cls, points: list[tuple[float, float]]) -> list[tuple[float, float]]:
        for (x0, y0), (x1, y1) in zip(points, points[1:], strict=False):
            if x1 <= x0 or y1 < y0:
                raise ValueError("malus grid must be increasing")
        return points


class EnergyTariffs(StrictModel):
    reference_period: str
    electricity_eur_per_kwh: ElectricityPrices
    fuel_eur_per_liter: FuelPrices
    inflation: Inflation
    charging_losses: float = Field(ge=0, le=0.3)
    trip_factors: TripFactors
    charging_profiles: dict[str, ChargingProfile]
    purchase_incentives: PurchaseIncentives
    co2_malus: Co2Malus


class BrandRule(StrictModel):
    maintenance_multiplier: float = Field(ge=0.7, le=1.6)
    residual_adjustment: float = Field(ge=-0.15, le=0.15)
    code: str = Field(pattern=r"^[A-Z]{3}$")


class MaintenanceEvent(StrictModel):
    id: str
    label: str
    powertrains: list[Powertrain] = Field(min_length=1)
    kind: Literal["periodic", "probabilistic"]
    cost_eur: float = Field(gt=0, le=10_000)
    interval_km: int | None = Field(default=None, gt=0)
    interval_years: int | None = Field(default=None, gt=0)
    onset_km: int | None = Field(default=None, ge=0)
    scale_km: int | None = Field(default=None, gt=0)

    @model_validator(mode="after")
    def _kind_fields(self) -> MaintenanceEvent:
        if self.kind == "periodic" and self.interval_km is None and self.interval_years is None:
            raise ValueError(f"{self.id}: periodic event needs interval_km or interval_years")
        if self.kind == "probabilistic" and (self.onset_km is None or self.scale_km is None):
            raise ValueError(f"{self.id}: probabilistic event needs onset_km and scale_km")
        return self


class BatteryParams(StrictModel):
    alpha_cal: float = Field(ge=0, le=10)
    calendar_exponent: float = Field(gt=0, le=1.5)
    beta_cyc: float = Field(ge=0, le=0.2)
    dc_stress_factor: float = Field(ge=0, le=3)
    default_soh_threshold: float
    soh_threshold_min: float
    soh_threshold_max: float
    replacement_cost_per_kwh_eur: float = Field(gt=0)
    replacement_fixed_cost_eur: float = Field(ge=0)

    @model_validator(mode="after")
    def _threshold_order(self) -> BatteryParams:
        if not self.soh_threshold_min <= self.default_soh_threshold <= self.soh_threshold_max:
            raise ValueError("default SOH threshold must lie between min and max")
        return self


class DepreciationParams(StrictModel):
    reference_km_per_year: float = Field(gt=0)
    km_penalty_per_10k: float = Field(ge=0, le=0.2)
    km_factor_min: float = Field(gt=0, le=1)
    km_factor_max: float = Field(ge=1, le=2)
    base_residual_5y: dict[Powertrain, float]


class RealWorldFactorRules(StrictModel):
    base: dict[Powertrain, float]
    segment_adjustment: dict[Segment, float]
    full_hybrid_adjustment: float


class MaintenanceRules(StrictModel):
    brands: dict[str, BrandRule] = Field(min_length=12)
    base_maintenance_eur: dict[Powertrain, dict[Segment, float]]
    age_slope: dict[Literal["EV", "ICE"], float]
    segment_cost_multipliers: dict[Segment, float]
    events: list[MaintenanceEvent]
    battery: BatteryParams
    depreciation: DepreciationParams
    real_world_factor: RealWorldFactorRules


class SimulationParams(StrictModel):
    """Every constant the engine uses; serialised as web/assets/data/simulation_params.json."""

    tariffs: EnergyTariffs
    rules: MaintenanceRules


# --------------------------------------------------------------------------- scenario


class Scenario(StrictModel):
    annual_km: int = Field(ge=0, le=50_000)
    horizon_years: int = Field(ge=1, le=30)
    trip_profile: TripProfile = TripProfile.MIXTE
    home_share: float = Field(default=0.8, ge=0, le=1)
    public_ac_share: float = Field(default=0.1, ge=0, le=1)
    fast_dc_share: float = Field(default=0.1, ge=0, le=1)
    home_tariff: HomeTariff = HomeTariff.OFF_PEAK
    soh_threshold: float = Field(default=70, ge=65, le=80)
    battery_rule: BatteryRule = BatteryRule.WEAR
    battery_max_age_years: int = Field(default=10, ge=3, le=20)
    cost_mode: CostMode = CostMode.CASH_FLOW
    cost_basis: CostBasis = CostBasis.CASH

    @model_validator(mode="after")
    def _charging_mix(self) -> Scenario:
        if abs(self.home_share + self.public_ac_share + self.fast_dc_share - 1) > 1e-6:
            raise ValueError("charging mix must sum to 100 %")
        return self


# --------------------------------------------------------------------------- custom vehicles


class CustomVehicleInput(StrictModel):
    """Minimal fields asked to the user when the vehicle is not (or not exactly) in the catalog."""

    powertrain: Powertrain
    segment: Segment
    purchase_price_eur: float = Field(ge=BOUNDS["purchase_price_eur"][0], le=BOUNDS["purchase_price_eur"][1])
    brand: str | None = None
    name: str | None = Field(default=None, max_length=80)
    catalog_vehicle_id: str | None = None


class ResolvedVehicle(StrictModel):
    spec: VehicleSpec
    fallback_level: FallbackLevel
    source_label: str


# --------------------------------------------------------------------------- outputs


class YearRow(StrictModel):
    year: int
    cumulative_km: float
    energy_eur: float
    maintenance_base_eur: float
    maintenance_events_eur: float
    battery_eur: float
    annual_cost_eur: float
    cumulative_tco_eur: float
    residual_value_eur: float
    net_tco_eur: float
    soh_pct: float | None
    battery_event: Literal["none", "warranty", "paid"]


class VehicleProjection(StrictModel):
    vehicle_id: str
    powertrain: Powertrain
    net_purchase_cost_eur: float
    energy_unit_price: float
    real_consumption_per_100km: float
    real_range_km: float | None
    rows: list[YearRow]
    battery_replacement_year: int | None
    battery_replacement_covered: bool | None
    battery_replacement_trigger: Literal["wear", "age"] | None


class Breakeven(StrictModel):
    reached: bool
    years: float | None
    whole_years: int | None
    months: int | None
    km: float | None
    gap_at_horizon_eur: float


class Comparison(StrictModel):
    scenario: Scenario
    ev: VehicleProjection
    ice: VehicleProjection
    breakeven: Breakeven
    savings_at_horizon_eur: float
    monthly_cost_ev_eur: float
    monthly_cost_ice_eur: float
