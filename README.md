# Foulée (version web)

Appli de course perso qui s'ouvre dans Safari et s'installe sur l'écran d'accueil de l'iPhone.
Elle crée des itinéraires d'un point A à un point B, ou des boucles, à la distance voulue et selon tes préférences de terrain, enregistre tes sorties au GPS et affiche
ton historique et tes stats. Tout reste sur le téléphone, sans compte ni abonnement.

Elle est faite de fichiers statiques, sans étape de compilation : n'importe quel hébergeur gratuit en HTTPS
convient (GitHub Pages, Netlify, Cloudflare Pages). Le HTTPS est obligatoire pour que le GPS fonctionne.

## Installation sur iPhone
1. Ouvre l'adresse du site dans **Safari**.
2. Touche **Partager**, puis **Sur l'écran d'accueil**.
3. Dans Réglages (dans l'appli), colle ta clé gratuite OpenRouteService : https://openrouteservice.org/dev/#/signup

## Limites liées à l'iPhone
- Safari met le GPS en pause quand l'écran est verrouillé. Foulée garde l'écran allumé pendant la course.
  Si tu le verrouilles quand même, la distance reprend en ligne droite au retour.
- Si Safari ferme la page, la sortie en cours est récupérée à la réouverture (elle est sauvegardée toutes les 10 s).
- Fais une sauvegarde de temps en temps (Réglages > Sauvegarder).

## Fichiers
- `index.html`, `style.css` : interface
- `js/app.js` : écrans et logique de course
- `js/ors.js` : itinéraires A→B (détour calculé pour atteindre la distance voulue) et boucles (OpenRouteService), tri selon les préférences
- Recherche d'adresse : Nominatim (OpenStreetMap), sans clé
- `js/geo.js`, `js/gpx.js`, `js/format.js` : calculs (distance, dénivelé, temps au km), GPX, formats
- `js/store.js` : stockage local (IndexedDB)
- `sw.js`, `manifest.webmanifest`, `icons/` : installation sur l'écran d'accueil et fonctionnement hors ligne
- `vendor/leaflet/` : bibliothèque de carte (Leaflet 1.9.4). Fond de carte © OpenStreetMap.
