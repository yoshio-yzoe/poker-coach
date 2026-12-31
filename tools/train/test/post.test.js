'use strict';
// Heads-up postflop: the solver and the app agree on every spot (infoset) and bet size, and packed strategies decode.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { load, playHand, INDEX } = require('../engine');
const { encode, split, writeStarts, embedInto, BIN } = require('../post');

test('app and solver agree on infosets and sizes along random hands', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'post-')), 'starts.txt');
  writeStarts(f);
  const lines = execFileSync(BIN, ['walk', f, '1500', '11'], { encoding: 'utf8', maxBuffer: 1 << 28 }).trim().split('\n');
  const E = load();
  E.run("updRange=function(){};HOOK.human=-1;SET.np=2;G.btn=0;");
  let n = 0;
  const seen = new Set();
  for (const line of lines) {
    const v = line.split(' ');
    if (v[0] === 'H') {
      const [c, st, agg, a, b, d, e, ...bd] = v.slice(1).map(Number);
      E.ctx.__h = { c, st, agg, h: [[a, b], [d, e]], bd };
      E.run(`G.btn=0;startHand();SB=10;BB=20;{const h=globalThis.__h;S.street=1;S.board=h.bd.slice(0,3);S.d=[h.bd[4],h.bd[3]];S.pot=2*h.c;S.cur=0;S.minR=20;S.agg=h.agg;S.toAct=0;
S.p.forEach((p,j)=>Object.assign(p,{stack:h.st,bet:0,contrib:h.c,cards:h.h[j],acted:false,folded:false}));
S.st=[{s:0,a:h.agg<0?[]:[{p:h.agg,t:'r',amt:h.c}]},{s:1,b:S.board.slice(),pot:S.pot,a:[]}];}`);
      continue;
    }
    const [i, ix, a, to] = v.slice(1).map(Number), w = split(ix), S = E.run('S');
    assert.strictEqual(S.toAct, i, line);
    const q = E.run(`postInfo(${i})`);
    assert.deepStrictEqual([q.block, q.card], [w.block, w.card], `${line} board ${S.board}`);
    if (to >= 0) assert.strictEqual(E.run(`postTo(${i},${q.sit},${q.nr},${a})`), to, line);
    seen.add(q.block); n++;
    E.run(`act(${i},'${to >= 0 ? 'r' : q.sit ? (a ? 'c' : 'f') : 'k'}',${Math.max(0, to)})`);
  }
  assert.ok(n > 4000 && seen.size > 150, `${n} decisions, ${seen.size} blocks`);
});

test('packed strategies decode and drive a heads-up hand', () => {
  const rows = [];
  for (let ix = 0; ix < 324 * (648 + 324 + 144); ix += 1 + (ix % 3)) {
    const two = [4, 6, 8].includes(split(ix).block % 9), p = two ? [0.3, 0.7, 0, 0] : [[0.5, 0.25, 0.25, 0], [0, 1, 0, 0], [0.1, 0.2, 0.3, 0.4]][ix % 3];
    rows.push([ix, 1 + (ix % 7), ...p]);
  }
  const all = encode(rows, 1e6);
  assert.strictEqual(all.kept, rows.length);
  const E = load({ html: embedInto(fs.readFileSync(INDEX, 'utf8'), all.data) });
  for (let k = 0; k < rows.length; k += 97) {
    const { block, card } = split(rows[k][0]), p = E.run(`postProbs(${block},${card})`);
    p.forEach((x, a) => assert.ok(Math.abs(x - rows[k][2 + a]) <= 1 / 26, `row ${k}`));
  }
  assert.ok(encode(rows, 50).data.length <= 50 * 1024);
  const P = E.run('STRONG_PARAMS'), seat = { lvl: 'strong', params: P, pf: true, post: true };
  let used = 0;
  for (let h = 0; h < 200; h++) {
    const { net, S } = playHand(E, { np: 2, btn: h % 2, deckSeed: h, playSeed: h + 1, seats: [seat, seat], reader: (i) => 1 - i });
    assert.strictEqual(net[0] + net[1], 0);
    used += S.bl.filter((b) => b.s > 0 && b.w === 'cfr').length;
  }
  assert.ok(used > 100, `table used ${used} times`);
});
