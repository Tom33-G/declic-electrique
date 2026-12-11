/**
 * Configuration du site — seul fichier à modifier pour brancher Tableau Public.
 *
 * tableauEmbedUrl : URL publique de votre tableau de bord, par exemple
 *   "https://public.tableau.com/views/DeclicElectrique/Observatoire"
 * Laisser vide ("") pour afficher l'aperçu local calculé par le pipeline DuckDB.
 */
window.DECLIC_CONFIG = {
  tableauEmbedUrl: "",
  dataPath: "assets/data/",
  tableauLoadTimeoutMs: 20000
};
