'use strict';
// macOS: mounts the local WebDAV server as a folder through `rclone serve nfs`.
// rclone serves NFS on loopback and the system's own NFS client mounts it, so there is no kernel
// extension, no macFUSE and no admin password. (`rclone nfsmount` would do both steps, but the
// client has to go through nfs-proxy.js.) An NFS export is read-only without the VFS cache, so
// "direct upload" does not exist here: copies always go through the disk cache.
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { iniciarProxy } = require('./nfs-proxy');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { timeout: 20000 }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout) + String(stderr) })));

/**
 * Asks the mount table, never the mounted folder: touching a dead NFS mount blocks forever.
 * No answer counts as mounted: believing otherwise would kill the server under a live mount.
 */
async function isMounted(dir) { const r = await run('/sbin/mount', []); return !r.ok || r.out.includes(` on ${dir} (`); }

/** Outlives this process: if the app crashes or is killed, the mount without its server would freeze Finder. */
const GUARDA = 'while kill -0 "$1" && kill -0 "$2"; do sleep 1; done; kill -0 "$2" || exit 0; /sbin/umount -f "$3"; kill "$2"; rmdir "$3"';
function vigiarApp(pid, dir) {
  spawn('/bin/sh', ['-c', GUARDA, 'tele2drive-guard', String(process.pid), String(pid), dir], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
}

const escutando = (porta) => new Promise((r) => { const s = net.connect(porta, '127.0.0.1', () => { s.destroy(); r(true); }); s.on('error', () => r(false)); });

class MacMounter {
  constructor({ rclonePath, cacheDir, log, mountPoint, portaLivre }) {
    this.rclonePath = rclonePath;
    this.cacheDir = cacheDir;
    this.log = log || (() => {});
    this.mountPoint = mountPoint || path.join(os.homedir(), 'Tele2Drive');
    this.portaLivre = portaLivre;
    this.proc = null;
    this.mode = null;
    this.letter = null; // same field the Windows mounter uses; here it holds the mount folder
    this.rc = null;
    this.proxy = null;
    this.vigia = null; // notices an eject done from Finder
  }

  hasRclone() { return fs.existsSync(this.rclonePath); }

  /** Clears what a crashed run left behind: orphan rclone (it would share our cache) and dead mount. */
  async _limparAnterior() {
    const rx = `--cache-dir=${this.cacheDir}`.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    await run('/usr/bin/pkill', ['-TERM', '-f', '--', rx]);
    for (let i = 0; i < 20 && (await run('/usr/bin/pgrep', ['-f', '--', rx])).ok; i++) await sleep(250);
    await run('/usr/bin/pkill', ['-KILL', '-f', '--', rx]);
    await this._umount(true);
  }

  async _umount(forcar) {
    if (!(await isMounted(this.mountPoint))) return;
    if (forcar || !(await run('/sbin/umount', [this.mountPoint])).ok) await run('/sbin/umount', ['-f', this.mountPoint]);
  }

  /** The folder only exists while mounted: otherwise files dropped there would silently stay local. */
  async _removerPasta() {
    if (await isMounted(this.mountPoint)) return;
    await fs.promises.rm(path.join(this.mountPoint, '.DS_Store'), { force: true }).catch(() => {});
    await fs.promises.rmdir(this.mountPoint).catch(() => {});
  }

  /**
   * @param {string} o.account  stable id of the Telegram channel. rclone names its cache folder after
   *   the remote, so a fixed name lets uploads interrupted by a quit resume on the next mount, and a
   *   per-account name keeps them from ending up in somebody else's channel.
   */
  async mount({ port, token, cacheSizeGB, account }) {
    if (!this.hasRclone()) throw new Error('rclone is missing. Run: npm run vendor:mac');
    fs.mkdirSync(this.cacheDir, { recursive: true });
    await this._limparAnterior();
    fs.mkdirSync(this.mountPoint, { recursive: true });
    const conteudo = (await fs.promises.readdir(this.mountPoint)).filter((f) => f !== '.DS_Store');
    if (conteudo.length) throw new Error(`The folder ${this.mountPoint} is not empty. Move its contents somewhere else and try again.`);

    const remote = this.remoteName(account);
    const REMOTE = `RCLONE_CONFIG_${remote.toUpperCase()}_`;
    const rcPort = await this.portaLivre();
    const nfsPort = await this.portaLivre();
    const rcPass = crypto.randomBytes(16).toString('hex');
    const tmp = path.join(this.cacheDir, 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const conf = path.join(this.cacheDir, 'rclone-vazio.conf');
    if (!fs.existsSync(conf)) fs.writeFileSync(conf, '');

    const proc = spawn(this.rclonePath, [
      'serve', 'nfs', `${remote}:`, `--addr=127.0.0.1:${nfsPort}`,
      '--vfs-cache-mode=full', `--vfs-cache-max-size=${cacheSizeGB || 10}G`, '--vfs-cache-max-age=168h', '--vfs-write-back=3s',
      '--vfs-read-chunk-size=16M', '--vfs-read-chunk-size-limit=256M',
      '--buffer-size=1M', '--dir-cache-time=10s', '--poll-interval=0',
      '--timeout=2h', '--contimeout=30s', '--low-level-retries=20', '--transfers=2',
      `--cache-dir=${this.cacheDir}`, `--temp-dir=${tmp}`, `--config=${conf}`,
      '--log-level=NOTICE', '--no-checksum',
      '--rc', `--rc-addr=127.0.0.1:${rcPort}`,
    ], {
      stdio: ['ignore', 'pipe', 'pipe'],
      // secrets go through the environment so they do not show up in `ps`
      env: {
        ...process.env, TMPDIR: tmp,
        [REMOTE + 'TYPE']: 'webdav', [REMOTE + 'URL']: `http://127.0.0.1:${port}/`, [REMOTE + 'VENDOR']: 'other', [REMOTE + 'BEARER_TOKEN']: token,
        [REMOTE + 'ENCODING']: 'BackSlash', // legal in a Mac file name, a folder separator for the index
        RCLONE_RC_USER: 'tele2drive', RCLONE_RC_PASS: rcPass,
      },
    });
    this.proc = proc;
    if (proc.pid) vigiarApp(proc.pid, this.mountPoint);
    let lastErr = '', exited = false;
    const onData = (d) => { for (const s of d.toString().split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) { lastErr = s; this.log('[rclone]', s); } };
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (e) => { exited = true; lastErr = e.message; });
    proc.on('exit', async (code) => {
      exited = true;
      this.log('rclone exited with code', code);
      if (this.proc !== proc) return;
      const estavaMontado = !!this.letter;
      this._esquecer();
      await this._umount(true); // a mount without its server freezes Finder
      await this._removerPasta();
      if (estavaMontado && this.onUnexpectedExit) this.onUnexpectedExit(code);
    });
    this.log('Mounting with rclone at', this.mountPoint);
    try {
      for (let i = 0; !(await escutando(nfsPort)); i++) {
        if (exited) throw new Error('rclone could not start: ' + lastErr);
        if (i >= 120) throw new Error('Timed out waiting for rclone. ' + lastErr);
        await sleep(250);
      }
      this.proxy = await iniciarProxy(nfsPort);
      const p = this.proxy.port;
      // Finder lists network drives under the server name; *.localhost resolves to loopback without setup
      const montar = (host) => run('/sbin/mount', ['-t', 'nfs', '-o', `vers=3,tcp,port=${p},mountport=${p},locallocks`, `${host}:/`, this.mountPoint]);
      let r = await montar('Tele2Drive.localhost');
      if (!r.ok) r = await montar('localhost');
      if (!r.ok || exited || !(await isMounted(this.mountPoint))) throw new Error('macOS could not mount the drive: ' + (r.out.trim() || lastErr));
    } catch (e) { await this.unmount(); throw e; }
    this.rc = { url: `http://127.0.0.1:${rcPort}`, auth: 'Basic ' + Buffer.from(`tele2drive:${rcPass}`).toString('base64') };
    this.mode = 'rclone'; this.letter = this.mountPoint;
    // ejected from Finder: rclone would keep serving nobody
    this.vigia = setInterval(async () => {
      if (this.proc !== proc || await isMounted(this.mountPoint) || this.proc !== proc) return;
      await this.unmount();
      if (this.onUnexpectedExit) this.onUnexpectedExit(0);
    }, 3000);
    this.vigia.unref();
    return { mode: 'rclone', letter: this.mountPoint };
  }

  _esquecer() {
    clearInterval(this.vigia);
    if (this.proxy) this.proxy.close();
    this.proxy = null; this.proc = null; this.mode = null; this.letter = null; this.rc = null;
  }

  remoteName(account) { return 't2d' + String(account || '').replace(/[^0-9A-Za-z]/g, ''); }

  async cancelarPendente(name) {
    if (!this.letter) return false;
    await fs.promises.rm(path.join(this.letter, name), { force: true });
    return true;
  }

  /** Makes rclone list the server again: it hides what was deleted through it, even if it still exists there. */
  async reler() {
    if (this.rc) await fetch(`${this.rc.url}/vfs/forget`, { method: 'POST', headers: { Authorization: this.rc.auth } }).catch(() => {});
  }

  async unmount() {
    const p = this.proc;
    clearInterval(this.vigia);
    this.proc = null; // the exit below is expected
    // plain umount first: it flushes what the NFS client still holds, while the server is alive
    await this._umount();
    this._esquecer();
    if (p && p.exitCode === null && p.signalCode === null) {
      const saiu = new Promise((r) => p.once('exit', r));
      p.kill('SIGTERM');
      const t = setTimeout(() => p.kill('SIGKILL'), 10000);
      await saiu;
      clearTimeout(t);
    }
    await this._removerPasta();
  }
}

module.exports = { MacMounter, isMounted };
