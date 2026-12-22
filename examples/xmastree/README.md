# Exemple : Sapin de Noël 25 LEDs WS2801 (`XmasTree`)

Exemple complet d'une forme 2D personnalisée (guirlande **Adafruit 25 pixels WS2801**, 12 mm) pilotée par WLED avec un `ledmap.json`.

- **Vidéo de démonstration** : https://www.youtube.com/watch?v=jX0HMc5r_sM

## Segments WLED
- **Segment 0 (`Tree`)** : `0..21` (21 LEDs) — contour du sapin en sens anti-horaire.
- **Segment 1 (`Decoration`)** : `21..24` (3 LEDs) — boules intérieures (`P5`, `P15`, `P24`).
- **Segment 2 (`Star`)** : `24..25` (1 LED) — étoile au sommet (`P10`).

## Mise en place
1. Sur votre contrôleur WLED (`http://<ip-wled>/edit`), uploadez [`ledmap.json`](ledmap.json) et redémarrez WLED.
2. Dans Home Assistant, copiez [`layout.json`](layout.json) dans `/config/www/wled-layouts/xmastree.json`.
3. Ajoutez la carte avec la configuration de [`lovelace-card.yaml`](lovelace-card.yaml) en remplaçant `192.168.1.50` par l'IP de votre contrôleur.
