"""Extended catalog built from open data (ADEME Car Labelling, Open EV Data)."""

from __future__ import annotations

import pytest

from src.data_pipeline.build_raw_catalog import build_catalog
from src.data_pipeline.import_open_data import (
    ademe_segment,
    build_extended,
    clean_description,
    collapse_repeats,
    ev_segment,
    same_model,
    soften_caps,
)
from src.data_pipeline.loaders import load_rules, load_tariffs


@pytest.fixture(scope="module")
def extended():
    reference = build_catalog()
    imported, calibration = build_extended(load_rules(), load_tariffs(), reference)
    return reference, imported, calibration


def test_text_cleaning():
    assert clean_description("Kamiq 1.5 TSI (150ch) DSG7 Norme AP chÃ¢ssis classique") == "Kamiq 1.5 TSI (150ch) DSG7"
    assert clean_description("CAPTUR (140ch+0Kw)") == "CAPTUR (140ch)"
    assert soften_caps("FIESTA 1.1 (75ch) BVM5 GTS") == "Fiesta 1.1 (75ch) BVM5 GTS"
    assert collapse_repeats("Mini Cooper SE SE 51 kWh") == "Mini Cooper SE 51 kWh"
    assert same_model("Mégane E-Tech", "MEGANE E-TECH ELECTRIC")


def test_segment_mapping():
    assert ademe_segment("TS TERRAINS/CHEMINS", "INFERIEURE") == "Compacte"  # 2008, Captur
    assert ademe_segment("TS TERRAINS/CHEMINS", "MOYENNE SUPERIEURE") == "SUV_Familial"
    assert ademe_segment("BERLINE", "ECONOMIQUE") == "Citadine"
    assert ademe_segment("BREAK", "SUPERIEURE") == "Berline"
    assert ademe_segment("MONOSPACE COMPACT", "MOYENNE INFERIEURE") == "SUV_Familial"
    assert ev_segment("PassengerCar", "Model 3", 75) == "Berline"
    assert ev_segment("Suv", "EQE SUV", 90) == "SUV_Familial"
    assert ev_segment("PassengerCar", "e-208", 50) == "Citadine"


def test_extended_catalog_size_and_sources(extended):
    reference, imported, _ = extended
    assert len(reference) == 64
    assert len(imported) >= 500
    datasets = {r.dataset for r in imported}
    assert datasets == {"ademe", "open_ev_data"}
    for record in imported:
        expected = "ADEME" if record.dataset == "ademe" else "Open EV Data"
        assert expected in record.source and "estimé" in record.source
        assert (record.dataset == "open_ev_data") == record.is_ev


def test_every_version_has_a_model_year(extended):
    reference, imported, _ = extended
    assert {r.model_year for r in reference} == {2025}
    assert {r.model_year for r in imported if r.dataset == "ademe"} == {2022}
    assert {r.model_year for r in imported if r.dataset == "open_ev_data"} <= {2023, 2024, 2025}


def test_no_duplicate_of_reference_or_label(extended):
    reference, imported, _ = extended
    labels = [(r.label.lower(), r.powertrain) for r in reference + imported]
    assert len(labels) == len(set(labels))
    ids = [r.vehicle_id for r in reference + imported]
    assert len(ids) == len(set(ids))
    for record in imported:
        assert not any(
            ref.brand == record.brand and ref.is_ev == record.is_ev and same_model(ref.model, record.model)
            for ref in reference
        ), record.label


def test_calibration_is_plausible(extended):
    _, _, calibration = extended
    assert calibration.ice_price_matches >= 5 and 0.7 <= calibration.ice_price_ratio <= 1.3
    assert calibration.ev_consumption_matches >= 5 and 1.0 <= calibration.ev_consumption_ratio <= 1.4
    assert calibration.ev_price_r2 > 0.6
