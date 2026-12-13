# ⚡ Déclic Électrique

![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB?logo=python&logoColor=white)
![Pydantic](https://img.shields.io/badge/Pydantic-v2-E92063?logo=pydantic&logoColor=white)
![DuckDB](https://img.shields.io/badge/DuckDB-SQL-FFF000?logo=duckdb&logoColor=black)
![Tests](https://img.shields.io/badge/pytest-67%20tests-0A9EDC?logo=pytest&logoColor=white)
![Tableau Public](https://img.shields.io/badge/Tableau-Public-E97627?logo=tableau&logoColor=white)
![Hébergement](https://img.shields.io/badge/hébergement-GitHub%20Pages-222?logo=github)

**Quand une voiture électrique devient-elle plus rentable qu'une thermique ?**
Déclic Électrique calcule le **coût total de possession (TCO)** d'un véhicule électrique face à un thermique
sur 1 à 15 ans : achat, énergie, entretien progressif, **dégradation de la batterie (SOH)** et revente.

Ce n'est pas un comparateur figé : derrière l'interface tourne un **pipeline data complet**
(Python → Pydantic → DuckDB → marts SQL → Tableau Public / web). Le simulateur recalcule
tout dans le navigateur avec un moteur JavaScript **testé au centime près** contre le moteur Python.

![Simulateur](docs/img/simulateur.png)

## Ce qui le distingue

| | |
|---|---|
| **Double lecture financière** | *Cash-flow réel* (la facture batterie tombe l'année du remplacement, d'où un saut sur la courbe) ⇄ *Coûts lissés* (batterie et gros postes étalés). |
| **Usure réaliste** | Entretien thermique croissant avec l'âge + distribution, embrayage, freins, pannes injecteurs/EGR/FAP en coût espéré. Électrique : entretien −40 %, pneus plus sollicités, freins moins. |
| **Modèle de batterie** | SOH = vieillissement calendaire (α·t^0,85) + cyclique, accéléré par la recharge rapide DC. Remplacement quand elle est usée, tous les N ans ou le premier des deux ; gratuit sous garantie (années **et** km) si elle est usée, payant sinon. |
| **Point de bascule précis** | Interpolation linéaire : « 6 ans et 4 mois, à partir de 94 500 km », ou « Non atteint sur 10 ans — écart restant : +1 420 € ». Avec la revente déduite, un point rond sous la fin de la courbe montre le total si l'on revend. |
| **Zéro blocage** | Modèle inconnu ? Cascade de repli transparente : modèle exact → marque + motorisation + segment → segment + motorisation → motorisation (marché). La source est affichée et tout reste modifiable. |
| **Comptes locaux** | Connexion email + mot de passe, sans serveur : les comptes vivent dans le navigateur (mot de passe haché en PBKDF2-SHA256, jamais stocké en clair). Un véhicule personnalisé peut être enregistré et réapparaît dans une section « ★ Mes véhicules » du catalogue. |
| **Vue longue durée** | Jauge 10 à 30 ans : la durée du graphique fixe tous les chiffres (courbes, chiffres clés, barres, tableau). |
| **Batterie lisible** | Graphique « La batterie au fil des années » (capacité restante, période sous garantie, seuil et remplacements) et une phrase qui chiffre l'usure annuelle : âge, kilomètres, recharges rapides. Repère réel : Geotab 2025, 2,3 %/an en moyenne. |
| **Design épuré, plusieurs pages** | Menu rond en haut à droite ; pages Comparer (deux étapes : vos voitures, le verdict), Année par année (tableau + CSV), Observatoire, Méthodologie. Mode sombre, champs en 16 px sur mobile. |
| **Vocabulaire simple** | Libellés sans jargon et petites bulles (i) qui expliquent chaque notion en une phrase. |

## Démarrage rapide

Prérequis : [uv](https://docs.astral.sh/uv/) et `make` (Python 3.11+ ; 3.13 par défaut).

```bash
make setup    # environnement virtuel + dépendances
make build    # data/raw -> DuckDB -> CSV Tableau + JSON web
make test     # 67 tests (dont parité Python/JS)
make serve    # http://localhost:8000
```

> Le site doit être servi en HTTP (il charge des JSON) : ouvrir `web/index.html` directement en `file://` affiche un message d'aide.

## Architecture

```text
data/raw/                          vehicles_catalog.csv · maintenance_rules.yaml · energy_tariffs.json
   │  src/data_pipeline/          catalogue : 64 modèles de référence + 553 versions issues de données ouvertes (617 au total)
   ▼
src/schemas.py (Pydantic v2)       bornes physiques, unités, cohérence EV/thermique, doublons
   ▼
src/etl/build_warehouse.py         DuckDB : 01_staging → 02_dim_models → fact (moteur Python) → 03_mart_tco
   │                                 staging_* · dim_vehicles · dim_fallback_benchmarks
   │                                 fact_tco_projections (36 864 lignes) · mart_breakeven_summary (18 432 paires)
   ▼
src/etl/export_assets.py
   ├── data/exports/tableau/*.csv  → Tableau Public (docs/TABLEAU_SETUP.md)
   └── web/assets/data/*.json      → web/js/tco_calculator.js (miroir du moteur Python)
                                      web/index.html : Comparer · Année par année · Observatoire · Méthodologie
```

```text
├── Makefile · pyproject.toml · CLAUDE.md
├── data/{raw, warehouse, exports/tableau}
├── src/
│   ├── schemas.py · config.py
│   ├── data_pipeline/{build_raw_catalog.py, fetch_open_data.py, import_open_data.py, loaders.py}
│   ├── etl/{build_warehouse.py, export_assets.py}
│   ├── models/{tco_engine.py, fallback.py}
│   └── sql/{01_staging.sql, 02_dim_models.sql, 03_mart_tco.sql}
├── tests/{test_schemas.py, test_tco_engine.py, test_sql_pipeline.py, test_js_parity.py, test_open_data_import.py}
├── docs/TABLEAU_SETUP.md
└── web/{index.html, css/, js/{config.js, tco_calculator.js, app.js}, assets/data/, vendor/}
```

## Les modèles en bref

| Brique | Formule |
|---|---|
| Achat & décote | `C = Prix − Aide + Malus` · `V(t) = C × r₅^(t/5) × f_km` |
| Énergie EV | `WLTP × écart modèle × facteur trajet × 1,10` · `P_kWh = p_dom·P_dom + p_AC·P_AC + p_DC·P_DC` |
| Entretien thermique | `M_base × μ_marque × (1 + 0,045·t) + Σ gros postes(K(t), t)` |
| Batterie | `SOH(t) = 100 − (α·t^0,85 + β·K(t)/Autonomie · (1 + 0,65·p_DC))` |
| Bascule | dernier croisement EV < thermique, interpolé entre t−1 et t |

Détail et hypothèses chiffrées : page **Méthodologie** du site.

## Qualité

- **67 tests pytest** : bascule (interpolation, non atteint, immédiat, durable après un saut batterie), cash-flow vs lissé,
  batterie sous garantie vs hors garantie, les 4 niveaux de repli, bornes 0 km et 50 000 km, détection d'anomalies Pydantic,
  intégrité DuckDB, exports CSV/JSON.
- **Parité Python ↔ JS** : `tests/test_js_parity.py` exécute `web/js/tco_calculator.js` dans QuickJS (pas de Node requis)
  sur 120 scénarios de référence + le repli, et compare chaque valeur **à 0,01 € près**.
- **SQL ↔ Python** : le coût énergétique et le point de bascule sont recalculés en SQL et comparés au moteur.
- **Interface** : champs bornés (toute saisie invalide est corrigée et signalée), aucune erreur console
  (vérifié en Chrome headless, clair/sombre/mobile), polices et Chart.js servis localement.
- `ruff` sans avertissement ; CI GitHub Actions (`.github/workflows/deploy.yml`) : build, lint, tests, puis déploiement Pages.

## Mettre en ligne

1. **GitHub Pages** : *Settings > Pages > Source : GitHub Actions*. Chaque push sur `main` teste puis publie `web/`.
2. **Tableau Public** : suivre [docs/TABLEAU_SETUP.md](docs/TABLEAU_SETUP.md), puis renseigner l'URL dans `web/js/config.js`.
   Sans URL, la page Observatoire affiche un aperçu local de la même matrice.

![Observatoire](docs/img/observatoire.png)

## Modifier les données

- Prix, consommations, batteries des 64 modèles de référence : liste `CURATED` dans `src/data_pipeline/build_raw_catalog.py`, puis `make catalog build`.
- Données ouvertes : `make fetch` télécharge dans `data/raw/external/` le fichier ADEME Car Labelling
  (Licence Ouverte 2.0), la liste ADEME des véhicules éligibles au bonus et Open EV Data v1.24.0
  (licence CDLA-Permissive-2.0, texte copié à côté des données web). `import_open_data.py` nettoie les libellés,
  déduit le segment et **calibre** prix et consommations sur les modèles de référence communs ; chaque ligne
  garde sa colonne `dataset` (`declic`, `ademe`, `open_ev_data`) et sa `source`, affichées dans l'interface.
- Tarifs, inflation, aide à l'achat, profils de recharge : `data/raw/energy_tariffs.json`.
- Lois d'usure, coefficients marque, paramètres SOH, décote : `data/raw/maintenance_rules.yaml`.

Toute valeur aberrante est rejetée à la construction par les schémas Pydantic.

## Limites

- Données ouvertes : les versions thermiques ADEME datent d'environ 2022 et les prix des versions Open EV Data
  sont **estimés** par régression (le badge invite à vérifier le prix). La base européenne EEA, qui permettrait
  d'atteindre 3 000+ versions classées par immatriculations, était indisponible lors de l'import.
- La matrice Tableau (`fact_tco_projections`) reste limitée aux 64 modèles de référence.

Les prix, consommations, malus et aides sont des **estimations** du marché français 2024–2026 (colonne `source`),
à vérifier avant toute décision. L'aide à l'achat par défaut (3 100 € sous 47 000 €) s'inspire du dispositif
« coup de pouce » 2025 et reste modifiable dans l'interface. Assurance, financement et fiscalité d'entreprise ne sont pas modélisés.

## Licences tierces

Chart.js 4.4.7 (MIT) et la police Inter (SIL OFL 1.1, `web/vendor/fonts/LICENSE-Inter.txt`) sont inclus dans `web/vendor/`.

---
Projet portfolio de **Tom Gral**.
