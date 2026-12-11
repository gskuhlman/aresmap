#!/usr/bin/env bash
# Install the EIEDN field map as a systemd service and expose it at /map/.
# Run this manually with sudo:
#   sudo bash /home/eiedn/aredn-map/install-map-service.sh
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "This script must run as root. Use: sudo bash $0" >&2
  exit 1
fi

MAP_DIR="/home/eiedn/aredn-map"
APP_USER="eiedn"
APP_GROUP="eiedn"

if [ ! -f "$MAP_DIR/app.py" ]; then
  echo "Missing $MAP_DIR/app.py" >&2
  exit 1
fi
if [ ! -f "$MAP_DIR/tiles/linn.pmtiles" ]; then
  echo "Missing $MAP_DIR/tiles/linn.pmtiles" >&2
  exit 1
fi

# A manually started test server would prevent systemd from binding port 8090.
if command -v ss >/dev/null 2>&1 && ss -lnt 2>/dev/null | grep -qE '[:.]8090[[:space:]]'; then
  echo "Port 8090 is already in use. Stop the manual test server first" >&2
  echo "(Ctrl-C in that terminal), then run this installer again." >&2
  ss -lntp 2>/dev/null | grep -E '[:.]8090[[:space:]]' >&2 || true
  exit 1
fi

echo "==> Installing systemd unit"
install -m 0644 "$MAP_DIR/eiedn-map.service" /etc/systemd/system/eiedn-map.service
systemctl daemon-reload
systemctl enable eiedn-map.service
systemctl restart eiedn-map.service

echo "==> Waiting for the map service"
for _ in $(seq 1 20); do
  if curl -fsS --max-time 2 http://127.0.0.1:8090/api/health >/dev/null 2>&1; then
    break
  fi
  sleep 0.5
done
curl -fsS --max-time 3 http://127.0.0.1:8090/api/health || {
  echo "The map service did not become healthy. Check: journalctl -u eiedn-map -n 50" >&2
  exit 1
}
echo

echo "==> Installing Apache /map/ reverse proxy"
install -m 0644 "$MAP_DIR/apache-eiedn-map.conf" /etc/apache2/conf-available/eiedn-map.conf
a2enmod proxy proxy_http >/dev/null
a2enconf eiedn-map >/dev/null
apache2ctl configtest
systemctl reload apache2

echo "==> Installing polkit rule so 'eiedn' can restart the map without a password"
install -D -m 0644 "$MAP_DIR/polkit-eiedn-map.rules" /etc/polkit-1/rules.d/00-eiedn-map.rules

HOST="$(hostname -s)"
echo
echo "Done."
echo "  Direct:  http://${HOST}:8090/"
echo "  Apache:  http://${HOST}/map/"
echo
echo "Useful commands:"
echo "  systemctl status eiedn-map"
echo "  journalctl -u eiedn-map -f"
echo "  systemctl restart eiedn-map"
