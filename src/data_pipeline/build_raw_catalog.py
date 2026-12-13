"""Constitute data/raw/vehicles_catalog.csv from a curated market sample + derivation rules.

Curated facts (price, WLTP consumption, battery, warranty) are market estimates for
France 2024-2026. Everything else (battery replacement cost, maintenance, brand
multiplier, residual value, real-world factor, purchase bonus, CO2 malus) is derived
from the rules in data/raw/ so the catalog stays coherent and reproducible.

Run: python -m src.data_pipeline.build_raw_catalog
"""

from __future__ import annotations

import csv
from typing import NamedTuple

from src.config import CATALOG_CSV
from src.data_pipeline.loaders import CATALOG_COLUMNS, load_catalog, load_rules, load_tariffs
from src.schemas import EnergyTariffs, MaintenanceRules, VehicleRecord

SOURCE = "Estimation marché France 2024-2026 (prix catalogue moyens, WLTP constructeur) - à vérifier"


class Curated(NamedTuple):
    code: str
    brand: str
    model: str
    trim: str
    segment: str
    powertrain: str
    price: float
    wltp: float  # kWh/100km (EV) or L/100km (ICE)
    capacity: float = 0.0  # net kWh
    warranty_years: int = 0
    warranty_km: int = 0
    bonus_eligible: bool = False  # EV built in Europe with a good eco-score (estimate)
    full_hybrid: bool = False


REFERENCE_YEAR = 2025  # prices and specs of the reference list: French market 2024-2026
EV, ESS, DSL = "EV", "ESSENCE", "DIESEL"
CIT, COM, BER, SUV = "Citadine", "Compacte", "Berline", "SUV_Familial"

CURATED: list[Curated] = [
    # ---------------------------------------------------------------- EV · Citadine
    Curated("R5-40", "Renault", "R5 E-Tech", "40 kWh 120 ch Evolution", CIT, EV, 27990, 14.2, 40, 8, 160000, True),
    Curated("R5-52", "Renault", "R5 E-Tech", "52 kWh 150 ch Techno", CIT, EV, 32990, 14.9, 52, 8, 160000, True),
    Curated("E208-51", "Peugeot", "e-208", "51 kWh 156 ch Allure", CIT, EV, 33500, 15.1, 48.1, 8, 160000, True),
    Curated("EC3-44", "Citroën", "ë-C3", "44 kWh 113 ch Max", CIT, EV, 23300, 17.0, 44, 8, 160000, True),
    Curated("SPRING-27", "Dacia", "Spring", "26,8 kWh 65 ch Expression", CIT, EV, 16900, 13.9, 26.8, 8, 120000),
    Curated("INSTER-42", "Hyundai", "Inster", "42 kWh 97 ch Intuitive", CIT, EV, 25000, 14.3, 42, 8, 160000),
    # ---------------------------------------------------------------- EV · Compacte
    Curated("MEGANE-60", "Renault", "Megane E-Tech", "60 kWh 220 ch Techno", COM, EV, 39990, 15.5, 60, 8, 160000, True),
    Curated("R4-52", "Renault", "R4 E-Tech", "52 kWh 150 ch Techno", COM, EV, 33490, 15.3, 52, 8, 160000, True),
    Curated("E308-54", "Peugeot", "e-308", "54 kWh 156 ch Allure", COM, EV, 40500, 15.6, 51, 8, 160000, True),
    Curated("ID3-58", "Volkswagen", "ID.3", "Pro 58 kWh 204 ch", COM, EV, 39990, 15.6, 58, 8, 160000, True),
    Curated(
        "KONA-65", "Hyundai", "Kona Electric", "65 kWh 218 ch Executive", COM, EV, 42500, 14.7, 64.8, 8, 160000, True
    ),
    Curated("EV3-58", "Kia", "EV3", "58 kWh 204 ch Active", COM, EV, 35990, 14.9, 58.3, 7, 150000),
    Curated("MG4-64", "MG", "MG4", "64 kWh 204 ch Luxury", COM, EV, 32990, 16.0, 61.7, 8, 160000),
    Curated("EQA-70", "Mercedes", "EQA", "250+ 70,5 kWh", COM, EV, 52000, 15.7, 70.5, 8, 160000),
    Curated("EC4-50", "Citroën", "ë-C4", "50 kWh 136 ch Plus", COM, EV, 34990, 15.8, 46.3, 8, 160000, True),
    # ---------------------------------------------------------------- EV · Berline
    Curated("M3-RWD", "Tesla", "Model 3", "Propulsion 57,5 kWh", BER, EV, 39990, 13.2, 57.5, 8, 160000),
    Curated("M3-LR", "Tesla", "Model 3", "Grande Autonomie 75 kWh", BER, EV, 46990, 13.8, 75, 8, 192000),
    Curated("I4-35", "BMW", "i4", "eDrive35 67 kWh", BER, EV, 59950, 16.5, 67, 8, 160000),
    Curated("CLA-85", "Mercedes", "CLA", "250+ EQ 85 kWh", BER, EV, 55900, 13.0, 85, 8, 160000),
    Curated("IONIQ6-77", "Hyundai", "Ioniq 6", "77,4 kWh 229 ch Executive", BER, EV, 50000, 14.3, 77.4, 8, 160000),
    Curated("ID7-77", "Volkswagen", "ID.7", "Pro 77 kWh 286 ch", BER, EV, 56000, 14.7, 77, 8, 160000),
    Curated("E408-58", "Peugeot", "e-408", "58 kWh 210 ch Allure", BER, EV, 45990, 16.0, 58.2, 8, 160000, True),
    # ---------------------------------------------------------------- EV · SUV familial
    Curated("MY-RWD", "Tesla", "Model Y", "Propulsion 60 kWh", SUV, EV, 44990, 14.9, 60, 8, 160000),
    Curated("SCENIC-87", "Renault", "Scenic E-Tech", "87 kWh 220 ch Techno", SUV, EV, 47990, 16.5, 87, 8, 160000, True),
    Curated("E3008-73", "Peugeot", "e-3008", "73 kWh 210 ch Allure", SUV, EV, 44990, 17.0, 73, 8, 160000, True),
    Curated("IONIQ5-84", "Hyundai", "Ioniq 5", "84 kWh 229 ch Executive", SUV, EV, 49900, 17.0, 84, 8, 160000),
    Curated("NIRO-65", "Kia", "Niro EV", "64,8 kWh 204 ch Active", SUV, EV, 41990, 16.2, 64.8, 7, 150000),
    Curated("ID4-77", "Volkswagen", "ID.4", "Pro 77 kWh 286 ch", SUV, EV, 46990, 16.6, 77, 8, 160000, True),
    Curated("BZ4X-64", "Toyota", "bZ4X", "64 kWh 224 ch Design", SUV, EV, 44990, 15.9, 64, 10, 1000000),
    Curated("IX1-65", "BMW", "iX1", "eDrive20 64,8 kWh", SUV, EV, 49900, 15.9, 64.8, 8, 160000),
    Curated("EQB-70", "Mercedes", "EQB", "250+ 70,5 kWh", SUV, EV, 56500, 17.2, 70.5, 8, 160000),
    # ---------------------------------------------------------------- ICE · Citadine
    Curated("CLIO-TCE90", "Renault", "Clio", "TCe 90 Evolution", CIT, ESS, 20500, 5.3),
    Curated("208-PT100", "Peugeot", "208", "PureTech 100 Allure", CIT, ESS, 23500, 5.4),
    Curated("C3-PT100", "Citroën", "C3", "PureTech 100 Max", CIT, ESS, 19990, 5.7),
    Curated("SANDERO-TCE90", "Dacia", "Sandero", "TCe 90 Expression", CIT, ESS, 16490, 5.4),
    Curated("POLO-TSI95", "Volkswagen", "Polo", "1.0 TSI 95 Life", CIT, ESS, 22990, 5.3),
    Curated("YARIS-HEV116", "Toyota", "Yaris", "Hybrid 116 Design", CIT, ESS, 24500, 3.9, full_hybrid=True),
    Curated("I20-T100", "Hyundai", "i20", "1.0 T-GDi 100 Intuitive", CIT, ESS, 21500, 5.3),
    Curated("PICANTO-63", "Kia", "Picanto", "1.0 DPi 63 Active", CIT, ESS, 15490, 5.0),
    Curated("MG3-HEV", "MG", "MG3", "Hybrid+ 194 ch Luxury", CIT, ESS, 21990, 4.4, full_hybrid=True),
    # ---------------------------------------------------------------- ICE · Compacte
    Curated("308-PT130", "Peugeot", "308", "PureTech 130 Allure", COM, ESS, 32000, 5.8),
    Curated("308-HDI130", "Peugeot", "308", "BlueHDi 130 EAT8 Allure", COM, DSL, 34500, 4.6),
    Curated("GOLF-TSI116", "Volkswagen", "Golf", "1.5 TSI 116 Life", COM, ESS, 31500, 5.6),
    Curated("GOLF-TDI116", "Volkswagen", "Golf", "2.0 TDI 116 Life", COM, DSL, 34500, 4.5),
    Curated("COROLLA-HEV140", "Toyota", "Corolla", "Hybrid 140 Design", COM, ESS, 32500, 4.4, full_hybrid=True),
    Curated("CEED-T140", "Kia", "Ceed", "1.5 T-GDi 140 Active", COM, ESS, 28500, 6.0),
    Curated("A180", "Mercedes", "Classe A", "A 180 Progressive", COM, ESS, 37500, 5.9),
    Curated("SERIE1-120", "BMW", "Série 1", "120 Business Design", COM, ESS, 39500, 5.6),
    Curated("C4-PT130", "Citroën", "C4", "PureTech 130 Max", COM, ESS, 28990, 5.9),
    # ---------------------------------------------------------------- ICE · Berline
    Curated("508-HDI130", "Peugeot", "508", "BlueHDi 130 EAT8 Allure", BER, DSL, 41500, 4.9),
    Curated("320I", "BMW", "Série 3", "320i Luxury", BER, ESS, 49500, 6.5),
    Curated("320D", "BMW", "Série 3", "320d Luxury", BER, DSL, 51500, 5.0),
    Curated("C200", "Mercedes", "Classe C", "C 200 Avantgarde", BER, ESS, 52500, 6.6),
    Curated("C220D", "Mercedes", "Classe C", "C 220 d Avantgarde", BER, DSL, 54500, 5.0),
    Curated("CAMRY-HEV230", "Toyota", "Camry", "Hybrid 230 Design", BER, ESS, 46500, 4.8, full_hybrid=True),
    Curated("PASSAT-TSI150", "Volkswagen", "Passat", "1.5 eTSI 150 DSG Life", BER, ESS, 45500, 5.9),
    # ---------------------------------------------------------------- ICE · SUV familial
    Curated("3008-HYB136", "Peugeot", "3008", "Hybrid 136 e-DCS6 Allure", SUV, ESS, 38990, 5.6),
    Curated("AUSTRAL-160", "Renault", "Austral", "mild hybrid 160 Techno", SUV, ESS, 37500, 6.2),
    Curated("DUSTER-TCE130", "Dacia", "Duster", "TCe 130 Journey", SUV, ESS, 23990, 5.6),
    Curated("TIGUAN-TSI150", "Volkswagen", "Tiguan", "1.5 eTSI 150 DSG Life", SUV, ESS, 42500, 6.4),
    Curated("TIGUAN-TDI150", "Volkswagen", "Tiguan", "2.0 TDI 150 DSG Life", SUV, DSL, 46500, 5.5),
    Curated("RAV4-HEV218", "Toyota", "RAV4", "Hybrid 218 Dynamic", SUV, ESS, 43500, 5.7, full_hybrid=True),
    Curated(
        "TUCSON-HEV215", "Hyundai", "Tucson", "1.6 T-GDi HEV 215 Executive", SUV, ESS, 41990, 5.9, full_hybrid=True
    ),
    Curated("X1-18I", "BMW", "X1", "sDrive18i xLine", SUV, ESS, 45500, 6.4),
]


def co2_malus(powertrain: str, wltp_l_per_100: float, tariffs: EnergyTariffs) -> float:
    """Estimated CO2 (g/km) -> malus by linear interpolation on the simplified grid."""
    co2 = wltp_l_per_100 * tariffs.co2_malus.co2_g_per_liter[powertrain]
    points = tariffs.co2_malus.grid_points
    if co2 < points[0][0]:
        return 0.0
    for (x0, y0), (x1, y1) in zip(points, points[1:], strict=False):
        if co2 <= x1:
            return round(y0 + (y1 - y0) * (co2 - x0) / (x1 - x0), -1)
    return points[-1][1]


def derive_record(item: Curated, rules: MaintenanceRules, tariffs: EnergyTariffs) -> VehicleRecord:
    brand = rules.brands[item.brand]
    is_ev = item.powertrain == EV
    battery = rules.battery
    rwf_rules = rules.real_world_factor

    real_world = (
        rwf_rules.base[item.powertrain]
        + rwf_rules.segment_adjustment[item.segment]
        + (rwf_rules.full_hybrid_adjustment if item.full_hybrid else 0.0)
    )
    residual = rules.depreciation.base_residual_5y[item.powertrain] + brand.residual_adjustment
    incentives = tariffs.purchase_incentives
    bonus = (
        incentives.default_ev_bonus_eur
        if is_ev and item.bonus_eligible and item.price <= incentives.ev_bonus_price_cap_eur
        else 0.0
    )
    prefix = "EV" if is_ev else "ICE"
    return VehicleRecord(
        vehicle_id=f"{prefix}-{brand.code}-{item.code}",
        brand=item.brand,
        model=item.model,
        trim=item.trim,
        label=f"{item.brand} {item.model} {item.trim}",
        segment=item.segment,
        powertrain=item.powertrain,
        purchase_price_eur=item.price,
        eco_bonus_eur=bonus,
        co2_malus_eur=0.0 if is_ev else co2_malus(item.powertrain, item.wltp, tariffs),
        wltp_consumption=item.wltp,
        real_world_factor=round(real_world, 2),
        battery_capacity_kwh=item.capacity,
        battery_replacement_cost_eur=(
            round(battery.replacement_cost_per_kwh_eur * item.capacity + battery.replacement_fixed_cost_eur, -1)
            if is_ev
            else 0.0
        ),
        battery_warranty_years=item.warranty_years,
        battery_warranty_km=item.warranty_km,
        annual_base_maintenance_eur=rules.base_maintenance_eur[item.powertrain][item.segment],
        brand_maintenance_multiplier=brand.maintenance_multiplier,
        residual_value_5y_pct=round(residual, 3),
        source=SOURCE,
        model_year=REFERENCE_YEAR,
    )


def build_catalog() -> list[VehicleRecord]:
    rules, tariffs = load_rules(), load_tariffs()
    return [derive_record(item, rules, tariffs) for item in CURATED]


def write_catalog(records: list[VehicleRecord]) -> None:
    CATALOG_CSV.parent.mkdir(parents=True, exist_ok=True)
    with CATALOG_CSV.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=CATALOG_COLUMNS)
        writer.writeheader()
        for record in records:
            row = record.model_dump(mode="json")
            writer.writerow({col: row[col] for col in CATALOG_COLUMNS})


def main() -> None:
    from src.data_pipeline.import_open_data import build_extended, calibration_report

    reference = build_catalog()
    imported, calibration = build_extended(load_rules(), load_tariffs(), reference)
    records = reference + imported
    write_catalog(records)
    load_catalog(rules=load_rules())  # round-trip validation of the written file
    n_ev = sum(r.is_ev for r in records)
    print(f"vehicles_catalog.csv: {len(records)} véhicules ({n_ev} EV, {len(records) - n_ev} thermiques)")
    for dataset in ("declic", "ademe", "open_ev_data"):
        print(f"  {dataset:<13} {sum(r.dataset == dataset for r in records)}")
    print(calibration_report(calibration))


if __name__ == "__main__":
    main()
