"""Download the open-data sources of the extended catalog into data/raw/external/.

Run (network needed, then commit the files so the build stays offline and reproducible):
    python -m src.data_pipeline.fetch_open_data

Sources and licences:
- ADEME « Car Labelling » (Licence Ouverte / Etalab) : prix, consommation, CO2, carrosserie, gamme.
- ADEME « Liste des voitures particulières électriques neuves éligibles au bonus écologique »
  (Licence Ouverte / Etalab) : modèles électriques vendus en France et éligibles au bonus.
- Open EV Data dataset v1.24.0 (CDLA-Permissive-2.0) : batterie nette, autonomie WLTP, puissance.
"""

from __future__ import annotations

import urllib.request
from pathlib import Path

from src.config import RAW_DIR

EXTERNAL_DIR = RAW_DIR / "external"

SOURCES = {
    "ademe_car_labelling.csv": "https://data.ademe.fr/data-fair/api/v1/datasets/ademe-car-labelling/lines?size=10000&format=csv",
    "ademe_ev_bonus_list.csv": (
        "https://data.ademe.fr/data-fair/api/v1/datasets/6ujjizmnmtic-l96du242zy7/lines?size=10000&format=csv"
    ),
    "open_ev_data_v1.24.0.csv": (
        "https://github.com/open-ev-data/open-ev-data-dataset/releases/download/v1.24.0/open-ev-data-v1.24.0.csv"
    ),
    "LICENSE-open-ev-data.txt": "https://raw.githubusercontent.com/open-ev-data/open-ev-data-dataset/main/LICENCE",
}


def fetch(name: str, url: str, target_dir: Path = EXTERNAL_DIR) -> Path:
    target_dir.mkdir(parents=True, exist_ok=True)
    request = urllib.request.Request(url, headers={"User-Agent": "declic-electrique-data-pipeline"})
    with urllib.request.urlopen(request, timeout=60) as response:  # noqa: S310 (fixed https URLs)
        data = response.read()
    path = target_dir / name
    path.write_bytes(data)
    return path


def main() -> None:
    for name, url in SOURCES.items():
        path = fetch(name, url)
        print(f"{name}: {path.stat().st_size / 1024:.0f} Ko")


if __name__ == "__main__":
    main()
