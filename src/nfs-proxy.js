'use strict';
// Loopback proxy between the macOS NFS client and `rclone serve nfs`.
// rclone answers "not supported" to an NFSv3 exclusive CREATE and macOS reports it as "Operation not
// permitted" instead of falling back. That is what every O_CREAT|O_EXCL open sends: atomic saves,
// ditto, extended attributes. The call is rewritten as a GUARDED create, which also fails when the
// file exists. Everything else goes through untouched.
const net = require('net');

const MAX = 4096; // a CREATE call is a few hundred bytes: longer records (WRITE) are never held

/** Rewrites one RPC record (without its 4-byte marker). Returns the same buffer when not applicable. */
function traduzir(b) {
  try {
    // xid, CALL, rpc v2, program NFS, v3, procedure CREATE
    if (b.readUInt32BE(4) !== 0 || b.readUInt32BE(12) !== 100003 || b.readUInt32BE(16) !== 3 || b.readUInt32BE(20) !== 8) return b;
    const opaco = (o) => o + 4 + Math.ceil(b.readUInt32BE(o) / 4) * 4;
    let o = opaco(24 + 4);  // credential
    o = opaco(o + 4);       // verifier
    o = opaco(opaco(o));    // folder handle, file name
    if (b.readUInt32BE(o) !== 2 || b.length !== o + 12) return b;
    const novo = Buffer.alloc(o + 4 + 24); // GUARDED + sattr3 with nothing set (the client sends SETATTR next)
    b.copy(novo, 0, 0, o);
    novo.writeUInt32BE(1, o);
    return novo;
  } catch { return b; } // truncated or not what it looks like
}

/** Splits the byte stream in RPC records and calls out(buffer) with what must be forwarded. */
function filtro(out) {
  let resto = Buffer.alloc(0), passar = 0;
  return (d) => {
    if (passar >= d.length) { passar -= d.length; return out(d); }
    let b = resto.length ? Buffer.concat([resto, d]) : d;
    const saida = [];
    for (;;) {
      if (passar) { const n = Math.min(passar, b.length); if (n) saida.push(b.subarray(0, n)); b = b.subarray(n); passar -= n; if (passar) break; }
      if (b.length < 4) break;
      const marca = b.readUInt32BE(0), tam = marca & 0x7fffffff;
      if (tam > MAX || !(marca >>> 31)) { passar = 4 + tam; continue; }
      if (b.length < 4 + tam) break;
      const rec = b.subarray(4, 4 + tam), novo = traduzir(rec);
      if (novo === rec) saida.push(b.subarray(0, 4 + tam));
      else { const m = Buffer.alloc(4); m.writeUInt32BE((0x80000000 | novo.length) >>> 0); saida.push(m, novo); }
      b = b.subarray(4 + tam);
    }
    resto = b;
    return saida.length ? out(saida.length === 1 ? saida[0] : Buffer.concat(saida)) : true;
  };
}

/** Starts the proxy towards 127.0.0.1:destino. Resolves to { port, close() }. */
function iniciarProxy(destino) {
  const socks = new Set();
  const srv = net.createServer((c) => {
    const s = net.connect(destino, '127.0.0.1');
    for (const x of [c, s]) { x.setNoDelay(true); socks.add(x); x.on('close', () => { socks.delete(x); c.destroy(); s.destroy(); }); x.on('error', () => {}); }
    const f = filtro((b) => s.write(b));
    c.on('data', (d) => { if (!f(d)) { c.pause(); s.once('drain', () => c.resume()); } });
    s.pipe(c);
  });
  return new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => resolve({ port: srv.address().port, close: () => { srv.close(); for (const x of socks) x.destroy(); } }));
  });
}

module.exports = { iniciarProxy, filtro, traduzir };
