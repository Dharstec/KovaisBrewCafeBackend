/* Black-box test: starts the bridge as a child process, sends a job to a
   fake LAN printer (a local TCP server) and checks the bytes arrive intact. */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');

const PORT = 39123;
const ORIGIN = 'https://pos.example.test';
let bridge;
let printer;
const received = [];

before(async () => {
  printer = net.createServer(sock => {
    const chunks = [];
    sock.on('data', c => chunks.push(c));
    sock.on('end', () => received.push(Buffer.concat(chunks)));
  });
  await new Promise(r => printer.listen(0, '127.0.0.1', r));

  bridge = spawn(process.execPath, [path.join(__dirname, 'bridge.js')], {
    env: { ...process.env, PORT: String(PORT), ALLOWED_ORIGINS: ORIGIN, TOKEN: 's3cret' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  await new Promise((resolve, reject) => {
    bridge.stdout.on('data', d => { if (String(d).includes('listening')) resolve(); });
    bridge.on('exit', code => reject(new Error(`bridge exited with ${code}`)));
  });
});

after(() => {
  bridge.kill();
  printer.close();
});

const call = (method, url, { headers = {}, body } = {}) =>
  fetch(`http://127.0.0.1:${PORT}${url}`, {
    method,
    headers: { Origin: ORIGIN, 'X-Bridge-Token': 's3cret', 'Content-Type': 'application/json', ...headers },
    body: body && JSON.stringify(body)
  });

test('health answers for an allowed origin with the token', async () => {
  const r = await call('GET', '/health');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('access-control-allow-origin'), ORIGIN);
  const health = await r.json();
  assert.equal(health.ok, true);
  assert.equal(health.name, 'kovais-print-bridge');
  assert.equal(health.version, require('./package.json').version);
});

test('preflight allows the origin and Chrome private-network access', async () => {
  const r = await call('OPTIONS', '/print', {
    headers: { 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Private-Network': 'true' } });
  assert.equal(r.status, 204);
  assert.equal(r.headers.get('access-control-allow-private-network'), 'true');
});

test('other web sites and missing tokens are refused', async () => {
  assert.equal((await call('GET', '/health', { headers: { Origin: 'https://evil.example' } })).status, 403);
  assert.equal((await call('GET', '/health', { headers: { 'X-Bridge-Token': 'wrong' } })).status, 401);
});

test('ESC/POS bytes reach a network printer unchanged, once per copy', async () => {
  const bytes = Buffer.from([0x1b, 0x40, 0x48, 0x69, 0x0a, 0x1d, 0x56, 0x42, 0x00]);
  const r = await call('POST', '/print', {
    body: { printer: { type: 'network', host: '127.0.0.1', port: printer.address().port }, data: bytes.toString('base64'), copies: 2 } });
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, bytes: bytes.length, copies: 2 });
  await new Promise(res => setTimeout(res, 100));
  assert.equal(received.length, 2);
  assert.deepEqual(received[0], bytes);
});

test('Windows reports the queue status and confirms only accepted jobs', async (t) => {
  // Run the real HTTP handler and temporary file path with a fake Windows spooler.
  // The child cannot invoke PowerShell or another program.
  const stub = `
    const tmpdir = require('os').tmpdir();
    require('os').tmpdir = () => tmpdir;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    require('child_process').execFile = (cmd, args, options, cb) => {
      if (cmd !== 'powershell.exe') throw new Error('Unexpected process');
      if (args.includes('-Command')) {
        return cb(null, JSON.stringify({Name:'POS-58-Series', PortName:'USB001', PrinterStatus:'Normal'}));
      }
      const name = args[args.indexOf('-PrinterName') + 1];
      const bytes = require('fs').readFileSync(args[args.indexOf('-Path') + 1]);
      if (bytes.toString('hex') !== '1b400a') throw new Error('Wrong receipt data');
      if (name === 'paused') return cb(new Error('fail'), '', 'Printer is paused');
      cb(null, name === 'POS-58-Series' ? 'ok' : '');
    };
    require('./bridge.js');
  `;
  const port = PORT + 1;
  const child = spawn(process.execPath, ['-e', stub], {
    cwd: __dirname, env: { ...process.env, PORT: String(port), ALLOWED_ORIGINS: ORIGIN, TOKEN: 'test' },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  t.after(() => child.kill());
  await new Promise((resolve, reject) => {
    child.stdout.on('data', d => { if (String(d).includes('listening')) resolve(); });
    child.on('exit', code => reject(new Error('Mock printer exited with code ' + code)));
  });
  const base = 'http://127.0.0.1:' + port;
  const headers = { Origin: ORIGIN, 'X-Bridge-Token': 'test', 'Content-Type': 'application/json' };
  const list = await (await fetch(base + '/printers', { headers })).json();
  assert.deepEqual(list.printers, [{name:'POS-58-Series', port:'USB001', status:'Normal'}]);
  for (const name of ['POS-58-Series', 'paused', 'unconfirmed']) {
    const result = await fetch(base + '/print', {
      method: 'POST', headers, body: JSON.stringify({ printer: {type:'system', name}, data: 'G0AK' })
    });
    const body = await result.json();
    if (name === 'POS-58-Series') {
      assert.deepEqual(body, { ok:true, bytes:3, copies:1 });
    } else {
      assert.equal(result.status, 502);
      assert.equal(body.ok, false);
      assert.match(body.message, name === 'paused' ? /paused/ : /did not confirm/);
    }
  }
});

test('only local-network printer addresses are accepted', async () => {
  const r = await call('POST', '/print', {
    body: { printer: { type: 'network', host: '8.8.8.8', port: 9100 }, data: 'G0A=' } });
  assert.equal(r.status, 400);
});

test('an unreachable printer gives a clear error', async () => {
  const r = await call('POST', '/print', {
    body: { printer: { type: 'network', host: '127.0.0.1', port: 1 }, data: 'G0A=' } });
  assert.equal(r.status, 502);
  assert.match((await r.json()).message, /Cannot reach printer/);
});
