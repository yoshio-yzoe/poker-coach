'use strict';
// Engine tests: hand evaluator, chip conservation, reproducibility, and that the refactored engine replays
// the pre-training build (3c77a0d) exactly when it is given the same random numbers.
const test = require('node:test');
const assert = require('node:assert');
const { execSync } = require('child_process');
const { load, playHand, rng, ROOT, scriptOf } = require('../engine');
const { BASELINE_PARAMS } = require('../baseline');

const BASE_COMMIT = '3c77a0d';

function oldHtml() {
  return execSync(`git show ${BASE_COMMIT}:index.html`, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 26 });
}

// Reference 5-of-7 evaluator from the original build (allocation-heavy but obviously correct).
function refEval() {
  const src = scriptOf(oldHtml());
  const fn = src.match(/function ev7[\s\S]*?\nfunction hasDraw/)[0].replace(/\nfunction hasDraw$/, '');
  return new Function(fn + '\nreturn ev7;')();
}

test('ev7 matches the original evaluator on random 5-7 card hands', () => {
  const ref = refEval();
  const E = load();
  const r = rng(1);
  for (let n = 0; n < 200000; n++) {
    const d = [...Array(52).keys()];
    for (let i = 51; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [d[i], d[j]] = [d[j], d[i]]; }
    const h = d.slice(0, 5 + (n % 3));
    assert.strictEqual(E.ctx.ev7(h), ref(h), JSON.stringify(h));
  }
});

const same = (lvl) => Array.from({ length: 8 }, () => ({ lvl, params: null, pf: false }));

// With preflop tables off (for playing and for reading ranges), the engine must behave exactly like 3c77a0d,
// whatever PF_DATA holds.
test('refactored engine replays the pre-training build with the same random stream', () => {
  for (const lvl of ['std', 'strong']) {
    for (const np of [2, 3, 6, 8]) {
      for (let h = 0; h < 25; h++) {
        const seed = 1000 * np + h + (lvl === 'strong' ? 7 : 0);
        // Old build: one Math.random stream for both deck and decisions; every seat is a bot.
        const stream = rng(seed);
        const O = load({ html: oldHtml().replace('function bot(){if(S.over||S.toAct===0)return;', 'function bot(){if(S.over)return;'), mathRandom: Math.random });
        O.ctx.__rand = stream; // the initial page load consumed the placeholder stream
        O.run(`SET.np=${np};SET.lvl='${lvl}';G.btn=${h % np};startHand();`);
        const So = O.run('S');
        while (!So.over) O.ctx.bot();
        // New build: deck and decisions share one stream too.
        const N = load();
        const s2 = rng(seed);
        N.ctx.__r = s2;
        N.ctx.__base = { ...BASELINE_PARAMS };
        const seats = same(lvl).map((x) => ({ ...x, params: N.ctx.__base }));
        N.ctx.__seats = seats;
        N.run(`RNG.deck=()=>globalThis.__r();RNG.play=()=>globalThis.__r();HOOK.human=-1;
HOOK.lvl=i=>globalThis.__seats[i].lvl;HOOK.params=i=>globalThis.__seats[i].params;HOOK.pf=()=>false;HOOK.post=()=>false;
HOOK.read=()=>({lvl:S.lvl,pf:false,P:globalThis.__base});
SET.np=${np};SET.lvl='${lvl}';G.btn=${h % np};startHand();`);
        const Sn = N.run('S');
        while (!Sn.over) N.ctx.bot();
        assert.strictEqual(JSON.stringify(Sn.st), JSON.stringify(So.st), `${lvl} np=${np} hand=${h}`);
        assert.strictEqual(JSON.stringify(Sn.p.map((p) => p.stack)), JSON.stringify(So.p.map((p) => p.stack)));
      }
    }
  }
});

test('chips are conserved and hands finish for 2-8 players', () => {
  const E = load();
  const P = E.run('STRONG_PARAMS');
  for (let np = 2; np <= 8; np++) {
    for (let h = 0; h < 40; h++) {
      const seats = Array.from({ length: np }, (_, i) => ({ lvl: (i + h) % 2 ? 'strong' : 'std', params: P, pf: true }));
      const { net, S } = playHand(E, { np, btn: h % np, deckSeed: h, playSeed: h + 99, seats, reader: (i) => (i + 1) % np });
      assert.strictEqual(net.reduce((a, b) => a + b, 0), 0);
      assert.ok(S.p.every((p) => Number.isInteger(p.stack) && p.stack >= 0));
    }
  }
});

test('same seeds give the same hand', () => {
  const E = load();
  const P = E.run('STRONG_PARAMS');
  const seats = Array.from({ length: 6 }, () => ({ lvl: 'strong', params: P, pf: true }));
  const a = playHand(E, { np: 6, btn: 2, deckSeed: 5, playSeed: 6, seats, reader: (i) => i });
  const sa = JSON.stringify(a.S.st);
  const b = playHand(E, { np: 6, btn: 2, deckSeed: 5, playSeed: 6, seats, reader: (i) => i });
  assert.strictEqual(JSON.stringify(b.S.st), sa);
});

test('Strong checks to the previous street\'s aggressor instead of donk betting', () => {
  const E = load();
  const P = { ...E.run('STRONG_PARAMS'), leadP: 0 };
  let spots = 0;
  for (let h = 0; h < 400; h++) {
    const np = h % 2 ? 2 : 6;
    const { S } = playHand(E, { np, btn: h % np, deckSeed: h, playSeed: h + 7, seats: Array.from({ length: np }, () => ({ lvl: 'strong', params: P, pf: true })), reader: (i) => (i + 1) % np });
    const flop = S.st[1];
    if (!flop || flop.s !== 1) continue;
    const raises = S.st[0].a.filter((a) => a.t === 'r' || a.t === 'b');
    if (!raises.length) continue;
    const agg = raises[raises.length - 1].p;
    for (const a of flop.a) {
      if (a.p === agg) break;
      spots++;
      assert.strictEqual(a.t, 'k', `hand ${h}`);
    }
  }
  assert.ok(spots > 30, `only ${spots} spots`);
});

test('STRONG_PARAMS in index.html has exactly the tuned and fixed keys', () => {
  const E = load();
  const keys = Object.keys(E.run('STRONG_PARAMS')).sort();
  assert.deepStrictEqual(keys, Object.keys(BASELINE_PARAMS).sort());
  const { SPACE, FIXED } = require('../tune');
  assert.deepStrictEqual([...SPACE.map((s) => s[0]), ...FIXED].sort(), keys);
});
