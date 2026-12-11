# Relier les données à Tableau Public (macOS)

Ce guide crée le tableau de bord « Observatoire » à partir des CSV produits par le pipeline,
puis l'intègre au site. Compter 30 à 45 minutes la première fois.

## 0. Prérequis

1. Installer **Tableau Public Desktop** (gratuit) : <https://public.tableau.com/app/discover> → *Create* → *Download the App*.
2. Créer un compte Tableau Public (la publication se fait depuis l'application).
3. Générer les données : à la racine du projet, `make build`.
   Les fichiers sont dans `data/exports/tableau/` :

| Fichier | Grain (une ligne =) | Usage |
|---|---|---|
| `dim_vehicles.csv` | un véhicule (64) | référentiel : marque, segment, prix, conso, batterie |
| `fact_tco_projections.csv` | véhicule × km/an × profil de recharge × mode × année (0–15) | courbes de coût cumulé |
| `mart_breakeven_summary.csv` | paire EV × thermique du même segment × km/an × profil × mode × base | matrice de rentabilité |

Tous les fichiers sont en UTF-8, séparateur virgule, point décimal.

## 1. Connecter les sources

1. Ouvrir Tableau Public → *Se connecter* → **Fichier texte** → `mart_breakeven_summary.csv`.
2. Dans l'onglet *Source de données*, vérifier les types :
   - `annual_km`, `horizon_years` : Nombre (entier) — à passer en **Dimension** (clic droit > Convertir en dimension).
   - `breakeven_years`, `breakeven_km`, `gap_at_horizon_eur`, `savings_at_horizon_eur` : Nombre (décimal).
   - `breakeven_reached` : Booléen.
3. Ajouter `fact_tco_projections.csv` comme **deuxième source** (*Données > Nouvelle source de données*), même vérification ;
   `year` en Dimension continue.
4. Ajouter `dim_vehicles.csv` et créer une **relation** (le « nouilles » entre tables) avec `mart_breakeven_summary` sur
   `vehicle_id = ev_vehicle_id`.

## 2. Filtres communs

Sur chaque feuille, ajouter en filtres puis *Afficher le filtre* :
`cost_mode` (valeur par défaut `CASH_FLOW`), `cost_basis` (`CASH`), `charging_profile` (`MIXTE_60_40`), `segment`.
Clic droit sur un filtre > *Appliquer aux feuilles de calcul > Toutes celles utilisant cette source*.

## 3. Feuille « Matrice de rentabilité »

1. Colonnes : `annual_km` ; Lignes : `segment`, `ev_label`.
2. Créer le champ calculé **Délai médian (années)** : `MEDIAN([breakeven_years])`.
3. Créer **Part des thermiques battus** : `SUM(IIF([breakeven_reached], 1, 0)) / COUNT([ice_vehicle_id])`, format pourcentage.
4. Marques : *Carré* ; `Part des thermiques battus` sur **Couleur** (palette séquentielle *Bleu*, 6 paliers) ;
   `Délai médian` sur **Texte** (format `0.0 "a"`).
5. Info-bulle : `ev_label`, `annual_km`, délai médian, part battue.

## 4. Feuille « Courbes TCO »

1. Source `fact_tco_projections`. Colonnes : `year` (continu) ; Lignes : `SUM(cumulative_tco_eur)`.
2. Couleur : `vehicle_id` ; filtre `vehicle_id` en **liste à sélection multiple** (2 véhicules conseillés).
3. Ajouter un paramètre *Base* (`Dépenses cumulées` / `Net de la revente`) et un champ calculé :
   `IF [Base] = "Net de la revente" THEN [net_tco_eur] ELSE [cumulative_tco_eur] END`.

## 5. Feuille « Économies à 10 000 – 30 000 km/an »

Barres horizontales : Lignes `ev_label`, Colonnes `MEDIAN([savings_at_horizon_eur])`, trier par valeur décroissante,
filtre `annual_km`.

## 6. Tableau de bord et publication

1. *Nouveau tableau de bord* → taille **Automatique** (indispensable pour l'iframe responsive).
2. Glisser les trois feuilles + les filtres ; titre : « Déclic Électrique — Observatoire du marché ».
3. *Fichier > Enregistrer sur Tableau Public…* → nom conseillé : `DeclicElectrique`.
4. Sur la page publiée, bouton **Partager** → copier le **lien** (forme
   `https://public.tableau.com/views/DeclicElectrique/Observatoire`). Retirer ce qui suit `?` le cas échéant.

## 7. Brancher le site

Dans `web/js/config.js` :

```js
window.DECLIC_CONFIG = {
  tableauEmbedUrl: "https://public.tableau.com/views/DeclicElectrique/Observatoire",
  dataPath: "assets/data/",
  tableauLoadTimeoutMs: 20000
};
```

Recharger `make serve` → onglet **Observatoire** : l'iframe remplace l'aperçu local
(un message avec lien direct s'affiche si Tableau Public ne répond pas en 20 s).

## Mettre à jour les données

Après une modification de `data/raw/` : `make build`, puis dans Tableau Public *Données > Actualiser*
pour chaque source, et republier (*Fichier > Enregistrer sur Tableau Public*).
