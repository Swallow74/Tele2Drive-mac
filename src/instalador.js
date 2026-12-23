'use strict';
// macOS: installs a release in place, the same way as the author's other apps. Downloads the zip, checks that it
// is this same app, newer and signed by the same developer, and swaps the bundle once this process has quit.
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { comparar } = require('./atualizacao');

const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { maxBuffer: 1 << 24 }, (err, stdout, stderr) => resolve({ ok: !err, out: String(stdout), err: String(stderr) })));
const plist = async (app, k) => (await run('/usr/bin/plutil', ['-extract', k, 'raw', path.join(app, 'Contents', 'Info.plist')])).out.trim();
// not fs.rm: inside Electron it would treat app.asar as a folder
const apagar = (dir) => run('/bin/rm', ['-rf', dir]);

/** ".../Tele2Drive.app" for ".../Tele2Drive.app/Contents/MacOS/Tele2Drive"; null outside a bundle. */
const bundleDe = (exe) => { const b = path.resolve(exe, '..', '..', '..'); return b.endsWith('.app') ? b : null; };

/** What an update must satisfy: same identifier and Team ID as this copy. null for unsigned and ad-hoc builds. */
async function requisito(app) {
  const m = /^designated => (.+)$/m.exec((await run('/usr/bin/codesign', ['-d', '-r-', app])).out);
  return m && m[1].includes('subject.OU') ? m[1] : null;
}

/** Replaceable in place: signed, in a writable folder (not a disk image nor a translocated copy). */
async function podeInstalar(app) {
  if (!app) return false;
  try { await fs.promises.access(path.dirname(app), fs.constants.W_OK); } catch { return false; }
  return !!(await requisito(app));
}

/** Is `novo` this same app, newer, and signed by the same developer? */
async function confiavel(novo, atual) {
  const req = await requisito(atual);
  if (!req || await plist(novo, 'CFBundleIdentifier') !== await plist(atual, 'CFBundleIdentifier')) return false;
  if (comparar(await plist(novo, 'CFBundleShortVersionString'), await plist(atual, 'CFBundleShortVersionString')) <= 0) return false;
  return (await run('/usr/bin/codesign', ['--verify', '--deep', '--strict', `-R=${req}`, novo])).ok;
}

/** Downloads and verifies. Resolves to { app, work }; on failure nothing is left on disk. */
async function preparar(zip, atual) {
  const work = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'Tele2DriveUpdate-'));
  try {
    const arq = path.join(work, 'update.zip'), fora = path.join(work, 'x');
    const r = await fetch(zip).catch(() => null);
    if (!r || !r.ok) throw new Error('Download failed.');
    await pipeline(Readable.fromWeb(r.body), fs.createWriteStream(arq)).catch(() => { throw new Error('Download failed.'); });
    const abriu = (await run('/usr/bin/ditto', ['-x', '-k', arq, fora])).ok;
    const nome = abriu && (await fs.promises.readdir(fora)).find((f) => f.endsWith('.app'));
    if (!nome || !(await confiavel(path.join(fora, nome), atual))) throw new Error('The downloaded update did not pass verification.');
    return { app: path.join(fora, nome), work };
  } catch (e) { await apagar(work); throw e; }
}

// Outlives the app: waits for it to quit, swaps the bundles (the old one comes back if the copy fails) and reopens.
// If even that failed, the old copy is still in the work folder: keep it.
const TROCA = `while kill -0 "$1" 2>/dev/null; do sleep 0.2; done
if mv "$2" "$4"; then
  if ditto "$3" "$2"; then rm -rf "$4"; else rm -rf "$2"; mv "$4" "$2"; fi
fi
xattr -dr com.apple.quarantine "$2" 2>/dev/null
open "$2"
[ -e "$4" ] || rm -rf "$5"`;
function trocar({ app, work }, atual, pid = process.pid) {
  spawn('/bin/bash', ['-c', TROCA, 'tele2drive-update', String(pid), atual, app, path.join(work, 'old.app'), work], { detached: true, stdio: 'ignore' }).unref();
}

module.exports = { bundleDe, podeInstalar, confiavel, preparar, trocar, apagar };
