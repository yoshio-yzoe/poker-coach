'use strict';
// Measures the Strong CPU heads-up at shallow stacks, one row per stack depth (equal stacks, duplicate deals).
//
// usage: node depth.js eval <out.json> [--file index.html] [--depths 10,15,...] [--rivals old,std,...] [--pairs N]
//                                      [--threads T] [--seed S] [--who new|old]
//        node depth.js profile [--file index.html] [--depths ...] [--hands N] [--who new|old]   preflop frequencies
//
// "old" plays as the app did before the shallow tables: rules before the flop below 70bb, 100bb table after it.
const fs = require('fs');
const path = require('path');
const { load, playHand, duplicateDeal, INDEX } = require('./engine');
const { RIVALS, RIVAL_RULE } = require('./post');
const pool = () => require('./pool'); // lazily: workers load this module from pool.js

const DEF_DEPTHS = '10,15,20,30,40,50,70', CHUNK = 100, OLD_MIN_BB = 70;
// __shove: all-in before the flop with the best share of hands, otherwise fold (check if free).
const SHOVE_RULE = `if(P.__shove&&S.street===0)return q<P.__shove&&canR?D('r',maxTo,'shove','valueEq'):toCall===0?D('k',0,'check'):q<P.__shove?D('c',0,'call','eqReal'):D('f',0,'fold');`;
const POST_ANCHOR = 'const poa=HOOK.post(i)', PF_ANCHOR = 'const pfa=HOOK.pf(i)';
const CPU = {
  new: (P) => ({ lvl: 'strong', params: P, pf: true, post: true }),
  old: (P, bb) => ({ lvl: 'strong', params: P, pf: bb >= OLD_MIN_BB, post: true, old: true }),
  std: RIVALS.std,
  'always-bet': (P, bb) => ({ ...RIVALS['always-bet'](P), pf: bb >= OLD_MIN_BB, old: true }),
  'never-fold': (P, bb) => ({ ...RIVALS['never-fold'](P), pf: bb >= OLD_MIN_BB, old: true }),
  'shove-all': (P) => ({ lvl: 'strong', params: { ...P, __shove: 1.01 }, pf: false, post: true }),
  'shove-half': (P) => ({ lvl: 'strong', params: { ...P, __shove: 0.5 }, pf: false, post: true }),
};
const E = {};
function engine(file) {
  if (E[file]) return E[file];
  let html = fs.readFileSync(file, 'utf8');
  for (const [at, rule] of [[POST_ANCHOR, RIVAL_RULE], [PF_ANCHOR, SHOVE_RULE]]) {
    if (html.split(at).length !== 2) throw new Error(`anchor not found: ${at}`);
    html = html.replace(at, () => rule + at);
  }
  return (E[file] = load({ html }));
}
function evalChunk({ file, who, rival, bb, seed0, count }) {
  const e = engine(file), P = e.run('({...STRONG_PARAMS})'), off = (bb - 100) * 2; // playHand counts from a 100bb start
  e.run(`SET.startBB=${bb}`);
  const A = CPU[who](P, bb), B = CPU[rival](P, bb);
  let sum = 0, sq = 0;
  for (let k = 0; k < count; k++) {
    const r = duplicateDeal(e, { np: 2, seed: (seed0 + k * 7919) >>> 0, A, B }), x = (r.net / r.seats - off) / 2; // bb per hand
    sum += x; sq += x * x;
  }
  return { sum, sq, n: count };
}
function profileChunk({ file, who, bb, seed0, count }) {
  const e = engine(file), P = e.run('({...STRONG_PARAMS})'), c = {};
  e.run(`SET.startBB=${bb}`);
  const seat = CPU[who](P, bb), add = (k) => { c[k] = (c[k] || 0) + 1; };
  for (let h = 0; h < count; h++) {
    const { S } = playHand(e, { np: 2, btn: h % 2, deckSeed: (seed0 + h * 7919) >>> 0, playSeed: (seed0 * 31 + h) >>> 0, seats: [seat, seat], reader: (i) => 1 - i });
    add('hands');
    let line = '';
    for (const a of S.st[0].a.slice(0, 2)) { const t = a.ai ? 'a' : a.t === 'b' ? 'r' : a.t; add(`${line}:${t}`); add(`${line}:n`); line += t; }
    if (S.st[1] && S.st[1].s === 1) add('flop');
    S.bl.forEach((b) => { const s = b.s ? 'post' : 'pre'; add(`${s} n`); if (b.w === 'cfr') add(`${s} table`); });
  }
  return c;
}

const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
async function main() {
  const file = path.resolve(opt('--file', INDEX)), depths = opt('--depths', DEF_DEPTHS).split(',').map(Number), who = opt('--who', 'new');
  const threads = +opt('--threads', 4), seed = +opt('--seed', 424242);
  if (args[0] === 'eval' && args[1]) {
    const pairs = +opt('--pairs', 10000), rivals = opt('--rivals', 'old,std').split(','), jobs = depths.flatMap((bb) => rivals.map((rival) => ({ file, who, rival, bb }))), tasks = [];
    jobs.forEach((j, ji) => { for (let k = 0; k < pairs; k += CHUNK) tasks.push({ ji, a: { ...j, seed0: (seed + k * 7919 + j.bb * 1000003) >>> 0, count: Math.min(CHUNK, pairs - k) } }); });
    const res = await pool().runTasks(__filename, 'evalChunk', tasks.map((t) => t.a), threads);
    const rows = jobs.map((j, ji) => {
      const t = { sum: 0, sq: 0, n: 0 }; res.forEach((r, k) => { if (tasks[k].ji === ji) for (const q in t) t[q] += r[q]; });
      const m = t.sum / t.n, ci = 1.96 * Math.sqrt(Math.max(0, t.sq / t.n - m * m) / t.n);
      return { who, rival: j.rival, bb: j.bb, bb100: +(m * 100).toFixed(1), ci95: +(ci * 100).toFixed(1), deals: t.n };
    });
    rows.forEach((r) => console.log(`${String(r.bb).padStart(3)}bb ${who} vs ${r.rival.padEnd(10)} ${r.bb100 >= 0 ? '+' : ''}${r.bb100} ± ${r.ci95} bb/100 (${r.deals} deals played twice)`));
    fs.writeFileSync(args[1], JSON.stringify({ created: new Date().toISOString(), file, seed, rows }, null, 1));
  } else if (args[0] === 'profile') {
    const hands = +opt('--hands', 8000);
    for (const bb of depths) {
      const ts = Array.from({ length: Math.ceil(hands / 500) }, (_, k) => ({ file, who, bb, seed0: seed + k * 1000003, count: 500 })), c = {};
      for (const r of await pool().runTasks(__filename, 'profileChunk', ts, threads)) for (const k in r) c[k] = (c[k] || 0) + r[k];
      const pc = (a, b) => `${a.split(':').pop()} ${(100 * (c[a] || 0) / (c[b] || 1)).toFixed(0)}%`, node = (l, as) => as.map((t) => pc(`${l}:${t}`, `${l}:n`)).join(' ');
      console.log(`${String(bb).padStart(3)}bb ${who} button: ${node('', ['f', 'c', 'r', 'a'])} | vs limp: ${node('c', ['k', 'r', 'a'])} | vs raise: ${node('r', ['f', 'c', 'r', 'a'])} | vs shove: ${node('a', ['f', 'c'])} | flop ${pc('flop', 'hands')} | table: before the flop ${pc('pre table', 'pre n')}, after ${pc('post table', 'post n')}`);
    }
  } else { console.error('usage: see the top of depth.js'); process.exit(2); }
}
if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { evalChunk, profileChunk };
