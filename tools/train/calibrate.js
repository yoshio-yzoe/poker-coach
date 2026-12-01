'use strict';
// Measures equity realization from self-play: for hands that reach the flop with betting still possible,
// compares each player's share of the flop pot after postflop play with their preflop all-in equity.
// Only Strong seats are measured (see work()). R = sum(share) / sum(equity) per (players at the flop: 2/3/4+, position: OOP/middle/IP, preflop aggressor).
// Output: {"R":[18 numbers ordered k,pos,agg], "n":[sample counts], ...} for pfcfr --realization.
//
// usage: node calibrate.js <out.json> [--seconds S] [--threads T] [--params params.json]
const fs = require('fs');
const path = require('path');
const { load, playHand, rng, ST, sideReader } = require('./engine');
// ./pool is required lazily: workers load this module from pool.js, and an eager require would be circular.
const pool = () => require('./pool');

const TABLES = [2, 3, 6, 8];
const EQ_SAMPLES = 300;

function groupOf(k, pos, agg) { return (Math.min(k, 4) - 2) * 6 + pos * 2 + (agg ? 1 : 0); }

// Preflop equity of each live player's actual hand vs the others' actual hands (no flop knowledge).
function allinEquity(E, hands, r) {
  const used = new Set(hands.flat());
  const eq = new Array(hands.length).fill(0);
  const h7 = new Array(7);
  for (let s = 0; s < EQ_SAMPLES; s++) {
    const board = [];
    while (board.length < 5) { const c = Math.floor(r() * 52); if (!used.has(c) && !board.includes(c)) board.push(c); }
    let best = -1, nb = 0; const v = [];
    for (const h of hands) {
      h7[0] = h[0]; h7[1] = h[1]; for (let k = 0; k < 5; k++) h7[2 + k] = board[k];
      const x = E.ctx.ev7(h7); v.push(x);
      if (x > best) { best = x; nb = 1; } else if (x === best) nb++;
    }
    v.forEach((x, i) => { if (x === best) eq[i] += 1 / nb; });
  }
  return eq.map((x) => x / EQ_SAMPLES);
}

// Worker task: play hands for `seconds` at table size np and accumulate per-group sums.
function work({ np, seconds, seed, params }) {
  const E = load();
  const P = params || E.run('STRONG_PARAMS');
  // Strong bots alone almost never see multiway flops (they fold too much), so they sit with Standard bots
  // in alternating seats and only the Strong seats are measured.
  const strong = { lvl: 'strong', params: P, pf: true }, std = { lvl: 'std', params: P, pf: false };
  const share = new Array(18).fill(0), eqs = new Array(18).fill(0), cnt = new Array(18).fill(0);
  const r = rng(seed ^ 0x5bd1e995);
  const t0 = Date.now();
  let h = 0;
  while (Date.now() - t0 < seconds * 1000) {
    h++;
    const sides = Array.from({ length: np }, (_, j) => (j + h) % 2 === 0);
    const { S } = playHand(E, { np, btn: h % np, deckSeed: seed * 7919 + h, playSeed: seed * 104729 + h, seats: sides.map((a) => (a ? strong : std)), reader: sideReader(sides) });
    const flop = S.st[1];
    if (!flop || flop.s !== 1) continue; // folded preflop, or all-in before the flop
    // Rebuild the state at the start of the flop from the preflop actions.
    const contrib = new Array(np).fill(0);
    const sb = np === 2 ? S.btn : (S.btn + 1) % np, bb = np === 2 ? (S.btn + 1) % 2 : (S.btn + 2) % np;
    contrib[sb] = 1; contrib[bb] = 2;
    const folded = new Array(np).fill(false);
    let agg = -1;
    for (const a of S.st[0].a) {
      if (a.t === 'f') folded[a.p] = true;
      else if (a.t === 'c') contrib[a.p] += a.amt;
      else if (a.t === 'r' || a.t === 'b') { contrib[a.p] = a.amt; agg = a.p; }
    }
    const potFlop = flop.pot;
    const live = [];
    for (let j = 0; j < np; j++) if (!folded[j]) live.push(j);
    if (live.length < 2) continue;
    const order = (j) => (j - S.btn - 1 + np) % np;
    live.sort((a, b) => order(a) - order(b));
    const eq = allinEquity(E, live.map((j) => S.p[j].cards), r);
    live.forEach((j, k) => {
      if (!sides[j]) return;
      const pos = k === 0 ? 0 : k === live.length - 1 ? 2 : 1;
      const g = groupOf(live.length, pos, j === agg);
      const s = (S.p[j].stack - (ST - contrib[j])) / potFlop;
      share[g] += s; eqs[g] += eq[k]; cnt[g]++;
    });
  }
  return { np, hands: h, share, eqs, cnt };
}

async function main() {
  const args = process.argv.slice(2);
  const out = args[0];
  if (!out) { console.error('usage: node calibrate.js <out.json> [--seconds S] [--threads T] [--params params.json]'); process.exit(2); }
  const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
  const seconds = +opt('--seconds', 600), threads = +opt('--threads', pool().DEFAULT_THREADS);
  const params = opt('--params') ? JSON.parse(fs.readFileSync(opt('--params'), 'utf8')) : null;
  const tasks = [];
  for (let t = 0; t < threads; t++) tasks.push({ np: TABLES[t % TABLES.length], seconds, seed: t + 1, params });
  const res = await pool().runTasks(path.join(__dirname, 'calibrate.js'), 'work', tasks, threads);
  const share = new Array(18).fill(0), eqs = new Array(18).fill(0), cnt = new Array(18).fill(0);
  let hands = 0;
  for (const x of res) { hands += x.hands; for (let g = 0; g < 18; g++) { share[g] += x.share[g]; eqs[g] += x.eqs[g]; cnt[g] += x.cnt[g]; } }
  const R = share.map((s, g) => (cnt[g] >= 200 && eqs[g] > 0 ? +(s / eqs[g]).toFixed(4) : 1));
  const result = { R, n: cnt, hands, seconds, tables: TABLES, created: new Date().toISOString() };
  fs.writeFileSync(out, JSON.stringify(result, null, 1));
  console.log(JSON.stringify({ R, n: cnt, hands }));
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
module.exports = { work };
