# Déclic Électrique — commandes du projet
PYTHON_VERSION ?= 3.13
VENV   := .venv
PY     := $(VENV)/bin/python
PORT   ?= 8000

.PHONY: setup fetch catalog build test lint serve clean all

setup:            ## Crée l'environnement virtuel et installe les dépendances
	uv venv --python $(PYTHON_VERSION) $(VENV)
	uv pip install --python $(PY) -e ".[dev]"

fetch:            ## Télécharge les données ouvertes (ADEME, Open EV Data) dans data/raw/external/
	$(PY) -m src.data_pipeline.fetch_open_data

catalog:          ## Régénère data/raw/vehicles_catalog.csv (64 véhicules de référence + données ouvertes)
	$(PY) -m src.data_pipeline.build_raw_catalog

build:            ## Sources -> DuckDB -> exports Tableau (CSV) + web (JSON)
	$(PY) -m src.etl.build_warehouse
	$(PY) -m src.etl.export_assets

test:             ## Tests unitaires, d'intégration et parité Python/JS
	$(PY) -m pytest

lint:             ## Analyse statique
	$(VENV)/bin/ruff check src tests

serve:            ## Sert le site sur http://localhost:$(PORT)
	@echo "Déclic Électrique -> http://localhost:$(PORT)"
	$(PY) -m http.server $(PORT) --directory web

clean:            ## Supprime la base générée et les caches
	rm -rf data/warehouse/*.duckdb .pytest_cache .ruff_cache
	find . -name __pycache__ -type d -prune -exec rm -rf {} +

all: build test
