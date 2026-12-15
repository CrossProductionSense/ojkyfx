#!/usr/bin/env node
// 📡 free trading signals — daily picks: https://194-242-56-10.sslip.io/m/gh
/**
 * Part 31 — V-rebound entries at the top of a wide range, and "when not to trade" regime markers.
 * Rules pre-registered in research_notes.md Part 31 (commit d9bdd62) before this was run.
 *
 * Same engine as Parts 18/20/23/29: real EmaTrendStrategy with live env, H1 aggregated from M1 bid/ask mids,
 * Oanda H4 HTF closed by signal time, M1 bid/ask fills via simulateBracket, stop = clamp(1.5×ATR, $2, $20),
 * TP 2R, 120h cap, session 08–22 UK (judged on the fill time).
 *
 * Population (i): allowed signals. Population (ii): every trend-aligned H1 bar (the strategy's `candidate`).
 *
 * Usage: node research_v_rebound.js <cacheDir>   (needs XAU_M1_BA.json + XAU_H4_mid.json)
 * Env:   VR_BOOT=4000
 */
import fs from 'fs';

Object.assign(process.env, {
  EMA_TREND_ADX_MIN: '20', EMA_TREND_RSI_SELL_MIN: '45', EMA_TREND_MAX_SL: '2000', EMA_TREND_MIN_SL: '200',
  EMA_TREND_ATR_SL_MULT: '1.5', EMA_TREND_PULLBACK_PCT: '0.3', EMA_TREND_LEG_FILTER_ENFORCE: 'true',
  EMA_TREND_LEG_FILTER_THRESHOLD: '2.0', EMA_TREND_FAST: '3', EMA_TREND_MEDIUM: '8', EMA_TREND_SLOW: '21',
  EMA_TREND_TP_RR: '2.0', ALLOW_SHORT: 'true', TRADING_START_HOUR: '8', TRADING_END_HOUR: '22',
});
const { default: TechnicalAnalysis } = await import('./src/technical_analysis.js');
const { default: EmaTrendStrategy } = await import('./src/ema_trend_strategy.js');
const { simulateBracket, firstBarAtOrAfter } = await import('./scripts/label_signals.mjs');

const DIR = process.argv[2];
const SPLIT = Date.parse('2025-10-01T00:00:00Z');
const FWD = Date.parse('2026-10-29T00:00:00Z');       // forward window: signals after Oct 28 2026
const LAST12W = Date.parse('2026-09-14T00:00:00Z');   // Q3 window
const NBOOT = parseInt(process.env.VR_BOOT || '4000');
const CAP_MS = 120 * 3600e3;
const COOLDOWN_MS = 2 * 3600e3;
const H = 3600e3;
const silent = { info() {}, warn() {}, error() {}, debug() {} };

const rows = JSON.parse(fs.readFileSync(`${DIR}/XAU_M1_BA.json`));
const H4 = JSON.parse(fs.readFileSync(`${DIR}/XAU_H4_mid.json`));
const bars = rows.map(r => ({ t: r[0], bo: r[1], bh: r[2], bl: r[3], bc: r[4], ao: r[5], ah: r[6], al: r[7], ac: r[8] }));
function aggregateH1() {
  const out = []; let cur = null;
  for (const r of rows) {
    const b = Math.floor(r[0] / H) * H;
    const mo = (r[1] + r[5]) / 2, mh = (r[2] + r[6]) / 2, ml = (r[3] + r[7]) / 2, mc = (r[4] + r[8]) / 2;
    if (!cur || cur.t !== b) { if (cur) out.push(cur); cur = { t: b, open: mo, high: mh, low: ml, close: mc }; }
    else { cur.high = Math.max(cur.high, mh); cur.low = Math.min(cur.low, ml); cur.close = mc; }
  }
  out.push(cur);
  return out.map(c => ({ ...c, time: new Date(c.t).toISOString(), complete: true }));
}
const H1 = aggregateH1();
const ukFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: 'numeric', hourCycle: 'h23' });
const ukHour = ms => parseInt(ukFmt.format(new Date(ms)));
const inSession = ms => { const h = ukHour(ms); return h >= 8 && h < 22; };

// ---------- one pass ----------
const ta = new TechnicalAnalysis(silent);
const strat = new EmaTrendStrategy(silent, ta);
strat.saveState = () => {};
const DELAYS = [15, 0];
const cands = [];   // every trend-aligned bar; .allowed marks population (i)
const blocks = [];
let h = 0;
function resolve(closeMs, dir, atr) {
  const per = {};
  for (const d of DELAYS) {
    const fillMs = closeMs + d * 60e3;
    const start = firstBarAtOrAfter(bars, fillMs);
    if (start < 0 || start >= bars.length) return null;
    const sl = Math.max(2, Math.min(20, atr * 1.5));
    const o = simulateBracket(bars, start, dir, sl, 2, CAP_MS);
    if (!o) return null;
    per[d] = { R: o.r, exitMs: o.exitTime, inSess: inSession(fillMs), late: [20, 21].includes(ukHour(fillMs)) };
  }
  return per;
}
for (let i = 250; i < H1.length; i++) {
  const closeMs = H1[i].t + H;
  while (h < H4.length && H4[h].t + 4 * H <= closeMs) h++;
  const win = H1.slice(i - 249, i + 1);
  let analysis;
  try { analysis = { indicators: ta.getLatestIndicators(win) }; } catch { continue; }
  strat.lastSignalCandleTime = null;
  const res = strat.evaluateSetup(analysis, win, H4.slice(Math.max(0, h - 140), h));
  const dir = res.signal || res.candidate?.direction;
  if (!dir) continue;
  if (res.skipReason === 'leg_filter') blocks.push({ closeMs, dir });
  const atr = strat.lastATR, sgn = dir === 'LONG' ? 1 : -1, L = win.length - 1;
  if (!atr) continue;
  const e3 = ta.calculateEMA(win, 3), e8 = ta.calculateEMA(win, 8), e21 = ta.calculateEMA(win, 21);
  const state = k => (e3[k] > e8[k] && e8[k] > e21[k]) ? 1 : (e3[k] < e8[k] && e8[k] < e21[k]) ? -1 : 0;
  let age = 0;
  for (let k = L; k >= 0 && e21[k] != null; k--) { if (state(k) === sgn) age++; else break; }
  let chop = 0;
  for (let k = L - 23; k <= L; k++) if (state(k) !== state(k - 1)) chop++;
  let path = 0;
  for (let k = L - 23; k <= L; k++) path += Math.abs(win[k].close - win[k - 1].close);
  const er = path > 0 ? Math.abs(win[L].close - win[L - 24].close) / path : 0;
  const pos = n => {
    const seg = win.slice(-n); const hi = Math.max(...seg.map(c => c.high)), lo = Math.min(...seg.map(c => c.low));
    const p = hi > lo ? (win[L].close - lo) / (hi - lo) : 0.5;
    return { range: hi - lo, p: sgn > 0 ? p : 1 - p };
  };
  const p6 = pos(6), p24 = pos(24);
  const per = resolve(closeMs, dir, atr);
  if (!per) continue;
  cands.push({
    closeMs, dir, month: new Date(closeMs).toISOString().slice(0, 7), atr, allowed: !!res.signal, skip: res.skipReason || null,
    age, chop, er, pos6: p6.p, leg6: p6.range / atr, pos24: p24.p,
    vtop: p6.range / atr > 2.0 && p6.p >= 2 / 3, per,
  });
}
for (const s of cands) {
  let best = Infinity;
  for (const b of blocks) { if (b.dir === s.dir && b.closeMs < s.closeMs) best = Math.min(best, (s.closeMs - b.closeMs) / H); }
  s.postBlock = best <= 6;
}
const allowed = cands.filter(s => s.allowed);

// ---------- stats ----------
const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const sum = a => a.reduce((x, y) => x + y, 0);
const f = x => Number.isFinite(x) ? (x >= 0 ? '+' : '') + x.toFixed(3) : '  n/a ';
const pct = (q, a) => a[Math.min(a.length - 1, Math.max(0, Math.floor(q * a.length)))];
function bootDiffMeans(A, B, key, qlo = 0.05, qhi = 0.95) {  // mean(A) − mean(B), month-block bootstrap
  if (!A.length || !B.length) return { lo: NaN, hi: NaN };
  const months = [...new Set([...A, ...B].map(s => s.month))];
  const agg = Object.fromEntries(months.map(m => [m, [0, 0, 0, 0]]));
  for (const x of A) { agg[x.month][0] += key(x); agg[x.month][1]++; }
  for (const x of B) { agg[x.month][2] += key(x); agg[x.month][3]++; }
  const d = [];
  for (let b = 0; b < NBOOT; b++) {
    let sa = 0, na = 0, sb = 0, nb = 0;
    for (let j = 0; j < months.length; j++) { const g = agg[months[(Math.random() * months.length) | 0]]; sa += g[0]; na += g[1]; sb += g[2]; nb += g[3]; }
    if (na && nb) d.push(sa / na - sb / nb);
  }
  d.sort((x, y) => x - y);
  return { lo: pct(qlo, d), hi: pct(qhi, d) };
}
function portfolio(set, d) {
  const taken = []; let free = 0;
  for (const s of set) {
    if (!s.per[d].inSess) continue;
    const fill = s.closeMs + d * 60e3;
    if (fill < free) continue;
    taken.push(s); free = s.per[d].exitMs + COOLDOWN_MS;
  }
  return taken;
}
function bootMonthDiff(P1, P0, d) {
  const months = [...new Set([...P1, ...P0].map(s => s.month))];
  const md = Object.fromEntries(months.map(m => [m, sum(P1.filter(s => s.month === m).map(s => s.per[d].R)) - sum(P0.filter(s => s.month === m).map(s => s.per[d].R))]));
  const out = [];
  for (let b = 0; b < NBOOT; b++) { let s = 0; for (let j = 0; j < months.length; j++) s += md[months[(Math.random() * months.length) | 0]]; out.push(s); }
  out.sort((x, y) => x - y);
  return { diff: sum(Object.values(md)), lo: pct(0.05, out), hi: pct(0.95, out) };
}
const iso = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const wr = (A, R) => `${(100 * A.filter(s => R(s) > 0).length / (A.length || 1)).toFixed(0).padStart(3)}%`;

const span = `${new Date(H1[250].t).toISOString().slice(0, 10)} → ${new Date(H1.at(-1).t).toISOString().slice(0, 10)}`;
console.log(`Part 31 V-rebound + regime markers — ${span}`);
console.log(`trend-aligned bars ${cands.length}; allowed signals ${allowed.length}; leg blocks ${blocks.length}`);

// ---------- Q1: V-top ----------
const verdict = {};
for (const d of DELAYS) {
  const R = s => s.per[d].R;
  const sess = allowed.filter(s => s.per[d].inSess);
  const A = sess.filter(s => s.vtop), B = sess.filter(s => !s.vtop);
  console.log(`\n================ Q1 V-TOP, ENTRY +${d} min ${d === 15 ? '(PRIMARY)' : '(sensitivity)'} ================`);
  const diff = mean(A.map(R)) - mean(B.map(R)); const ci = bootDiffMeans(A, B, R);
  console.log(`allowed in-session n ${sess.length}, E[R] ${f(mean(sess.map(R)))}`);
  console.log(`V-top   n ${A.length}  E[R] ${f(mean(A.map(R)))}  WR ${wr(A, R)}   (year 1 n ${A.filter(s => s.closeMs < SPLIT).length} E[R] ${f(mean(A.filter(s => s.closeMs < SPLIT).map(R)))}; recent n ${A.filter(s => s.closeMs >= SPLIT).length} E[R] ${f(mean(A.filter(s => s.closeMs >= SPLIT).map(R)))})`);
  console.log(`other   n ${B.length}  E[R] ${f(mean(B.map(R)))}  WR ${wr(B, R)}`);
  console.log(`diff (V-top − other) ${f(diff)} [90% CI ${f(ci.lo)}, ${f(ci.hi)}]`);
  console.log(`overlap: ${A.filter(s => s.postBlock).length} of ${A.length} V-tops are post-block (≤6h); post-block set n ${sess.filter(s => s.postBlock).length} E[R] ${f(mean(sess.filter(s => s.postBlock).map(R)))}; V-top & not post-block n ${A.filter(s => !s.postBlock).length} E[R] ${f(mean(A.filter(s => !s.postBlock).map(R)))}`);
  const live = portfolio(allowed, d), blk = portfolio(allowed.filter(s => !s.vtop), d);
  const st = P => { const r = P.map(R); let eq = 0, pk = 0, dd = 0; for (const x of r) { eq += x; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); } return `n ${String(P.length).padStart(3)}  sumR ${f(sum(r)).padStart(8)}  E[R] ${f(mean(r))}  WR ${wr(P, R)}  maxDD ${dd.toFixed(1)}R`; };
  console.log(`portfolio LIVE         ${st(live)}`);
  console.log(`portfolio BLOCK V-TOP  ${st(blk)}`);
  const removed = live.filter(s => !blk.includes(s)), added = blk.filter(s => !live.includes(s));
  console.log(`  removed ${removed.length} live trades (${removed.filter(s => R(s) > 0).length} winners, sumR ${f(sum(removed.map(R)))}); displaced-in ${added.length} (${added.filter(s => R(s) > 0).length} winners, sumR ${f(sum(added.map(R)))})`);
  const all = bootMonthDiff(blk, live, d);
  console.log(`  sumR diff (block − live) ${f(all.diff)} [90% CI ${f(all.lo)}, ${f(all.hi)}]`);
  const halfs = [['year 1', s => s.closeMs < SPLIT], ['recent', s => s.closeMs >= SPLIT]].map(([lab, fn]) => {
    const dd = sum(blk.filter(fn).map(R)) - sum(live.filter(fn).map(R));
    console.log(`  ${lab}: diff ${f(dd)}`);
    return dd;
  });
  Object.assign(verdict, { [`n${d}`]: A.length, [`b${d}`]: diff < 0 && ci.hi < 0, [`dsign${d}`]: diff, [`c${d}`]: all.diff > 0 && all.lo > 0, [`d${d}`]: halfs.every(x => x >= 0), [`pdiff${d}`]: all.diff });
  if (d === 15) {
    const fw = sess.filter(s => s.closeMs >= FWD);
    console.log(`forward window (signals after Oct 28 2026): ${fw.length} allowed in-session signals`);
    for (const s of fw) console.log(`  ${iso(s.closeMs)} ${s.dir.padEnd(5)} leg6 ${s.leg6.toFixed(2)}× pos6 ${(100 * s.pos6).toFixed(0)}%  ${s.vtop ? 'V-TOP' : '     '} ${s.postBlock ? 'post-block' : ''}  R ${f(R(s))}`);
    console.log('all V-top in-session signals:');
    for (const s of A) console.log(`  ${iso(s.closeMs)} ${s.dir.padEnd(5)} leg6 ${s.leg6.toFixed(2)}× pos6 ${(100 * s.pos6).toFixed(0)}% age ${String(s.age).padStart(3)} ${s.postBlock ? 'post-block' : '          '} R ${f(R(s))}${live.includes(s) ? '  [live portfolio]' : ''}`);
  }
}
console.log('\nQ1 SCREEN (primary = +15 min)');
const a = verdict.n15 >= 15;
const e = Math.sign(verdict.dsign0) === Math.sign(verdict.dsign15) && Math.sign(verdict.pdiff0) === Math.sign(verdict.pdiff15);
console.log(` a(n≥15)=${a} (n=${verdict.n15})  b(diff<0, CI<0)=${verdict.b15}  c(portfolio>0, CI>0)=${verdict.c15}  d(both halves ≥0)=${verdict.d15}  e(+0 same sign)=${e}`);
console.log(` → ${a && verdict.b15 && verdict.c15 && verdict.d15 && e ? 'SCREEN MET' : 'SCREEN NOT MET'}`);

// ---------- Q2 / Q3: regime markers ----------
const MARKERS = [
  ['1 chop ≥4 flips/24h', s => s.chop >= 4],
  ['2 efficiency <0.20', s => s.er < 0.20],
  ['3 tight stop ATR>$20', s => s.atr > 20],
  ['4 range top (24h qtr)', s => s.pos24 >= 0.75],
  ['5 alignment age ≤2', s => s.age <= 2],
  ['6 late fill 20–22 UK', (s, d) => s.per[d].late],
];
const QLO = 0.05 / 6, QHI = 1 - 0.05 / 6;   // Bonferroni for six markers: 98.3% two-sided
for (const d of DELAYS) {
  const R = s => s.per[d].R;
  for (const [popName, pop] of [['(i) allowed signals', allowed], ['(ii) all trend-aligned bars', cands]]) {
    const sess = pop.filter(s => s.per[d].inSess);
    console.log(`\n================ Q2 MARKERS, +${d} min, population ${popName}: n ${sess.length}, E[R] ${f(mean(sess.map(R)))} ================`);
    console.log(' marker                  with n  E[R]   WR  | without n  E[R]   | diff [98.3% CI]            | year-1 diff  recent diff | verdict');
    for (const [name, fn] of MARKERS) {
      const A = sess.filter(s => fn(s, d)), B = sess.filter(s => !fn(s, d));
      const diff = mean(A.map(R)) - mean(B.map(R)); const ci = bootDiffMeans(A, B, R, QLO, QHI);
      const hd = fnH => { const a1 = A.filter(fnH), b1 = B.filter(fnH); return a1.length && b1.length ? mean(a1.map(R)) - mean(b1.map(R)) : NaN; };
      const d1 = hd(s => s.closeMs < SPLIT), d2 = hd(s => s.closeMs >= SPLIT);
      const excl = ci.lo > 0 || ci.hi < 0, same = Math.sign(d1) === Math.sign(d2);
      console.log(` ${name.padEnd(22)} ${String(A.length).padStart(6)}  ${f(mean(A.map(R)))} ${wr(A, R)} | ${String(B.length).padStart(8)}  ${f(mean(B.map(R)))} | ${f(diff)} [${f(ci.lo)}, ${f(ci.hi)}] | ${f(d1)}      ${f(d2)}     | ${excl && same ? 'WORTH A FORWARD LOOK' : 'noise'}`);
    }
    if (d === 15) {
      const w = sess.filter(s => s.closeMs >= LAST12W);
      console.log(` Q3 last 12 weeks (Sep 14 → Dec 6 2026): n ${w.length}, E[R] ${f(mean(w.map(R)))}, WR ${wr(w, R)}`);
      for (const [name, fn] of MARKERS) {
        const A = w.filter(s => fn(s, d)), B = w.filter(s => !fn(s, d));
        console.log(`   ${name.padEnd(22)} with n ${String(A.length).padStart(4)} E[R] ${f(mean(A.map(R)))} | without n ${String(B.length).padStart(4)} E[R] ${f(mean(B.map(R)))}`);
      }
    }
  }
}
// Q3 context: recent weeks by direction and by week, population (ii), +15
{
  const d = 15, R = s => s.per[d].R;
  const w = cands.filter(s => s.per[d].inSess && s.closeMs >= LAST12W);
  console.log(`\nQ3 context — trend-aligned in-session bars, last 12 weeks: longs n ${w.filter(s => s.dir === 'LONG').length} E[R] ${f(mean(w.filter(s => s.dir === 'LONG').map(R)))}; shorts n ${w.filter(s => s.dir === 'SHORT').length} E[R] ${f(mean(w.filter(s => s.dir === 'SHORT').map(R)))}`);
  const wk = {};
  for (const s of w) { const k = new Date(Math.floor((s.closeMs - LAST12W) / (7 * 86400e3)) * 7 * 86400e3 + LAST12W).toISOString().slice(5, 10); (wk[k] = wk[k] || []).push(s); }
  for (const k in wk) console.log(`  week of ${k}: bars ${String(wk[k].length).padStart(3)} (L ${wk[k].filter(s => s.dir === 'LONG').length}/S ${wk[k].filter(s => s.dir === 'SHORT').length})  E[R] ${f(mean(wk[k].map(R)))}  median ATR $${[...wk[k].map(s => s.atr)].sort((x, y) => x - y)[wk[k].length >> 1].toFixed(1)}  allowed ${wk[k].filter(s => s.allowed).length}`);
}
fs.writeFileSync(`${DIR}/v_rebound_cands.json`, JSON.stringify(cands));
