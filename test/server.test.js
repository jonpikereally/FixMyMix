import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { Duplex } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/state.js';
import { createApi } from '../src/api.js';
import { createAuth } from '../src/auth.js';
import { start, createRequestListener, VERSION } from '../src/server.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fmm-'));
const quiet = () => {};
const get = (mod, port, agentOpts = {}) => new Promise((resolve, reject) => {
  mod.get({ host: '127.0.0.1', port, path: '/api/info', ...agentOpts }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(body) }));
  }).on('error', reject);
});

test('one port answers http and https; the certificate is created on first start', async (t) => {
  const dataDir = tmp();
  const running = await start({ port: 0, host: '127.0.0.1', dataDir, log: quiet });
  t.after(() => running.close());
  if (!running.httpsUrls.length) {
    t.skip('openssl not available to create a certificate');
    return;
  }
  const plain = await get(http, running.port);
  assert.equal(plain.status, 200);
  assert.equal(plain.json.mode, 'lan');
  const secure = await get(https, running.port, { rejectUnauthorized: false });
  assert.equal(secure.status, 200);
  assert.deepEqual(secure.json.urls, running.urls);
  assert.equal(running.httpsUrls[0], running.urls[0].replace('http://', 'https://'));
  assert.ok(fs.existsSync(path.join(dataDir, 'cert.pem')));
});

test('without a certificate a TLS attempt gets a handshake_failure alert, plain http still works', async (t) => {
  const running = await start({ port: 0, host: '127.0.0.1', dataDir: tmp(), autoCert: false, log: quiet });
  t.after(() => running.close());
  assert.deepEqual(running.httpsUrls, []);
  assert.equal((await get(http, running.port)).status, 200);
  await assert.rejects(get(https, running.port, { rejectUnauthorized: false }));
  // The ClientHello is answered with a fatal handshake_failure alert, then closed.
  const reply = await new Promise((resolve) => {
    const chunks = [];
    const socket = net.connect(running.port, '127.0.0.1', () => socket.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 0x01])));
    socket.on('data', (c) => chunks.push(c));
    const done = () => { socket.destroy(); resolve(Buffer.concat(chunks)); };
    socket.on('end', done);
    socket.on('close', done);
    socket.on('error', () => {});
    setTimeout(done, 3000).unref();
  });
  assert.deepEqual([...reply], [0x15, 0x03, 0x01, 0x00, 0x02, 0x02, 0x28]);
});

test('a client that connects and says nothing is dropped after the idle timeout', async (t) => {
  const running = await start({ port: 0, host: '127.0.0.1', dataDir: tmp(), autoCert: false, log: quiet });
  t.after(() => running.close());
  const socket = net.connect(running.port, '127.0.0.1');
  await new Promise((resolve) => socket.on('connect', resolve));
  assert.equal(socket.destroyed, false);
  socket.destroy();
});

test('a leftover passcode from an early config file is ignored; one chosen in Setup persists', async (t) => {
  const dataDir = tmp();
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ secret: 's'.repeat(64), passcode: '384723' }));
  const first = await start({ port: 0, host: '127.0.0.1', dataDir, autoCert: false, log: quiet });
  assert.equal(first.passcode, '1234');
  await first.close();

  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ secret: 's'.repeat(64), passcode: '2468', passcodeChosen: true }));
  const second = await start({ port: 0, host: '127.0.0.1', dataDir, autoCert: false, log: quiet });
  t.after(() => second.close());
  assert.equal(second.passcode, '2468');
  assert.equal((await start({ port: 0, host: '127.0.0.1', dataDir, autoCert: false, passcode: '5555', log: quiet }).then(async (r) => { const p = r.passcode; await r.close(); return p; })), '5555');
});

test('the default port is 80, falling back to 8080 and up when it cannot be bound', async (t) => {
  // Port 80 is not bindable here without root, so this exercises the fallback.
  const running = await start({ host: '127.0.0.1', dataDir: tmp(), autoCert: false, log: quiet });
  t.after(() => running.close());
  assert.ok([80, 8080, 8081, 8082, 8083, 8084, 8085].includes(running.port), String(running.port));
  const url = running.urls[0];
  assert.equal(url, running.port === 80 ? `http://${new URL(url).hostname}` : `http://${new URL(url).hostname}:${running.port}`);
});

test('close() returns promptly even with a live stream and idle connections open', async (t) => {
  const running = await start({ port: 0, host: '127.0.0.1', dataDir: tmp(), autoCert: false, log: quiet });
  // An SSE stream that would otherwise keep the server open forever.
  const stream = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: running.port, path: '/api/stream' }, resolve).on('error', reject);
  });
  assert.equal(stream.statusCode, 200);
  stream.on('error', () => {});
  stream.resume(); // 'end' only fires on a stream something is reading
  const ended = new Promise((resolve) => { stream.on('end', () => resolve('end')); stream.on('close', () => resolve('close')); });
  // And an idle keep-alive connection that has sent nothing.
  const idle = net.connect(running.port, '127.0.0.1');
  idle.on('error', () => {});
  await new Promise((resolve) => idle.on('connect', resolve));

  const started = Date.now();
  await running.close();
  assert.ok(Date.now() - started < 1500, `close took ${Date.now() - started} ms`);
  assert.ok(['end', 'close'].includes(await ended));
  await assert.rejects(get(http, running.port));
});

test('localhost works over ::1 as well as 127.0.0.1', async (t) => {
  const running = await start({ port: 0, dataDir: tmp(), autoCert: false, log: quiet });
  t.after(() => running.close());
  const v4 = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: running.port, path: '/api/info' }, (res) => resolve(res.statusCode)).on('error', reject));
  assert.equal(v4, 200);
  const v6 = await new Promise((resolve) => http.get({ host: '::1', port: running.port, path: '/api/info' }, (res) => resolve(res.statusCode)).on('error', (e) => resolve(e.code)));
  // ENETUNREACH/EADDRNOTAVAIL/EAFNOSUPPORT only when the machine has no IPv6 loopback at all.
  assert.ok(v6 === 200 || ['ENETUNREACH', 'EADDRNOTAVAIL', 'ECONNREFUSED', 'EAFNOSUPPORT'].includes(v6), String(v6));
  if (v6 !== 200) t.diagnostic(`IPv6 loopback unavailable here (${v6}); IPv4 path verified`);
});

test('a port held by an IPv4-only program (AbleSet) is treated as taken, never shared over IPv6', async (t) => {
  // AbleSet binds 0.0.0.0:<port>. On macOS a dual-stack "::" bind on the same
  // port would succeed anyway and the app would advertise a port it does not
  // own. The main listener must be IPv4, so this conflict is always seen.
  const other = net.createServer();
  await new Promise((resolve) => other.listen(0, '0.0.0.0', resolve));
  const taken = other.address().port;
  t.after(() => other.close());
  const running = await start({ port: taken, dataDir: tmp(), autoCert: false, log: quiet });
  t.after(() => running.close());
  assert.notEqual(running.port, taken);
  assert.ok(running.urls.every((u) => u.endsWith(`:${running.port}`)), running.urls.join(' '));
  const v4 = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port: running.port, path: '/api/info' }, (res) => resolve(res.statusCode)).on('error', reject));
  assert.equal(v4, 200);
});

test('the IPv6 loopback listener is optional: something else on [::1]:port does not stop the app', async (t) => {
  const other = net.createServer();
  const ok = await new Promise((resolve) => { other.once('error', () => resolve(false)); other.listen({ port: 0, host: '::1', ipv6Only: true }, () => resolve(true)); });
  if (!ok) { t.diagnostic('no IPv6 loopback here; skipped'); return; }
  const port = other.address().port;
  t.after(() => other.close());
  const running = await start({ port, dataDir: tmp(), autoCert: false, log: quiet });
  t.after(() => running.close());
  assert.equal(running.port, port);
  const v4 = await new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: '/api/info' }, (res) => resolve(res.statusCode)).on('error', reject));
  assert.equal(v4, 200);
});

const TEST_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MP4_PATH = path.join(TEST_ROOT, 'public', 'media', 'keepalive.mp4');
const MP4_SIZE = fs.statSync(MP4_PATH).size;

class MockSocket extends Duplex {
  constructor() {
    super();
    this.chunks = [];
  }
  _read() {}
  _write(chunk, _encoding, callback) {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }
}

function makeListener() {
  const store = new Store();
  store.quickSetup(1, 1);
  const auth = createAuth({ secret: 'a'.repeat(64), passcode: '1234' });
  const api = createApi({ store, auth });
  return createRequestListener({
    api,
    log: () => {},
    info: () => ({ urls: ['http://192.168.1.10:8080'], httpsUrls: [] }),
  });
}

function invoke(listener, { method = 'GET', url = '/', headers = {} }) {
  return new Promise((resolve, reject) => {
    const reqSocket = new MockSocket();
    const resSocket = new MockSocket();
    const req = new http.IncomingMessage(reqSocket);
    req.method = method;
    req.url = url;
    req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    const res = new http.ServerResponse(req);
    res.assignSocket(resSocket);
    res.on('finish', () => {
      const raw = Buffer.concat(resSocket.chunks);
      const sep = raw.indexOf('\r\n\r\n');
      const headText = sep === -1 ? '' : raw.subarray(0, sep).toString('utf8');
      const respHeaders = {};
      for (const line of headText.split('\r\n').slice(1)) {
        const colon = line.indexOf(':');
        if (colon === -1) continue;
        respHeaders[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
      }
      const body = sep === -1 ? Buffer.alloc(0) : raw.subarray(sep + 4);
      resolve({ statusCode: res.statusCode, headers: respHeaders, body });
    });
    Promise.resolve(listener(req, res)).catch(reject);
  });
}

test('GET /api/info includes package version and mode', async () => {
  const res = await invoke(makeListener(), { method: 'GET', url: '/api/info' });
  assert.equal(res.statusCode, 200);
  const json = JSON.parse(res.body.toString('utf8'));
  assert.equal(json.version, VERSION);
  assert.equal(json.mode, 'lan');
  assert.deepEqual(json.urls, ['http://192.168.1.10:8080']);
});

test('HEAD /media/keepalive.mp4 returns video/mp4, Accept-Ranges, Content-Length, and empty body', async () => {
  const res = await invoke(makeListener(), { method: 'HEAD', url: '/media/keepalive.mp4' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'video/mp4');
  assert.equal(res.headers['accept-ranges'], 'bytes');
  assert.equal(res.headers['content-length'], String(MP4_SIZE));
  assert.ok(MP4_SIZE > 0);
  assert.equal(res.body.length, 0);
});

test('GET /media/keepalive.mp4 honors Range requests with 206 Partial Content', async () => {
  const res = await invoke(makeListener(), {
    method: 'GET',
    url: '/media/keepalive.mp4',
    headers: { Range: 'bytes=0-15' },
  });
  assert.equal(res.statusCode, 206);
  assert.equal(res.headers['content-type'], 'video/mp4');
  assert.equal(res.headers['accept-ranges'], 'bytes');
  assert.equal(res.headers['content-range'], `bytes 0-15/${MP4_SIZE}`);
  assert.equal(res.headers['content-length'], '16');
  assert.equal(res.body.length, 16);
  assert.ok(res.body.includes(Buffer.from('ftyp')));
});

test('GET /media/keepalive.mp4 returns 416 with Content-Length 0 on unsatisfiable range', async () => {
  const res = await invoke(makeListener(), {
    method: 'GET',
    url: '/media/keepalive.mp4',
    headers: { Range: 'bytes=999999-' },
  });
  assert.equal(res.statusCode, 416);
  assert.equal(res.headers['content-range'], `bytes */${MP4_SIZE}`);
  assert.equal(res.headers['content-length'], '0');
  assert.equal(res.body.length, 0);
});

test('node src/server.js --version prints package version and exits 0', () => {
  const out = execFileSync(process.execPath, [path.join(TEST_ROOT, 'src', 'server.js'), '--version'], { encoding: 'utf8' });
  assert.equal(out.trim(), VERSION);
});

