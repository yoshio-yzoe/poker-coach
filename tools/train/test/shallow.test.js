'use strict';
// Heads-up shallow stacks: the app follows the solver's tree at every solved depth, picks the right table, and plays it.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { load, playHand, INDEX } = require('../engine');
const { encodeShallowNode, replaceBetween } = require('../embed');
const { encode, embedInto } = require('../post');
const { DEPTHS, ranges } = require('../shallow');

const BIN = path.join(__dirname, '..', 'cfr', 'bin', 'pfcfr');
const treeOf = (d) => execFileSync(BIN, ['tree', '2', String(d)], { encoding: 'utf8' }).trimEnd().split('\n').map((l) => {
  const [key, player, ...acts] = l.split(' ');
  return { key, player: +player, acts: acts.map((x) => x[0]).join(''), to: acts.map((x) => +x.slice(1)) };
});
// Tables where every hand takes every action equally often, so random play reaches the whole tree.
const body = `{${DEPTHS.map((d) => `${d}:'${treeOf(d).map((n) => encodeShallowNode({ ...n, p: new Array(169 * n.acts.length).fill(1 / n.acts.length) })).join(';')}'`).join(',')}}`;
const html = replaceBetween(fs.readFileSync(INDEX, 'utf8'), 'PF_SHALLOW', body);

test('the app walks the same shallow trees as the solver', () => {
  for (const d of DEPTHS) {
    const E = load({ html });
    E.run(`updRange=function(){};HOOK.human=-1;SET.np=2;SET.startBB=${d};G.btn=1;startHand();S.p.forEach(p=>p.W=[]);`);
    assert.strictEqual(E.run('S.pf.d'), d);
    const seen = [];
    const walk = () => {
      const S = E.run('S');
      if (S.over || S.street > 0) return;
      const i = S.toAct, o = E.run(`pfOptions(${i})`), snap = JSON.stringify(S);
      seen.push(`${S.pf.key} ${i}` + o.map((x) => ` ${x.t}${x.to}`).join(''));
      for (const x of o) {
        E.ctx.__snap = snap;
        E.run('S=JSON.parse(globalThis.__snap)');
        E.run(`act(${i},'${x.t === 'a' ? 'r' : x.t}',${x.to})`);
        assert.ok(E.run('S.pf'), `tracking lost at ${d}bb after ${S.pf.key}${x.t}`);
        walk();
      }
    };
    walk();
    assert.deepStrictEqual(seen.sort(), treeOf(d).map((n) => `${n.key} ${n.player}` + [...n.acts].map((t, k) => ` ${t}${n.to[k]}`).join('')).sort(), `${d}bb`);
  }
});

test('the effective stack picks the table', () => {
  const E = load({ html }), depth = (a, b) => E.run(`S.p[0].st0=${a}*BB;S.p[1].st0=${b}*BB;pfShallowDepth()`);
  E.run('HOOK.human=-1;SET.np=2;startHand();');
  ranges().forEach(([lo, hi], k) => { assert.strictEqual(depth(lo * 1.01, 500), DEPTHS[k]); assert.strictEqual(depth(500, hi * 0.99), DEPTHS[k]); });
  for (const e of [1, 70, 100, 150, 300]) assert.strictEqual(depth(e, e), 0, `${e}bb`);
  E.run('SET.np=3;startHand();');
  assert.strictEqual(E.run('pfShallowDepth()'), 0);
});

test('uneven stacks and odd raise sizes: every hand finishes and no chips appear', () => {
  const E = load({ html }), P = E.run('STRONG_PARAMS'), seat = { lvl: 'strong', params: P, pf: true, post: true };
  let table = 0, left = 0;
  E.run("SET.stackMode='keep';");
  for (let h = 0; h < 400; h++) {
    const a = 4 + (h * 37) % 110, b = 4 + (h * 53) % 300; // chips
    E.run(`SET.startBB=100;G.st0=200;G.stacks=[${a},${b}];`);
    const S = playHand(E, { np: 2, btn: h % 2, deckSeed: h, playSeed: h + 9, seats: [seat, seat], reader: (i) => 1 - i }).S;
    assert.strictEqual(S.p[0].stack + S.p[1].stack, a + b);
    table += S.bl.filter((x) => x.s === 0 && x.w === 'cfr').length;
  }
  assert.ok(table > 300, `${table} decisions from the shallow tables`);
  E.run("SET.stackMode='reset';SET.startBB=20;HOOK.human=-1;SET.np=2;");
  for (const to of [4, 5, 7, 9, 12, 20, 33, 40]) {
    E.run('G.btn=1;startHand();');
    const i = E.run('S.toAct');
    E.run(`act(${i},'r',${to})`);
    if (E.run('S.pf&&pfNode(S.pf.key)')) assert.strictEqual(E.run('S.pf.key'), to >= 24 ? 'a' : 'r', `raise to ${to}`);
    else left++;
    while (!E.run('S.over')) E.ctx.bot();
  }
  assert.strictEqual(left, 0);
});

test('the shallow postflop table is used below 70bb only, and not by the old CPU', () => {
  const rows = [];
  for (let ix = 0; ix < 324 * (648 + 324 + 144); ix++) rows.push([ix, 1, 1, 0, 0, 0]); // always check or fold
  const E = load({ html: embedInto(html, encode(rows, 1e6).data, 'shallow') }), P = E.run('STRONG_PARAMS');
  const bets = (bb, old) => {
    E.run(`SET.startBB=${bb}`);
    const seat = { lvl: 'strong', params: P, pf: true, post: true, old }; let n = 0;
    for (let h = 0; h < 60; h++) n += playHand(E, { np: 2, btn: h % 2, deckSeed: h, playSeed: h, seats: [seat, seat], reader: (i) => 1 - i }).S.st.slice(1).flatMap((s) => s.a).filter((a) => a.t === 'b').length;
    return n;
  };
  assert.strictEqual(bets(40, false), 0);
  assert.ok(bets(40, true) > 5);
  assert.ok(bets(100, false) > 5);
});
