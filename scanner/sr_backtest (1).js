'use strict';
// AK Trading AI — Support/Resistance backtest (XAU/USD, 15m and 1H).
// Level types: swing clusters (4H), previous day/week high-low, round numbers.
// Entries: bounce off the level, or break + retest. SL = 60/65/70 pips (1 pip = $0.10 on gold).
// TP: 1.5R / 2R / 3R, or the next S/R level. Honest protocol: train/validation/test + random-direction control.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
let CFG = {};
try { CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8')); } catch (e) { /* tests */ }
const SB = CFG.sessionBacktest || {}, SR = CFG.srBacktest || {};
const SYMBOL = SR.symbol || SB.symbol || 'XAU/USD';
const TFS = SR.tfs || ['15m', '1h'];
let PIP = SR.pip || SB.pip || 0.1;
let COST = SR.cost != null ? SR.cost : (SB.cost != null ? SB.cost : 0.3);
const SYMBOLS = process.env.SR_SYMBOLS ? process.env.SR_SYMBOLS.split(',').map(x => x.trim()).filter(Boolean) : [SYMBOL];
const OUT = process.env.SR_OUT || 'sr_backtest.txt';
const FX_COST_PIPS = +process.env.SR_FX_COST || 1.5; // forex spread+slippage, in pips
let U = 1, ROUND = [50, 100], RL = ['$50', '$100']; // U = price units per "gold-dollar" (=10 pips)
function setSym(sym) {
  if (/XAU|GOLD/i.test(sym)) { PIP = 0.1; COST = 0.3; ROUND = [50, 100]; RL = ['$50', '$100']; }
  else { PIP = /JPY/i.test(sym) ? 0.01 : 0.0001; COST = FX_COST_PIPS * PIP; ROUND = [50 * PIP, 100 * PIP]; RL = ['50 pip', '100 pip']; }
  U = 10 * PIP; LNAME.round50 = 'дөңгелек ' + RL[0]; LNAME.round100 = 'дөңгелек ' + RL[1];
}
const CANDLES = SR.candles || SB.candles || { '15m': 50000, '1h': 20000 };
const NULLS = SR.nulls != null ? SR.nulls : 8;
const KEY = (process.env.TD_KEY || '').trim();
const TG_TOKEN = (process.env.TG_TOKEN || '').trim();
const TG_CHAT = (process.env.TG_CHAT || '').trim();
const TFMS = { '15m': 9e5, '1h': 36e5 };
const TDI = { '15m': '15min', '1h': '1h' };
const H4 = 144e5, DAY = 864e5, WEEK = 7 * DAY;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const RETRY_MS = +process.env.RETRY_MS || 65000;

// ---------------- data (Twelve Data with rate-limit handling) ----------------
async function tdGet(url) {
  for (let a = 0; a < 5; a++) {
    const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
    let j = null; try { j = await r.json(); } catch (e) { /* not json */ }
    const msg = (j && j.message) || '';
    if (r.status === 429 || (j && j.code === 429)) {
      if (/day|daily/i.test(msg)) throw new Error('Twelve Data КҮНДІК лимиті бітті. Ертең қайталаңыз.');
      console.log(`Twelve Data минуттық лимит (429). ${RETRY_MS / 1000} сек күтеміз... (${a + 1}/5)`);
      await sleep(RETRY_MS); continue;
    }
    if (!r.ok) throw new Error('HTTP ' + r.status + (msg ? ' — ' + msg.slice(0, 120) : ''));
    return j;
  }
  throw new Error('Twelve Data лимиті: 5 рет қайталап та болмады.');
}
const fmtDT = t => new Date(t).toISOString().slice(0, 19).replace('T', ' ');
async function twelvePages(sym, tf, total) {
  let out = [], end = '';
  while (out.length < total) {
    const n = Math.min(5000, total - out.length);
    const d = await tdGet(`https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(sym)}&interval=${TDI[tf]}&outputsize=${n}&timezone=UTC&apikey=${KEY}${end ? '&end_date=' + encodeURIComponent(end) : ''}`);
    if (d.status === 'error' || !d.values || !d.values.length) { if (out.length) break; throw new Error(d.message || 'Twelve Data қатесі'); }
    const rows = d.values.map(x => ({ t: Date.parse(x.datetime.replace(' ', 'T') + 'Z'), o: +x.open, h: +x.high, l: +x.low, c: +x.close })).reverse();
    out = rows.concat(out); end = fmtDT(rows[0].t - 1000);
    if (d.values.length < n) break;
    await sleep(+process.env.PAGE_MS>=0?+process.env.PAGE_MS:7800);
  }
  const seen = new Set();
  return out.filter(x => !seen.has(x.t) && seen.add(x.t)).sort((a, b) => a.t - b.t);
}

// ---------------- aggregation and level providers ----------------
function aggregate(C, ms, off = 0) {
  const out = []; let cur = null;
  for (const x of C) {
    const b = Math.floor((x.t - off) / ms) * ms + off;
    if (!cur || cur.t !== b) { cur = { t: b, o: x.o, h: x.h, l: x.l, c: x.c }; out.push(cur); }
    else { cur.h = Math.max(cur.h, x.h); cur.l = Math.min(cur.l, x.l); cur.c = x.c; }
  }
  return out;
}
function lastClosed(bars, ms, t) { // index of last bar with t_bar + ms <= t, or -1
  let lo = 0, hi = bars.length - 1, r = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (bars[m].t + ms <= t) { r = m; lo = m + 1; } else hi = m - 1; }
  return r;
}
function swingProvider(C, minTouches) {
  const B = aggregate(C, H4), piv = [];
  for (let k = 2; k < B.length - 2; k++) {
    const conf = B[k + 2].t + H4; // confirmed when bar k+2 closes (no look-ahead)
    const isH = B[k].h > B[k - 1].h && B[k].h > B[k - 2].h && B[k].h >= B[k + 1].h && B[k].h >= B[k + 2].h;
    const isL = B[k].l < B[k - 1].l && B[k].l < B[k - 2].l && B[k].l <= B[k + 1].l && B[k].l <= B[k + 2].l;
    if (isH) piv.push({ conf, p: B[k].h }); if (isL) piv.push({ conf, p: B[k].l });
  }
  piv.sort((a, b) => a.conf - b.conf);
  const cache = new Map();
  return t => {
    const key = Math.floor(t / H4);
    if (cache.has(key)) return cache.get(key);
    const act = piv.filter(q => q.conf <= t && q.conf >= t - 60 * DAY).map(q => q.p).sort((a, b) => a - b);
    const out = []; let g = [];
    const flush = () => { if (g.length >= minTouches) out.push(g.reduce((a, b) => a + b, 0) / g.length); g = []; };
    for (const p of act) { if (g.length && p - g[g.length - 1] > 4 * U) flush(); g.push(p); }
    flush();
    cache.set(key, out); return out;
  };
}
function prevDWProvider(C) {
  const D = aggregate(C, DAY), W = aggregate(C, WEEK, 4 * DAY), cache = new Map();
  return t => {
    const key = Math.floor(t / DAY);
    if (cache.has(key)) return cache.get(key);
    const out = [], d = lastClosed(D, DAY, t), w = lastClosed(W, WEEK, t);
    if (d >= 0) out.push(D[d].h, D[d].l);
    if (w >= 0) out.push(W[w].h, W[w].l);
    cache.set(key, out); return out;
  };
}
function roundProvider(step) {
  return (t, px) => { const out = []; for (let L = Math.ceil((px - 80 * U) / step) * step; L <= px + 80 * U; L += step) out.push(L); return out; };
}

// ---------------- event generation (signals independent of SL/TP) ----------------
function genEvents(C, tf, prov, entry, tolRaw) {
  const tol = tolRaw * U;
  const ev = [], cool = new Map(), pend = [], tfms = TFMS[tf], expiry = Math.round(24 * 36e5 / tfms);
  const push = (i, dir, lv) => {
    const E = C[i].c; let up = Infinity, dn = Infinity;
    for (const L of lv) { if (L > E + U) up = Math.min(up, L - E); if (L < E - U) dn = Math.min(dn, E - L); }
    ev.push({ i, dir, nextUp: up === Infinity ? 0 : up, nextDn: dn === Infinity ? 0 : dn });
  };
  for (let i = 2; i < C.length; i++) {
    const x = C[i], p = C[i - 1], lv = prov(x.t + tfms, x.c);
    if (!lv.length) continue;
    if (entry === 'bounce') {
      let best = null, bd = Infinity;
      for (const L of lv) {
        const k = Math.round(L / (2 * U));
        if ((cool.get(k) || 0) > i) continue;
        const d = Math.abs(x.c - L);
        if (x.l <= L + tol && x.l >= L - 15 * U && x.c > L && x.c > x.o && p.c > L && d < bd) { best = { dir: 1, k }; bd = d; }
        if (x.h >= L - tol && x.h <= L + 15 * U && x.c < L && x.c < x.o && p.c < L && d < bd) { best = { dir: -1, k }; bd = d; }
      }
      if (best) { cool.set(best.k, i + 8); push(i, best.dir, lv); }
    } else {
      for (const L of lv) {
        const dir = p.c <= L && x.c > L ? 1 : p.c >= L && x.c < L ? -1 : 0;
        if (dir && !pend.some(q => q.dir === dir && Math.abs(q.L - L) <= 3 * U)) pend.push({ L, dir, exp: i + expiry, start: i });
      }
      for (let k = pend.length - 1; k >= 0; k--) {
        const q = pend[k]; if (q.start === i) continue;
        if (i > q.exp) { pend.splice(k, 1); continue; }
        if (q.dir === 1) {
          if (x.c < q.L - tol) { pend.splice(k, 1); continue; }
          if (x.l <= q.L + tol && x.c > q.L && x.c > x.o) { push(i, 1, lv); pend.splice(k, 1); }
        } else {
          if (x.c > q.L + tol) { pend.splice(k, 1); continue; }
          if (x.h >= q.L - tol && x.c < q.L && x.c < x.o) { push(i, -1, lv); pend.splice(k, 1); }
        }
      }
      if (pend.length > 40) pend.splice(0, pend.length - 40);
    }
  }
  return ev;
}

// ---------------- trade simulation (sequential, one trade at a time) ----------------
const inSess = t => { const h = new Date(t).getUTCHours(); return h >= 7 && h < 22; };
function simulate(C, tf, evs, v) {
  const trades = [], dlBars = Math.round(24 * 36e5 / TFMS[tf]), dsl = v.slPips * PIP;
  let busy = -1;
  for (const e of evs) {
    if (e.i <= busy) continue;
    if (v.sess && !inSess(C[e.i].t)) continue;
    let dir = e.dir;
    if (v.rnd) { const h = Math.imul((e.i * 2654435761 + v.rnd * 40503) | 0, 2246822519) >>> 0; if ((h >>> 9) & 1) dir = -dir; }
    let dtp;
    if (v.tp === 'next') { const d = dir > 0 ? e.nextUp : e.nextDn; if (!d || d < dsl) continue; dtp = Math.min(d, 5 * dsl); }
    else dtp = v.tp * dsl;
    const E = C[e.i].c, SL = E - dir * dsl, TP = E + dir * dtp;
    let exit = null, out = 'TIME', j = e.i + 1, last = E;
    for (; j < C.length && j <= e.i + dlBars; j++) {
      const y = C[j]; last = y.c;
      if (dir === 1 ? y.l <= SL : y.h >= SL) { out = 'LOSS'; exit = dir === 1 ? Math.min(SL, y.o) : Math.max(SL, y.o); break; }
      if (dir === 1 ? y.h >= TP : y.l <= TP) { out = 'WIN'; exit = dir === 1 ? Math.max(TP, y.o) : Math.min(TP, y.o); break; }
    }
    if (exit === null) exit = last;
    busy = Math.min(j, C.length - 1);
    const gross = dir * (exit - E);
    trades.push({ i: e.i, dir, out, gross: gross / PIP, net: (gross - COST) / PIP });
  }
  return trades;
}

function stats(T) {
  const S = { n: T.length, W: 0, L: 0, TIME: 0, net: 0, pos: 0, neg: 0, sq: 0 };
  for (const t of T) {
    S[t.out === 'WIN' ? 'W' : t.out === 'LOSS' ? 'L' : 'TIME']++;
    S.net += t.net; S.sq += t.net * t.net;
    if (t.net > 0) S.pos += t.net; else S.neg -= t.net;
  }
  S.avg = S.n ? S.net / S.n : 0;
  S.pf = S.neg > 0 ? S.pos / S.neg : (S.pos > 0 ? 99 : 0);
  S.wr = S.n ? S.W / S.n * 100 : 0;
  const sd = S.n > 1 ? Math.sqrt(Math.max(0, S.sq / S.n - S.avg * S.avg)) : 0;
  S.t = S.n > 1 && sd > 0 ? S.avg / (sd / Math.sqrt(S.n)) : 0;
  return S;
}
const fmt = S => `${S.n} сауда · ${S.W}W/${S.L}L/${S.TIME}T · WR ${S.wr.toFixed(0)}% · Net ${S.net >= 0 ? '+' : ''}${S.net.toFixed(0)} pip · орт. ${S.avg >= 0 ? '+' : ''}${S.avg.toFixed(1)} pip · PF ${S.pf.toFixed(2)} · t=${S.t.toFixed(1)}`;
const dirStr = T => { const b = stats(T.filter(t => t.dir === 1)), s = stats(T.filter(t => t.dir === -1)); return `BUY ${b.n} (${b.net >= 0 ? '+' : ''}${b.net.toFixed(0)} pip) · SELL ${s.n} (${s.net >= 0 ? '+' : ''}${s.net.toFixed(0)} pip)`; };

// ---------------- grids ----------------
const LEVELS = ['swing1', 'swing2', 'prevDW', 'round50', 'round100'];
const LNAME = { swing1: 'swing (≥1 рет)', swing2: 'swing (≥2 рет)', prevDW: 'алдыңғы күн/апта H/L', round50: 'дөңгелек $50', round100: 'дөңгелек $100' };
const ENAME = { bounce: 'қайту (bounce)', retest: 'бұзу+retest' };
const vname = v => `${LNAME[v.level]} · ${ENAME[v.entry]} · tol ${v.tol * 10} pip · SL ${v.slPips}pip · TP ${v.tp === 'next' ? 'келесі S/R' : v.tp + 'R'} · ${v.sess ? 'Лондон+NY сағаттары' : 'барлық сағат'}`;

function buildEvents(C, tf) {
  const provs = { swing1: swingProvider(C, 1), swing2: swingProvider(C, 2), prevDW: prevDWProvider(C), round50: roundProvider(ROUND[0]), round100: roundProvider(ROUND[1]) };
  const EV = {};
  for (const level of LEVELS) for (const entry of ['bounce', 'retest']) for (const tol of [1.5, 3])
    EV[`${level}|${entry}|${tol}`] = genEvents(C, tf, provs[level], entry, tol);
  return EV;
}
function runGrid(C, tf, EV, rnd) {
  const N = C.length, rows = [];
  for (const level of LEVELS) for (const entry of ['bounce', 'retest']) for (const tol of [1.5, 3])
    for (const slPips of [60, 65, 70]) for (const tp of [1.5, 2, 3, 'next']) for (const sess of [false, true]) {
      const v = { level, entry, tol, slPips, tp, sess, rnd };
      const T = simulate(C, tf, EV[`${level}|${entry}|${tol}`], v);
      const seg = (a, b) => T.filter(t => t.i >= a * N && t.i < b * N);
      rows.push({ v, T, tr: stats(seg(0, 0.7)), te: stats(seg(0.7, 1)), a: stats(seg(0, 0.5)), b: stats(seg(0.5, 0.75)), c: stats(seg(0.75, 1)) });
    }
  return rows;
}
function selectBest(rows) {
  const ok = rows.filter(r => r.a.n >= 40 && r.b.n >= 20 && r.a.net > 0 && r.b.net > 0 && r.a.pf > 1.05 && r.b.pf > 1.05);
  ok.sort((x, y) => Math.min(y.a.avg, y.b.avg) - Math.min(x.a.avg, x.b.avg));
  return ok[0] || null;
}

function analyzeTF(C, tf, log) {
  const t0 = Date.now(), N = C.length;
  const days = Math.round((C[N - 1].t - C[0].t) / DAY);
  log(`\n==================== ${tf} ====================\n${N} шам, ~${days} күн. SL = 60/65/70 pip, spread+slippage ${(COST / PIP).toFixed(1)} pip`);
  const EV = buildEvents(C, tf);
  const real = runGrid(C, tf, EV, 0);
  log(`Нұсқа саны: ${real.length}. Train = алғашқы 70%, Test = соңғы 30%.`);

  for (const tp of [2, 'next']) {
    log(`\n--- НЕГІЗГІ МАТРИЦА: SL 65 pip, TP ${tp === 'next' ? 'келесі S/R' : tp + 'R'}, tol 30 pip, барлық сағат ---`);
    for (const level of LEVELS) for (const entry of ['bounce', 'retest']) {
      const r = real.find(x => x.v.level === level && x.v.entry === entry && x.v.tol === 3 && x.v.slPips === 65 && x.v.tp === tp && !x.v.sess);
      log(`${LNAME[level]} · ${ENAME[entry]}\n   train ${fmt(r.tr)}\n   test  ${fmt(r.te)}\n   test бағыт: ${dirStr(r.T.filter(t => t.i >= 0.7 * N))}`);
    }
  }
  const cand = real.filter(r => r.tr.n >= 60).sort((x, y) => y.tr.avg - x.tr.avg);
  log('\n--- Train бойынша үздік 6 нұсқа (≥60 сауда) және олардың TEST нәтижесі ---');
  cand.slice(0, 6).forEach(r => log(`${vname(r.v)}\n   train ${fmt(r.tr)}\n   test  ${fmt(r.te)}`));

  log(`\n=============== ҚАТАҢ ІЗДЕУ (${tf}): train 50% / validation 25% / test 25% ===============`);
  const sel = selectBest(real); let pass = false;
  if (!sel) log('Train мен validation екеуінде де оң (PF>1.05) нұсқа табылмады.');
  else {
    pass = sel.c.n >= 25 && sel.c.net > 0 && sel.c.pf > 1.1;
    log(`Таңдалған жалғыз нұсқа:\n${vname(sel.v)}\n   train ${fmt(sel.a)}\n   valid ${fmt(sel.b)}\n   TEST (бір рет) ${fmt(sel.c)}\n   test бағыт: ${dirStr(sel.T.filter(t => t.i >= 0.75 * N))}`);
    const ch = []; for (let k = 0; k < 6; k++) ch.push(stats(sel.T.filter(t => t.i >= k * N / 6 && t.i < (k + 1) * N / 6)));
    log(`Тұрақтылық (6 тең кезең, Net $): ${ch.map(c => (c.net >= 0 ? '+' : '') + c.net.toFixed(0)).join(' | ')} · оң кезең: ${ch.filter(c => c.net > 0).length}/6`);
  }
  let nSel = 0, nPass = 0;
  for (let k = 1; k <= NULLS; k++) { const s2 = selectBest(runGrid(C, tf, EV, k)); if (s2) { nSel++; if (s2.c.n >= 25 && s2.c.net > 0 && s2.c.pf > 1.1) nPass++; } }
  log(`Бақылау: бағыт кездейсоқ болғанда сол процедура ${NULLS} жолдың ${nSel}-інде «нұсқа» тапты, ${nPass}-інде test те оң шықты (${(100 * nPass / NULLS).toFixed(0)}%).`);
  let verdict;
  if (pass && nPass <= 1) verdict = `${tf}: таңдалған нұсқа test-тен өтті, кездейсоқ өту сирек (${nPass}/${NULLS}). Әлсіз, бірақ нақты белгі; демода тексеру керек.`;
  else if (pass) verdict = `${tf}: таңдалған нұсқа test-тен өтті, бірақ кездейсоқ деректе де процедура жиі «өтеді» (${nPass}/${NULLS}), сондықтан дәлел емес.`;
  else verdict = `${tf}: қатаң іздеуден кейін test-тен өткен сенімді нұсқа жоқ.`;
  log('ҚОРЫТЫНДЫ ' + verdict + `  [${((Date.now() - t0) / 1000).toFixed(0)} сек]`);
  const m = real.find(x => x.v.level === 'swing1' && x.v.entry === 'bounce' && x.v.tol === 3 && x.v.slPips === 65 && x.v.tp === 2 && !x.v.sess);
  return `${tf}: swing+bounce, SL65, TP2R test: ${fmt(m.te)}\n${verdict}`;
}

async function main() {
  const t0 = Date.now(), lines = [], summary = [];
  const log = s => { console.log(s); lines.push(s); };
  if (!KEY) throw new Error('TD_KEY secret керек');
  for (const sym of SYMBOLS) {
    setSym(sym);
    log(`\n################ ${sym} ################\nAK Support/Resistance backtest · ${sym} · 1 pip=${PIP} · SL 60–70 pip · spread+slippage ${(COST / PIP).toFixed(1)} pip · ${new Date().toISOString().slice(0, 10)}`);
    for (const tf of TFS) {
      try {
        const C = await twelvePages(sym, tf, CANDLES[tf] || 5000);
        if (C.length < 3000) throw new Error('Тарих тым қысқа: ' + C.length);
        summary.push(sym + ' ' + analyzeTF(C, tf, log));
      } catch (e) { log(`\n== ${sym} ${tf}: өткізілді — ${e.message}`); summary.push(`${sym} ${tf}: ${e.message}`); }
    }
  }
  log(`\nЕскертулер: бір шамда SL мен TP бірге болса SL саналады. Шығын (spread+slippage) pip-пен есептелген. Деңгейлер тек сигнал уақытына дейінгі деректен салынады (look-ahead жоқ). Бір уақытта бір сауда. Ұстау ≤24 сағ.`);
  log(`Уақыт: ${((Date.now() - t0) / 1000).toFixed(0)} сек.`);
  fs.mkdirSync(path.join(ROOT, 'data'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'data', OUT), lines.join('\n') + '\n');
  if (TG_TOKEN && TG_CHAT) {
    try { await fetch('https://api.telegram.org/bot' + TG_TOKEN + '/sendMessage', { method: 'POST', body: new URLSearchParams({ chat_id: TG_CHAT, text: ('🧪 Support/Resistance backtest\n\n' + summary.join('\n\n')).slice(0, 3900) }) }); } catch (e) { /* ignore */ }
  }
}
if (require.main === module) main().catch(e => { console.error(e.message); process.exitCode = 1; });
module.exports = { aggregate, genEvents, roundProvider, swingProvider, prevDWProvider, simulate, stats };
