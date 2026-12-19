// A plain Node HTTP server for a laptop on the show Wi-Fi. `npm start` runs it
// from the terminal; the menu-bar app in desktop/ calls start() directly.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from './state.js';
import { Setups } from './setups.js';
import { History } from './history.js';
import { ERRORS, errorCode, withCode, ERRORS_DOC_URL } from '../public/js/errors.js';
import { createApi, errorResponse, ApiError } from './api.js';
import { createAuth, parseCookies, randomSecret, PASSCODE_PATTERN } from './auth.js';
import { loadTls, createCertificate } from './tls.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const MAX_BODY_BYTES = 256 * 1024; // a setup file for a big band is ~30 KB
export const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.mp4': 'video/mp4',
};

// Strict-Transport-Security is deliberately absent: LAN mode is plain HTTP and
// browsers ignore the header there. The hosted Worker (src/index.js) sets it.
export const SECURITY_HEADERS = {
  'Content-Security-Policy': [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "connect-src 'self'",
    "manifest-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
    "object-src 'none'",
  ].join('; '),
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=()',
  'Cache-Control': 'no-store',
};

const PAGES = { '/': 'index.html', '/stage': 'stage.html', '/admin': 'admin.html', '/join': 'join.html', '/report': 'report.html', '/errors': 'errors.html' };

// ---------------------------------------------------------------------------
// Persistence

function readJson(file, fallback, log) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') log(withCode(`Ignoring unreadable ${path.basename(file)}: ${error.message}`, errorCode('data_file_unreadable')));
    return fallback;
  }
}

// The passcode starts as a simple default: this runs on a private stage Wi-Fi
// and the lock exists to stop a performer wandering into the board by accident,
// not to resist an attacker. The admin can change it from Setup (persisted in
// config.json); ADMIN_PASSCODE overrides both at startup.
export const DEFAULT_PASSCODE = '1234';

function saveConfig(dataDir, config) {
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(config, null, 2), { mode: 0o600 });
}

function loadConfig(dataDir, passcodeOverride, log) {
  fs.mkdirSync(dataDir, { recursive: true });
  const stored = readJson(path.join(dataDir, 'config.json'), {}, log);
  const valid = (value) => PASSCODE_PATTERN.test(String(value ?? ''));
  // Only a passcode chosen in Setup is honoured; config files from early
  // builds carry a leftover random one that must not resurface.
  const chosen = stored.passcodeChosen === true && valid(stored.passcode);
  const config = {
    secret: typeof stored.secret === 'string' && stored.secret.length >= 32 ? stored.secret : randomSecret(),
    passcode: valid(passcodeOverride) ? String(passcodeOverride) : chosen ? String(stored.passcode) : DEFAULT_PASSCODE,
    passcodeChosen: chosen,
  };
  if (config.secret !== stored.secret || config.passcode !== stored.passcode || config.passcodeChosen !== stored.passcodeChosen) saveConfig(dataDir, config);
  return config;
}

function createPersister(source, file, log) {
  let timer = null;
  let writing = Promise.resolve();
  const flush = () => {
    clearTimeout(timer);
    timer = null;
    const snapshot = source.snapshot();
    writing = writing
      .then(() => fsp.writeFile(`${file}.tmp`, JSON.stringify(snapshot)))
      .then(() => fsp.rename(`${file}.tmp`, file))
      .catch((error) => log(withCode(`Could not save ${path.basename(file)}: ${error.message}`, errorCode('save_failed'))));
    return writing;
  };
  const unsubscribe = source.subscribe(() => {
    if (!timer) timer = setTimeout(flush, 250);
  });
  return { flush, stop: () => { unsubscribe(); clearTimeout(timer); } };
}

// ---------------------------------------------------------------------------
// HTTP plumbing

function send(res, status, body, headers = {}) {
  res.writeHead(status, { ...SECURITY_HEADERS, ...headers });
  res.end(body);
}

function sendJson(res, { status, json, headers = {} }) {
  send(res, status, JSON.stringify(json), { 'Content-Type': CONTENT_TYPES['.json'], ...headers });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new ApiError(413, 'Request body too large.', 'too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch {
        reject(new ApiError(400, 'Body must be JSON.', 'bad_json'));
      }
    });
    req.on('error', reject);
  });
}

async function serveStatic(req, res, urlPath) {
  const relative = PAGES[urlPath] ?? urlPath.replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, relative);
  if (!file.startsWith(PUBLIC_DIR + path.sep)) throw new ApiError(404, 'Page not found.', 'page_not_found');
  let data;
  try {
    data = await fsp.readFile(file);
  } catch {
    throw new ApiError(404, 'Page not found.', 'page_not_found');
  }
  const type = CONTENT_TYPES[path.extname(file)] ?? 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Accept-Ranges': 'bytes' };
  const range = req.headers.range;
  if (range && data.length > 0) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (match && (match[1] !== '' || match[2] !== '')) {
      let start;
      let end;
      if (match[1] === '') {
        const suffix = Number(match[2]);
        start = Math.max(0, data.length - suffix);
        end = data.length - 1;
      } else {
        start = Number(match[1]);
        end = match[2] === '' ? data.length - 1 : Math.min(Number(match[2]), data.length - 1);
      }
      if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= data.length) {
        send(res, 416, '', { ...headers, 'Content-Range': `bytes */${data.length}`, 'Content-Length': '0' });
        return;
      }
      send(res, 206, data.subarray(start, end + 1), {
        ...headers,
        'Content-Range': `bytes ${start}-${end}/${data.length}`,
        'Content-Length': String(end - start + 1),
      });
      return;
    }
  }
  send(res, 200, data, { ...headers, 'Content-Length': String(data.length) });
}

function attachStream(hub, req, res, memberId) {
  res.writeHead(200, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/event-stream; charset=utf-8',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const detach = hub.attach((chunk) => res.write(chunk), { memberId, end: () => res.end() });
  req.on('close', detach);
}

export function createRequestListener({ api, log, info }) {
  return async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/api/info') return sendJson(res, { status: 200, json: { version: VERSION, mode: 'lan', devices: api.hub.size(), ...info() } });
      if (url.pathname.startsWith('/api/')) {
        const result = await api.handle({
          method: req.method,
          path: url.pathname.slice('/api'.length),
          query: Object.fromEntries(url.searchParams),
          cookies: parseCookies(req.headers.cookie),
          ip: req.socket.remoteAddress ?? 'unknown',
          json: () => readBody(req),
        });
        if (result.sse) return attachStream(api.hub, req, res, result.memberId);
        if (result.body !== undefined) return send(res, result.status, result.body, result.headers);
        return sendJson(res, result);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new ApiError(405, 'Method not allowed.', 'method_not_allowed');
      await serveStatic(req, res, url.pathname);
    } catch (error) {
      const response = errorResponse(error, log);
      // A person who typed a wrong address gets a readable line, not JSON.
      if (!url.pathname.startsWith('/api/')) {
        return send(res, response.status, `FixMyMix: ${withCode(response.json.error, response.json.errorCode)}\n${response.json.help}\n\nEvery error code: /errors on this server, or ${ERRORS_DOC_URL}\n`, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      sendJson(res, response);
    }
  };
}

export function lanAddresses() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses;
}

// ---------------------------------------------------------------------------
// Startup

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });
}

/**
 * One port, both protocols. Newer iPhones try https:// first even for an
 * http:// QR code and only fall back if the https attempt is refused, so a
 * plain http port that answers the connection and then fails the handshake
 * leaves the phone on an error page. Here the first byte of each connection
 * decides: a TLS ClientHello (0x16) goes to the https server when there is a
 * certificate — and is dropped outright when there is not, which is the
 * "refused" the phone needs to fall back — and anything else goes to http.
 */
function createDualServer(listener, tls) {
  const plain = http.createServer(listener);
  const secure = tls ? https.createServer(tls, listener) : null;
  const sockets = new Set();
  const onConnection = (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.setTimeout(10_000, () => socket.destroy());
    socket.once('data', (first) => {
      socket.setTimeout(0);
      socket.pause();
      socket.unshift(first);
      if (first[0] === 0x16) {
        if (!secure) {
          // No certificate: answer the ClientHello with a proper fatal
          // handshake_failure alert, then close. A clean "this server does
          // not do TLS" is what browsers' https-first upgrades fall back from.
          socket.resume();
          socket.end(Buffer.from([0x15, 0x03, 0x01, 0x00, 0x02, 0x02, 0x28]));
          socket.once('end', () => socket.destroy());
          return;
        }
        secure.emit('connection', socket);
      } else {
        plain.emit('connection', socket);
      }
      process.nextTick(() => socket.resume());
    });
    socket.on('error', () => {});
  };
  const front = net.createServer(onConnection);
  // A second, IPv6-only listener on the same port so "localhost" (which
  // macOS resolves to ::1 first) is answered directly. Best effort: see
  // listenLoopback6().
  const front6 = net.createServer(onConnection);
  front.on('close', () => {
    front6.close();
    plain.close();
    secure?.close();
  });
  // Closing must not wait for idle keep-alive connections or live streams.
  const destroyAll = () => {
    for (const socket of sockets) socket.destroy();
    sockets.clear();
  };
  return { front, front6, plain, secure, hasTls: Boolean(secure), destroyAll };
}

export const DEFAULT_PORT = 80;

/**
 * Port 80 first: the address is then just http://192.168.x.x, and a phone that
 * insists on trying https:// hits port 443 — closed — and falls back to http
 * without a warning page. If 80 is taken (AbleSet on the same Mac) or not
 * permitted (Linux without root), fall back to 8080 and walk up from there;
 * every address the app shows carries the real port, so nothing else needs
 * to know.
 */
function candidates(port) {
  const list = port === DEFAULT_PORT ? [80, 8080, 8081, 8082, 8083, 8084, 8085] : [];
  for (let p = port; p < port + 10; p++) if (!list.includes(p)) list.push(p);
  return list;
}

// The main listener is IPv4 only, on purpose. A dual-stack "::" bind looks
// tempting, but on macOS it succeeds even while another program (AbleSet)
// holds 0.0.0.0 on the same port — so the app would believe it owned port
// 80, advertise http://192.168.x.x, and every phone would land on AbleSet.
// Binding 0.0.0.0 is what reliably reports "in use".
async function listenNearby(server, port, host, log) {
  const ports = candidates(port);
  for (const [i, candidate] of ports.entries()) {
    try {
      await listen(server, candidate, host);
      if (candidate !== port) log(`Port ${port} is not available; using ${candidate} instead.`);
      return candidate;
    } catch (error) {
      const busy = error.code === 'EADDRINUSE' || error.code === 'EACCES';
      if (!busy || i === ports.length - 1) throw error;
      server.removeAllListeners('error');
    }
  }
  throw new Error('unreachable');
}

// "localhost" resolves to ::1 first on macOS; without an IPv6 listener every
// local request tries that, fails, and falls back to 127.0.0.1 — slow and
// occasionally lossy. So add an IPv6-only listener on the same port, bound to
// the loopback only (never the wildcard, see above). Skipped quietly where
// IPv6 is off or something else has ::1 on that port.
async function listenLoopback6(server, port) {
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen({ port, host: '::1', ipv6Only: true }, resolve);
    });
    server.removeAllListeners('error');
    server.on('error', () => {});
    return true;
  } catch {
    server.removeAllListeners('error');
    return false;
  }
}

/**
 * Starts the LAN server. Resolves once it is listening. The one port answers
 * both http and https: a self-signed certificate is created on first start
 * (openssl), so a phone that insists on https:// still reaches the app —
 * behind Safari's one-time certificate prompt — instead of a dead end, and
 * laptops with MIDI controllers get the secure page they need. Port 443 is
 * deliberately not served: on port 80 that leaves the phone's https attempt
 * with nothing to connect to, which is what it silently falls back from.
 * @returns {Promise<{ port: number, httpsPort: number|null, urls: string[], httpsUrls: string[], passcode: string, dataDir: string, close: () => Promise<void> }>}
 */
export async function start({
  port = Number(process.env.PORT) || DEFAULT_PORT,
  host = process.env.HOST || '0.0.0.0',
  autoCert = process.env.FIXMYMIX_AUTO_CERT !== '0',
  dataDir = process.env.FIXMYMIX_DATA_DIR || path.join(ROOT, 'data'),
  passcode = process.env.ADMIN_PASSCODE,
  log = console.log,
} = {}) {
  const config = loadConfig(dataDir, passcode, log);
  const store = new Store(readJson(path.join(dataDir, 'state.json'), {}, log));
  if (!store.members.length) store.quickSetup(4, 4);
  const persister = createPersister(store, path.join(dataDir, 'state.json'), log);
  const setups = new Setups(readJson(path.join(dataDir, 'setups.json'), [], log));
  const setupsPersister = createPersister(setups, path.join(dataDir, 'setups.json'), log);
  const history = new History(readJson(path.join(dataDir, 'history.json'), [], log));
  const historyPersister = createPersister(history, path.join(dataDir, 'history.json'), log);
  store.subscribeEvents((event) => history.record(event));
  const auth = createAuth(config);
  const api = createApi({
    store,
    auth,
    setups,
    history,
    onCredentials: (credentials) => {
      saveConfig(dataDir, { ...credentials, passcodeChosen: true });
      log('Admin passcode changed.');
    },
  });
  // Filled in once the ports are known; /api/info reports them so the join
  // page can draw a QR code of the address performers should open.
  let addresses = () => ({ urls: [], httpsUrls: [] });
  const listener = createRequestListener({ api, log, info: () => addresses() });

  let tls = loadTls(dataDir);
  if (!tls && autoCert) {
    try {
      await createCertificate(dataDir);
      tls = loadTls(dataDir);
      log('Created a self-signed certificate; https:// is on.');
    } catch (error) {
      log(withCode(`No https (${error.message}).`, errorCode('no_https')));
    }
  }
  const server = createDualServer(listener, tls);
  await listenNearby(server.front, port, host, log);
  const actualPort = server.front.address().port;
  if (host === '0.0.0.0') await listenLoopback6(server.front6, actualPort);

  const hosts = () => {
    const ips = lanAddresses();
    return ips.length ? ips : ['localhost'];
  };
  const httpsPort = server.hasTls ? actualPort : null;

  const urls = () => hosts().map((ip) => `http://${ip}${actualPort === 80 ? '' : `:${actualPort}`}`);
  // https keeps the explicit port even on 80: https://host would mean 443.
  const httpsUrls = () => (httpsPort ? hosts().map((ip) => `https://${ip}:${httpsPort}`) : []);
  addresses = () => ({ urls: urls(), httpsUrls: httpsUrls() });

  return {
    port: actualPort,
    httpsPort,
    get passcode() {
      return auth.passcode;
    },
    dataDir,
    devices: () => api.hub.size(),
    get urls() {
      return urls();
    },
    get httpsUrls() {
      return httpsUrls();
    },
    async close() {
      api.hub.close();
      persister.stop();
      setupsPersister.stop();
      historyPersister.stop();
      await new Promise((resolve) => {
        server.front.close(resolve);
        server.destroyAll();
      });
      await Promise.all([persister.flush(), setupsPersister.flush(), historyPersister.flush()]);
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--version') || process.argv.includes('-v')) {
    console.log(VERSION);
    process.exit(0);
  }
  const running = await start().catch((error) => {
    const slug = error.code === 'EADDRINUSE' || error.code === 'EACCES' ? 'port_in_use' : 'server_start_failed';
    console.error(`\n  FixMyMix could not start: ${withCode(error.message, errorCode(slug))}\n  ${ERRORS[slug].help}\n`);
    process.exit(1);
  });
  console.log('');
  console.log('  FixMyMix is running.');
  console.log('');
  console.log('  Performers open one of these on the same Wi-Fi:');
  for (const url of running.urls) console.log(`    ${url}`);
  console.log(`  QR code for them to scan: http://localhost${running.port === 80 ? '' : `:${running.port}`}/join`);
  if (running.httpsUrls.length) {
    console.log('');
    console.log('  For MIDI controllers on other laptops (accept the certificate once):');
    for (const url of running.httpsUrls) console.log(`    ${url}`);
  }
  console.log('');
  console.log(`  Admin passcode: ${running.passcode}`);
  console.log('  (Set ADMIN_PASSCODE to choose your own.)');
  console.log('');
  const shutdown = () => running.close().finally(() => process.exit(0));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
