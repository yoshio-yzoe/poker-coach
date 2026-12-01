'use strict';
// Packing round trip: strategies written by embed.js decode in index.html to within the 1/63 quantization step.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { load } = require('../engine');
const { encodeNode, quantize } = require('../embed');

const BIN = path.join(__dirname, '..', 'cfr', 'bin', 'pfcfr');
const CACHE = path.join(__dirname, '..', 'cache');

test('quantize sums to 63', () => {
  for (const p of [[1, 0, 0], [0.333, 0.333, 0.334], [0.5, 0.5], [0.01, 0.02, 0.97, 0]]) {
    const q = quantize(p);
    assert.ok(q.reduce((a, b) => a + b, 0) <= 63);
  }
});

test('embedded strategies decode in the app', () => {
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pf-'));
  const out = path.join(tmp, 'pf_n3.json');
  execFileSync(BIN, ['solve', CACHE, '3', '3', out, '--log-every', '100'], { stdio: 'ignore' });
  const j = JSON.parse(fs.readFileSync(out, 'utf8'));
  const E = load();
  E.ctx.__d = j.nodes.map(encodeNode).join(';');
  E.run('PF_DATA[3]=globalThis.__d;SET.np=3;startHand();');
  let worst = 0;
  for (const node of j.nodes) {
    const d = E.run(`pfNode(${JSON.stringify(node.key)})`);
    assert.ok(d, node.key);
    assert.strictEqual(d.A, node.acts.length);
    for (let k = 0; k < node.p.length; k++) worst = Math.max(worst, Math.abs(d.probs[k] - node.p[k]));
  }
  assert.ok(worst <= 1 / 63 + 1e-6, `worst ${worst}`);
});
