# FixMyMix on the MixingSurface Raspberry Pi

Runs the dependency-free FixMyMix Node.js server alongside MixingSurface on a 64-bit Raspberry Pi 4 (1 GB RAM, Raspberry Pi OS Lite, read-only `overlayroot=tmpfs`).

- **No port conflict:** MixingSurface's settings page uses port `80`; FixMyMix serves dual HTTP/HTTPS on port `8080` (`FIXMYMIX_AUTO_CERT=1`), while `nginx` on port `80` routes `http://fixmymix.local` over plain HTTP with no certificate prompt.
- **Faders come first:** `fixmymix.service` runs at `Nice=10` (MixingSurface is `Nice=-10`) with `MemoryHigh=160M` / `MemoryMax=256M`.
- **Safe with the read-only SD card:** live taps during a show stay in RAM instead of remounting the card on every button press. Run `sudo fixmymix-save` after changing saved band setups (`setups.json`), show history (`history.json`), roster (`state.json`), passcode (`config.json`), port, or TLS certs in `/var/lib/fixmymix` so those persist across power cuts.

## First-time install

Run each command in its own terminal window on your computer (replace `<user>` and `<pi-host>` with your Pi login and hostname, e.g. `pi` and `mixingsurface`).

### 1. Turn read-only mode off on the Pi

If `readonly.sh` isn't already on the Pi, copy it from your `MixingSurface` checkout first:

```bash
scp <path-to-MixingSurface>/pi/readonly.sh <user>@<pi-host>.local:~/
```

Then turn read-only off (the Pi reboots and stays writable until step 6):

```bash
ssh -t <user>@<pi-host>.local 'sudo bash ~/readonly.sh off'
```

### 2. Install Node.js 20+ and OpenSSL

Wait ~1 minute after the reboot, then:

```bash
ssh -t <user>@<pi-host>.local 'sudo apt-get update && sudo apt-get install -y nodejs openssl && node -v'
```

Confirm `node -v` prints `v20` or higher. (If Debian's repo ever gives an older version, stop before installing FixMyMix and install Node 20+ first.)

### 3. Copy FixMyMix to the Pi

Create the staging folder on the Pi:

```bash
ssh <user>@<pi-host>.local 'mkdir -p ~/fixmymix-install'
```

No `npm install` or `electron` is needed — only the server files and `pi/` scripts (if this folder is in Dropbox/iCloud, mark it **Make available offline** first):

```bash
scp -r package.json src public scripts docs pi <user>@<pi-host>.local:~/fixmymix-install/
```

### 4. Run the installer

```bash
ssh -t <user>@<pi-host>.local 'sudo bash ~/fixmymix-install/pi/install.sh'
```

It creates the `fixmymix` user, installs to `/opt/fixmymix`, sets up `/var/lib/fixmymix` and `/etc/fixmymix.env`, starts the service on port `8080`, verifies `/api/info`, prints MixingSurface's status, and prints `free -h`.

### 5. Optional: passcode, HTTPS cert, and initial roster

- **Passcode or port:** edit `/etc/fixmymix.env` (uncomment `ADMIN_PASSCODE=...` or `PORT=...`), then `sudo systemctl restart fixmymix`.
- **HTTPS (only for Web MIDI on other devices):** with `openssl` installed and `FIXMYMIX_AUTO_CERT=1` (default), FixMyMix creates a self-signed certificate on first start and answers both HTTP and HTTPS on port `8080` (`https://<pi-host>.local:8080`). `install.sh --cert` creates the certificate manually if missing. For everyday phones/tablets, `http://fixmymix.local` (port `80` via `setup-urls.sh`) avoids certificate warnings.
  ```bash
  ssh -t <user>@<pi-host>.local 'sudo bash ~/fixmymix-install/pi/install.sh --cert'
  ```
- **Roster:** open `http://<pi-host>.local:8080/admin`, log in, and run Quick setup / name your members and channels.

### 6. Turn read-only mode back on

If `readonly.sh` is already prepared on this Pi, turn it back on (reboots):

```bash
ssh -t <user>@<pi-host>.local 'sudo bash ~/readonly.sh on'
```

## Day-to-day commands

- **Persist roster / passcode / cert changes** while read-only is on:
  ```bash
  ssh -t <user>@<pi-host>.local 'sudo fixmymix-save'
  ```
- **Update FixMyMix later** (works even with read-only on once first install is done): re-copy the files to `~/fixmymix-install` and run `sudo bash ~/fixmymix-install/pi/install.sh`.
- **Check logs:**
  ```bash
  ssh <user>@<pi-host>.local 'journalctl -u fixmymix -n 40 --no-pager'
  ```
- **Check both services and RAM:**
  ```bash
  ssh <user>@<pi-host>.local 'systemctl is-active mixingsurface fixmymix && free -h'
  ```
- **Remove FixMyMix** (with read-only off; keeps `/var/lib/fixmymix` and `/etc/fixmymix.env`):
  ```bash
  ssh -t <user>@<pi-host>.local 'sudo bash ~/fixmymix-install/pi/install.sh --remove'
  ```

## Clean `.local` URLs (Option 2: no `:8080`)

Makes **`http://fixmymix.local`** go to FixMyMix while **`http://mixingsurface.local`** (and the bare IP) still go to MixingSurface, with zero changes to either app's code. MixingSurface moves to `127.0.0.1:8081` via a systemd drop-in (`/etc/systemd/system/mixingsurface.service.d/proxy.conf`) so MixingSurface updates won't overwrite it, `nginx` routes port `80` by hostname, and `fixmymix-mdns` publishes `fixmymix.local` via Avahi alongside `mixingsurface.local`.

Run with read-only mode **off** (`readonly.sh off`), then turn `readonly.sh on` back on after confirming both URLs work. Stop `mixingsurface` briefly before installing `nginx` so Debian's `nginx` installer doesn't fail trying to bind port `80`:

```bash
ssh -t <user>@<pi-host>.local 'sudo systemctl stop mixingsurface && sudo apt-get update && sudo apt-get install -y nginx avahi-utils'
```

```bash
ssh -t <user>@<pi-host>.local 'sudo bash ~/fixmymix-install/pi/setup-urls.sh'
```

To undo and put MixingSurface straight back on port `80` (with read-only off):

```bash
ssh -t <user>@<pi-host>.local 'sudo bash ~/fixmymix-install/pi/setup-urls.sh --remove'
```

## Network notes

- Performer phones must be on the **same router/Wi-Fi** as the Pi, with **client/AP isolation off**.
- Some **Android** phones don't resolve `.local` reliably — the **`/join` QR code** (which uses the Pi's numeric IP and port `8080`) keeps working directly.
- Give the Pi a **DHCP reservation** on your show router so its IP (and FixMyMix QR code at `/join`, plus MixingSurface's fast power-cut reconnect) never changes.
- Wired Ethernet from the Pi to the travel router is steadier than Wi-Fi for both apps.
