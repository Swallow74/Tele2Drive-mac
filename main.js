'use strict';
const { app, BrowserWindow, ipcMain, Tray, Menu, shell, safeStorage, nativeImage, dialog, powerMonitor } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { Engine } = require('./src/engine');
const { validarChave } = require('./src/telegram');
const { spawn, execFile } = require('child_process');
const { winfspInstalled } = require('./src/mount');
const atualizacao = require('./src/atualizacao');
const instalador = require('./src/instalador');

// The public build ships without an app key, so it keeps its own data folder: it can sit next
// to the personal build without sharing settings, login or index. This must run BEFORE the
// single-instance lock, because that lock is keyed on the userData path.
const VARIANTE = require('./package.json').variant;
if (VARIANTE === 'public') app.setPath('userData', app.getPath('userData') + '-public');

if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }

// Versão portátil: guarda tudo ao lado do .exe
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR;
const dataDir = portableDir ? path.join(portableDir, 'Tele2Drive-dados') : path.join(app.getPath('userData'), 'dados');
fs.mkdirSync(dataDir, { recursive: true });
const configFile = path.join(dataDir, 'config.json');
const MAC = process.platform === 'darwin';
const rclonePath = path.join(app.isPackaged ? process.resourcesPath : __dirname, 'vendor', MAC ? 'rclone' : 'rclone.exe');
const iconPath = path.join(__dirname, 'assets', MAC ? 'icon.png' : 'icon.ico');
// On macOS the "letter" is the mount folder. It must be opened from another process: shell.openPath blocks
// this one until LaunchServices has looked at the folder, and this process is what serves it (deadlock).
const abrirUnidade = (L) => {
  if (!MAC) return shell.openPath(`${L}:\\`);
  execFile('/usr/bin/open', [L], (e) => { if (e) engine.log('Could not open the drive:', e.message); });
};
const winfspMsi = app.isPackaged ? path.join(process.resourcesPath, 'vendor', 'winfsp.msi') : path.join(__dirname, 'vendor', 'winfsp.msi');

// ---------- Config com segredos cifrados (safeStorage / DPAPI do Windows) ----------
// Login salvo à prova de falhas:
//  - segredos cifrados pelo Windows (DPAPI, só este usuário deste PC abre);
//  - se o DPAPI não estiver disponível, cifra com uma chave local (AES-256-GCM) em vez de texto puro;
//  - se a decifragem falhar uma vez, o valor original é mantido no arquivo (o login não se perde);
//  - cópia de segurança (config.json.bak) usada se o config.json corromper (ex.: queda de energia).
const SECRET_KEYS = ['apiHash', 'session', 'chaveCifra'];
const naoLidos = {}; // segredos que não consegui decifrar: preservados como estavam
// Registro em arquivo (dados\registro.log) — ajuda a entender problemas sem precisar de console.
const arqRegistro = path.join(dataDir, 'registro.log');
function registrar(line) {
  try {
    const st = fs.statSync(arqRegistro);
    if (st.size > 1024 * 1024) fs.renameSync(arqRegistro, arqRegistro + '.1');
  } catch {}
  try { fs.appendFileSync(arqRegistro, line + '\r\n'); } catch {}
}

function chaveLocal() {
  const p = path.join(dataDir, 'chave-local.bin');
  try { const k = fs.readFileSync(p); if (k.length === 32) return k; } catch {}
  const k = crypto.randomBytes(32);
  fs.writeFileSync(p, k);
  return k;
}
function cifrarSegredo(v) {
  if (safeStorage.isEncryptionAvailable()) return safeStorage.encryptString(v).toString('base64');
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', chaveLocal(), iv);
  const d = Buffer.concat([c.update(v, 'utf8'), c.final()]);
  return 'l1:' + Buffer.concat([iv, c.getAuthTag(), d]).toString('base64');
}
function decifrarSegredo(enc) {
  if (enc.startsWith('l1:')) {
    const b = Buffer.from(enc.slice(3), 'base64');
    const d = crypto.createDecipheriv('aes-256-gcm', chaveLocal(), b.subarray(0, 12));
    d.setAuthTag(b.subarray(12, 28));
    return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
  }
  return safeStorage.decryptString(Buffer.from(enc, 'base64'));
}

function lerArquivoConfig() {
  for (const f of [configFile, configFile + '.bak']) {
    try { const j = JSON.parse(fs.readFileSync(f, 'utf8')); if (f !== configFile) registrar('config.json unreadable: using the backup copy'); return j; }
    catch (e) { if (e.code !== 'ENOENT') registrar(`${path.basename(f)} unreadable: ${e.message}`); }
  }
  return {};
}

function loadConfig() {
  const raw = lerArquivoConfig();
  const cfg = { ...raw };
  registrar(`--- Starting v${app.getVersion()} (${app.isPackaged ? 'installed' : 'dev'}) data=${dataDir} encryption=${safeStorage.isEncryptionAvailable()}`);
  for (const k of SECRET_KEYS) {
    if (raw[k + 'Enc']) {
      try { cfg[k] = decifrarSegredo(raw[k + 'Enc']); registrar(`${k}: read (${cfg[k].length})`); }
      catch (e) { cfg[k] = ''; naoLidos[k] = raw[k + 'Enc']; registrar(`${k}: could NOT decrypt (kept in the file): ${e.message}`); }
      delete cfg[k + 'Enc'];
    } else if (raw[k]) registrar(`${k}: in plain text (will be encrypted)`);
  }
  return cfg;
}
function saveConfig(cfg) {
  const out = { ...cfg };
  for (const k of SECRET_KEYS) {
    if (out[k]) { out[k + 'Enc'] = cifrarSegredo(out[k]); delete naoLidos[k]; }
    else if (naoLidos[k]) out[k + 'Enc'] = naoLidos[k]; // não apaga o que não consegui ler
    delete out[k];
  }
  const txt = JSON.stringify(out, null, 2);
  const tmp = configFile + '.tmp';
  fs.writeFileSync(tmp, txt);
  fs.renameSync(tmp, configFile);
  try { fs.writeFileSync(configFile + '.bak', txt); } catch {}
}

let win = null;
let tray = null;
let engine = null;
let quitting = false;
let config = {};

function send(ch, data) { if (win && !win.isDestroyed()) win.webContents.send(ch, data); }

function createWindow() {
  win = new BrowserWindow({
    width: 1040, height: 700, minWidth: 760, minHeight: 540,
    backgroundColor: '#070b12',
    title: 'Tele2Drive',
    icon: iconPath,
    autoHideMenuBar: true,
    show: MAC ? !app.getLoginItemSettings().wasOpenedAtLogin : !process.argv.includes('--oculto'),
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https:\/\//.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.TELEDISCO_SHOT && !app.isPackaged) { // dev only: save a screenshot and exit
    win.webContents.on('did-finish-load', () => setTimeout(async () => {
      if (process.env.TELEDISCO_SHOT_TAB) {
        await win.webContents.executeJavaScript(
          `(() => { const b = document.querySelector('.nav[data-tela="${process.env.TELEDISCO_SHOT_TAB}"]'); if (b) b.click(); })()`
        ).catch(() => {});
        await new Promise((r) => setTimeout(r, 700));
      }
      fs.writeFileSync(process.env.TELEDISCO_SHOT, (await win.webContents.capturePage()).toPNG());
      quitting = true; app.exit(0);
    }, 2500));
  }
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win.hide();
    if (!MAC && !config.trayHintShown && tray) { // balloons are Windows-only
      tray.displayBalloon({ title: 'Tele2Drive', content: 'Still running here in the tray. The drive stays mounted.', iconType: 'info' });
      config.trayHintShown = true; saveConfig(config);
    }
  });
}

function updateTray(state) {
  if (!tray) return;
  const m = state && state.mounted;
  tray.setToolTip(m ? `Tele2Drive — ${MAC ? m.letter : `drive ${m.letter}:`} mounted` : 'Tele2Drive');
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Open Tele2Drive', click: () => { win.show(); win.focus(); } },
    m ? { label: MAC ? 'Open in Finder' : `Open drive ${m.letter}:`, click: () => abrirUnidade(m.letter) } : { label: 'Mount drive', enabled: state && state.status === 'conectado', click: () => doMount() },
    m ? { label: 'Unmount', click: () => engine.unmount() } : { type: 'separator' },
    ...(novidade && MAC ? [{ type: 'separator' }, { label: `Update to ${novidade.versao}...`, enabled: !instalando, click: () => oferecer() }] : []),
    { type: 'separator' },
    { label: 'Quit', click: () => quitApp() },
  ]));
}

// ---------- WinFsp (vem junto no app): sem ele a unidade fica limitada a arquivos de 50 MB ----------
let instalandoWinfsp = null;
function instalarWinfsp() {
  if (winfspInstalled()) return Promise.resolve(true);
  if (!fs.existsSync(winfspMsi)) return Promise.resolve(false);
  if (instalandoWinfsp) return instalandoWinfsp;
  engine.log('Installing WinFsp (drive component). Confirm the Windows prompt...');
  instalandoWinfsp = new Promise((resolve) => {
    const p = spawn(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'msiexec.exe'), ['/i', winfspMsi, '/passive', '/norestart'], { windowsHide: false });
    p.on('error', () => resolve(-1));
    p.on('exit', (code) => resolve(code));
  }).then((code) => {
    const ok = winfspInstalled();
    engine.log(ok ? 'WinFsp installed: the drive has no size limit.' : `WinFsp was not installed (code ${code}). The drive will run in limited mode.`);
    instalandoWinfsp = null;
    engine._emit();
    return ok;
  });
  return instalandoWinfsp;
}

async function doMount(letter) {
  if (engine.mounter.letter) return engine.state();
  // primeira montagem sem WinFsp: instala sozinho (uma vez; depois só pelo botão)
  if (!winfspInstalled() && !config.winfspPerguntado) {
    config.winfspPerguntado = true; saveConfig(config);
    await instalarWinfsp();
  }
  try { return await engine.mount(letter); }
  catch (e) { engine.log('Error mounting:', e.message); throw e; }
}

/** antes: runs once everything is closed, right before leaving. Resolves to false if the user chose to wait. */
async function quitApp(antes) {
  const busy = engine && engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando' || a.type === 'recebendo');
  if (MAC && win && (busy || engine?._filaRclone.length)) win.show(); // the warning is a sheet: invisible on a hidden window
  if (MAC && engine && (busy || engine._filaRclone.length)) {
    // macOS always copies through the disk cache, which survives a quit
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Wait', 'Quit anyway'], defaultId: 0, cancelId: 0, message: 'Files are still being sent to Telegram', detail: 'They are safe in the cache on this Mac. If you quit now, the upload resumes the next time the drive is mounted.' });
    if (r.response === 0) return false;
  } else if (busy) {
    const r = await dialog.showMessageBox(win, { type: 'warning', buttons: ['Wait', 'Quit anyway'], defaultId: 0, cancelId: 0, title: 'Upload in progress', message: 'Files are being sent to Telegram right now. If you quit, those copies are interrupted and Windows will warn that they did not finish: just copy them again later.' });
    if (r.response === 0) return false;
  }
  quitting = true;
  try { await engine.shutdown(); } catch {}
  if (antes) antes();
  app.quit();
  return true;
}

app.whenReady().then(async () => {
  app.setAppUserModelId('com.dimzfrantic.tele2drive');
  config = loadConfig();
  engine = new Engine({
    dataDir, rclonePath, config,
    saveConfig: (c) => { config = c; saveConfig(c); },
    log: (line) => { console.log(line); registrar(line); },
    onState: (s) => { send('estado', s); updateTray(s); },
  });
  // depois de qualquer login (QR, telefone ou reconexão) monta a unidade sozinho
  engine.onLoggedIn = () => { if (config.autoMount !== false) doMount().then(() => engine.refreshLetters()).catch(() => {}); };
  createWindow();
  const icone = nativeImage.createFromPath(iconPath);
  tray = new Tray(MAC ? icone.resize({ width: 18, height: 18 }) : icone);
  if (!MAC) tray.on('click', () => { win.show(); win.focus(); }); // macOS: the click opens the menu
  updateTray(engine.state());
  engine.refreshLetters();
  setTimeout(checarSozinho, 3000);
  setInterval(checarSozinho, 3600 * 1000);

  // reconecta sozinho e monta se estava configurado
  try {
    await engine.resume();
  } catch (e) { engine.log('Did not reconnect:', e.message); }
  engine.refreshLetters();
});

app.on('activate', () => { if (win) win.show(); }); // macOS: click on the Dock icon
app.on('second-instance', () => { if (win) { win.show(); win.focus(); } });
app.on('before-quit', (e) => { if (!quitting) { e.preventDefault(); quitApp(); } });

// ---------- IPC (só invoke; o renderer não tem Node) ----------
const wrap = (fn) => async (_e, ...args) => {
  try { return { ok: true, data: await fn(...args) }; }
  catch (e) { const m = traduz(e); if (engine) engine.log('Error:', m); return { ok: false, error: m }; }
};
function traduz(e) {
  const m = e.errorMessage || e.message || String(e);
  const map = {
    PHONE_NUMBER_INVALID: 'Invalid phone number. Include the country code, e.g. +1 555 000 0000',
    PHONE_CODE_INVALID: 'Wrong code.',
    PHONE_CODE_EXPIRED: 'The code expired. Request another one.',
    PASSWORD_HASH_INVALID: 'Wrong two-step verification password.',
    API_ID_INVALID: 'This Telegram app key is not valid. Check the api_id and api_hash in Options.',
    FLOOD_WAIT: 'Too many attempts. Wait a few minutes.',
    PHONE_NUMBER_BANNED: 'This number is banned by Telegram.',
  };
  for (const k of Object.keys(map)) if (m.includes(k)) return map[k];
  return m;
}

ipcMain.handle('estado', wrap(async () => ({ ...(await engine.state()), variante: VARIANTE || 'personal', versao: app.getVersion() })));
ipcMain.handle('enviarCodigo', wrap((phone) => engine.sendCode(phone)));
ipcMain.handle('entrar', wrap((code) => engine.signIn(code)));
ipcMain.handle('senha', wrap((pw) => engine.checkPassword(pw)));
ipcMain.handle('qrIniciar', wrap(() => { engine.startQr().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('qrCancelar', wrap(() => engine.cancelQr()));
ipcMain.handle('pararReconexao', wrap(() => engine.pararReconexao()));
ipcMain.handle('limparPrevias', wrap(() => engine.limparPrevias()));
ipcMain.handle('cancelarTransferencia', wrap((id) => engine.cancelarTransferencia(id)));
ipcMain.handle('montar', wrap((letter) => doMount(letter)));
ipcMain.handle('desmontar', wrap(() => engine.unmount()));
ipcMain.handle('instalarWinfsp', wrap(async () => {
  const ok = await instalarWinfsp();
  if (!ok) throw new Error('WinFsp was not installed. Try again and click "Yes" when Windows asks for permission.');
  // estava no modo limitado: remonta no modo completo
  if (engine.mounter.letter && engine.mounter.mode !== 'rclone') { const L = engine.mounter.letter; await engine.unmount(); await doMount(L); }
  return true;
}));
ipcMain.handle('abrirUnidade', wrap(() => { if (engine.mounter.letter) abrirUnidade(engine.mounter.letter); }));
ipcMain.handle('letras', wrap(() => engine.refreshLetters()));
ipcMain.handle('backup', wrap(() => engine.backupNow()));
ipcMain.handle('conversas', wrap(() => engine.listarConversas()));
ipcMain.handle('salvarSync', wrap((o) => engine.salvarSync(o)));
ipcMain.handle('sincronizar', wrap(() => { engine.sincronizar().catch((e) => send('erro', traduz(e))); return true; }));
ipcMain.handle('buscarMudancas', wrap(() => engine.buscarMudancas()));
ipcMain.handle('reativarPasta', wrap((k) => engine.reativarPasta(k)));
ipcMain.handle('esquecerPasta', wrap((k) => engine.esquecerPasta(k)));
ipcMain.handle('sair', wrap(async () => { await engine.logout(); }));
ipcMain.handle('abrirDados', wrap(() => shell.openPath(dataDir)));
ipcMain.handle('validarChaveApi', wrap((id, hash) => validarChave(id, hash)));
ipcMain.handle('salvarChaveApi', wrap((id, hash) => engine.setApiKey(id, hash)));
ipcMain.handle('limparChaveApi', wrap(() => engine.clearApiKey()));
const LOGIN_ITEM = { path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath, args: ['--oculto'] };
ipcMain.handle('opcoes', wrap(() => ({
  autoMount: config.autoMount !== false,
  autoStart: app.getLoginItemSettings(LOGIN_ITEM).openAtLogin,
  atualizacaoAuto: config.atualizacaoAuto !== false,
  cacheSizeGB: config.cacheSizeGB || 10,
  miniaturas: config.miniaturas !== false,
  modoEnvio: config.modoEnvio === 'cache' ? 'cache' : 'direto',
  cachePreviasMB: engine._limitePrevias(),
  pastaCache: engine._pastaCache(),
  pastaCachePadrao: !config.pastaCache,
  portable: !!portableDir,
})));
ipcMain.handle('salvarOpcoes', wrap(async (o) => {
  if ('autoMount' in o) config.autoMount = !!o.autoMount;
  if ('atualizacaoAuto' in o) config.atualizacaoAuto = !!o.atualizacaoAuto;
  if ('cacheSizeGB' in o) engine.setCacheSize(o.cacheSizeGB);
  if ('miniaturas' in o) engine.setMiniaturas(o.miniaturas);
  if ('autoStart' in o) app.setLoginItemSettings({ openAtLogin: !!o.autoStart, ...LOGIN_ITEM });
  saveConfig(config);
  if (await engine.pastaCacheOcupada(o.pastaCache)) throw new Error('Some files are still waiting to be sent to Telegram. Change the cache folder when Transfers is empty.');
  const remontar = engine.setOpcoesCache({ modoEnvio: o.modoEnvio, cachePreviasMB: o.cachePreviasMB, pastaCache: o.pastaCache });
  if (remontar) {
    const ocupado = engine.server && [...engine.server.active.values()].some((a) => a.type === 'enviando');
    if (ocupado) return { remontar: 'depois' };
    const L = engine.mounter.letter;
    await engine.unmount();
    await doMount(L);
    return { remontar: 'feito' };
  }
  return true;
}));
ipcMain.handle('escolherPastaCache', wrap(async () => {
  const r = await dialog.showOpenDialog(win, { title: 'Tele2Drive cache folder', properties: ['openDirectory', 'createDirectory'], defaultPath: engine._pastaCache() });
  if (r.canceled || !r.filePaths[0]) return null;
  const p = r.filePaths[0];
  if (engine.mounter.letter && (p + path.sep).toUpperCase().startsWith(MAC ? (engine.mounter.letter + path.sep).toUpperCase() : engine.mounter.letter + ':')) throw new Error('The cache cannot live inside the Tele2Drive drive itself.');
  return path.join(p, 'Tele2Drive-cache');
}));
ipcMain.handle('cifraLigar', wrap((senha) => engine.ligarCifra(senha)));
ipcMain.handle('cifraDesligar', wrap(() => engine.desligarCifra()));
ipcMain.handle('cifraDesbloquear', wrap((senha) => engine.desbloquearCifra(senha)));
ipcMain.handle('cifraTrocar', wrap((atual, nova) => engine.trocarSenhaCifra(atual, nova)));

// --- updates (logic in src/atualizacao.js, installation in src/instalador.js) -----------------
// Same system as the author's other Mac apps: GitHub is asked once a day (an hourly timer, so long sessions are
// covered too) and a newer release can be installed in place. Windows only gets the link to the release page.
const bundle = MAC && app.isPackaged ? instalador.bundleDe(process.execPath) : null;
let novidade = null, podeInstalar = false, instalando = false, checando = null;

function avaliarAtualizacao(ignorarPuladas) {
  const atual = app.getVersion();
  const nova = atualizacao.avaliar({ atual, cache: config.atualizacao, ignorada: ignorarPuladas ? null : config.atualizacaoIgnorada });
  novidade = nova;
  if (engine) updateTray(engine.state());
  return nova ? { disponivel: true, atual, versao: nova.versao, url: nova.url, instalavel: podeInstalar && !!nova.zip } : { disponivel: false, atual };
}

function consultarRelease() {
  checando = checando || (async () => {
    try {
      config.atualizacao = { checadoEm: Date.now(), ...(await atualizacao.buscarRelease()) };
      saveConfig(config);
      podeInstalar = await instalador.podeInstalar(bundle);
    } finally { checando = null; }
  })();
  return checando;
}

async function checarSozinho() {
  if (config.atualizacaoAuto === false || instalando || !atualizacao.precisaChecar(config.atualizacao)) return;
  try { await consultarRelease(); } catch (e) { return registrar(`update check failed: ${e.message}`); }
  const r = avaliarAtualizacao();
  if (!r.disponivel) return;
  engine.log('Update available:', r.versao);
  send('atualizacao', r);
  // Window open: the banner is enough. Otherwise ask, but never while someone is typing: Return would confirm.
  if (!MAC || win.isVisible()) return;
  while (powerMonitor.getSystemIdleTime() < 10) await new Promise((ok) => setTimeout(ok, 3000));
  if (!win.isVisible()) await oferecer();
}

async function oferecer() {
  const nova = novidade;
  if (!nova || instalando) return;
  win.show(); // the question is a sheet: a windowless dialog would block this process, which serves the drive
  const auto = podeInstalar && !!nova.zip;
  const { response } = await dialog.showMessageBox(win, {
    type: 'info', message: `Tele2Drive ${nova.versao} is available`, detail: `You have ${app.getVersion()}.`,
    buttons: [...(auto ? ['Install and Restart'] : []), 'Download Page', 'Later', 'Skip This Version'], defaultId: 0, cancelId: auto ? 2 : 1,
  });
  switch (response + (auto ? 0 : 1)) {
    case 0: await instalarAtualizacao().catch((e) => send('erro', e.message)); break;
    case 1: await abrirPaginaAtualizacao(); break;
    case 3: ignorarAtualizacao(nova.versao); send('atualizacao', { disponivel: false }); break;
  }
}

async function abrirPaginaAtualizacao() {
  const url = (config.atualizacao && config.atualizacao.url) || '';
  // never open anything but this project's own release pages
  if (!url.startsWith(`https://github.com/${atualizacao.REPO}/releases/`)) throw new Error('No release page to open yet.');
  await shell.openExternal(url);
}

/** Downloads, verifies, quits through the usual path (unmount, index saved) and lets the helper swap the app. */
async function instalarAtualizacao() {
  if (instalando) return;
  if (!novidade || !novidade.zip || !podeInstalar) return abrirPaginaAtualizacao();
  instalando = true;
  try {
    engine.log(`Downloading Tele2Drive ${novidade.versao}...`);
    const pronto = await instalador.preparar(novidade.zip, bundle);
    const saiu = await quitApp(() => { engine.log('Installing the update and restarting.'); instalador.trocar(pronto, bundle); });
    if (!saiu) await instalador.apagar(pronto.work); // the user chose to wait for the uploads
  } catch (e) {
    engine.log('Update failed:', e.message);
    await abrirPaginaAtualizacao().catch(() => {});
    throw new Error(`Update failed. ${e.message} Opening the download page instead.`);
  } finally { instalando = false; }
}

function ignorarAtualizacao(versao) {
  if (!atualizacao.parseVersao(versao)) throw new Error('Unknown version.');
  config.atualizacaoIgnorada = String(versao);
  saveConfig(config);
  avaliarAtualizacao();
  return true;
}

// forcar: the button in Options. Otherwise the answer comes from the last check, without touching the network.
ipcMain.handle('verificarAtualizacao', wrap(async (forcar) => {
  if (forcar) await consultarRelease();
  else podeInstalar = await instalador.podeInstalar(bundle);
  return avaliarAtualizacao(forcar);
}));
ipcMain.handle('ignorarAtualizacao', wrap(ignorarAtualizacao));
ipcMain.handle('abrirAtualizacao', wrap(async () => { await abrirPaginaAtualizacao(); return true; }));
ipcMain.handle('instalarAtualizacao', wrap(async () => { await instalarAtualizacao(); return true; }));
