# CLAUDE.md — Projet « Déclic Électrique »

Ce fichier est la référence du projet pour Claude Code : décisions prises avec l'auteur,
puis la spécification d'origine.

## Décisions validées avec l'auteur (décembre 2026)

1. Dépôt git dédié à ce dossier, branche de travail `feature/declic-electrique`.
   **Claude ne commit pas et ne push pas** : l'auteur s'en charge.
2. Catalogue véhicules constitué à partir de connaissances générales (estimations
   marché France 2024–2026), chaque ligne porte une colonne `source`. Prix à vérifier
   avant toute publication.
3. Aide à l'achat (bonus / « coup de pouce VE ») : valeur par défaut documentée dans
   `data/raw/energy_tariffs.json`, modifiable par l'utilisateur dans l'interface.
4. Paramètres SOH par défaut : `alpha_cal = 1.5`, `beta_cyc = 0.02` (modifiables dans
   `data/raw/maintenance_rules.yaml`).
5. Web en Vanilla JS + Chart.js (copie locale dans `web/vendor/`, pas de CDN).
   Le test de parité Python ↔ JS tourne **uniquement en Python** : pytest exécute
   `web/js/tco_calculator.js` dans QuickJS (paquet `quickjs`), pas de Node.
6. Code en anglais, documentation et interface en français.
7. Tableau Public : CSV + guide fournis ; la vue « Observatoire » affiche un aperçu
   local tant que l'URL d'embed n'est pas renseignée dans `web/js/config.js`.
   Tout le reste du site doit être opérationnel sans Tableau.

8. Comptes email + mot de passe **locaux au navigateur** (localStorage, PBKDF2-SHA256
   210 000 itérations) : pas de serveur, cohérent avec l'hébergement statique gratuit.
   Véhicules personnalisés enregistrés par compte, section « ★ Mes véhicules ».
9. Graphique 10–30 ans via une jauge : courbes, chiffres clés, barres et tableau suivent la jauge.
   Le curseur « Vous gardez la voiture » (durée de détention 1–15 ans) a été retiré (déc. 2026).
10. Interface en vocabulaire simple + bulles (i) ; la page Méthodologie reste technique.

## Choix de modélisation (compléments à la spec)

- `real_world_factor` est un écart **propre au modèle** (1.00–1.10) ; le profil de trajet
  (×0.90/1.12/1.32 EV, ×1.18/1.08/1.02 ICE) s'applique ensuite.
- Coût batterie de remplacement = 140 €/kWh × capacité nette + 1 500 € (main d'œuvre, BMS).
- Événements d'entretien périodiques : « au premier des deux termes » (km ou années).
  Pannes probabilistes (injecteurs/EGR/FAP) : coût espéré, loi exponentielle au-delà
  d'un seuil kilométrique.
- Après un remplacement batterie, le SOH repart de 100 %.
- Règle de remplacement batterie au choix (`battery_rule`) : usure (SOH < seuil), tous les N ans
  (`battery_max_age_years`, 3–20, défaut 10) ou le premier des deux. Un changement planifié
  (déclenché par l'âge) n'est jamais couvert par la garantie.
- « Revente déduite » : les courbes restent les dépenses cumulées ; la valeur de revente n'est
  retirée qu'à la fin, affichée comme un point rond isolé sous la fin de la courbe. La bascule se calcule sur les dépenses cumulées ;
  si seule la revente rend l'EV moins cher, la bascule est placée à l'horizon (« À la revente »).
  Même règle en Python, JS et SQL (`mart_breakeven_summary`).
- Mode « Coûts lissés » : les gros postes d'entretien et la batterie sont étalés
  linéairement sur l'horizon choisi ; le total à l'horizon est identique au cash-flow.
- Point de bascule : **dernier** croisement EV sous ICE, valable seulement si l'EV reste
  moins cher à l'horizon (bascule « durable »).
- Repli : Modèle exact → Marque + Motorisation + Segment → Segment + Motorisation →
  Motorisation seule (marché) — le 4e niveau garantit zéro blocage (ex. Diesel Citadine).

- Catalogue étendu (lot 3) : 64 modèles de référence (`dataset = declic`) + versions issues de
  données ouvertes (ADEME Car Labelling ≈ 2022, Open EV Data), prix et consommations calibrés sur les
  modèles communs ; prix EV estimés par régression → badge « prix estimé : vérifiez-le ».
  La grille Tableau ne couvre que `dataset = declic`. Base EEA à ajouter quand le service répond.
- Saisie d'un modèle connu en mode personnalisé : suggestions sous le nom ; choisir (ou taper le nom exact)
  remplit la fiche et place le curseur sur le prix.

- Au chargement, aucun modèle n'est choisi : prix et détails vides. Graphiques et tableau restent affichés :
  une voiture choisie = sa courbe et ses coûts ; bascule et économie (« — ») attendent la deuxième. Le champ « Modèle » affiche le modèle choisi (avec son année) ; le vider retire le modèle.
- Colonne `model_year` : 2025 pour les 64 modèles de référence (marché 2024–2026), 2022 pour ADEME
  (édition du fichier), année de la version pour Open EV Data.
- Valeur de revente à 5 ans : pas de plafond (≥ 0 %) ; au-delà de 100 % la voiture prend de la valeur au même rythme.
- Détails : « Entretien courant (€/an) » inclut le coefficient de marque (un seul champ). Pas de champ
  « correction conduite réelle » : la consommation affichée est le chiffre officiel (ou calculé / moyenne) ;
  un chiffre saisi par l'utilisateur est pris tel quel (`real_world_factor` = 1).
- Véhicule personnalisé : marque filtrée en tapant, bouton « Tout vider » ; véhicule enregistré modifiable
  (« Modifier ce véhicule » rouvre la fiche, l'enregistrement remplace l'original). En véhicule personnalisé,
  les bulles (i) indiquent la moyenne marque + catégorie utilisée (ou le repli toutes marques).

- Lot 4 (design) : pages en hash — `#comparer` (défaut ; `#simulateur` redirige), `#annees` (tableau + CSV),
  `#observatoire`, `#methodologie` ; navigation et compte dans le menu du bouton rond (en haut à droite).
  Page Comparer en deux parties sans numéro : titres « Vos deux voitures. » / « Le verdict. » en bordeaux, suite en gris.
  Pas de texte d'introduction : l'en-tête affiche « Quels véhicules comparons-nous aujourd'hui, Prénom ? »,
  révélé mot par mot à l'arrivée sur Comparer (sans prénom si déconnecté ; pas d'animation si mouvement réduit).
- Batterie : graphique SOH (garantie en fond, seuil pointillé, remontée à 100 % au remplacement) + phrase
  « perd environ X % par an sur 10 ans » découpée âge / kilomètres / recharges rapides (même formule que le moteur).
  Repère cité : Geotab 2025, 2,3 %/an en moyenne (le 1,8 % de 2024 a été révisé).

## Commandes

```
make setup   # venv Python 3.13 (uv) + dépendances
make fetch   # données ouvertes -> data/raw/external
make build   # data/raw -> DuckDB -> exports Tableau + JSON web
make test    # pytest (dont parité Python/JS à 0,01 €)
make serve   # http://localhost:8000
```

---

# SPÉCIFICATION D'ORIGINE (v1.0)

**Stack :** Python 3.11+, Pydantic v2, SQL (DuckDB), Pytest, Tableau Public, web statique
(HTML5, CSS3, Vanilla JS, Chart.js). **Contrainte stricte : aucun Streamlit / Gradio /
serveur backend payant** — déploiement GitHub Pages + Tableau Public.

## 1. Vision
Calcul du **TCO** d'un véhicule Électrique (EV) face à un Thermique (ICE — Essence/Diesel/
Hybride non rechargeable) sur 1 à 15 ans.
1. Pipeline Data Engineering (Python + Pydantic + DuckDB) : aucune donnée codée en dur dans l'UI.
2. Modèles d'usure réalistes : courbe d'entretien thermique progressive (révisions, distribution,
   embrayage, injecteurs/FAP/EGR, freins) ; EV : entretien −35 à −45 % + dégradation batterie (SOH)
   selon cycles, âge calendaire et part de recharge rapide DC.
3. Double mode financier : **A — Cash-flow réel** (saut l'année du remplacement batterie) ;
   **B — Coûts lissés** (étalement de la batterie et des grosses maintenances).
4. Zéro blocage : catalogue 60+ modèles **ou** véhicule personnalisé, avec cascade d'estimation
   transparente (Modèle → Marque + Motorisation → Segment + Motorisation) et source affichée.

## 2. Architecture
`data/raw` (vehicles_catalog.csv, maintenance_rules.yaml, energy_tariffs.json) →
`src/etl/build_warehouse.py` (validation Pydantic, DuckDB : staging_*, dim_vehicles,
dim_fallback_benchmarks, fact_tco_projections, mart_breakeven_summary) →
exports `data/exports/tableau/*.csv` + `web/assets/data/*.json` →
`web/index.html` (Simulateur, Observatoire Tableau, Méthodologie).

## 3. Données
- Catalogue ≥ 60 modèles (~30 EV / ~30 ICE), 4 segments (`Citadine`, `Compacte`, `Berline`,
  `SUV_Familial`), ≥ 12 marques. Colonnes : `vehicle_id`, `brand`, `model`, `trim`, `segment`,
  `powertrain` (EV/ESSENCE/DIESEL), `purchase_price_eur`, `eco_bonus_eur`, `wltp_consumption`,
  `real_world_factor`, `battery_capacity_kwh`, `battery_replacement_cost_eur`,
  `battery_warranty_years`, `battery_warranty_km`, `annual_base_maintenance_eur`,
  `brand_maintenance_multiplier`, `residual_value_5y_pct`.
- Tarifs : domicile HC 0,17 €/kWh, Base 0,21, AC public 0,35, DC rapide 0,55 ; SP95-E10 1,78 €/L,
  Gazole 1,72 €/L ; inflation énergie +2,5 %/an, entretien +2,0 %/an.

## 4. Modèles
- 4.1 Achat : `C = Prix − Bonus + Malus` ; `V(t) = C × (1−d)^t × f_km(K(t))` ; TCO cash ou net de revente.
- 4.2 Énergie : EV ×0.90/1.12/1.32 (Ville/Mixte/Autoroute) + 10 % pertes recharge ;
  `P_kWh = p_dom·P_dom + p_AC·P_AC + p_DC·P_DC` ; ICE ×1.18/1.08/1.02.
- 4.3 Entretien ICE : `M(t) = M_base × μ × (1 + 0.045·t) + Σ événements(K(t), t)` — pneus/freins
  45 000 km, distribution 120 000 km ou 6 ans (~900 €×μ), embrayage 150 000 km (~1 300 €×μ),
  injecteurs/EGR/FAP au-delà de 140 000 km (~1 100 €×μ).
- 4.4 SOH : `SOH(t) = 100 − (α·t^0.85 + β·K(t)/Autonomie_réelle·(1 + 0.65·p_DC))` ; remplacement si
  SOH < seuil (70 % par défaut, 65–80 %) **et** garantie expirée (sinon 0 €). Cash-flow : coût entier
  l'année du remplacement ; lissé : `C_batt / N_années`.
- 4.5 Bascule : interpolation linéaire entre t−1 et t → « X ans et Y mois », km exact, ou message
  « Non atteint sur N ans — écart restant : +X € ».

## 5. Repli
Champs minimaux : nom (optionnel), motorisation, segment, marque (liste + « Autre »), prix.
Niveaux : 1 modèle exact, 2 Marque + Motorisation + Segment, 3 Segment + Motorisation.
Badge de transparence + panneau « Paramètres avancés ».

## 6. Tableau & Web
- Exports : `dim_vehicles.csv`, `fact_tco_projections.csv` (5 000 → 30 000 km/an ; profils
  Domicile 90 %, Mixte 60/40, Borne Rapide 70 % ; modes Cash-Flow / Lissé ; 1–15 ans),
  `mart_breakeven_summary.csv` + `docs/TABLEAU_SETUP.md`.
- Web : design éditorial (Slate / Emerald / Amber, Inter), responsive, 3 vues :
  1. Simulateur : A (EV) vs B (ICE), catalogue ou « + Véhicule personnalisé » ; km/an 3 000–50 000,
     horizon 1–15, profil de trajet, mix de recharge, coût batterie, seuil SOH 65–80, interrupteur
     **Cash-flow réel ⇄ Coûts lissés** ; KPI (bascule, économie, coût mensuel, année batterie +
     garantie), courbes TCO cumulé avec marqueur de bascule, barres empilées, tableau annuel
     exportable CSV.
  2. Observatoire : iframe Tableau Public responsive + aperçu local si URL vide dans `config.js`.
  3. Méthodologie : pipeline, formules, règle de repli.

## 7. Qualité & critères d'acceptation
1. `pytest` 100 % vert, ≥ 15 tests (bascule, cash-flow vs lissé, garantie batterie, repli,
   bornes 0 km et 50 000 km).
2. Parité Python/DuckDB ↔ JS à 0,01 € près sur des scénarios de référence (test automatisé).
3. Aucune erreur console, champs bornés, saisies invalides corrigées ; fonctionne via
   `python -m http.server` ou GitHub Pages.
