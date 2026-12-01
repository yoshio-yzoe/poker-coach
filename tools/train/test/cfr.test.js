'use strict';
// C++ solver vs index.html: same evaluator, and the same abstract preflop tree (keys, actions, raise sizes)
// as the app produces through pfOptions() and act().
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { execFileSync } = require('child_process');
const { load } = require('../engine');

const BIN = path.join(__dirname, '..', 'cfr', 'bin', 'pfcfr');

test('C++ evaluator matches ev7 in index.html', () => {
  const E = load();
  const out = execFileSync(BIN, ['evaldump', '200000', '7'], { encoding: 'utf8', maxBuffer: 1 << 28 });
  for (const line of out.trim().split('\n')) {
    const v = line.trim().split(' ').map(Number);
    const val = v.pop();
    assert.strictEqual(E.ctx.ev7(v), val, line);
  }
});

// Walks the app's preflop tree depth-first and lists "key player act+size ..." lines like `pfcfr tree`.
function appTree(np) {
  const E = load();
  E.run(`updRange=function(){};HOOK.human=-1;SET.np=${np};G.btn=${np - 1};startHand();S.p.forEach(p=>p.W=[]);`);
  const lines = [];
  const walk = () => {
    const S = E.run('S');
    if (S.over || S.street > 0) return;
    const i = S.toAct;
    const o = E.run(`pfOptions(${i})`);
    lines.push(`${S.pf.key} ${i}` + o.map((x) => ` ${x.t}${x.to}`).join(''));
    const snap = E.run('JSON.stringify(S)');
    for (const x of o) {
      E.ctx.__snap = snap;
      E.run('S=JSON.parse(globalThis.__snap)');
      E.run(`act(${i},'${x.t === 'a' ? 'r' : x.t}',${x.to})`);
      if (E.run('S.pf') === null) throw new Error('tracking lost after ' + x.t);
      walk();
    }
  };
  walk();
  return lines.sort();
}

test('abstract preflop tree matches the app for 2-8 players', () => {
  for (let np = 2; np <= 8; np++) {
    const cpp = execFileSync(BIN, ['tree', String(np)], { encoding: 'utf8', maxBuffer: 1 << 28 }).trimEnd().split('\n').sort();
    const js = appTree(np);
    assert.strictEqual(js.length, cpp.length, `np=${np} node count`);
    for (let k = 0; k < js.length; k++) assert.strictEqual(js[k], cpp[k], `np=${np}`);
  }
});
