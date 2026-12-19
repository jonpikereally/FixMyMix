#!/bin/bash
# Sets up clean port-80 URLs on the show Raspberry Pi:
#   http://fixmymix.local       -> FixMyMix (127.0.0.1:$FIX_PORT)
#   http://mixingsurface.local  -> MixingSurface (moved to 127.0.0.1:8081)
#   http://<pi-ip>              -> MixingSurface
#   http://<pi-ip>:8080         -> FixMyMix (still works directly, used by /join QR)
#
# Run with read-only mode OFF (readonly.sh off), then turn readonly.sh on after verifying.
#
#   sudo bash setup-urls.sh            configure nginx + fixmymix.local mDNS + MS_WEB drop-in
#   sudo bash setup-urls.sh --remove   undo and return MixingSurface straight to port 80
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

MS_DROPIN_DIR=/etc/systemd/system/mixingsurface.service.d
MS_DROPIN=$MS_DROPIN_DIR/proxy.conf
MDNS_BIN=/usr/local/sbin/fixmymix-mdns
MDNS_UNIT=/etc/systemd/system/fixmymix-mdns.service
NGINX_AVAIL=/etc/nginx/sites-available/stage-proxy
NGINX_ENABLED=/etc/nginx/sites-enabled/stage-proxy
NGINX_DEFAULT=/etc/nginx/sites-enabled/default
NGINX_DEFAULT_TARGET=/etc/nginx/sites-available/default
FIX_ENV=/etc/fixmymix.env
MS_PROXY_PORT=8081

stop() { echo "Stopped: $*" >&2; exit 1; }
is_ro() { [[ "$(findmnt -no FSTYPE /)" == overlay ]]; }

read_fix_port() {
  local port=8080
  if [[ -f "$FIX_ENV" ]]; then
    local raw
    raw="$(grep -E '^[[:space:]]*PORT[[:space:]]*=' "$FIX_ENV" | tail -n 1 | cut -d= -f2- || true)"
    raw="${raw//\"/}"
    raw="${raw//\'/}"
    raw="${raw//[[:space:]]/}"
    [[ "$raw" =~ ^[0-9]+$ ]] && port="$raw"
  fi
  echo "$port"
}

check_http_status() {
  local host="$1" path="$2" expect="$3"
  node --input-type=module -e '
    import http from "node:http";
    const [host, path, expect] = process.argv.slice(1);
    const req = http.request({ host: "127.0.0.1", port: 80, path, headers: { Host: host }, timeout: 2000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => { body += c; });
      res.on("end", () => {
        if (res.statusCode !== 200) { console.error(`HTTP ${res.statusCode} for ${host}${path}`); process.exit(1); }
        if (expect && !body.includes(expect)) { console.error(`Unexpected body for ${host}${path}`); process.exit(1); }
        process.exit(0);
      });
    });
    req.on("timeout", () => { req.destroy(new Error("timeout")); });
    req.on("error", (e) => { console.error(e.message); process.exit(1); });
    req.end();
  ' "$host" "$path" "$expect"
}

[[ $EUID -eq 0 ]] || stop "run it with sudo."
is_ro && stop "the system is read-only. Run MixingSurface's readonly.sh off first (reboots), then re-run this script."

if [[ "${1:-}" == --remove ]]; then
  systemctl disable --now fixmymix-mdns 2>/dev/null || true
  rm -f "$MDNS_UNIT" "$MDNS_BIN"
  rm -f "$NGINX_ENABLED" "$NGINX_AVAIL"
  if [[ -f "$NGINX_DEFAULT_TARGET" && ! -e "$NGINX_DEFAULT" ]]; then
    ln -s "$NGINX_DEFAULT_TARGET" "$NGINX_DEFAULT"
  fi
  systemctl disable --now nginx 2>/dev/null || true
  rm -f "$MS_DROPIN"
  rmdir "$MS_DROPIN_DIR" 2>/dev/null || true
  systemctl daemon-reload
  if systemctl list-unit-files mixingsurface.service >/dev/null 2>&1; then
    systemctl restart mixingsurface
  fi
  sync
  echo "Removed fixmymix.local alias and nginx proxy. MixingSurface is back on port 80."
  exit 0
fi

[[ $# -eq 0 ]] || stop "unknown option: $1 (use none or --remove)."
[[ -f "$SCRIPT_DIR/fixmymix-mdns" && -f "$SCRIPT_DIR/fixmymix-mdns.service" ]] || stop "fixmymix-mdns and fixmymix-mdns.service must be beside setup-urls.sh."

for cmd in nginx avahi-publish ip node; do
  command -v "$cmd" >/dev/null 2>&1 || stop "$cmd is not installed. Run: sudo apt-get update && sudo apt-get install -y nginx avahi-utils"
done
systemctl list-unit-files mixingsurface.service >/dev/null 2>&1 || stop "mixingsurface.service was not found."
systemctl list-unit-files fixmymix.service >/dev/null 2>&1 || stop "fixmymix.service was not found. Install FixMyMix first."

FIX_PORT="$(read_fix_port)"
if [[ "$FIX_PORT" == "$MS_PROXY_PORT" ]]; then
  stop "FixMyMix is configured on port $MS_PROXY_PORT, which conflicts with MixingSurface's local proxy port."
fi
if ss -ltn | awk '{print $4}' | grep -qE "(^|:)${MS_PROXY_PORT}$"; then
  # Only fail if something other than an already-configured mixingsurface holds 8081.
  if [[ ! -f "$MS_DROPIN" ]]; then
    stop "port $MS_PROXY_PORT is already in use. Stop whatever uses it before running this script."
  fi
fi

TMP_NGINX="$(mktemp)"
cat > "$TMP_NGINX" <<EOF
# Managed by FixMyMix pi/setup-urls.sh.
# access_log is off so logs don't fill RAM when the Pi runs in read-only tmpfs mode.

server {
    listen 80;
    listen [::]:80;
    server_name fixmymix.local;
    client_max_body_size 1m;
    access_log off;
    error_log /var/log/nginx/error.log warn;

    location / {
        proxy_pass http://127.0.0.1:${FIX_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$http_host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_set_header Connection "";
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 24h;
        proxy_send_timeout 60s;
    }
}

server {
    listen 80 default_server;
    listen [::]:80 default_server;
    server_name mixingsurface.local _;
    client_max_body_size 1m;
    access_log off;
    error_log /var/log/nginx/error.log warn;

    location / {
        proxy_pass http://127.0.0.1:${MS_PROXY_PORT};
        proxy_http_version 1.1;
        proxy_set_header Host \$http_host;
        proxy_set_header Connection "";
        proxy_request_buffering on;
        proxy_buffering off;
        proxy_read_timeout 30s;
        proxy_send_timeout 30s;
    }
}
EOF

# Stage nginx config and validate BEFORE touching MixingSurface.
HAD_DEFAULT=0
[[ -L "$NGINX_DEFAULT" || -f "$NGINX_DEFAULT" ]] && HAD_DEFAULT=1
install -m 644 "$TMP_NGINX" "$NGINX_AVAIL"
rm -f "$TMP_NGINX"
ln -sf "$NGINX_AVAIL" "$NGINX_ENABLED"
rm -f "$NGINX_DEFAULT"

rollback() {
  echo "Rolling back proxy changes so MixingSurface stays on port 80..." >&2
  rm -f "$NGINX_ENABLED" "$NGINX_AVAIL"
  if [[ "$HAD_DEFAULT" -eq 1 && -f "$NGINX_DEFAULT_TARGET" ]]; then
    ln -sf "$NGINX_DEFAULT_TARGET" "$NGINX_DEFAULT"
  fi
  rm -f "$MS_DROPIN"
  rmdir "$MS_DROPIN_DIR" 2>/dev/null || true
  systemctl daemon-reload || true
  systemctl stop nginx 2>/dev/null || true
  systemctl restart mixingsurface 2>/dev/null || true
}
trap 'rollback' ERR

nginx -t

# Install mDNS publisher.
install -m 755 "$SCRIPT_DIR/fixmymix-mdns" "$MDNS_BIN"
install -m 644 "$SCRIPT_DIR/fixmymix-mdns.service" "$MDNS_UNIT"

# Move MixingSurface's settings page to 127.0.0.1:8081 via a drop-in so
# MixingSurface updates won't overwrite it.
mkdir -p "$MS_DROPIN_DIR"
cat > "$MS_DROPIN" <<EOF
[Service]
Environment=MS_WEB=127.0.0.1:${MS_PROXY_PORT}
EOF

systemctl daemon-reload
systemctl enable --quiet avahi-daemon
systemctl restart mixingsurface

# Wait for MixingSurface to release port 80 and bind 127.0.0.1:8081.
MS_READY=0
for _ in $(seq 1 20); do
  if ss -ltn | awk '{print $4}' | grep -qE "127\.0\.0\.1:${MS_PROXY_PORT}$"; then
    MS_READY=1
    break
  fi
  sleep 0.25
done
[[ "$MS_READY" -eq 1 ]] || { echo "MixingSurface did not bind 127.0.0.1:$MS_PROXY_PORT in time." >&2; false; }

systemctl enable --quiet nginx
systemctl restart nginx
systemctl enable --quiet fixmymix-mdns
systemctl restart fixmymix-mdns

sleep 1
check_http_status "mixingsurface.local" "/" ""
check_http_status "fixmymix.local" "/api/info" '"mode":"lan"'

trap - ERR
sync

echo
echo "Clean URLs are active:"
echo "  FixMyMix:      http://fixmymix.local  (also http://fixmymix.local:${FIX_PORT} and QR IP:${FIX_PORT})"
echo "  MixingSurface: http://mixingsurface.local"
echo
echo "Services:"
for s in mixingsurface fixmymix nginx fixmymix-mdns avahi-daemon; do
  echo "  $s: $(systemctl is-active "$s" || true)"
done
echo
free -h
