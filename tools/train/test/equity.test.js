'use strict';
// Equity tables written by `pfcfr eqgen`: known matchups, and 3-way entries vs a direct Monte Carlo with ev7.
// (4+-way pots are valued by a Monte Carlo on the dealt cards inside the solver, so there is no table.)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { load, rng } = require('../engine');


const CACHE = path.join(__dirname, '..', 'cache');
const R = '23456789TJQKA';
const NC = 169;

function readF32(f) { const b = fs.readFileSync(path.join(CACHE, f)); return new Float32Array(b.buffer, b.byteOffset, b.length / 4); }
// Class index on the 13x13 grid (same as CLS in index.html): "AKs" -> hi*13+lo, "AKo" -> lo*13+hi, "AA" -> r*13+r.
function cls(name) {
  const hi = R.indexOf(name[0]), lo = R.indexOf(name[1]);
  if (hi === lo) return hi * 13 + hi;
  return name[2] === 's' ? hi * 13 + lo : lo * 13 + hi;
}
function combos(c) {
  const out = [];
  for (let a = 0; a < 52; a++) for (let b = a + 1; b < 52; b++) {
    const ra = a % 13, rb = b % 13, hi = Math.max(ra, rb), lo = Math.min(ra, rb);
    const k = hi === lo ? hi * 13 + hi : Math.floor(a / 13) === Math.floor(b / 13) ? hi * 13 + lo : lo * 13 + hi;
    if (k === c) out.push([a, b]);
  }
  return out;
}
const C3 = (x) => (x < 3 ? 0 : (x * (x - 1) * (x - 2)) / 6), C2 = (x) => (x < 2 ? 0 : (x * (x - 1)) / 2);
const idx3 = (a, b, c) => C3(c + 2) + C2(b + 1) + a;

function mc(E, classes, n, r) {
  const cs = classes.map(combos), eq = new Array(classes.length).fill(0);
  let done = 0;
  for (let s = 0; s < n; s++) {
    const used = new Set(), hands = [];
    let ok = true;
    for (const list of cs) {
      let h = null;
      for (let t = 0; t < 50 && !h; t++) { const x = list[Math.floor(r() * list.length)]; if (!used.has(x[0]) && !used.has(x[1])) h = x; }
      if (!h) { ok = false; break; }
      used.add(h[0]); used.add(h[1]); hands.push(h);
    }
    if (!ok) continue;
    const board = [];
    while (board.length < 5) { const c = Math.floor(r() * 52); if (!used.has(c)) { used.add(c); board.push(c); } }
    const v = hands.map((h) => E.ctx.ev7([...h, ...board]));
    const best = Math.max(...v), nb = v.filter((x) => x === best).length;
    v.forEach((x, i) => { if (x === best) eq[i] += 1 / nb; });
    done++;
  }
  return eq.map((x) => x / done);
}

test('2-way table matches well-known matchups', () => {
  const EQ2 = readF32('eq2.bin');
  const e = (a, b) => EQ2[cls(a) * NC + cls(b)];
  assert.ok(Math.abs(e('AA', 'KK') - 0.82) < 0.01, `AA vs KK ${e('AA', 'KK')}`);
  assert.ok(Math.abs(e('AKs', 'QQ') - 0.46) < 0.01, `AKs vs QQ ${e('AKs', 'QQ')}`);
  assert.ok(Math.abs(e('72o', 'AA') - 0.12) < 0.015, `72o vs AA ${e('72o', 'AA')}`);
  assert.ok(Math.abs(e('AKo', 'JTs') - 0.60) < 0.015, `AKo vs JTs ${e('AKo', 'JTs')}`);
  for (let a = 0; a < NC; a++) for (let b = 0; b < NC; b++) assert.ok(Math.abs(EQ2[a * NC + b] + EQ2[b * NC + a] - 1) < 1e-5, `${a} ${b}`);
});

test('3-way table agrees with direct Monte Carlo', () => {
  const EQ2 = readF32('eq2.bin'), EQ3 = readF32('eq3.bin');
  const E = load(), r = rng(3);
  let worst = 0, sum = 0;
  const N = 150;
  for (let t = 0; t < N; t++) {
    const c = [0, 1, 2].map(() => Math.floor(r() * NC)).sort((x, y) => x - y);
    const direct = mc(E, c, 4000, r);
    for (let k = 0; k < 3; k++) { const d = Math.abs(EQ3[idx3(c[0], c[1], c[2]) * 3 + k] - direct[k]); worst = Math.max(worst, d); sum += d; }
  }
  console.log(`3-way: mean abs error ${(sum / N / 3).toFixed(4)}, worst ${worst.toFixed(4)}`);
  assert.ok(sum / N / 3 < 0.012, 'mean error');
  assert.ok(worst < 0.05, 'worst error');
});
