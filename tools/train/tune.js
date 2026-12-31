'use strict';
// Tunes STRONG_PARAMS with CMA-ES against a league of opponents, using duplicate deals and common random numbers
// within each generation. The candidate always uses the embedded preflop CFR strategies (pf: true).
//
// usage: node tune.js <outDir> [--seconds S] [--threads T] [--resume] [--scale x] [--final-pairs N]
//   writes <outDir>/tune_state.json (checkpoint), tune_archive.jsonl, tune_log.txt, params.json (final pick)
const fs = require('fs');
const path = require('path');
const { load, rng, duplicateDeal, bb100 } = require('./engine');
const { BASELINE_PARAMS } = require('./baseline');
// ./pool is required lazily: workers load this module from pool.js, and an eager require would be circular.
const pool = () => require('./pool');

// Search space: [name, low, high]. The search starts from STRONG_PARAMS in index.html.
const SPACE = [
  ['vt', 0.5, 0.8], ['tt', 0.45, 0.7], ['slowP', 0, 0.4],
  ['flopAggFrac', 0.2, 0.7], ['midFrac', 0.4, 1.0], ['rivFrac', 0.4, 1.2], ['smallFrac', 0.2, 0.5], ['raiseMult', 0.5, 1.2],
  ['bluffHU', 0.3, 2], ['bluffMulti', 0, 1], ['bluffEq', 0.1, 0.4], ['semiHU', 0.2, 0.9], ['semiMulti', 0, 0.6],
  ['cbetRange', 0, 0.9], ['thinAgg', 0.2, 1], ['thinOther', 0, 0.8], ['semiRaise', 0, 0.5],
  ['rlRiv', 0.7, 1.1], ['rlIP', 0.75, 1.1], ['rlOOP', 0.65, 1.05], ['drawFactor', 0.5, 1], ['raiseAdd', 0.05, 0.25], ['raiseP', 0.3, 1],
  ['bluffRead', 0.2, 1.2], ['checkStrongW', 0.2, 1], ['commit', 0.3, 0.7],
];
// STRONG_PARAMS that are design choices, kept out of the search: bot-vs-bot results barely depend on them.
const FIXED = ['leadP'];
const D = SPACE.length;
// Deal pairs per candidate and table size (scaled by --scale), and the weight of each size in the fitness.
const TABLES = [{ np: 2, pairs: 4000, w: 0.35 }, { np: 3, pairs: 1000, w: 0.1 }, { np: 6, pairs: 1500, w: 0.35 }, { np: 8, pairs: 800, w: 0.2 }];
const CHUNK = 500; // deal pairs per worker task
const LAMBDA = 16, SIGMA0 = 0.2, HOF_SIZE = 4;

const clamp01 = (x) => Math.min(1, Math.max(0, x));
const toParams = (x, base) => { const P = { ...base }; SPACE.forEach(([k, lo, hi], i) => { P[k] = lo + clamp01(x[i]) * (hi - lo); }); return P; };
const toVec = (P) => SPACE.map(([k, lo, hi]) => clamp01((P[k] - lo) / (hi - lo)));

// ---------------------------------------------------------------- worker side
let E = null;
// Evaluates config A against league opponents on `count` duplicate deals starting at `seed0`.
// Opponent per deal is drawn from `league` by weight with a deal-seeded RNG, so all candidates of a
// generation meet the same opponents on the same cards.
function evalChunk({ A, league, np, seed0, count }) {
  if (!E) E = load();
  let net = 0, seats = 0;
  const tot = league.reduce((a, l) => a + l.w, 0);
  for (let k = 0; k < count; k++) {
    const seed = (seed0 + k * 7919) >>> 0;
    let x = rng(seed ^ 0x9e3779b9)() * tot, B = league[league.length - 1].cfg;
    for (const l of league) { x -= l.w; if (x < 0) { B = l.cfg; break; } }
    const r = duplicateDeal(E, { np, seed, A, B });
    net += r.net; seats += r.seats;
  }
  return { net, seats };
}

// ---------------------------------------------------------------- linear algebra for CMA-ES
// Symmetric eigendecomposition (cyclic Jacobi). Returns {vals, vecs} with vecs[i][k] = component i of vector k.
function eigSym(A) {
  const n = A.length, a = A.map((r) => r.slice()), v = A.map((_, i) => A.map((__, j) => (i === j ? 1 : 0)));
  for (let sweep = 0; sweep < 100; sweep++) {
    let off = 0;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += a[p][q] * a[p][q];
    if (off < 1e-20) break;
    for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
      if (Math.abs(a[p][q]) < 1e-30) continue;
      const th = (a[q][q] - a[p][p]) / (2 * a[p][q]);
      const t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1));
      const c = 1 / Math.sqrt(t * t + 1), s = t * c;
      for (let k = 0; k < n; k++) { const akp = a[k][p], akq = a[k][q]; a[k][p] = c * akp - s * akq; a[k][q] = s * akp + c * akq; }
      for (let k = 0; k < n; k++) { const apk = a[p][k], aqk = a[q][k]; a[p][k] = c * apk - s * aqk; a[q][k] = s * apk + c * aqk; }
      for (let k = 0; k < n; k++) { const vkp = v[k][p], vkq = v[k][q]; v[k][p] = c * vkp - s * vkq; v[k][q] = s * vkp + c * vkq; }
    }
  }
  return { vals: a.map((r, i) => r[i]), vecs: v };
}

// Standard (mu/mu_w, lambda)-CMA-ES state (Hansen's tutorial defaults), maximizing fitness.
function cmaInit(x0, sigma, lambda) {
  const n = x0.length, mu = Math.floor(lambda / 2);
  let w = Array.from({ length: mu }, (_, i) => Math.log(mu + 0.5) - Math.log(i + 1));
  const sw = w.reduce((a, b) => a + b, 0); w = w.map((x) => x / sw);
  const mueff = 1 / w.reduce((a, b) => a + b * b, 0);
  const cc = (4 + mueff / n) / (n + 4 + (2 * mueff) / n), cs = (mueff + 2) / (n + mueff + 5);
  const c1 = 2 / ((n + 1.3) ** 2 + mueff), cmu = Math.min(1 - c1, (2 * (mueff - 2 + 1 / mueff)) / ((n + 2) ** 2 + mueff));
  const damps = 1 + 2 * Math.max(0, Math.sqrt((mueff - 1) / (n + 1)) - 1) + cs;
  const I = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => (i === j ? 1 : 0)));
  return { n, lambda, mu, w, mueff, cc, cs, c1, cmu, damps, chiN: Math.sqrt(n) * (1 - 1 / (4 * n) + 1 / (21 * n * n)),
    mean: x0.slice(), sigma, C: I, pc: new Array(n).fill(0), ps: new Array(n).fill(0), gen: 0 };
}
function gauss(r) { let u = 0, v = 0; while (u === 0) u = r(); v = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
function cmaAsk(st, r) {
  const { vals, vecs } = eigSym(st.C), n = st.n;
  const Dg = vals.map((x) => Math.sqrt(Math.max(x, 1e-20)));
  const out = [];
  for (let k = 0; k < st.lambda; k++) {
    const z = Array.from({ length: n }, () => gauss(r));
    const y = new Array(n).fill(0);
    for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) y[i] += vecs[i][j] * Dg[j] * z[j];
    out.push({ y, x: st.mean.map((m, i) => m + st.sigma * y[i]) });
  }
  return { cands: out, vals, vecs, Dg };
}
function cmaTell(st, ask, fitness) {
  const n = st.n, order = fitness.map((f, i) => [f, i]).sort((a, b) => b[0] - a[0]).map((x) => x[1]);
  const old = st.mean.slice();
  const yw = new Array(n).fill(0);
  for (let k = 0; k < st.mu; k++) { const y = ask.cands[order[k]].y; for (let i = 0; i < n; i++) yw[i] += st.w[k] * y[i]; }
  for (let i = 0; i < n; i++) st.mean[i] = old[i] + st.sigma * yw[i];
  // C^{-1/2} yw
  const { vals, vecs } = ask, inv = new Array(n).fill(0);
  const t = new Array(n).fill(0);
  for (let j = 0; j < n; j++) { for (let i = 0; i < n; i++) t[j] += vecs[i][j] * yw[i]; t[j] /= Math.sqrt(Math.max(vals[j], 1e-20)); }
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) inv[i] += vecs[i][j] * t[j];
  const csn = Math.sqrt(st.cs * (2 - st.cs) * st.mueff);
  for (let i = 0; i < n; i++) st.ps[i] = (1 - st.cs) * st.ps[i] + csn * inv[i];
  const psn = Math.sqrt(st.ps.reduce((a, b) => a + b * b, 0));
  const hsig = psn / Math.sqrt(1 - (1 - st.cs) ** (2 * (st.gen + 1))) / st.chiN < 1.4 + 2 / (n + 1) ? 1 : 0;
  const ccn = Math.sqrt(st.cc * (2 - st.cc) * st.mueff);
  for (let i = 0; i < n; i++) st.pc[i] = (1 - st.cc) * st.pc[i] + hsig * ccn * yw[i];
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    let rankMu = 0;
    for (let k = 0; k < st.mu; k++) { const y = ask.cands[order[k]].y; rankMu += st.w[k] * y[i] * y[j]; }
    st.C[i][j] = (1 - st.c1 - st.cmu) * st.C[i][j] + st.c1 * (st.pc[i] * st.pc[j] + (1 - hsig) * st.cc * (2 - st.cc) * st.C[i][j]) + st.cmu * rankMu;
  }
  st.sigma *= Math.exp((st.cs / st.damps) * (psn / st.chiN - 1));
  st.sigma = Math.min(st.sigma, 0.5);
  st.gen++;
}

// ---------------------------------------------------------------- orchestration
async function evaluate(configs, league, seedBase, scale, threads) {
  const tasks = [];
  configs.forEach((A, ci) => TABLES.forEach((t, ti) => {
    const pairs = Math.max(1, Math.round(t.pairs * scale));
    for (let s = 0; s < pairs; s += CHUNK) tasks.push({ ci, ti, args: { A, league, np: t.np, seed0: (seedBase + ti * 1000003 + s * 7919) >>> 0, count: Math.min(CHUNK, pairs - s) } });
  }));
  const res = await pool().runTasks(__filename, 'evalChunk', tasks.map((t) => t.args), threads);
  const acc = configs.map(() => TABLES.map(() => ({ net: 0, seats: 0 })));
  res.forEach((r, k) => { const a = acc[tasks[k].ci][tasks[k].ti]; a.net += r.net; a.seats += r.seats; });
  return acc.map((per) => {
    const byNp = per.map((a) => bb100(a.net, a.seats));
    return { fit: byNp.reduce((s, v, ti) => s + v * TABLES[ti].w, 0), byNp };
  });
}

function makeLeague(hof) {
  const base = { ...BASELINE_PARAMS };
  const std = { lvl: 'std', params: base, pf: false };
  const old = { lvl: 'strong', params: base, pf: false }; // = the 3c77a0d Strong CPU (verified by tests)
  const cfrDefault = { lvl: 'strong', params: base, pf: true };
  const L = [{ name: 'std', w: 0.25, cfg: std }, { name: 'strong-old', w: 0.2, cfg: old }, { name: 'cfr-default', w: 0.15, cfg: cfrDefault }];
  if (hof.length) hof.forEach((h, i) => L.push({ name: 'hof' + i, w: 0.4 / hof.length, cfg: { lvl: 'strong', params: h.params, pf: true } }));
  else L[2].w += 0.4;
  return L;
}

async function main() {
  const args = process.argv.slice(2);
  const outDir = args[0];
  if (!outDir) { console.error('usage: node tune.js <outDir> [--seconds S] [--threads T] [--resume] [--scale x] [--final-pairs N]'); process.exit(2); }
  const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
  const seconds = +opt('--seconds', 4 * 3600), threads = +opt('--threads', pool().DEFAULT_THREADS), scale = +opt('--scale', 1);
  const finalPairs = +opt('--final-pairs', 6000);
  fs.mkdirSync(outDir, { recursive: true });
  const statePath = path.join(outDir, 'tune_state.json'), archivePath = path.join(outDir, 'tune_archive.jsonl');
  const logPath = path.join(outDir, 'tune_log.txt');
  const log = (s) => { const line = `[${new Date().toISOString()}] ${s}`; console.log(line); fs.appendFileSync(logPath, line + '\n'); };
  const base = load().run('({...STRONG_PARAMS})');
  let st, hof = [], r;
  if (args.includes('--resume') && fs.existsSync(statePath)) {
    const j = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    st = j.cma; hof = j.hof; r = rng(j.rngSeed + st.gen);
    log(`resumed at generation ${st.gen}`);
  } else {
    st = cmaInit(toVec(base), SIGMA0, LAMBDA); r = rng(12345);
    fs.writeFileSync(archivePath, '');
    log(`start: D=${D} lambda=${LAMBDA} scale=${scale} budget=${seconds}s`);
  }
  const t0 = Date.now(), finalShare = 0.08; // keep time for the final re-evaluation (~6 candidates x finalPairs)
  while ((Date.now() - t0) / 1000 < seconds * (1 - finalShare)) {
    const ask = cmaAsk(st, r);
    const cfgs = ask.cands.map((c) => ({ lvl: 'strong', params: toParams(c.x, base), pf: true }));
    const league = makeLeague(hof);
    const tg = Date.now();
    const res = await evaluate(cfgs, league, (st.gen + 1) * 7777777, scale, threads);
    const fit = res.map((x) => x.fit);
    const bi = fit.indexOf(Math.max(...fit));
    res.forEach((x, k) => fs.appendFileSync(archivePath, JSON.stringify({ gen: st.gen, fit: x.fit, byNp: x.byNp, params: cfgs[k].params }) + '\n'));
    hof.push({ gen: st.gen, fit: fit[bi], params: cfgs[bi].params });
    if (hof.length > HOF_SIZE) hof.shift();
    cmaTell(st, ask, fit);
    fs.writeFileSync(statePath, JSON.stringify({ cma: st, hof, rngSeed: 12345 }));
    const mean = fit.reduce((a, b) => a + b, 0) / fit.length;
    log(`gen ${st.gen}: best ${fit[bi].toFixed(1)} mean ${mean.toFixed(1)} bb/100 sigma ${st.sigma.toFixed(3)} (${((Date.now() - tg) / 1000).toFixed(0)}s) byNp ${res[bi].byNp.map((v) => v.toFixed(0)).join('/')}`);
  }
  // Final pick: re-evaluate the mean, the best archive entries and the defaults on fresh seeds against fixed opponents.
  const arch = fs.readFileSync(archivePath, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const lastGen = arch.length ? arch[arch.length - 1].gen : 0;
  const recent = arch.filter((a) => a.gen >= lastGen - 10).sort((a, b) => b.fit - a.fit).slice(0, 4);
  const finals = [{ name: 'baseline', params: { ...BASELINE_PARAMS } }, { name: 'start', params: base }, { name: 'cma-mean', params: toParams(st.mean, base) }, ...recent.map((a, i) => ({ name: `top${i}(gen${a.gen})`, params: a.params }))];
  const fixed = makeLeague([]);
  const fscale = finalPairs / TABLES[0].pairs;
  const fres = await evaluate(finals.map((f) => ({ lvl: 'strong', params: f.params, pf: true })), fixed, 987654321, fscale, threads);
  fres.forEach((x, k) => log(`final ${finals[k].name}: ${x.fit.toFixed(1)} bb/100 byNp ${x.byNp.map((v) => v.toFixed(1)).join('/')}`));
  const bi = fres.map((x) => x.fit).indexOf(Math.max(...fres.map((x) => x.fit)));
  fs.writeFileSync(path.join(outDir, 'params.json'), JSON.stringify(finals[bi].params, null, 1));
  log(`picked ${finals[bi].name} -> ${path.join(outDir, 'params.json')}`);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { evalChunk, eigSym, cmaInit, cmaAsk, cmaTell, SPACE, FIXED, toParams, toVec };
