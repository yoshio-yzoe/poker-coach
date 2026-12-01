'use strict';
// Holdout evaluation with duplicate deals: the new Strong CPU (embedded preflop CFR + given params) against
// the pre-training Strong CPU (identical to commit 3c77a0d, verified in test/engine.test.js) and Standard,
// for each table size. Reports bb/100 per seat with a 95% confidence interval.
//
// usage: node eval.js <report.json> [--params params.json] [--pairs N] [--tables 2,3,...] [--threads T] [--seed S]
const fs = require('fs');
const path = require('path');
const { load, duplicateDeal, bb100 } = require('./engine');
const { BASELINE_PARAMS } = require('./baseline');
// ./pool is required lazily: workers load this module from pool.js, and an eager require would be circular.
const pool = () => require('./pool');

let E = null;
function evalChunk({ A, B, np, seed0, count }) {
  if (!E) E = load();
  let net = 0, seats = 0, sq = 0;
  for (let k = 0; k < count; k++) {
    const r = duplicateDeal(E, { np, seed: (seed0 + k * 7919) >>> 0, A, B });
    net += r.net; seats += r.seats;
    const per = r.net / r.seats; sq += per * per;
  }
  return { net, seats, sq, count };
}

async function main() {
  const args = process.argv.slice(2);
  const out = args[0];
  if (!out) { console.error('usage: node eval.js <report.json> [--params params.json] [--pairs N] [--tables 2,3,...] [--threads T] [--seed S]'); process.exit(2); }
  const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
  const base = { ...BASELINE_PARAMS };
  const params = opt('--params') ? JSON.parse(fs.readFileSync(opt('--params'), 'utf8')) : load().run('({...STRONG_PARAMS})');
  const pairs = +opt('--pairs', 10000), threads = +opt('--threads', pool().DEFAULT_THREADS), seed = +opt('--seed', 424242);
  const tables = opt('--tables', '2,3,4,5,6,7,8').split(',').map(Number);
  const A = { lvl: 'strong', params, pf: true };
  const opps = { 'strong-old': { lvl: 'strong', params: base, pf: false }, std: { lvl: 'std', params: base, pf: false } };
  const CH = 250, tasks = [];
  for (const [name, B] of Object.entries(opps)) for (const np of tables) {
    const n = np === 2 ? pairs : Math.max(500, Math.round(pairs / 2));
    for (let s = 0; s < n; s += CH) tasks.push({ name, np, args: { A, B, np, seed0: (seed + np * 1000003 + s * 7919) >>> 0, count: Math.min(CH, n - s) } });
  }
  const res = await pool().runTasks(__filename, 'evalChunk', tasks.map((t) => t.args), threads);
  const agg = {};
  res.forEach((r, k) => {
    const key = tasks[k].name + '|' + tasks[k].np;
    const a = agg[key] || (agg[key] = { net: 0, seats: 0, sq: 0, count: 0 });
    a.net += r.net; a.seats += r.seats; a.sq += r.sq; a.count += r.count;
  });
  const report = { created: new Date().toISOString(), params, pairs, seed, results: [] };
  for (const [key, a] of Object.entries(agg)) {
    const [name, np] = key.split('|');
    const perDeal = a.sq / a.count; // E[(net per seat-hand within a deal)^2]
    const varDeal = Math.max(0, perDeal - (a.net / a.seats) ** 2);
    const ci = 1.96 * Math.sqrt(varDeal / a.count) / 2 * 100; // bb/100
    const row = { opponent: name, np: +np, bb100: +bb100(a.net, a.seats).toFixed(1), ci95: +ci.toFixed(1), deals: a.count };
    report.results.push(row);
    console.log(`${name.padEnd(11)} ${np}p: ${row.bb100 >= 0 ? '+' : ''}${row.bb100} ± ${row.ci95} bb/100 (${a.count} duplicate deals)`);
  }
  fs.writeFileSync(out, JSON.stringify(report, null, 1));
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { evalChunk };
