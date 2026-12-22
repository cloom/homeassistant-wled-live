<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="custom_components/wled_live/brand/dark_logo@2x.png">
    <source media="(prefers-color-scheme: light)" srcset="custom_components/wled_live/brand/logo@2x.png">
    <img alt="WLED Live Relay &amp; Card" src="custom_components/wled_live/brand/logo@2x.png" width="380">
  </picture>
</p>

# WLED Live Relay & Card — Home Assistant

[![hacs_badge](https://img.shields.io/badge/HACS-Custom-orange.svg)](https://github.com/hacs/integration)
[![Home Assistant](https://img.shields.io/badge/Home%20Assistant-2024.7%2B-blue.svg)](https://www.home-assistant.io/)
[![Vibe Coded with Antigravity](https://img.shields.io/badge/Vibe%20Coded%20with-Antigravity%20%7C%20Gemini-blueviolet.svg)](https://deepmind.google/)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

> [!NOTE]
> 🇬🇧 **English documentation**: [Read the English version below](#-english).  
> 🤖 **Mention IA** : Le code et la documentation de ce projet ont été réalisés avec l'aide d'Antigravity / Gemini.

---

<a name="français"></a>
## 🇫🇷 Français

Intégration Home Assistant (**`wled_live`**) + carte Lovelace générique (**`custom:wled-live-card`**) permettant de **visualiser en quasi temps réel chaque LED** de vos contrôleurs **WLED** directement dans Home Assistant — en local comme à distance (HTTPS, Nabu Casa, Tailscale, app Companion).

- 🎥 **Démo vidéo** (carte HA + interface WLED + sapin réel côte à côte) : https://www.youtube.com/watch?v=jX0HMc5r_sM

### ✨ Fonctionnalités
- **3 dispositions génériques** dans une seule carte :
  - **`strip`** : rubans LED 1D (avec séparation automatique par segment via `split_segments: true`).
  - **`matrix`** : matrices 2D (`width × height`, mode serpentin optionnel).
  - **`custom`** : formes libres 2D définies en YAML (`leds: [...]`) ou dans un fichier JSON (`layout_url: /local/...`), avec support complet de `ledmap.json`, silhouette polygonale (`outline_segment`), étoiles (`star_leds`), mode câblage `0→N` et labels `P`/`L`.
- **Relais WebSocket sécurisé côté Home Assistant (`wled_live`)** :
  - **Protection anti-SSRF** : liste blanche explicite d'IPs/hôtes configurée côté serveur, rejet strict des chemins/caractères spéciaux, appels limités aux 5 endpoints WLED (`/ws`, `/ledmap.json`, `/json/info`, `/json/state`, `/presets.json`).
  - **Fonctionne en HTTPS & à distance** : réutilise la connexion WebSocket authentifiée de Home Assistant (aucun port à ouvrir, pas de blocage *Mixed Content*).
  - **Connexion à la demande & multiplexée** : 1 seul slot WebSocket ouvert par ESP32 quel que soit le nombre d'écrans connectés, et fermeture automatique 3 s après avoir quitté la vue.
  - **Économe sur le réseau** : plafond FPS configurable (défaut `22 FPS`) et mise en pause automatique (`{"lv": false}`) lorsque la guirlande est éteinte (**0 octet/s** de trames noires).
- **Installation tout-en-un** : l'intégration sert et enregistre automatiquement la carte `wled-live-card.js` dans le frontend Home Assistant.
- **Double transport (`transport: auto`)** : utilise le relais HA s'il est installé, avec fallback automatique en WebSocket direct sur HTTP local.

---

### 📦 Installation en 1 clic (HACS)

[![Ouvrir votre instance Home Assistant et ouvrir le dépôt dans le Home Assistant Community Store.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=cloom&repository=homeassistant-wled-live&category=integration)

1. Cliquez sur le bouton bleu ci-dessus pour ouvrir le dépôt directement dans **HACS**.
2. Cliquez sur **Télécharger**, puis **redémarrez Home Assistant**.

*Ajout manuel dans HACS si le bouton ne s'ouvre pas :*
- **HACS** → menu 3 points en haut à droite → **Dépôts personnalisés**.
- URL : `https://github.com/cloom/homeassistant-wled-live`, Catégorie : **Intégration**.
- Cliquez sur **Ajouter**, téléchargez **WLED Live Relay & Card**, puis **redémarrez Home Assistant**.

*Installation manuelle sans HACS :*
- Copiez `custom_components/wled_live/` dans `/config/custom_components/wled_live/` et redémarrez Home Assistant.

---

### 🔧 Configuration de l'intégration
1. Allez dans **Paramètres → Appareils et services → Ajouter une intégration**.
2. Recherchez **WLED Live Relay**.
3. Renseignez les adresses IP (ou noms d'hôtes locaux) de vos contrôleurs WLED autorisés (une par ligne ou séparées par des virgules) ainsi que le plafond FPS souhaité (`22` par défaut).
4. Vous pourrez ajouter ou retirer des WLED à tout moment via **Configurer** sans redémarrer Home Assistant.

*(Pensez à faire un rafraîchissement forcé `Ctrl+Shift+R` / vider le cache de l'app Companion après l'installation pour charger la carte.)*

---

### 🃏 Utilisation de la carte (`custom:wled-live-card`)

#### 1. Ruban LED (`layout: strip`)
```yaml
type: custom:wled-live-card
host: 192.168.1.51
title: Ruban Salon
layout: strip
split_segments: true
show_controls: true
```

#### 2. Matrice 2D (`layout: matrix`)
```yaml
type: custom:wled-live-card
host: 192.168.1.52
title: Matrice 8x8
layout: matrix
width: 8
height: 8
serpentine: true
show_controls: true
```

#### 3. Forme libre 2D (`layout: custom`) — ex. le sapin de Noël
Un exemple complet (guirlande 25 pixels Adafruit WS2801 + `ledmap.json` + `layout.json`) est disponible dans [`examples/xmastree/`](examples/xmastree/).

Copiez [`examples/xmastree/layout.json`](examples/xmastree/layout.json) dans `/config/www/wled-layouts/xmastree.json`, puis ajoutez :
```yaml
type: custom:wled-live-card
host: 192.168.1.50
title: XmasTree
layout: custom
layout_url: /local/wled-layouts/xmastree.json
bg_mode: silhouette
show_controls: true
show_view_toggles: true
```

Vous pouvez aussi définir vos propres coordonnées directement dans le YAML (`leds: [[x, y, "Nom"], ...]`) sans fichier JSON externe.

#### Options principales de la carte
| Option | Défaut | Description |
|---|---|---|
| `host` | *(requis)* | IP ou nom d'hôte du contrôleur WLED (doit figurer dans la liste blanche `wled_live`) |
| `title` | Nom WLED | Titre affiché en haut de la carte |
| `layout` | `strip` | `strip`, `matrix` ou `custom` |
| `split_segments` | `true` | *(strip)* Affiche une barre distincte par segment WLED actif |
| `width` / `height` | auto | *(matrix)* Dimensions de la matrice |
| `serpentine` | `false` | *(matrix)* Inverse les lignes impaires |
| `layout_url` | `""` | *(custom)* Chemin d'un fichier JSON de disposition (ex. `/local/wled-layouts/mon-arbre.json`) |
| `leds` | `[]` | *(custom)* Coordonnées inline `[[x, y, "label"], ...]` |
| `outline_segment` | `null` | *(custom)* ID du segment WLED utilisé pour tracer la silhouette fermée |
| `star_leds` | `[]` | *(custom)* Indices physiques affichant un éclat en étoile |
| `bg_mode` | `minimal` / `silhouette` | `silhouette`, `wiring` (tracé physique `0→N`) ou `minimal` |
| `label_mode` | `none` | `none`, `logical` (`L`), `physical` (`P`) ou `both` (`P/L`) |
| `bloom` | `1.15` | Intensité du halo lumineux (`0.3` à `1.8`) |
| `show_controls` | `true` | Bouton On/Off, luminosité et presets/playlists WLED |
| `show_view_toggles` | `true` (`custom`) | Boutons rapides Silhouette/Câblage/Épuré et labels P/L |
| `transport` | `auto` | `auto` (relais HA puis direct HTTP), `ha` ou `direct` |

---

### 🧪 Tests unitaires
```bash
python3 -m unittest -v tests/test_wled_live.py
```

---

<a name="-english"></a>
## 🇬🇧 English

Custom Home Assistant integration (**`wled_live`**) + generic Lovelace card (**`custom:wled-live-card`**) for **near real-time per-LED visualization** of your **WLED** controllers — locally and remotely (HTTPS, Nabu Casa, Tailscale, Companion App).

- 🎥 **Video demo** (HA card + WLED UI + real LED tree side by side): https://www.youtube.com/watch?v=jX0HMc5r_sM

### ✨ Highlights
- **One generic card for all WLED fixtures**:
  - **`strip`**: 1D LED strips (with automatic per-segment bars via `split_segments: true`).
  - **`matrix`**: 2D grids (`width × height`, optional `serpentine` wiring).
  - **`custom`**: arbitrary 2D coordinates defined inline (`leds: [...]`) or in an external JSON file (`layout_url: /local/...`), with full `ledmap.json` remapping, optional silhouette outline (`outline_segment`), star flare highlights (`star_leds`), physical wiring overlay, and `P`/`L` index badges.
- **Secure server-side WebSocket relay (`wled_live`)**:
  - **SSRF protection**: explicit server-side IP/host allow-list, strict hostname validation, hardcoded WLED endpoints only (`/ws`, `/ledmap.json`, `/json/info`, `/json/state`, `/presets.json`).
  - **HTTPS & remote friendly**: tunnels frames over Home Assistant's authenticated WebSocket (no mixed-content issues, no extra ports).
  - **Lazy & multiplexed**: opens only **1 WebSocket slot per ESP32** regardless of how many dashboards are open, and closes automatically 3 s after the last viewer leaves.
  - **Network-friendly**: configurable FPS cap (default `22 FPS`) and automatically pauses live streaming (`{"lv": false}`) while the light is OFF (**0 B/s** of black frames).
- **All-in-one install**: the integration serves and auto-registers `/wled_live/wled-live-card.js` with Home Assistant's frontend.

### 📦 One-click HACS Installation

[![Open your Home Assistant instance and open a repository inside the Home Assistant Community Store.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=cloom&repository=homeassistant-wled-live&category=integration)

1. Click the badge above (or add `https://github.com/cloom/homeassistant-wled-live` as a custom **Integration** repository in HACS).
2. Download **WLED Live Relay & Card** and **restart Home Assistant**.
3. Go to **Settings → Devices & Services → Add Integration → WLED Live Relay** and enter your allow-listed WLED IP addresses.
4. Hard-refresh your browser (`Ctrl+Shift+R`) and add a `custom:wled-live-card` to any dashboard (see [`examples/`](examples/) for `strip`, `matrix`, and the 25-LED `xmastree` custom layout).

---

## 📄 License
Distributed under the [MIT License](LICENSE).
