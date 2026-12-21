#!/usr/bin/env node
/* ─────────────────────────────────────────────────────────────────────
   Kovai's Brew Café — Print Bridge

   A tiny local service that lets the POS web page print straight to a
   receipt printer, with no print dialog and no paid software.

   The POS page builds the receipt as ESC/POS bytes and POSTs them here;
   the bridge forwards them, untouched, to
     • a network (LAN / Ethernet) printer, raw TCP port 9100, or
     • a printer installed on this computer (USB), as a RAW print job
       (Windows spooler, or CUPS on macOS / Linux).

   Zero dependencies: needs only Node.js 18+.

     node bridge.js            start (listens on 127.0.0.1:9123)
     node bridge.js --list     list the printers installed on this computer

   Settings (environment variables, or bridge.config.json beside this file):
     PORT             9123
     ALLOWED_ORIGINS  web origins allowed to print, comma separated
     TOKEN            optional shared secret; the POS must send it as X-Bridge-Token
   ───────────────────────────────────────────────────────────────────── */
'use strict';

const http         = require('http');
const net          = require('net');
const fs           = require('fs');
const os           = require('os');
const path         = require('path');
const crypto       = require('crypto');
const { execFile } = require('child_process');

const VERSION = '1.0.1';

/* ── settings ─────────────────────────────────────────────────────── */
function loadConfig() {
  let file = {};
  const p = path.join(__dirname, 'bridge.config.json');
  if (fs.existsSync(p)) {
    try { file = JSON.parse(fs.readFileSync(p, 'utf8')); }
    catch (e) { console.error(`bridge.config.json is not valid JSON: ${e.message}`); process.exit(1); }
  }
  const origins = process.env.ALLOWED_ORIGINS || file.allowedOrigins || [
    'https://kovaisbrewcafe.dharstec.com',
    'http://localhost:4200'
  ];
  return {
    port:    parseInt(process.env.PORT || file.port || 9123, 10),
    origins: (Array.isArray(origins) ? origins : String(origins).split(',')).map(s => s.trim()).filter(Boolean),
    token:   process.env.TOKEN || file.token || ''
  };
}
const CONFIG = loadConfig();

const MAX_BODY  = 1024 * 1024;  // 1 MB of JSON is far more than any receipt
const TCP_MS    = 8000;
const SPOOL_MS  = 30000;

/* ── helpers ──────────────────────────────────────────────────────── */
function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function corsHeaders(req) {
  const origin = req.headers.origin;
  const h = { Vary: 'Origin' };
  if (origin && (CONFIG.origins.includes('*') || CONFIG.origins.includes(origin))) {
    h['Access-Control-Allow-Origin']  = origin;
    h['Access-Control-Allow-Methods'] = 'GET, POST, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Content-Type, X-Bridge-Token';
    h['Access-Control-Max-Age']       = '600';
    // Chrome asks before a public site talks to this computer.
    if (req.headers['access-control-request-private-network'] === 'true') {
      h['Access-Control-Allow-Private-Network'] = 'true';
    }
  }
  return h;
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // curl / local tools
  return CONFIG.origins.includes('*') || CONFIG.origins.includes(origin);
}

function tokenOk(req) {
  if (!CONFIG.token) return true;
  const given = Buffer.from(String(req.headers['x-bridge-token'] || ''));
  const want  = Buffer.from(CONFIG.token);
  return given.length === want.length && crypto.timingSafeEqual(given, want);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error('Print job is too large'), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch { reject(Object.assign(new Error('Body must be JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}

/* Only printers on this computer's own network may be targeted, so the
   bridge can never be used to reach the wider internet. */
function isLanAddress(host) {
  if (host === 'localhost') return true;
  if (net.isIPv4(host)) {
    const [a, b] = host.split('.').map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
  }
  if (net.isIPv6(host)) {
    const h = host.toLowerCase();
    return h === '::1' || h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd');
  }
  return false;
}

/* ── printing ─────────────────────────────────────────────────────── */
function printToNetwork(host, port, data) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const fail = (msg) => { socket.destroy(); reject(new Error(msg)); };
    socket.setTimeout(TCP_MS, () => fail(`Printer ${host}:${port} did not answer (is it on and on the same network?)`));
    socket.on('error', e => fail(`Cannot reach printer ${host}:${port}: ${e.code || e.message}`));
    socket.on('connect', () => {
      socket.end(data, () => resolve());
    });
  });
}

function run(cmd, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        const msg = err.killed ? 'Windows timed out. Check the print queue before retrying.'
          : String(stderr || err.message).trim().split(/\r?\n/).slice(0, 3).join(' ').slice(0, 400);
        reject(new Error(msg || 'Printing failed'));
      } else {
        resolve(String(stdout));
      }
    });
  });
}

async function withTempFile(data, fn) {
  const file = path.join(os.tmpdir(), `kbc-receipt-${process.pid}-${crypto.randomBytes(6).toString('hex')}.bin`);
  fs.writeFileSync(file, data);
  try { return await fn(file); }
  finally { fs.rm(file, { force: true }, () => {}); }
}

function printToSystem(name, data) {
  return withTempFile(data, async (file) => {
    if (process.platform === 'win32') {
      const script = path.join(__dirname, 'windows', 'raw-print.ps1');
      const answer = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', script, '-PrinterName', name, '-Path', file], SPOOL_MS);
      if (answer.trim() !== 'ok') throw new Error('Windows did not confirm the RAW job. Check the print queue before retrying.');
      return;
    }
    return run('lp', ['-d', name, '-o', 'raw', file], SPOOL_MS);
  });
}

async function listPrinters() {
  if (process.platform === 'win32') {
    const out = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false); " +
      "Get-Printer | Select-Object Name, DriverName, PortName, @{Name='PrinterStatus';Expression={$_.PrinterStatus.ToString()}} | ConvertTo-Json -Compress"], 15000);
    const parsed = out.trim() ? JSON.parse(out) : [];
    return (Array.isArray(parsed) ? parsed : [parsed]).map(p => ({
      name: p.Name, driver: p.DriverName, port: p.PortName, status: String(p.PrinterStatus)
    }));
  }
  const out = await run('lpstat', ['-e'], 15000).catch(() => '');
  return out.split('\n').map(s => s.trim()).filter(Boolean).map(name => ({ name }));
}

/* ── HTTP ─────────────────────────────────────────────────────────── */
const server = http.createServer(async (req, res) => {
  const cors = corsHeaders(req);
  const url  = new URL(req.url, 'http://127.0.0.1');

  if (req.method === 'OPTIONS') {
    res.writeHead(originAllowed(req) ? 204 : 403, cors);
    return res.end();
  }
  if (!originAllowed(req)) {
    return send(res, 403, { ok: false, message: `Origin ${req.headers.origin} is not allowed. Add it to ALLOWED_ORIGINS.` }, cors);
  }
  if (!tokenOk(req)) {
    return send(res, 401, { ok: false, message: 'Wrong or missing bridge token' }, cors);
  }

  try {
    if (req.method === 'GET' && url.pathname === '/health') {
      return send(res, 200, { ok: true, name: 'kovais-print-bridge', version: VERSION, platform: process.platform }, cors);
    }

    if (req.method === 'GET' && url.pathname === '/printers') {
      return send(res, 200, { ok: true, printers: await listPrinters() }, cors);
    }

    if (req.method === 'POST' && url.pathname === '/print') {
      const body = await readJson(req);
      const data = Buffer.from(String(body.data || ''), 'base64');
      if (!data.length) return send(res, 400, { ok: false, message: 'Nothing to print (data must be base64 bytes)' }, cors);
      const copies  = Math.min(5, Math.max(1, parseInt(body.copies, 10) || 1));
      const printer = body.printer || {};
      const started = Date.now();

      for (let i = 0; i < copies; i++) {
        if (printer.type === 'network') {
          const host = String(printer.host || '').trim();
          const port = parseInt(printer.port, 10) || 9100;
          if (!isLanAddress(host)) {
            return send(res, 400, { ok: false, message: 'Network printer must be a local IP address, e.g. 192.168.1.50' }, cors);
          }
          await printToNetwork(host, port, data);
        } else if (printer.type === 'system') {
          const name = String(printer.name || '').trim();
          if (!name) return send(res, 400, { ok: false, message: 'Choose a printer' }, cors);
          await printToSystem(name, data);
        } else {
          return send(res, 400, { ok: false, message: 'printer.type must be "network" or "system"' }, cors);
        }
      }
      log(`printed ${data.length} bytes x${copies} to ${printer.type === 'network' ? `${printer.host}:${printer.port || 9100}` : printer.name} in ${Date.now() - started} ms`);
      return send(res, 200, { ok: true, bytes: data.length, copies }, cors);
    }

    send(res, 404, { ok: false, message: 'Not found' }, cors);
  } catch (err) {
    log('error:', err.message);
    send(res, err.status || 502, { ok: false, message: err.message }, cors);
  }
});

if (process.argv.includes('--list')) {
  listPrinters()
    .then(list => { console.table(list); process.exit(0); })
    .catch(err => { console.error(err.message); process.exit(1); });
} else {
  server.listen(CONFIG.port, '127.0.0.1', () => {
    log(`Kovai's Brew Café print bridge ${VERSION} listening on http://127.0.0.1:${CONFIG.port}`);
    log(`Allowed web origins: ${CONFIG.origins.join(', ')}${CONFIG.token ? ' (token required)' : ''}`);
  });
  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`Port ${CONFIG.port} is busy: the bridge is probably already running.`);
    } else {
      console.error(err.message);
    }
    process.exit(1);
  });
}
