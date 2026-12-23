'use strict';
// Looks for a newer GitHub release and decides whether to tell the user about it.
// No Electron here on purpose: the network call is injectable and the rest is pure, so it can be
// tested in plain node (test/test-atualizacao.js).

const REPO = 'Swallow74/Tele2Drive-mac';
const INTERVALO_MS = 24 * 60 * 60 * 1000;   // check at most once a day
const TIMEOUT_MS = 8000;
const URL_PREFIXO = `https://github.com/${REPO}/releases/tag/`;
// The override is for tests: whatever it points to, only an app signed by the same developer gets installed.
const API_URL = process.env.TELE2DRIVE_UPDATE_URL || `https://api.github.com/repos/${REPO}/releases/latest`;

// "v0.11.0" -> [0, 11, 0]; anything unparseable -> null
function parseVersao(v) {
  const m = String(v == null ? '' : v).trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

// -1 when a < b, 0 when equal (or either side unparseable), 1 when a > b
function comparar(a, b) {
  const pa = parseVersao(a);
  const pb = parseVersao(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return 0;
}

// The cache is only good while it is younger than the interval.
function precisaChecar(cache, agora = Date.now(), intervalo = INTERVALO_MS) {
  const t = Number(cache && cache.checadoEm);
  if (!Number.isFinite(t) || t <= 0) return true;
  return agora - t >= intervalo;
}

// What to show the user: null, or { versao, url } for a release newer than the running one.
// A version the user chose to skip stays hidden until something even newer shows up.
function avaliar({ atual, cache, ignorada }) {
  if (!cache || !cache.tag) return null;
  if (comparar(cache.tag, atual) <= 0) return null;
  if (ignorada && comparar(ignorada, cache.tag) >= 0) return null;
  return {
    versao: String(cache.tag).replace(/^v|-mac$/gi, ''), // -mac keeps our tags apart from upstream's
    url: cache.url || URL_PREFIXO + cache.tag,
    ...(cache.zip && { zip: cache.zip }),
  };
}

// GET a JSON document; fails on any non-200 and on timeouts.
async function httpJson(url, { timeout = TIMEOUT_MS } = {}) {
  const r = await fetch(url, { headers: { 'User-Agent': 'Tele2Drive-update-check', Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout(timeout) });
  if (!r.ok) throw new Error(r.status === 404 ? 'No release published yet.' : `HTTP ${r.status}`);
  return r.json();
}

// Newest published, non-prerelease release. Returns { tag, url, zip? } or throws.
async function buscarRelease({ fetchJson } = {}) {
  const pegar = fetchJson || httpJson;
  const j = await pegar(API_URL);
  if (!j || typeof j !== 'object') throw new Error('empty response');
  if (j.draft || j.prerelease) throw new Error('latest release is a draft or prerelease');
  if (!parseVersao(j.tag_name)) throw new Error(`unexpected tag: ${j.tag_name}`);
  const zip = (j.assets || []).find((a) => /arm64\.zip$/.test(a.name)); // what src/instalador.js installs
  return { tag: String(j.tag_name), url: j.html_url || URL_PREFIXO + j.tag_name, ...(zip && { zip: zip.browser_download_url }) };
}

module.exports = {
  REPO, INTERVALO_MS, API_URL, URL_PREFIXO,
  parseVersao, comparar, precisaChecar, avaliar, httpJson, buscarRelease,
};
