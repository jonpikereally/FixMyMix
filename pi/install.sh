#!/bin/bash
# Installs or updates FixMyMix on a 64-bit Raspberry Pi running alongside MixingSurface.
#
# Works whether you copied the whole repo (and run `sudo bash pi/install.sh`) or
# staged package.json, src/, public/, scripts/, install.sh, fixmymix.service, and
# fixmymix-save together in one folder (and run `sudo bash install.sh`).
#
#   sudo bash install.sh            install or update FixMyMix
#   sudo bash install.sh --cert     create self-signed HTTPS cert (for Web MIDI) and save
#   sudo bash install.sh --remove   stop and remove app files; data in /var/lib/fixmymix stays
#
# Existing files in /var/lib/fixmymix and /etc/fixmymix.env are never overwritten.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

NAME=fixmymix
APP_DIR=/opt/$NAME
DATA_DIR=/var/lib/$NAME
ENV_FILE=/etc/$NAME.env
UNIT=/etc/systemd/system/$NAME.service
WANTED=/etc/systemd/system/multi-user.target.wants/$NAME.service
SAVE_BIN=/usr/local/sbin/$NAME-save
KEEP=/usr/local/sbin/mixingsurface-keep

stop() { echo "Stopped: $*" >&2; exit 1; }
is_ro() { [[ "$(findmnt -no FSTYPE /)" == overlay ]]; }

# Read an integer PORT setting from /etc/fixmymix.env without executing the file.
read_port() {
  local port=8080
  if [[ -f "$ENV_FILE" ]]; then
    local raw
    raw="$(grep -E '^[[:space:]]*PORT[[:space:]]*=' "$ENV_FILE" | tail -n 1 | cut -d= -f2- || true)"
    raw="${raw//\"/}"
    raw="${raw//\'/}"
    raw="${raw//[[:space:]]/}"
    [[ "$raw" =~ ^[0-9]+$ ]] && port="$raw"
  fi
  echo "$port"
}

find_node() {
  local bin
  bin="$(command -v node || true)"
  [[ -n "$bin" ]] || return 1
  readlink -f "$bin"
}

check_node_version() {
  local bin="$1" major
  major="$("$bin" -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
  [[ "$major" =~ ^[0-9]+$ && "$major" -ge 20 ]]
}

write_service_file() {
  local src="$1" dst="$2" node_bin="$3" line
  : > "$dst"
  while IFS= read -r line || [[ -n "$line" ]]; do
    if [[ "$line" == ExecStart=* ]]; then
      printf 'ExecStart=%s %s/src/server.js\n' "$node_bin" "$APP_DIR" >> "$dst"
    else
      printf '%s\n' "$line" >> "$dst"
    fi
  done < "$src"
  chmod 644 "$dst"
}

[[ $EUID -eq 0 ]] || stop "run it with sudo."

if [[ "${1:-}" == --remove ]]; then
  is_ro && stop "the system is read-only. Turn MixingSurface's readonly.sh off first."
  systemctl disable --now "$NAME" 2>/dev/null || true
  rm -rf "$APP_DIR" "$APP_DIR.new" "$APP_DIR.old"
  rm -f "$UNIT" "$SAVE_BIN"
  systemctl daemon-reload
  sync
  echo "FixMyMix is off this Raspberry Pi. Data stays in $DATA_DIR and $ENV_FILE."
  exit 0
fi

if [[ "${1:-}" == --cert ]]; then
  [[ -f "$APP_DIR/src/tls.js" ]] || stop "install FixMyMix first."
  [[ -d "$DATA_DIR" ]] || stop "$DATA_DIR does not exist."
  command -v openssl >/dev/null 2>&1 || {
    if is_ro; then
      stop "openssl is not installed. Turn readonly.sh off, run: sudo apt-get update && sudo apt-get install -y openssl"
    fi
    stop "openssl is not installed. Run: sudo apt-get update && sudo apt-get install -y openssl"
  }
  NODE_BIN="$(find_node)" || stop "node is not installed."
  check_node_version "$NODE_BIN" || stop "Node.js 20+ is required (found $("$NODE_BIN" -v 2>/dev/null || echo unknown))."
  runuser -u "$NAME" -- "$NODE_BIN" --input-type=module -e '
    import { createCertificate, loadTls } from "file:///opt/fixmymix/src/tls.js";
    const dir = process.argv[1];
    if (loadTls(dir)) console.log(`A certificate already exists in ${dir}. Delete key.pem and cert.pem there to make a new one.`);
    else { const f = await createCertificate(dir); console.log(`Wrote ${f.cert} and ${f.key}.`); }
  ' "$DATA_DIR"
  systemctl restart "$NAME"
  sleep 2
  [[ ! -x "$SAVE_BIN" ]] || "$SAVE_BIN"
  exit 0
fi

[[ $# -eq 0 ]] || stop "unknown option: $1 (use none, --cert, or --remove)."
[[ "$(uname -m)" == aarch64 ]] || stop "this expects 64-bit Raspberry Pi OS (aarch64); found $(uname -m)."

# Support either flat staging or running from FixMyMix/pi/.
if [[ -f "$SCRIPT_DIR/package.json" && -d "$SCRIPT_DIR/src" && -d "$SCRIPT_DIR/public" && -d "$SCRIPT_DIR/scripts" ]]; then
  APP_SRC="$SCRIPT_DIR"
elif [[ -f "$SCRIPT_DIR/../package.json" && -d "$SCRIPT_DIR/../src" && -d "$SCRIPT_DIR/../public" && -d "$SCRIPT_DIR/../scripts" ]]; then
  APP_SRC="$(cd "$SCRIPT_DIR/.." && pwd)"
else
  stop "could not find package.json, src/, public/, and scripts/ beside this script or one folder up."
fi
[[ -f "$SCRIPT_DIR/fixmymix.service" && -f "$SCRIPT_DIR/fixmymix-save" ]] || stop "fixmymix.service and fixmymix-save must be beside install.sh."

NODE_BIN="$(find_node)" || {
  if is_ro; then
    stop "Node.js is not installed. Turn readonly.sh off (reboot), run: sudo apt-get update && sudo apt-get install -y nodejs openssl, then re-run install.sh."
  fi
  stop "Node.js is not installed. Run: sudo apt-get update && sudo apt-get install -y nodejs openssl"
}
if ! check_node_version "$NODE_BIN"; then
  VER="$("$NODE_BIN" -v 2>/dev/null || echo unknown)"
  if is_ro; then
    stop "Node.js 20+ is required (found $VER). Turn readonly.sh off, upgrade Node.js to 20+, then re-run install.sh."
  fi
  stop "Node.js 20+ is required (found $VER). Install Node.js 20+ first."
fi

# First-time setup writes /etc/passwd, /etc/group, and the systemd enable symlink,
# which must happen while the SD card is writable.
if is_ro; then
  if ! id -u "$NAME" >/dev/null 2>&1 || [[ ! -e "$WANTED" ]]; then
    stop "first-time install needs the system writable (for user creation and enabling at boot). Turn MixingSurface's readonly.sh off first, then re-run install.sh."
  fi
fi

if ! id -u "$NAME" >/dev/null 2>&1; then
  useradd --system --user-group --no-create-home --home-dir "$DATA_DIR" --shell /usr/sbin/nologin "$NAME"
fi

runuser -u "$NAME" -- "$NODE_BIN" -v >/dev/null 2>&1 || stop "user '$NAME' cannot run $NODE_BIN. Install Node.js system-wide (e.g. via apt, not under a home directory)."

# Stage and verify the new copy before touching /opt/fixmymix.
rm -rf "$APP_DIR.new" "$APP_DIR.old"
mkdir -p "$APP_DIR.new"
cp -r "$APP_SRC/package.json" "$APP_SRC/src" "$APP_SRC/public" "$APP_SRC/scripts" "$APP_DIR.new/"
[[ ! -d "$APP_SRC/docs" ]] || cp -r "$APP_SRC/docs" "$APP_DIR.new/"
find "$APP_DIR.new" -name '.DS_Store' -delete
chown -R root:root "$APP_DIR.new"
find "$APP_DIR.new" -type d -exec chmod 755 {} +
find "$APP_DIR.new" -type f -exec chmod 644 {} +

for JS_FILE in "$APP_DIR.new"/src/*.js "$APP_DIR.new"/scripts/*.mjs "$APP_DIR.new"/public/js/*.js; do
  [[ -f "$JS_FILE" ]] || continue
  runuser -u "$NAME" -- "$NODE_BIN" --check "$JS_FILE" || { rm -rf "$APP_DIR.new"; stop "syntax check failed on $JS_FILE. Nothing was changed."; }
done
runuser -u "$NAME" -- "$NODE_BIN" --input-type=module -e "import { Store } from 'file://$APP_DIR.new/src/state.js'; new Store();" || {
  rm -rf "$APP_DIR.new"
  stop "smoke import failed. Nothing was changed."
}

HAD_OLD=0
rollback() {
  echo "Rolling back /opt/fixmymix..." >&2
  rm -rf "$APP_DIR" "$APP_DIR.new"
  if [[ "$HAD_OLD" -eq 1 && -d "$APP_DIR.old" ]]; then
    mv "$APP_DIR.old" "$APP_DIR"
    systemctl restart "$NAME" 2>/dev/null || true
  fi
}
trap 'rollback' ERR

if [[ -d "$APP_DIR" ]]; then
  HAD_OLD=1
  mv "$APP_DIR" "$APP_DIR.old"
fi
mv "$APP_DIR.new" "$APP_DIR"

mkdir -p "$DATA_DIR"
chown "$NAME:$NAME" "$DATA_DIR"
chmod 750 "$DATA_DIR"

CREATED_ENV=0
if [[ ! -f "$ENV_FILE" ]]; then
  CREATED_ENV=1
  cat > "$ENV_FILE" <<'EOF'
# Optional FixMyMix overrides. After editing, run:
#   sudo systemctl restart fixmymix
#   sudo fixmymix-save
#
# ADMIN_PASSCODE=1234
# PORT=8080
# FIXMYMIX_AUTO_CERT=1
# HOST=0.0.0.0
EOF
  chown "root:$NAME" "$ENV_FILE"
  chmod 640 "$ENV_FILE"
fi

install -m 755 "$SCRIPT_DIR/fixmymix-save" "$SAVE_BIN"
write_service_file "$SCRIPT_DIR/fixmymix.service" "$UNIT" "$NODE_BIN"

systemctl daemon-reload
systemctl enable --quiet "$NAME"
systemctl restart "$NAME"

# Poll /api/info (checking PORT..PORT+9 in case listenNearby stepped up).
BASE_PORT="$(read_port)"
HEALTH_OUT=""
for _ in $(seq 1 20); do
  if systemctl is-active --quiet "$NAME"; then
    HEALTH_OUT="$("$NODE_BIN" --input-type=module -e '
      const base = Number(process.argv[1]);
      for (let p = base; p < base + 10; p++) {
        try {
          const r = await fetch(`http://127.0.0.1:${p}/api/info`, { signal: AbortSignal.timeout(800) });
          if (!r.ok) continue;
          const j = await r.json();
          if (j && j.mode === "lan") { console.log(JSON.stringify({ port: p, ...j })); process.exit(0); }
        } catch {}
      }
      process.exit(1);
    ' "$BASE_PORT" 2>/dev/null || true)"
    [[ -n "$HEALTH_OUT" ]] && break
  fi
  sleep 0.5
done

if [[ -z "$HEALTH_OUT" ]]; then
  trap - ERR
  echo "FixMyMix did not answer /api/info on ports $BASE_PORT-$((BASE_PORT + 9)). Recent log:" >&2
  journalctl -u "$NAME" -n 25 --no-pager >&2 || true
  rollback
  exit 1
fi

trap - ERR
rm -rf "$APP_DIR.old"

# Persist app + unit + save helper + initial state/config if read-only overlay is on.
if is_ro && [[ -x "$KEEP" ]]; then
  "$KEEP" "$APP_DIR" "$UNIT" "$ENV_FILE" "$SAVE_BIN" "$DATA_DIR"
fi
sync

echo
echo "FixMyMix is running (Node $("$NODE_BIN" -v))."
echo "$HEALTH_OUT" | "$NODE_BIN" --input-type=module -e '
  import fs from "node:fs";
  const info = JSON.parse(fs.readFileSync(0, "utf8"));
  console.log(`  Port: ${info.port}`);
  if (Array.isArray(info.urls)) for (const u of info.urls) console.log(`  Performers: ${u}`);
  if (Array.isArray(info.httpsUrls) && info.httpsUrls.length) {
    for (const u of info.httpsUrls) console.log(`  HTTPS (MIDI): ${u}`);
  }
'
echo "  Admin / QR: http://$(hostname).local:$(echo "$HEALTH_OUT" | "$NODE_BIN" --input-type=module -e 'import fs from "node:fs"; console.log(JSON.parse(fs.readFileSync(0,"utf8")).port);')/admin  (and /join)"
if [[ "$CREATED_ENV" -eq 1 ]]; then
  echo "  Config overrides: $ENV_FILE (default passcode is 1234)"
fi
echo "  Remember: live taps stay in RAM while read-only is on. Run \"sudo fixmymix-save\" after changing roster, passcode, or certs."
if systemctl list-unit-files mixingsurface.service >/dev/null 2>&1; then
  echo "  MixingSurface status: $(systemctl is-active mixingsurface || true)"
fi
echo
free -h
