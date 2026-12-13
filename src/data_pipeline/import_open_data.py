"""Extend the catalog with open data: ADEME « Car Labelling » (thermal) and Open EV Data (electric).

The 64 hand-checked « Déclic » vehicles stay the reference (and the only ones projected for Tableau).
Imported rows go through the same derivation rules (maintenance, residual value, malus, battery cost)
and the same Pydantic validation; each row says where it comes from in `source` and `dataset`.

Calibration on the reference vehicles (printed by `calibration_report()`):
- thermal list prices from ADEME (~2022) are rescaled by the median ratio « Déclic price / ADEME price »
  measured on the models present in both;
- EV consumption is battery ÷ WLTP range (energy at the battery), rescaled to a WLTP « at the plug »
  value with the median ratio measured on the models present in both;
- EV prices are not in any open source: estimated by a least-squares fit price ~ battery kWh + power kW
  + premium brand, on the reference EVs. All imported prices are flagged as estimates in the UI.

Inputs: data/raw/external/*.csv (see fetch_open_data.py). Output rows are merged by build_raw_catalog.py.
"""

from __future__ import annotations

import re
import statistics
import unicodedata
from dataclasses import dataclass

import numpy as np
import pandas as pd

from src.data_pipeline.build_raw_catalog import CURATED, Curated, derive_record
from src.data_pipeline.fetch_open_data import EXTERNAL_DIR
from src.schemas import BOUNDS, EnergyTariffs, MaintenanceRules, VehicleRecord

ADEME_CSV = EXTERNAL_DIR / "ademe_car_labelling.csv"
ADEME_BONUS_CSV = EXTERNAL_DIR / "ademe_ev_bonus_list.csv"
OPEN_EV_CSV = EXTERNAL_DIR / "open_ev_data_v1.24.0.csv"

ADEME_YEAR = 2022  # edition of the ADEME Car Labelling file (no per-version year in the data)
ADEME_SOURCE = (
    "ADEME Car Labelling (Licence Ouverte, données ~2022, consultées le 13/12/2026) · prix catalogue recalé (estimé)"
)
OPEN_EV_SOURCE = (
    "Open EV Data v1.24.0 (CDLA-Permissive-2.0) + liste ADEME bonus · prix estimé (batterie, puissance, marque)"
)

# Raw brand spellings -> canonical brand of data/raw/maintenance_rules.yaml (brands absent here are skipped).
BRAND_ALIASES = {
    "BMW": "BMW", "B.M.W.": "BMW", "MERCEDES": "Mercedes", "MERCEDES-BENZ": "Mercedes", "MG": "MG", "M.G.": "MG",
    "MG MOTOR": "MG", "RENAULT": "Renault", "PEUGEOT": "Peugeot", "CITROEN": "Citroën", "DACIA": "Dacia",
    "VOLKSWAGEN": "Volkswagen", "TESLA": "Tesla", "HYUNDAI": "Hyundai", "KIA": "Kia", "TOYOTA": "Toyota",
    "AUDI": "Audi", "MINI": "Mini", "FORD": "Ford", "SKODA": "Skoda", "PORSCHE": "Porsche",
    "ALFA ROMEO": "Alfa Romeo", "FIAT": "Fiat", "NISSAN": "Nissan", "DS": "DS", "DS AUTOMOBILES": "DS",
    "OPEL": "Opel", "JEEP": "Jeep", "SUZUKI": "Suzuki", "HONDA": "Honda", "VOLVO": "Volvo", "ALPINE": "Alpine",
    "LEXUS": "Lexus", "MAZDA": "Mazda", "CUPRA": "Cupra", "SEAT": "Seat", "MITSUBISHI": "Mitsubishi",
    "LAND ROVER": "Land Rover", "SUBARU": "Subaru", "POLESTAR": "Polestar", "BYD": "BYD", "LEAPMOTOR": "Leapmotor",
    "XPENG": "Xpeng", "ZEEKR": "Zeekr", "SMART": "Smart", "LOTUS": "Lotus", "JAGUAR": "Jaguar",
    "GENESIS": "Genesis", "LYNK & CO": "Lynk & Co",
}  # fmt: skip

PREMIUM_BRANDS = {
    "Audi", "BMW", "Mercedes", "Porsche", "Volvo", "Polestar", "Lexus", "Genesis", "Jaguar", "Land Rover", "Lotus",
    "Alpine", "DS", "Zeekr",
}  # fmt: skip

# Names that the size heuristics would misplace (Open EV Data has no body size).
EV_SEDAN_MODELS = ("MODEL 3", "MODEL S", "I4", "I5", "I7", "EQE", "EQS", "A6", "TAYCAN", "POLESTAR 2", "SEAL",
                   "IONIQ 6", "ET5", "ET7", "EMEYA", "CLA", "007", "P7", "HAN")  # fmt: skip

ADEME_ENERGY = {
    "ESSENCE": ("ESSENCE", False),
    "SUPERETHANOL": ("ESSENCE", False),
    "ESS+G.P.L.": ("ESSENCE", False),
    "ESS+ELEC HNR": ("ESSENCE", True),
    "GAZOLE": ("DIESEL", False),
    "GAZ+ELEC HNR": ("DIESEL", True),
}


# --------------------------------------------------------------------------- text helpers


def ascii_upper(text: str) -> str:
    return unicodedata.normalize("NFKD", str(text)).encode("ascii", "ignore").decode().upper().strip()


def model_key(text: str) -> str:
    """'Mégane E-Tech' -> 'MEGANEETECH': used to match the same model across sources."""
    return re.sub(r"[^A-Z0-9]", "", ascii_upper(text))


def same_model(a: str, b: str) -> bool:
    a, b = model_key(a), model_key(b)
    if not a or not b:
        return False
    short, long = sorted((a, b), key=len)
    return a == b or (len(short) >= 3 and long.startswith(short))


def fix_mojibake(text: str) -> str:
    """'chÃ¢ssis' (UTF-8 read as Latin-1) -> 'châssis'."""
    if "Ã" not in text and "Â" not in text:
        return text
    try:
        return text.encode("latin-1").decode("utf-8")
    except (UnicodeEncodeError, UnicodeDecodeError):
        return text.replace("Â", "")


NOISE = re.compile(r"\s+(Norme|classe|cl[A-Z]\b|fam[A-Z]\b|avec\b|ch[âa]ssis\b|4x2\b).*$", re.IGNORECASE)
# Open EV Data names some models without the letter the French market uses.
MODEL_ALIASES = {("Renault", "5 E-Tech"): "R5 E-Tech", ("Renault", "4 E-Tech"): "R4 E-Tech"}


def soften_caps(text: str) -> str:
    """'FIESTA 1.1 (75ch) BVM5' -> 'Fiesta 1.1 (75ch) BVM5': only long all-letter words, acronyms stay."""
    return re.sub(r"\b[A-ZÉÈÀÙÂÊÎÔÛÇ]{5,}\b", lambda m: m.group(0).capitalize(), text)


def collapse_repeats(text: str) -> str:
    """'Cooper SE SE 51 kWh' -> 'Cooper SE 51 kWh'."""
    out: list[str] = []
    for word in text.split():
        if not out or out[-1].lower() != word.lower():
            out.append(word)
    return " ".join(out)


def strip_brand(text: str, brand: str) -> str:
    """'CUPRA FORMENTOR …' -> 'FORMENTOR …' (the label already starts with the brand)."""
    return re.sub(r"^" + re.escape(brand) + r"\s+", "", text, flags=re.IGNORECASE).strip()


def clean_description(text: str) -> str:
    text = re.sub(r"\s+", " ", fix_mojibake(str(text))).strip()
    text = re.sub(r"\+\s*0\s*kw", "", text, flags=re.IGNORECASE)
    text = NOISE.sub("", text).strip(" -,")
    return text[:70].rsplit(" ", 1)[0] if len(text) > 70 else text


def slug(text: str, limit: int) -> str:
    parts = re.findall(r"[A-Z0-9]+", ascii_upper(text))
    out = "-".join(parts)
    return out[:limit].rstrip("-") or "X"


def canonical_brand(raw: str) -> str | None:
    return BRAND_ALIASES.get(ascii_upper(raw).replace("Š", "S"))


# --------------------------------------------------------------------------- segments


def ademe_segment(body: str, size: str) -> str:
    body, size = str(body).upper(), str(size).upper()
    if body.startswith("TS"):  # SUV / crossover
        return "Citadine" if size == "ECONOMIQUE" else "Compacte" if size == "INFERIEURE" else "SUV_Familial"
    if "SPACE" in body:  # monospace, combispace, minispace: family cars
        return "SUV_Familial"
    if size in ("ECONOMIQUE", "INFERIEURE"):
        return "Citadine"
    if size == "MOYENNE INFERIEURE":
        return "Compacte"
    return "Berline"


def ev_segment(vehicle_type: str, model: str, battery_kwh: float) -> str:
    key = ascii_upper(model)
    suv = str(vehicle_type).lower() == "suv" or "SUV" in key.split()
    if not suv and any(key == name or key.startswith(name + " ") for name in EV_SEDAN_MODELS):
        return "Berline"
    if suv:
        return "Compacte" if battery_kwh < 70 else "SUV_Familial"
    if battery_kwh <= 52:
        return "Citadine"
    return "Compacte" if battery_kwh < 75 else "Berline"


# --------------------------------------------------------------------------- calibration


@dataclass
class Calibration:
    ice_price_ratio: float
    ice_price_matches: int
    ev_consumption_ratio: float
    ev_consumption_matches: int
    ev_price_coefficients: tuple[float, float, float, float]  # intercept, per kWh, per kW, premium
    ev_price_r2: float


def _horsepower(trim: str) -> float | None:
    match = re.search(r"(\d+)\s*ch\b", trim)
    return float(match.group(1)) if match else None


def _ademe_groups(rules: MaintenanceRules) -> pd.DataFrame:
    raw = pd.read_csv(ADEME_CSV, encoding="utf-8-sig")
    raw = raw[raw["Energie"].isin(ADEME_ENERGY) & (raw["Carrosserie"] != "MINIBUS")].copy()
    raw["brand"] = raw["Marque"].map(canonical_brand)
    raw = raw[raw["brand"].isin(rules.brands)]
    raw["powertrain"] = raw["Energie"].map(lambda e: ADEME_ENERGY[e][0])
    raw["full_hybrid"] = raw["Energie"].map(lambda e: ADEME_ENERGY[e][1])
    raw["description"] = raw["Description Commerciale"].map(clean_description)
    raw["model"] = raw["Libellé modèle"].map(lambda m: fix_mojibake(str(m)).strip().title())
    raw["consumption"] = (raw["Conso vitesse mixte Min"] + raw["Conso vitesse mixte Max"]) / 2
    raw["auto"] = raw["Type de boite"].astype(str).str.upper().str.startswith("AUTO")
    keys = ["brand", "description", "powertrain", "auto"]
    grouped = raw.groupby(keys, as_index=False).agg(
        model=("model", "first"),
        body=("Carrosserie", "first"),
        size=("Gamme", "first"),
        full_hybrid=("full_hybrid", "max"),
        consumption=("consumption", "mean"),
        price=("Prix véhicule", "median"),
        power_kw=("Puissance maximale", "median"),
    )
    # flag descriptions sold with both gearboxes so their labels stay distinct
    both = grouped.groupby(["brand", "description", "powertrain"])["auto"].transform("nunique") > 1
    grouped["gearbox_suffix"] = np.where(both, np.where(grouped["auto"], " (auto)", " (manuelle)"), "")
    return grouped


def _open_ev(rules: MaintenanceRules) -> pd.DataFrame:
    raw = pd.read_csv(OPEN_EV_CSV)
    raw = raw[raw["vehicle_type"].isin(["PassengerCar", "Suv"])]
    raw = raw.dropna(subset=["range_wltp_km", "battery_capacity_net_kwh", "system_power_kw"])
    raw = raw.assign(brand=raw["make_name"].map(canonical_brand))
    raw = raw[raw["brand"].isin(rules.brands)]
    raw = raw.sort_values("year").drop_duplicates(["make_slug", "model_slug", "trim_slug", "variant_slug"], keep="last")
    raw = raw.assign(battery_consumption=raw["battery_capacity_net_kwh"] / raw["range_wltp_km"] * 100)
    return raw


def calibrate(ademe: pd.DataFrame, open_ev: pd.DataFrame) -> Calibration:
    ref_ice = [c for c in CURATED if c.powertrain != "EV"]
    ref_ev = [c for c in CURATED if c.powertrain == "EV"]

    ratios = []
    for item in ref_ice:
        rows = ademe[(ademe["brand"] == item.brand) & (ademe["powertrain"] == item.powertrain)]
        rows = rows[rows["model"].map(lambda m, model=item.model: same_model(m, model))]
        if len(rows):
            ratios.append(item.price / float(rows["price"].median()))
    ice_ratio = statistics.median(ratios) if len(ratios) >= 5 else 1.0

    cons = []
    for item in ref_ev:
        rows = open_ev[
            (open_ev["brand"] == item.brand)
            & open_ev["model_name"].map(lambda m, model=item.model: same_model(m, model))
        ]
        if len(rows):
            cons.append(item.wltp / float(rows["battery_consumption"].median()))
    ev_ratio = statistics.median(cons) if len(cons) >= 5 else 1.0

    x, y = [], []
    for item in ref_ev:
        hp = _horsepower(item.trim)
        if hp is not None:
            x.append([1.0, item.capacity, hp * 0.7355, 1.0 if item.brand in PREMIUM_BRANDS else 0.0])
            y.append(item.price)
    coef, *_ = np.linalg.lstsq(np.array(x), np.array(y), rcond=None)
    predicted = np.array(x) @ coef
    r2 = 1 - float(np.sum((np.array(y) - predicted) ** 2)) / float(np.sum((np.array(y) - np.mean(y)) ** 2))
    return Calibration(ice_ratio, len(ratios), ev_ratio, len(cons), tuple(float(c) for c in coef), r2)


# --------------------------------------------------------------------------- rows


def _bonus_models() -> set[tuple[str, str]]:
    raw = pd.read_csv(ADEME_BONUS_CSV, encoding="utf-8-sig")
    out = set()
    for brand, model in zip(raw["Marque"], raw["Modèle"], strict=True):
        canonical = canonical_brand(brand)
        if canonical:
            out.add((canonical, model_key(model)))
    return out


def _ev_warranties() -> dict[str, tuple[int, int]]:
    by_brand: dict[str, list[tuple[int, int]]] = {}
    for item in CURATED:
        if item.powertrain == "EV":
            by_brand.setdefault(item.brand, []).append((item.warranty_years, item.warranty_km))
    return {brand: statistics.mode(values) for brand, values in by_brand.items()}


def _unique_code(base: str, used: set[str]) -> str:
    code, n = base, 2
    while code in used:
        suffix = f"-{n}"
        code = base[: 32 - len(suffix)] + suffix
        n += 1
    used.add(code)
    return code


def _round_price(value: float) -> float:
    lo, hi = BOUNDS["purchase_price_eur"]
    return float(min(max(round(value, -2), lo), hi))


def build_extended(
    rules: MaintenanceRules, tariffs: EnergyTariffs, reference: list[VehicleRecord]
) -> tuple[list[VehicleRecord], Calibration]:
    ademe, open_ev = _ademe_groups(rules), _open_ev(rules)
    calibration = calibrate(ademe, open_ev)
    used = {r.vehicle_id.split("-", 2)[2] for r in reference}
    reference_models = [(r.brand, r.model, r.powertrain == "EV") for r in reference]

    def is_reference(brand: str, model: str, ev: bool) -> bool:
        return any(b == brand and e == ev and same_model(m, model) for b, m, e in reference_models)

    records: list[VehicleRecord] = []
    ice_lo, ice_hi = BOUNDS["wltp_consumption_ice"]
    for row in ademe.itertuples(index=False):
        if is_reference(row.brand, row.model, False) or not ice_lo <= row.consumption <= ice_hi:
            continue
        description = soften_caps(strip_brand(row.description, row.brand))
        first = description.split(" ")[0]
        if (
            model_key(row.model) != model_key(row.brand)
            and not re.search(r"\d", first)
            and not same_model(first, row.model)
            and model_key(row.model) not in model_key(description)
        ):
            description = f"{soften_caps(row.model)} {description}"  # e.g. 'Mild Hybrid (140ch)' -> 'Qashqai Mild …'
        trim = (
            description
            + row.gearbox_suffix
            + (" hybride" if row.full_hybrid and "HYBRID" not in ascii_upper(row.description) else "")
        )
        code = _unique_code(slug(f"{row.description} {'A' if row.auto else 'M'}", 30), used)
        item = Curated(code, row.brand, soften_caps(row.model), trim, ademe_segment(row.body, row.size), row.powertrain,
                       _round_price(row.price * calibration.ice_price_ratio), round(float(row.consumption), 1),
                       full_hybrid=bool(row.full_hybrid))  # fmt: skip
        record = derive_record(item, rules, tariffs)
        label = collapse_repeats(f"{row.brand} {trim}")
        records.append(
            record.model_copy(
                update={"label": label, "source": ADEME_SOURCE, "dataset": "ademe", "model_year": ADEME_YEAR}
            )
        )

    bonus_models = _bonus_models()
    warranties = _ev_warranties()
    intercept, per_kwh, per_kw, premium = calibration.ev_price_coefficients
    ev_lo, ev_hi = BOUNDS["wltp_consumption_ev"]
    cap_lo, cap_hi = BOUNDS["battery_capacity_kwh"]
    for row in open_ev.itertuples(index=False):
        model = strip_brand(str(row.model_name).strip(), row.brand)
        model = MODEL_ALIASES.get((row.brand, model), model)
        if is_reference(row.brand, model, True):
            continue
        consumption = round(float(row.battery_consumption) * calibration.ev_consumption_ratio, 1)
        capacity = round(float(row.battery_capacity_net_kwh), 1)
        if not (ev_lo <= consumption <= ev_hi and cap_lo <= capacity <= cap_hi):
            continue
        extras = [
            str(v) for v in (row.trim_name, row.variant_name)
            if isinstance(v, str) and v not in ("Base", "nan") and not re.search(r"\d\s*kWh", v)
        ]  # fmt: skip
        horsepower = round(float(row.system_power_kw) / 0.7355)
        trim = " ".join(dict.fromkeys(extras + [f"{capacity:g} kWh {horsepower} ch"]))
        price = (
            intercept
            + per_kwh * capacity
            + per_kw * float(row.system_power_kw)
            + (premium if row.brand in PREMIUM_BRANDS else 0)
        )
        key = model_key(model)
        eligible = any(b == row.brand and (k == key or (len(k) >= 2 and key.startswith(k))) for b, k in bonus_models)
        years, km = warranties.get(row.brand, (8, 160_000))
        code = _unique_code(slug(f"{model} {trim}", 30), used)
        item = Curated(code, row.brand, model, trim, ev_segment(row.vehicle_type, model, capacity), "EV",
                       _round_price(price), consumption, capacity, years, km, eligible)  # fmt: skip
        record = derive_record(item, rules, tariffs)
        label = collapse_repeats(record.label)
        records.append(
            record.model_copy(
                update={
                    "label": label,
                    "source": OPEN_EV_SOURCE,
                    "dataset": "open_ev_data",
                    "model_year": int(row.year),
                }
            )
        )

    # one row per visible label and powertrain (sources repeat versions across years and option packs)
    seen: set[tuple[str, str]] = set()
    unique = []
    for record in records:
        key = (record.label.lower(), record.powertrain)
        if key not in seen:
            seen.add(key)
            unique.append(record)
    return unique, calibration


def calibration_report(calibration: Calibration) -> str:
    c = calibration
    a, kwh, kw, prem = c.ev_price_coefficients
    return (
        f"  prix thermiques ADEME × {c.ice_price_ratio:.3f} ({c.ice_price_matches} modèles communs)\n"
        f"  conso EV batterie→prise × {c.ev_consumption_ratio:.3f} ({c.ev_consumption_matches} modèles communs)\n"
        f"  prix EV ≈ {a:,.0f} + {kwh:,.0f}·kWh + {kw:,.0f}·kW + {prem:,.0f}·premium (R² = {c.ev_price_r2:.2f})"
    )
