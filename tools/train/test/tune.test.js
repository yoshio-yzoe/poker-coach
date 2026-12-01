'use strict';
// CMA-ES pieces of tune.js: eigendecomposition and convergence on a noisy quadratic in the tuner's dimension.
const test = require('node:test');
const assert = require('node:assert');
const { eigSym, cmaInit, cmaAsk, cmaTell, SPACE, toParams, toVec } = require('../tune');
const { rng } = require('../engine');

test('eigSym reconstructs a symmetric matrix', () => {
  const r = rng(1), n = 8;
  const A = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) for (let j = i; j < n; j++) A[i][j] = A[j][i] = r() - 0.5;
  const { vals, vecs } = eigSym(A);
  for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) {
    let s = 0; for (let k = 0; k < n; k++) s += vecs[i][k] * vals[k] * vecs[j][k];
    assert.ok(Math.abs(s - A[i][j]) < 1e-9);
  }
});

test('CMA-ES climbs a noisy quadratic', () => {
  const D = SPACE.length, r = rng(2), target = Array.from({ length: D }, (_, i) => 0.2 + 0.6 * ((i * 37) % 11) / 10);
  const f = (x) => -x.reduce((s, v, i) => s + (v - target[i]) ** 2, 0) + 0.02 * (r() - 0.5);
  const st = cmaInit(new Array(D).fill(0.5), 0.2, 16);
  const dist = () => Math.sqrt(st.mean.reduce((s, v, i) => s + (v - target[i]) ** 2, 0));
  const d0 = dist();
  for (let g = 0; g < 120; g++) { const ask = cmaAsk(st, r); cmaTell(st, ask, ask.cands.map((c) => f(c.x))); }
  assert.ok(dist() < d0 * 0.3, `distance ${d0.toFixed(3)} -> ${dist().toFixed(3)}`);
});

test('parameter mapping round-trips', () => {
  const P = {}; SPACE.forEach(([k, lo, hi]) => { P[k] = (lo + hi) / 2; });
  const Q = toParams(toVec(P), {});
  for (const [k] of SPACE) assert.ok(Math.abs(P[k] - Q[k]) < 1e-12);
});
