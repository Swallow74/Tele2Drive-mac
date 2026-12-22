'use strict';
// Cancelling an upload (Transfers card in the app, or the copy client dropping the connection).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { Engine } = require('../src/engine');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tdcancel-'));

function fakeStorage() {
  const st = { canceladas: 0, concluidas: 0, apagadas: [] };
  st.novoEnvio = () => {
    let bytes = 0;
    return {
      escrever: async (b) => { await sleep(20); bytes += b.length; },
      concluir: async () => { st.concluidas++; return { msgId: st.concluidas, size: bytes }; },
      cancelar: () => { st.canceladas++; },
    };
  };
  st.deleteMessages = async (ids) => { st.apagadas.push(...ids); };
  return st;
}

function putRequest(port, token, name, total) {
  return http.request({
    host: '127.0.0.1', port, method: 'PUT', path: '/' + encodeURIComponent(name),
    headers: { Authorization: `Bearer ${token}`, 'Content-Length': total },
  });
}

async function esperar(cond, ms = 3000) {
  for (let t = 0; t < ms; t += 25) { if (cond()) return true; await sleep(25); }
  return cond();
}

(async () => {
  const index = new IndexStore(path.join(tmp, 'indice.json'));
  const storage = fakeStorage();
  const token = 'tok' + Date.now();
  const server = new DriveServer({ index, storage, tmpDir: path.join(tmp, 'tmp'), token, log: () => {} });
  const port = await server.listen(0);

  // 1) Cancel from the Transfers card while the upload is still running
  const r1 = putRequest(port, token, 'big.bin', 8 * 1024 * 1024);
  r1.on('error', () => {});
  r1.write(Buffer.alloc(256 * 1024, 1));
  assert.ok(await esperar(() => server.active.size === 1), 'upload should be tracked while running');
  const item = [...server.active.values()][0];
  assert.strictEqual(item.type, 'enviando');
  assert.strictEqual(typeof item.cancelar, 'function', 'tracked upload must expose cancelar');
  item.cancelar();
  assert.ok(await esperar(() => server.active.size === 0), 'cancelled upload must leave the list');
  assert.ok(storage.canceladas >= 1, 'the Telegram upload must be cancelled');
  assert.strictEqual(storage.concluidas, 0, 'nothing may be finalized after cancel');
  assert.strictEqual(index.get('/big.bin'), null, 'cancelled upload must not enter the index');
  r1.destroy();
  console.log('OK: cancel from the UI stops the upload and leaves nothing in the index');

  // 2) Client drops the connection mid-upload (Cancel in the Windows copy dialog)
  const r2 = putRequest(port, token, 'drop.bin', 8 * 1024 * 1024);
  r2.on('error', () => {});
  r2.write(Buffer.alloc(256 * 1024, 2));
  assert.ok(await esperar(() => server.active.size === 1), 'second upload should be tracked');
  const antes = storage.canceladas;
  r2.destroy();
  assert.ok(await esperar(() => server.active.size === 0), 'aborted upload must leave the list');
  assert.ok(storage.canceladas > antes, 'client abort must cancel the Telegram upload');
  assert.strictEqual(index.get('/drop.bin'), null, 'aborted upload must not enter the index');
  console.log('OK: client abort cancels the upload too');

  // 3) A normal upload still completes and records the file
  const r3 = putRequest(port, token, 'ok.bin', 1024);
  r3.on('error', () => {});
  r3.end(Buffer.alloc(1024, 3));
  const code = await new Promise((resolve) => r3.on('response', (res) => { res.resume(); resolve(res.statusCode); }));
  assert.strictEqual(code, 201, 'normal upload must answer 201');
  assert.ok(index.get('/ok.bin'), 'normal upload must enter the index');
  assert.ok(await esperar(() => server.active.size === 0), 'finished upload leaves the list');
  console.log('OK: normal upload unaffected');

  // 4) engine.cancelarTransferencia wires the id from the UI to the tracked upload
  let called = false;
  const fakeEngine = Object.create(Engine.prototype);
  fakeEngine.server = { active: new Map([['abc', { id: 'abc', type: 'enviando', name: 'a.bin', cancelar: () => { called = true; } }]]) };
  fakeEngine.miniaturas = { atual: null };
  fakeEngine.config = {};
  fakeEngine._filaRclone = [];
  assert.strictEqual(await fakeEngine.cancelarTransferencia('abc'), true);
  assert.strictEqual(called, true, 'engine must call the tracked cancel function');
  assert.strictEqual(await fakeEngine.cancelarTransferencia('nao-existe'), false);
  const vis = fakeEngine._atividadeVisivel();
  assert.strictEqual(vis[0].cancelavel, true);
  assert.strictEqual(typeof vis[0].cancelar, 'undefined', 'activity sent to the renderer must be plain data');
  console.log('OK: engine.cancelarTransferencia + plain activity payload');

  // 5) Cache mode: files rclone still keeps in its cache show up as cancellable, except the one
  //    already uploading (that one is in server.active with progress)
  const cacheEngine = Object.create(Engine.prototype);
  cacheEngine._emit = () => {};
  cacheEngine.onState = () => {};
  cacheEngine.server = { active: new Map([
    ['voo', { id: 'voo', type: 'enviando', name: 'em-voo.bin', path: '/em-voo.bin', cancelar: () => {} }],
  ]) };
  cacheEngine.miniaturas = { atual: null };
  cacheEngine._filaRclone = [
    { id: 1, name: 'em-voo.bin', size: 1000, uploading: true, tries: 0 },
    { id: 2, name: 'pasta/fila.bin', size: 2000, uploading: false, tries: 0 },
  ];
  const vis2 = cacheEngine._atividadeVisivel();
  assert.strictEqual(vis2.length, 2, 'uploading item not duplicated, queued item added');
  assert.ok(vis2.some((x) => x.id === 'rc:pasta/fila.bin' && x.cancelavel && x.total === 2000));
  assert.ok(!vis2.some((x) => x.id === 'rc:em-voo.bin'));

  let pendente = null;
  let vooCancelled = false;
  cacheEngine.mounter = { cancelarPendente: async (n) => { pendente = n; return true; } };
  cacheEngine.server.active.get('voo').cancelar = () => { vooCancelled = true; };
  cacheEngine._filaRclone = [{ id: 1, name: 'em-voo.bin', size: 1000, uploading: false, tries: 1 }];
  cacheEngine.log = () => {};
  assert.strictEqual(await cacheEngine.cancelarTransferencia('rc:em-voo.bin'), true);
  assert.strictEqual(pendente, 'em-voo.bin', 'cache cancel removes the file from the mount');
  assert.strictEqual(vooCancelled, true, 'in-flight PUT for the same path must be aborted first');

  // 6) In cache mode, cancelling the active PUT also drops the cached file (otherwise rclone retries)
  let pedido = null;
  const cacheActive = Object.create(Engine.prototype);
  cacheActive._emit = () => {};
  cacheActive.config = { modoEnvio: 'cache' };
  cacheActive.log = () => {};
  cacheActive._filaRclone = [];
  cacheActive.mounter = { rc: { url: 'http://127.0.0.1:1' }, cancelarPendente: async (n) => { pedido = n; return true; } };
  let abortou = false;
  cacheActive.server = { active: new Map([['x1', { id: 'x1', type: 'enviando', name: 'foto.jpg', path: '/pasta/foto.jpg', cancelar: () => { abortou = true; } }]]) };
  cacheActive.miniaturas = { atual: null };
  assert.strictEqual(await cacheActive.cancelarTransferencia('x1'), true);
  assert.strictEqual(abortou, true);
  assert.strictEqual(pedido, 'pasta/foto.jpg', 'cache mode also removes the pending file from the mount');
  console.log('OK: rclone cache queue shows in Transfers and cancels through the mount');

  // 7) Direct mode: rclone retries a cancelled PUT. The retry must be refused (403), and the copy
  //    client must not upload the file afterwards. A later fresh copy is accepted again.
  const r4 = putRequest(port, token, 'retry.bin', 8 * 1024 * 1024);
  r4.on('error', () => {});
  r4.write(Buffer.alloc(256 * 1024, 5));
  assert.ok(await esperar(() => server.active.size === 1), 'upload to cancel should be tracked');
  [...server.active.values()][0].cancelar();
  assert.ok(await esperar(() => server.active.size === 0), 'cancelled upload leaves the list');
  r4.destroy();
  let retryStatus = 0;
  {
    const rr = putRequest(port, token, 'retry.bin', 1024);
    rr.on('error', () => {});
    rr.end(Buffer.alloc(1024, 5));
    retryStatus = await new Promise((resolve) => rr.on('response', (res) => { res.resume(); resolve(res.statusCode); }));
  }
  assert.strictEqual(retryStatus, 403, 'retry after a user cancel must be refused');
  assert.strictEqual(index.get('/retry.bin'), null, 'refused retry must not enter the index');
  {
    const rr = putRequest(port, token, 'retry.bin', 1024);
    rr.on('error', () => {});
    rr.end(Buffer.alloc(1024, 5));
    const st = await new Promise((resolve) => rr.on('response', (res) => { res.resume(); resolve(res.statusCode); }));
    assert.strictEqual(st, 201, 'a fresh copy after the refused retry must be accepted');
  }
  console.log('OK: retry after a user cancel is refused (direct mode)');

  await server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL OK');
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
