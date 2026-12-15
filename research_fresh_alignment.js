#!/usr/bin/env node
// free signals: https://194-242-56-10.sslip.io/m/gh
/**
 * Part 29 — Fresh alignment on an impulse candle: are those entries worse, and does skipping them help?
 * Rules pre-registered in research_notes.md Part 29 (commit 9a280e0) before this was run.
 *
 * Same engine as Parts 18/20/23: real EmaTrendStrategy with live env, H1 aggregated from M1 bid/ask mids,
 * Oanda H4 HTF closed by signal time, M1 bid/ask fills via the Phase 0 labeller's simulateBracket,
 * stop = clamp(1.5×ATR, $2, $20), TP 2R, 120h cap, session 08–22 UK (judged on the fill time).
 *
 * FI (fresh-impulse) signal = alignment age 1 (signal bar is the first bar with the EMAs ordered in the
 * trade direction) AND signed signal-candle body ≥ 1.0 ATR. The one selectable rule is "skip FI".
 *
 * Usage: node research_fresh_alignment.js <cacheDir>   (needs XAU_M1_BA.json + XAU_H4_mid.json)
 * Env:   FA_BOOT=4000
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
const NBOOT = parseInt(process.env.FA_BOOT || '4000');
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

// ---------- one pass: allowed signals with alignment age + signed body ----------
const ta = new TechnicalAnalysis(silent);
const strat = new EmaTrendStrategy(silent, ta);
strat.saveState = () => {};
const DELAYS = [15, 0];
const allowed = [];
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
    per[d] = { R: o.r, exitMs: o.exitTime, fillMs: bars[start].t, reason: o.exitReason, inSess: inSession(fillMs) };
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
  if (!res.signal) continue;
  const atr = strat.lastATR, sgn = res.signal === 'LONG' ? 1 : -1;
  const e3 = ta.calculateEMA(win, 3), e8 = ta.calculateEMA(win, 8), e21 = ta.calculateEMA(win, 21);
  let age = 0;
  for (let k = win.length - 1; k >= 0; k--) {
    if (e3[k] == null || e8[k] == null || e21[k] == null) break;
    if (sgn * (e3[k] - e8[k]) > 0 && sgn * (e8[k] - e21[k]) > 0) age++; else break;
  }
  const c = win.at(-1);
  const body = sgn * (c.close - c.open) / atr;
  const ext = sgn * (c.close - e3.at(-1)) / atr;
  const per = resolve(closeMs, res.signal, atr);
  if (!per) continue;
  allowed.push({ closeMs, dir: res.signal, month: new Date(closeMs).toISOString().slice(0, 7), atr, age, body, ext, fi: age === 1 && body >= 1.0, per });
}

// ---------- stats ----------
const mean = a => a.reduce((x, y) => x + y, 0) / (a.length || 1);
const sum = a => a.reduce((x, y) => x + y, 0);
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : NaN; };
const f = x => (x >= 0 ? '+' : '') + x.toFixed(3);
const pct = (q, a) => a[Math.min(a.length - 1, Math.max(0, Math.floor(q * a.length)))];
function bootDiffMeans(A, B, key) {  // mean(A) − mean(B), month-block bootstrap, 90% CI
  const months = [...new Set([...A, ...B].map(s => s.month))];
  const byA = {}, byB = {};
  for (const m of months) { byA[m] = A.filter(s => s.month === m); byB[m] = B.filter(s => s.month === m); }
  const d = [];
  for (let b = 0; b < NBOOT; b++) {
    let sa = 0, na = 0, sb = 0, nb = 0;
    for (let j = 0; j < months.length; j++) {
      const m = months[(Math.random() * months.length) | 0];
      for (const x of byA[m]) { sa += key(x); na++; }
      for (const x of byB[m]) { sb += key(x); nb++; }
    }
    if (na && nb) d.push(sa / na - sb / nb);
  }
  d.sort((x, y) => x - y);
  return { lo: pct(0.05, d), hi: pct(0.95, d) };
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
function bootMonthDiff(P1, P0, d) {  // total sumR(P1) − sumR(P0), month-block bootstrap, 90% CI
  const months = [...new Set([...P1, ...P0].map(s => s.month))];
  const md = Object.fromEntries(months.map(m => [m, sum(P1.filter(s => s.month === m).map(s => s.per[d].R)) - sum(P0.filter(s => s.month === m).map(s => s.per[d].R))]));
  const out = [];
  for (let b = 0; b < NBOOT; b++) { let s = 0; for (let j = 0; j < months.length; j++) s += md[months[(Math.random() * months.length) | 0]]; out.push(s); }
  out.sort((x, y) => x - y);
  return { diff: sum(Object.values(md)), lo: pct(0.05, out), hi: pct(0.95, out) };
}
const iso = ms => new Date(ms).toISOString().slice(0, 16).replace('T', ' ');
const isStop = p => p.reason === 'stop' || p.reason === 'stop_gap';
const minsToExit = p => (p.exitMs - p.fillMs) / 60e3;
function fastStops(set, d, label) {
  const n = set.length; if (!n) { console.log(`  ${label}: n 0`); return; }
  const stops = set.filter(s => isStop(s.per[d]));
  const within = m => stops.filter(s => minsToExit(s.per[d]) <= m).length;
  const p = k => `${k} (${(100 * k / n).toFixed(0)}%)`;
  console.log(`  ${label.padEnd(26)} n ${String(n).padStart(3)}  stops ${String(stops.length).padStart(3)}  stopped ≤35m ${p(within(35)).padStart(9)}  ≤60m ${p(within(60)).padStart(9)}  ≤120m ${p(within(120)).padStart(9)}  median time to stop ${(median(stops.map(s => minsToExit(s.per[d]))) / 60).toFixed(1)}h`);
}

const span = `${new Date(H1[250].t).toISOString().slice(0, 10)} → ${new Date(H1.at(-1).t).toISOString().slice(0, 10)}`;
console.log(`Part 29 fresh alignment — ${span}; M1 bars ${rows.length}; allowed signals ${allowed.length}`);

const CUTS = [
  ['FI: age=1 & body≥1.0 ATR', s => s.fi, true],
  ['age = 1', s => s.age === 1],
  ['age ≤ 2', s => s.age <= 2],
  ['body ≥ 1.0 ATR', s => s.body >= 1.0],
  ['ext > 0.25 ATR past EMA3', s => s.ext > 0.25],
  ['FI, longs only', s => s.fi && s.dir === 'LONG'],
  ['FI, shorts only', s => s.fi && s.dir === 'SHORT'],
];
const verdict = {};
for (const d of DELAYS) {
  const sess = allowed.filter(s => s.per[d].inSess);
  const R = s => s.per[d].R;
  console.log(`\n================ ENTRY +${d} min ${d === 15 ? '(PRIMARY)' : '(sensitivity)'} ================`);
  console.log(`in-session signals: n ${sess.length}, E[R] ${f(mean(sess.map(R)))} (longs ${sess.filter(s => s.dir === 'LONG').length}, shorts ${sess.filter(s => s.dir === 'SHORT').length})`);
  console.log(' cut                          n   E[R]    WR    | other n  E[R]    | diff [90% CI]');
  for (const [name, fn, primary] of CUTS) {
    const A = sess.filter(fn), B = sess.filter(s => !fn(s));
    const diff = mean(A.map(R)) - mean(B.map(R));
    const ci = A.length && B.length ? bootDiffMeans(A, B, R) : { lo: NaN, hi: NaN };
    console.log(` ${name.padEnd(26)} ${String(A.length).padStart(3)}  ${f(mean(A.map(R)))}  ${(100 * A.filter(s => R(s) > 0).length / (A.length || 1)).toFixed(0).padStart(3)}%  | ${String(B.length).padStart(5)}  ${f(mean(B.map(R)))}  | ${f(diff)} [${f(ci.lo)}, ${f(ci.hi)}]${primary ? '  ← PRIMARY' : ''}`);
    if (primary) Object.assign(verdict, { [`n${d}`]: A.length, [`b${d}`]: diff < 0 && ci.hi < 0, [`dsign${d}`]: diff });
  }
  const fiS = sess.filter(s => s.fi);
  console.log(` FI by half: year 1 n ${fiS.filter(s => s.closeMs < SPLIT).length} E[R] ${f(mean(fiS.filter(s => s.closeMs < SPLIT).map(R)))}; recent n ${fiS.filter(s => s.closeMs >= SPLIT).length} E[R] ${f(mean(fiS.filter(s => s.closeMs >= SPLIT).map(R)))}`);

  const live = portfolio(allowed, d);
  const skip = portfolio(allowed.filter(s => !s.fi), d);
  const st = P => { const r = P.map(R); let eq = 0, pk = 0, dd = 0; for (const x of r) { eq += x; pk = Math.max(pk, eq); dd = Math.max(dd, pk - eq); } return `n ${String(P.length).padStart(3)}  sumR ${f(sum(r)).padStart(8)}  E[R] ${f(mean(r))}  WR ${(100 * r.filter(x => x > 0).length / (r.length || 1)).toFixed(0)}%  maxDD ${dd.toFixed(1)}R`; };
  console.log(`\nportfolio LIVE     ${st(live)}`);
  console.log(`portfolio SKIP-FI  ${st(skip)}`);
  const removed = live.filter(s => !skip.includes(s)), added = skip.filter(s => !live.includes(s));
  console.log(`  removed ${removed.length} live trades (${removed.filter(s => R(s) > 0).length} winners, sumR ${f(sum(removed.map(R)))}); displaced-in ${added.length} (sumR ${f(sum(added.map(R)))})`);
  const all = bootMonthDiff(skip, live, d);
  console.log(`  sumR diff (skip − live) ${f(all.diff)} [90% CI ${f(all.lo)}, ${f(all.hi)}]`);
  const halfs = [['year 1', s => s.closeMs < SPLIT], ['recent', s => s.closeMs >= SPLIT]].map(([lab, fn]) => {
    const dd = sum(skip.filter(fn).map(R)) - sum(live.filter(fn).map(R));
    console.log(`  ${lab}: live n ${live.filter(fn).length} sumR ${f(sum(live.filter(fn).map(R)))}; diff ${f(dd)}`);
    return dd;
  });
  Object.assign(verdict, { [`c${d}`]: all.diff > 0 && all.lo > 0, [`d${d}`]: halfs.every(x => x >= 0), [`pdiff${d}`]: all.diff });

  if (d === 15) {
    console.log('\nQ4 — fast stops (+15 min, descriptive)');
    fastStops(live, d, 'live-rule portfolio');
    fastStops(live.filter(s => s.closeMs >= SPLIT), d, 'live portfolio, recent');
    fastStops(sess, d, 'all in-session signals');
    fastStops(sess.filter(s => s.fi), d, 'FI signals');
    fastStops(sess.filter(s => !s.fi), d, 'other signals');
    console.log('\nFI in-session signals (+15 min):');
    for (const s of fiS) console.log(`  ${iso(s.closeMs)} ${s.dir.padEnd(5)} body ${s.body.toFixed(2)} ATR  ext ${s.ext.toFixed(2)}  ATR $${s.atr.toFixed(2)}  R ${f(R(s))}  ${s.per[d].reason} after ${(minsToExit(s.per[d]) / 60).toFixed(1)}h${live.includes(s) ? '  [in live portfolio]' : ''}`);
    console.log('\nLive-rule portfolio trades since Jul 10 2026 (cross-check against the bracket era):');
    for (const s of live.filter(s => s.closeMs >= Date.parse('2026-07-10T15:00:00Z'))) console.log(`  ${iso(s.closeMs)} ${s.dir.padEnd(5)} age ${String(s.age).padStart(3)}  body ${s.body.toFixed(2)}  ext ${s.ext.toFixed(2)}  R ${f(R(s))}  ${s.per[d].reason} after ${(minsToExit(s.per[d]) / 60).toFixed(1)}h${s.fi ? '  FI' : ''}`);
  }
}

console.log('\nPRE-REGISTERED VERDICT (primary = +15 min, FI = age 1 & body ≥ 1.0 ATR)');
const a = verdict.n15 >= 15;
const e = Math.sign(verdict.dsign0) === Math.sign(verdict.dsign15) && Math.sign(verdict.pdiff0) === Math.sign(verdict.pdiff15);
console.log(` a(n≥15)=${a} (n=${verdict.n15})  b(diff<0, CI<0)=${verdict.b15}  c(portfolio>0, CI>0)=${verdict.c15}  d(both halves ≥0)=${verdict.d15}  e(+0 same sign)=${e}`);
console.log(` → ${!a ? 'INCONCLUSIVE (H3: too rare)' : (verdict.b15 && verdict.c15 && verdict.d15 && e) ? 'PASS' : 'FAIL'}`);
fs.writeFileSync(`${DIR}/fresh_alignment_signals.json`, JSON.stringify(allowed));
