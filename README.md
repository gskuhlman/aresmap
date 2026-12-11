# ARES Field Map (EIEDN / Linn County)

A self-hosted, offline-capable web map for ARES-style emergency and AREDN team
use: shared pins, notes, hazards, resources, shelters, staging areas, and
damage assessments on one team map. It runs entirely on your own server:
no internet connection, cloud account, or external tile service is needed by
the browser.

- **Basemap:** Protomaps vector tiles, Linn County extract (`tiles/linn.pmtiles`)
- **Renderer:** MapLibre GL JS 4.7.1 (vendored locally)
- **Backend:** Python 3 standard library + SQLite, no extra packages
- **Frontend:** plain HTML/CSS/JS, optional PWA app-shell cache
- **Default port:** `8090`
- **Suggested URL after install:** `http://<<FQDN>>/map/`

## What works

- Shared pins, lines, and polygon areas with title, category, status, severity,
  address, reporter, and free-form notes.
- Damage-assessment fields: structure type, occupancy, safety, estimated loss,
  and assessment team.
- Photo attachment per entry, resized in the browser before upload.
- Category/status/severity filters, full-text search, and a clickable entry list.
- Draw line and area features directly on the map; drop and move pins.
- GeoJSON import/export for sharing with QGIS or other tools.
- Locally hosted fonts, sprites, and tiles; no internet access is needed by the browser.
- Optional PWA app-shell cache (service workers require HTTPS or `localhost`; the map
  itself still runs over plain HTTP on the LAN).
- County boundary overlay, scale bar, coordinates readout, and browser geolocation.
- Auto-refresh every 25 seconds so the team sees each other's edits.
- **Named events:** start an event to begin a fresh map; stopping requires every
  entry to be resolved first. Each event keeps a permanent timeline and its
  entries stay viewable (read-only) after it is stopped.

Authentication is **not** implemented yet. Treat this as a trusted LAN/AREDN
team map. Do not expose port `8090` or `/map/` directly to the public internet.

## Events

Field work is organized into **named events** (activations, drills, storms).
The button at the top of the page always shows the current state:

- **Start an event** — give it a name (and optionally a description and who
  started it). The map begins fresh; previous events are untouched.
- While an event is active, all new pins, lines, areas, photos, and imports
  belong to it. Only one event can be active at a time.
- **Stop an event** — allowed only when *every* entry in it has status
  **Resolved**. If any are still open or in progress, the map lists exactly
  which ones are blocking closure; click one to zoom to it.
- Stopped events become read-only and their entries remain on the map for
  review. Editing or deleting a stopped event's entries is refused by the API.
- **Timeline** — every event keeps a log (started/stopped, entries added,
  updated, resolved, deleted, imports) with times and reporters.
  **Export archive** downloads one JSON file with the event, its timeline,
  and its features — useful for after-action reports.

The 25-second auto-refresh also picks up event changes made by other
operators (an event started or stopped elsewhere updates within seconds).

## Install as a service

The map can be tested without root:

```bash
cd /home/eiedn/aredn-map
python3 app.py --port 8090
# open http://<<FQDN>>:8090/
```

To install the systemd service and the Apache `/map/` proxy, run the installer
with `sudo`:

```bash
# If you started the manual test server, press Ctrl-C to stop it first.
sudo bash /home/eiedn/aredn-map/install-map-service.sh
```

The script:

1. Installs and starts `eiedn-map.service` on port `8090` as user `eiedn`.
2. Enables `mod_proxy` / `mod_proxy_http`.
3. Installs the Apache config as `/etc/apache2/conf-available/eiedn-map.conf`
   and exposes it at `/map/`.
4. Checks the Apache config before reloading.
5. Installs a polkit rule so user `eiedn` can start/stop/restart
   `eiedn-map.service` without an admin password.

The installer hard-codes the EIEDN deployment details (user `eiedn`, directory
`/home/eiedn/aredn-map`, service name `eiedn-map`). On another server, adjust
`install-map-service.sh`, `eiedn-map.service`, and `apache-eiedn-map.conf`
to match your user, paths, and service name before running it.

Resulting URLs:

- Direct: `http://<<FQDN>>:8090/`
- Apache: `http://<<FQDN>>/map/`

`<<FQDN>>` and `<<SERVER_IP>>` are placeholders — use your server's DNS
name (add it to `/etc/hosts` or your router's DNS if needed) or its IP
address, e.g. `http://<<SERVER_IP>>:8090/` and `http://<<SERVER_IP>>/map/`.

## Service management

```bash
systemctl status eiedn-map
journalctl -u eiedn-map -f
systemctl restart eiedn-map
systemctl stop eiedn-map
```

`eiedn-map` is a system unit, so managing it normally requires an admin
password (polkit treats start/stop/restart of system units as admin
actions, and the credential is only cached briefly per terminal session).
To let user `eiedn` manage just this service without a password, install
the bundled rule (also done by `install-map-service.sh`):

```bash
sudo install -D -m 0644 /home/eiedn/aredn-map/polkit-eiedn-map.rules \
  /etc/polkit-1/rules.d/00-eiedn-map.rules
```

The rule is scoped to one user and one unit; editing the unit file or
restarting any other service still needs admin authentication. Undo it
with `sudo rm /etc/polkit-1/rules.d/00-eiedn-map.rules`.

Manual restarts are rarely needed: the unit has `Restart=on-failure`, so a
crashed app comes back by itself within seconds, and because `app.py`
opens files on every request, a basemap update takes effect without a
restart as soon as the new archive replaces `tiles/linn.pmtiles`.

Health check:

```bash
curl http://127.0.0.1:8090/api/health
```

## Using the map

- **Pin** — click the button, then click the map. Fill in the entry and save.
- **Line / Area** — click points on the map, then **Finish** (or double-click).
  `Esc` cancels.
- **Edit** — click an entry or a shape, then **Edit** in the popup.
- **Move** — open a pin and choose **Move**, then click the new location.
- **Filter/search** — use the sidebar. Category chips toggle each category.
- **Import** — Tools menu → Import GeoJSON (Feature or FeatureCollection).
- **Export** — Tools menu → Export GeoJSON, or open `/map/api/export.geojson`.
- **Photo** — choose a camera/gallery image in the form; it is resized to at most
  1600 px and stored under `data/photos/`.

Damage assessments appear when the category is **Damage**. They add structure,
occupancy, safety, estimated loss, and assessment-team fields to the entry.

## Data and backup

Everything is stored on this machine:

| Path | Contents |
| --- | --- |
| `data/map.sqlite3` | All features, notes, and assessment fields |
| `data/photos/` | Uploaded photos |
| `tiles/linn.pmtiles` | Offline basemap |
| `static/` | App, vendored libraries, fonts, sprites |

SQLite runs in WAL mode. For a consistent backup:

```bash
cd /home/eiedn/aredn-map
mkdir -p /home/eiedn/map-backups
sqlite3 data/map.sqlite3 ".backup '/home/eiedn/map-backups/map-$(date +%F-%H%M).sqlite3'"
tar -czf "/home/eiedn/map-backups/map-$(date +%F-%H%M).tar.gz" data/photos
```

To restore, stop the service, replace `data/map.sqlite3` and `data/photos/`, then
start the service. A GeoJSON export from the Tools menu is also a useful
human-readable snapshot of the features (but not photos).

## Basemap on a fresh checkout

`tiles/linn.pmtiles` and the `bin/pmtiles` tool are not part of the git
repository — `data/`, `tiles/`, and `bin/` are gitignored. To produce the
basemap for a new deployment, download the `pmtiles` binary for your platform
from <https://github.com/protomaps/go-pmtiles/releases> into `bin/`, then:

```bash
cd /home/eiedn/aredn-map
BIN=./bin/pmtiles
# Choose a build key from https://build-metadata.protomaps.dev/builds.json
$BIN extract "https://build.protomaps.com/20261210.pmtiles" tiles/linn.pmtiles \
  --bbox=-92.00,41.70,-91.20,42.30 --maxzoom=15 --download-threads=8 --overfetch=0.1
$BIN verify tiles/linn.pmtiles
```

Change `--bbox` to your county (`minlon,minlat,maxlon,maxlat`). This step needs
internet access once; everything afterwards runs offline.

## Updating the basemap

The tile archive was built from the Protomaps daily build for 2026-12-10 with
`bbox=-92.00,41.70,-91.20,42.30` and `maxzoom=15`. To refresh it later:

```bash
cd /home/eiedn/aredn-map
BIN=./bin/pmtiles
# Choose a build key from https://build-metadata.protomaps.dev/builds.json
$BIN extract "https://build.protomaps.com/20261210.pmtiles" /tmp/linn-new.pmtiles \
  --bbox=-92.00,41.70,-91.20,42.30 --maxzoom=15 --download-threads=8 --overfetch=0.1
$BIN verify /tmp/linn-new.pmtiles
mv /tmp/linn-new.pmtiles tiles/linn.pmtiles
systemctl restart eiedn-map
```

Replace the date in both URLs with the desired build. The archive is about 17 MB
for this bounding box. The extract covers a little more than Linn County, so
panning slightly outside the county still looks good.

## API

All endpoints are relative to the app root (`/` or `/map/`).

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `api/health` | Liveness check |
| GET | `api/event` | Currently active event + counts (or the latest one) |
| GET | `api/events` | All events with entry/unresolved counts |
| POST | `api/events` | Start an event (`{name, description?, started_by?}`) |
| POST | `api/events/{id}/stop` | Stop an event; 409 with an `unresolved` list if entries remain |
| GET | `api/events/{id}/timeline` | Event details + timeline entries |
| GET | `api/features` | GeoJSON FeatureCollection for the active (or `?event_id=`) event |
| GET | `api/features/{id}` | One feature |
| POST | `api/features` | Create a feature (requires an active event) |
| PUT | `api/features/{id}` | Replace a feature (refused for stopped events) |
| DELETE | `api/features/{id}` | Delete a feature (refused for stopped events) |
| POST | `api/import` | Import a Feature or FeatureCollection (goes to the active event) |
| POST | `api/photos` | Upload a base64 image data URL |
| GET | `api/export.geojson` | Download the event's features as GeoJSON |
| GET | `api/stats` | Counts by category and status for the event scope |

Example:

```bash
curl -X POST http://127.0.0.1:8090/api/features \
  -H 'Content-Type: application/json' \
  -d '{
    "type": "Feature",
    "geometry": {"type": "Point", "coordinates": [-91.6423, 42.0187]},
    "properties": {
      "title": "Tree down",
      "category": "hazard",
      "severity": "major",
      "status": "open",
      "description": "Blocking the northbound lane",
      "reporter": "NM5PB"
    }
  }'
```

## Troubleshooting

**Blank map / tiles do not render**

```bash
./bin/pmtiles verify tiles/linn.pmtiles
curl -I -H 'Range: bytes=0-127' http://127.0.0.1:8090/tiles/linn.pmtiles
```

A correct response is `206 Partial Content`. The PMTiles file must be served with
range support; the Python server and Apache proxy both preserve range headers.

**The list loads but the basemap is blank**

Check the browser console for `fonts/` or `sprites/` 404s. Those assets are
vendored under `static/fonts/` and `static/sprites/`.

**Stuck on "Loading offline map…" after an update**

Browsers that visited an older build may still have the old app shell cached by
the service worker, so a fixed `app.js` or `style.json` never reaches the page.
Current builds use a network-first service worker and a one-time self-repair
snippet, so the usual fix is simply to reload twice (or hard-reload with
Ctrl+Shift+R / Cmd+Shift+R). If it still hangs, the loading overlay now explains
what failed after a few seconds instead of spinning forever. To reset manually:
open DevTools → Application → Service Workers → Unregister, then reload.

**Service will not start**

```bash
journalctl -u eiedn-map -n 80 --no-pager
ss -lntp | grep 8090
```

Port `8090` must not already be used by a manual test instance.

**Map will not render in Chrome (WebGL error)**

Chrome shows "The map could not start in this browser … Failed to
initialize WebGL" while Firefox works. This happens when the client machine
has no real GPU (for example a VM with a virtual graphics card): WebGL then
needs a software renderer. Firefox ships one that works; Chrome no longer
falls back to
its built-in software WebGL (SwiftShader) unless it is explicitly
allowed. There is no chrome://flags entry for this in current Chrome;
use the policy or the launch switch:

```bash
# Machine-wide policy (persistent, applies to every Chrome launch):
sudo install -D -m 0644 /home/eiedn/aredn-map/chrome-enable-unsafe-swiftshader.json \
  /etc/opt/chrome/policies/managed/enable-unsafe-swiftshader.json

# Or per-launch:
google-chrome --enable-unsafe-swiftshader
```

After installing the policy, fully quit Chrome (close all windows) and
relaunch. Rendering is slower (software GL): the first map load takes
roughly 10–15 seconds on this machine, and panning is a bit sluggish
but usable.

**Apache returns 503**

Confirm the backend is running and the proxy modules are enabled:

```bash
curl http://127.0.0.1:8090/api/health
apache2ctl -M | grep proxy
```

## Later phases

- Windows field client and Android/iOS packaging.
- Optional authentication / edit history for less-trusted networks.
- HTTPS for the map (needed for installable PWA behavior and browser geolocation
  on most browsers).
- Offline tile caching in the browser for full disconnected use away from the LAN.
- More GIS layers (parcels, flood zones, road closures) if local data is available.

## License

The application code is released under the MIT License — see `LICENSE`.
Basemap data © OpenStreetMap contributors (ODbL); basemap build by Protomaps.
