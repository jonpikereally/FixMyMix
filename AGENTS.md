# FixMyMix

## 1. What this is

On-stage monitor mix request board for performers and engineers on a private show Wi-Fi — no internet needed while running. Performers tap more/less, swipe, hold `+` for priority "can't hear" alerts, or send optional messages; the engineer clears requests on `/admin`, reviews the show log / CSV / printable report, saves band setups by name, and phones vibrate and flash green. If the server stops, the mix itself is untouched.

## 2. Where it runs

| | |
|---|---|
| Production | Mac menu-bar app (`desktop/`, Electron, Apple silicon, self-updating), plain Node.js terminal server (`npm start`), or Raspberry Pi (`pi/`) |
| Staging | None |
| Pi / appliance | Raspberry Pi OS Lite 64-bit (`aarch64`, Debian 13), systemd unit `fixmymix.service`, app in `/opt/fixmymix`, data in `/var/lib/fixmymix`, optional read-only `overlayroot=tmpfs` (live taps stay in RAM; persist roster, saved setups, history, passcode, and TLS certs manually via `sudo fixmymix-save`) |
| Ports / `.local` | Dual HTTP/HTTPS on one port (`80` default, falling back to `8080+`; `FIXMYMIX_AUTO_CERT=1`); `pi/setup-urls.sh` optionally serves `http://fixmymix.local` on port `80` via `nginx` + `fixmymix-mdns` while routing a companion MixingSurface instance on `127.0.0.1:8081` |
| Repo | `github.com/jonpikereally/FixMyMix`, default branch `main` |
| Local copy | Working copy under `Vibecoding/Mac Apps/FixMyMix/` (never push directly from a cloud-synced `.git` folder; push from a temp clone) |

## 3. Requirements

- Node.js 20+ (CI uses Node 22; zero runtime npm dependencies; `electron` and `@electron/packager` are devDependencies only for the Mac app).
- Optional `openssl` for generating a self-signed HTTPS cert (auto-created on first start when `FIXMYMIX_AUTO_CERT=1`, or via `install.sh --cert`).
- Optional on Pi: `nginx` and `avahi-utils` (only for `pi/setup-urls.sh` clean port-80 `.local` URLs).

## 4. Build, test, deploy

Run unit tests:

```bash
npm test
```

Syntax-check server, client, desktop, and Pi scripts:

```bash
for f in src/*.js scripts/*.mjs public/js/*.js desktop/*.js; do node --check "$f"; done
```

```bash
bash -n pi/install.sh pi/fixmymix-save pi/fixmymix-mdns pi/setup-urls.sh desktop/scripts/release.sh
```

Run locally from the terminal:

```bash
npm start
```

Regenerate the public error-code doc after changing `public/js/errors.js`:

```bash
npm run errors:doc
```

Package the Mac app (build outside cloud-synced folders such as Dropbox or iCloud):

```bash
FIXMYMIX_APP_OUT="$HOME/Desktop" npm run app:package
```

Pi deploy and updates are manual — see `pi/README.md`. First-time Pi installs (installing `nodejs`, creating the `fixmymix` user, enabling systemd, running `setup-urls.sh`) require read-only `overlayroot` mode **off**. App updates (`src/`, `public/`, `scripts/`, `docs/`, `package.json`, `pi/install.sh`) work with read-only mode **on** and sync `/opt/fixmymix` to `/media/root-ro` via `mixingsurface-keep`. Mark the project folder **Make available offline** before copying from a cloud-synced folder.

Bump `version` in `package.json` (and `package-lock.json`) for each release; `.github/workflows/release.yml` tags `v<version>`, builds the Apple-silicon DMG + updater zip, and publishes the release.

## 5. Error codes (required)

Every error a person can see must carry a code so it can be troubleshot by pasting it into an LLM.

- Codes live in one table, `public/js/errors.js` (shared by the server, the pages, and the menu-bar app). Format `FMM-<area letter><two digits>`; never reuse or renumber a code — add a new one.
- Server: `throw new ApiError(status, message, 'slug')` or `new StoreError('slug', message)`; responses then carry `errorCode` and `help`.
- Every error text also has hover text (`title`) pointing to the error list page, plus a visible Help link to `/errors#<code>` for touch screens.
- Pages: show errors with `showError(errorOrSlug)` (popups) or `renderError(element, errorOrSlug)` (inline text) from `net.js`; both add the code, the hover text, and the Help link. Never `toast(..., { error: true })`, never format an error by hand with `withCode()` / `describeError()` in a page, throw `codedError('slug')` (never `new Error()`). Static error text in HTML needs `data-error-code`, `title=errorTitle(code)`, and a Help link.
- Menu-bar app and log lines: `withCode(message, ERRORS.slug.code)` / `describeError(error)`; menu items showing an error get a `toolTip` pointing to the list.
- The public list is `docs/ERRORS.md` (`ERRORS_DOC_URL`), with one heading per code so `helpUrl(code)` links to it. The app serves the same list offline at `/errors`. Never put the admin passcode or other secrets in error text or help.
- After changing the table, run `npm run errors:doc` to regenerate `docs/ERRORS.md`.
- `test/errors.test.js` fails on an unknown slug, an `ApiError` without a slug, an uncoded toast, hand-formatted or hover-less error text in pages or HTML, `new Error()` in pages/updater, or a stale `docs/ERRORS.md`.

## 6. Secrets and config

Never commit secrets, certs (`key.pem`, `cert.pem`), or live `state.json`/`config.json`/`setups.json`/`history.json`.

| Name | Used for | Where it is set | If missing or wrong |
|---|---|---|---|
| `ADMIN_PASSCODE` | Forces 4–12 digit `/admin` passcode at startup | Env var or `/etc/fixmymix.env` on Pi | Uses passcode saved in `config.json`, or default `1234` |
| `PORT` | HTTP/HTTPS listen port (`80` default; `8080` on Pi unit) | Env var or `/etc/fixmymix.env` on Pi | Falls back to `8080` and walks up if busy |
| `HOST` | Bind interface (default `0.0.0.0`) | Env var or `/etc/fixmymix.env` on Pi | Defaults to `0.0.0.0` |
| `FIXMYMIX_AUTO_CERT` | Set to `0` to disable automatic self-signed TLS cert | Env var or `/etc/fixmymix.env` on Pi | Defaults to `1` (creates cert if `openssl` exists) |
| `FIXMYMIX_DATA_DIR` | Folder for `state.json`, `config.json`, `setups.json`, `history.json`, TLS cert | Env var (`/var/lib/fixmymix` in `fixmymix.service`) | Defaults to `./data` |
| Session `secret` | HMAC signing key for admin cookie | Auto-generated in `<dataDir>/config.json` (`0600`) | Regenerated on startup (logs out existing admin sessions) |

## 7. Health check

```bash
curl -sS http://127.0.0.1:8080/api/info
```

Good answer: JSON containing `"version"`, `"mode":"lan"`, `"devices"`, `"urls"`, and `"httpsUrls"` (`node src/server.js --version` also prints the version). On a Pi running both apps:

```bash
systemctl is-active fixmymix mixingsurface nginx fixmymix-mdns avahi-daemon && free -h
```

Common failures:
- Connection refused / inactive `fixmymix`: check `journalctl -u fixmymix -n 30 --no-pager`.
- `fixmymix.local` fails while `http://<pi-ip>:8080` works: check `fixmymix-mdns` and `avahi-daemon`, or remember some Android devices don't resolve `.local` (use the `/join` QR code, which encodes the numeric IP).
- Changes lost after Pi reboot: run `sudo fixmymix-save` after editing roster, setups, passcode, port, or certs while read-only mode is on.

## 8. Things that break, and how to fix them

- **Dropbox online-only placeholders (`Operation canceled` during `scp`):** mark `FixMyMix/` (especially `public/`) **Make available offline** before copying to the Pi.
- **Screen Wake Lock disabled on plain `http://`:** browsers expose `navigator.wakeLock` only on `https://` or `localhost`. All six pages (`/`, `/stage`, `/admin`, `/join`, `/errors`, `/report`) share a **Keep screen awake** toggle (`public/js/net.js`) that uses native Wake Lock on secure pages and falls back to a silent looping no-audio H.264 clip (`public/media/keepalive.mp4`) on plain HTTP after the first tap. Keep `'.mp4': 'video/mp4'`, `Content-Length` on `200`/`HEAD`, and HTTP `Range` (`206`/`416`) handling in `src/server.js` so iOS Safari loops it reliably.
- **CSP blocks inline scripts, inline styles, and `data:` media URLs:** keep scripts in `public/js/`, styles in `public/css/`, and media files under `public/media/`.
- **Installing `nginx` while another service holds port `80`:** stop the port-80 owner briefly before `apt-get install -y nginx avahi-utils`, or Debian's post-install script fails trying to bind port `80`.
- **Proxying to MixingSurface:** pass `Host $http_host` verbatim (matches `Origin` check), keep `proxy_request_buffering on` (MixingSurface rejects `Transfer-Encoding`), and keep `MS_WEB=127.0.0.1:8081` in a systemd drop-in (`/etc/systemd/system/mixingsurface.service.d/proxy.conf`), never in `mixingsurface.service`.
- **HTTPS on LAN:** self-signed certs show warnings on every new device and cause friction with iOS Home Screen web apps and `EventSource`. Keep plain `http://fixmymix.local` behind `nginx` for phones/tablets unless non-iOS Web MIDI is needed.

## 9. Do not

- Do not wire a `PathChanged` systemd unit to remount a read-only SD card on every `state.json` write (performer taps fire every 250 ms).
- Do not install `electron` or run `npm install` on the Pi — the server has zero runtime dependencies.
- Do not give `fixmymix.service` higher CPU priority than real-time show control (`Nice=10` stays below MixingSurface's `Nice=-10`).
- Do not commit `data/state.json`, `data/config.json`, `data/setups.json`, `data/history.json`, `data/*.pem`, or personal paths/hostnames/LAN IPs.
- Do not push directly from a `.git` folder inside Dropbox — clone into a temp directory and push from there.
