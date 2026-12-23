'use strict';
// macOS only: Finder metadata, accents, rclone crash, eject from outside and uploads resumed after a quit.
// Real rclone nfsmount, fake Telegram. Always async on the mounted folder: this process serves it.
if (process.platform !== 'darwin') { console.log('SKIP: macOS only'); process.exit(0); }
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const assert = require('assert');
const { promisify } = require('util');
const exec = promisify(require('child_process').execFile);
const { IndexStore } = require('../src/index-store');
const { DriveServer } = require('../src/webdav');
const { Mounter } = require('../src/mount');
const { isMounted } = require('../src/mount-mac');
const { Engine } = require('../src/engine');

// child mode: mounts and waits to be killed, like the app crashing
if (process.argv[2] === 'morre') {
  const [, , , base, port] = process.argv;
  const m = new Mounter({ rclonePath: path.join(__dirname, '..', 'vendor', 'rclone'), cacheDir: path.join(base, 'cache2'), mountPoint: path.join(base, 'Outro') });
  m.mount({ port: Number(port), token: 'tok', account: '9' }).then(() => console.log('pronto'));
  return;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ate = async (fn, ms = 20000) => { const f = Date.now() + ms; while (Date.now() < f) { if (await fn()) return true; await sleep(100); } return false; };
const t0 = Date.now();
const ok = (m) => console.log(`OK (${((Date.now() - t0) / 1000).toFixed(1)}s): ${m}`);

const msgs = new Map();
let n = 1, travar = false;
const storage = {
  novoEnvio: () => { const ch = []; return { escrever: async (b) => { if (travar) throw new Error('offline'); ch.push(Buffer.from(b)); }, concluir: async () => { const d = Buffer.concat(ch); msgs.set(n, d); return { msgId: n++, size: d.length }; }, cancelar() {} }; },
  deleteMessages: async (ids) => ids.forEach((i) => msgs.delete(i)),
  async *readRange(p, s, e) { yield msgs.get(p.msgId).subarray(s, e + 1); },
};

(async () => {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 't2d-mac-')));
  const index = new IndexStore(path.join(base, 'indice.json'));
  const server = new DriveServer({ index, storage, token: 'tok', log: process.env.V ? console.log : () => {} });
  const port = await server.listen(0);
  const mounter = new Mounter({ rclonePath: path.join(__dirname, '..', 'vendor', 'rclone'), cacheDir: path.join(base, 'cache'), mountPoint: path.join(base, 'Tele2Drive'), log: process.env.V ? console.log : () => {} });
  const opts = { port, token: 'tok', cacheSizeGB: 1, account: '123' };
  let caiu = 0;
  mounter.onUnexpectedExit = () => { caiu++; };
  try {
    const { letter: root } = await mounter.mount(opts);
    ok('mounted');

    // file with an extended attribute: macOS writes a ._ companion, which must not reach Telegram
    const src = path.join(base, 'foto.jpg');
    const dados = crypto.randomBytes(5 * 1024 * 1024);
    await fsp.writeFile(src, dados);
    await exec('/usr/bin/xattr', ['-w', 'com.example.tag', 'x', src]);
    await fsp.mkdir(path.join(root, 'Álbum'));
    await exec('/bin/cp', [src, path.join(root, 'Álbum', 'foto.jpg')]);
    await fsp.writeFile(path.join(root, 'Álbum', '.DS_Store'), 'ds');
    assert.ok(await ate(() => { const f = index.get('/Álbum/foto.jpg'); return f && f.size === dados.length; }), 'file uploaded');
    assert.ok(await ate(() => server.lixo.size >= 2), 'metadata kept in memory');
    assert.ok(![...index.nodes.values()].some((x) => /\/(\._|\.DS_Store)/.test(x.path)), 'metadata must stay out of the index');
    assert.strictEqual(msgs.size, 1, 'only the real file becomes a message');
    assert.strictEqual((await exec('/usr/bin/xattr', ['-p', 'com.example.tag', path.join(root, 'Álbum', 'foto.jpg')])).stdout.trim(), 'x');
    ok('Finder metadata not uploaded');

    // exclusive create: what atomic saves use
    const fh = await fsp.open(path.join(root, 'novo.txt'), 'wx'); await fh.write('1'); await fh.close();
    await assert.rejects(fsp.open(path.join(root, 'novo.txt'), 'wx'), { code: 'EEXIST' });
    await exec('/usr/bin/ditto', [src, path.join(root, 'ditto.jpg')]);
    assert.ok(await ate(() => { const f = index.get('/ditto.jpg'); return f && f.size === dados.length; }), 'ditto');
    ok('exclusive create and ditto');

    // decomposed and composed accents are the same file, stored composed
    const nfd = 'citta\u0300.txt', nfc = 'citt\u00e0.txt';
    await fsp.writeFile(path.join(root, nfd), 'a');
    assert.ok(await ate(() => { const f = index.get('/' + nfc); return f && f.size === 1; }));
    assert.strictEqual(index.get('/' + nfd).path, '/' + nfc);
    assert.strictEqual(await fsp.readFile(path.join(root, nfc), 'utf8'), 'a');
    ok('accents');

    // a backslash is a legal character here, not a folder separator
    await fsp.writeFile(path.join(root, 'a\\b.txt'), 'barra');
    assert.ok(await ate(() => [...index.nodes.values()].some((x) => x.size === 5)));
    assert.ok(!index.get('/a'), 'no folder made out of the name');
    assert.ok((await fsp.readdir(root)).includes('a\\b.txt'));
    ok('backslash in a name');

    // cancelling the upload of an edited file keeps the version already on Telegram
    await fsp.writeFile(path.join(root, 'doc.txt'), 'versao 1');
    assert.ok(await ate(() => index.get('/doc.txt')?.size === 8));
    travar = true;
    await fsp.writeFile(path.join(root, 'doc.txt'), 'versao 2 maior');
    assert.ok(await ate(async () => (await mounter.filaRclone()).some((q) => q.name === 'doc.txt')));
    const eng = Object.assign(Object.create(Engine.prototype), { server, mounter, index, log() {}, _atualizarFilaRclone() {} });
    assert.strictEqual(await eng._cancelarNaFilaRclone('doc.txt'), true);
    travar = false;
    assert.ok(await ate(async () => !(await mounter.filaRclone()).length), 'nothing left to upload');
    assert.strictEqual(index.get('/doc.txt')?.size, 8, 'previous version kept');
    assert.ok(await ate(async () => (await fsp.readFile(path.join(root, 'doc.txt'), 'utf8').catch(() => '')) === 'versao 1'), 'previous version readable');
    await fsp.rm(path.join(root, 'doc.txt'));
    assert.ok(await ate(() => !index.get('/doc.txt')), 'a real delete still works');
    ok('cancel keeps the previous version');

    await fsp.rename(path.join(root, 'Álbum'), path.join(root, 'Fotos'));
    assert.ok(await ate(() => index.get('/Fotos/foto.jpg') && !index.get('/Álbum')));
    await fsp.rm(path.join(root, 'Fotos'), { recursive: true });
    assert.ok(await ate(() => !index.get('/Fotos') && ![...server.lixo.keys()].some((k) => k.startsWith('/fotos'))));
    ok('rename and delete a folder holding metadata');

    // deleting metadata that is still open: the NFS client renames it to .nfs.* first
    await fsp.mkdir(path.join(root, 'Aberta'));
    const aberto = await fsp.open(path.join(root, 'Aberta', '._x'), 'w+');
    await aberto.write('x'); await aberto.sync();
    assert.ok(await ate(() => server.lixo.has('/aberta/._x')));
    // rclone loses track of a file deleted in the few ms between its PUT and the check that follows
    assert.ok(await ate(async () => !(await mounter.filaRclone()).length));
    await fsp.unlink(path.join(root, 'Aberta', '._x'));
    await aberto.close();
    await fsp.rmdir(path.join(root, 'Aberta'));
    assert.ok(await ate(() => !index.get('/Aberta')));
    ok('delete metadata while open');

    // quit with an upload pending: it must resume on the next mount
    travar = true;
    await fsp.writeFile(path.join(root, 'pendente.bin'), dados);
    assert.ok(await ate(async () => (await mounter.filaRclone()).some((q) => q.name === 'pendente.bin')), 'queue lists the pending upload');
    await mounter.unmount();
    assert.ok(!(await isMounted(root)) && !fs.existsSync(root), 'unmounted, folder removed');
    assert.strictEqual(caiu, 0, 'a requested unmount is not a crash');
    ok('unmount with a pending upload');
    travar = false;
    await mounter.mount(opts);
    assert.ok(await ate(() => { const f = index.get('/pendente.bin'); return f && f.size === dados.length; }), 'pending upload resumed');
    assert.ok(msgs.get(index.get('/pendente.bin').parts[0].msgId).equals(dados));
    ok('pending upload resumed');

    // rclone dies: no frozen mount left behind
    process.kill(mounter.proc.pid, 'SIGKILL');
    assert.ok(await ate(() => caiu === 1), 'crash reported');
    assert.ok(!(await isMounted(root)));
    ok('rclone crash cleaned up');

    // eject from Finder
    await mounter.mount(opts);
    await exec('/sbin/umount', [root]);
    assert.ok(await ate(() => caiu === 2), 'eject reported');
    assert.strictEqual(mounter.letter, null);
    ok('eject from outside');

    // the app itself is killed: a mount without its server would freeze Finder
    const filho = require('child_process').spawn(process.execPath, [__filename, 'morre', base, String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((r) => filho.stdout.once('data', r));
    const outro = path.join(base, 'Outro');
    assert.ok(await isMounted(outro));
    filho.kill('SIGKILL');
    const limpou = await ate(async () => !(await isMounted(outro)), 10000);
    if (!limpou) { await exec('/sbin/umount', ['-f', outro]); await exec('/usr/bin/pkill', ['-f', path.join(base, 'cache2')]); }
    assert.ok(limpou, 'mount removed after the app was killed');
    assert.ok(await ate(async () => !(await exec('/usr/bin/pgrep', ['-f', path.join(base, 'cache2')]).catch(() => null))), 'rclone gone');
    ok('app killed');

    // never mount over the user's own files
    await fsp.mkdir(root, { recursive: true });
    await fsp.writeFile(path.join(root, 'meu.txt'), 'x');
    await assert.rejects(mounter.mount(opts), /not empty/);
    assert.ok(fs.existsSync(path.join(root, 'meu.txt')));
    ok('refuses a folder with files');
  } finally {
    await mounter.unmount();
    await server.close();
  }
  await fsp.rm(base, { recursive: true, force: true });
  console.log('ALL OK');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e); process.exit(1); });
