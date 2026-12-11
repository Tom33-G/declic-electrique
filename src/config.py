"""Project paths (single source of truth)."""

from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
RAW_DIR = ROOT / "data" / "raw"
WAREHOUSE_PATH = ROOT / "data" / "warehouse" / "declic_electrique.duckdb"
TABLEAU_DIR = ROOT / "data" / "exports" / "tableau"
WEB_DATA_DIR = ROOT / "web" / "assets" / "data"
SQL_DIR = Path(__file__).resolve().parent / "sql"
JS_ENGINE_PATH = ROOT / "web" / "js" / "tco_calculator.js"

CATALOG_CSV = RAW_DIR / "vehicles_catalog.csv"
TARIFFS_JSON = RAW_DIR / "energy_tariffs.json"
RULES_YAML = RAW_DIR / "maintenance_rules.yaml"
