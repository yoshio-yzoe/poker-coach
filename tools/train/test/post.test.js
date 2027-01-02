'use strict';
// Two-player postflop: the solver and the app agree on every spot (infoset) and bet size, and packed strategies decode.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { load, playHand, INDEX } = require('../engine');
const { encode, split, writeStarts, embedInto, BIN } = require('../post');

// At a bigger table the two players left are the small blind and the button, and everyone else has folded.
// At a full table the aggressor's seat must match the line's kind (the button is seat 1).
const seatsOf = (np, agg, kind) => (np === 2 ? [0, 1] : agg < 0 || kind === 0 || kind === 3 ? [2, 1] : [[0, 1], [2, 0], [6, 1], [2, 6]][(kind - 1) * 2 + agg]);
for (const np of [2, 6, 8]) test(`app and solver agree on infosets and sizes along random hands, ${np} players`, () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'post-')), 'starts.txt');
  writeStarts(f, np);
  const lines = execFileSync(BIN, ['walk', f, '1500', '11'], { encoding: 'utf8', maxBuffer: 1 << 28 }).trim().split('\n');
  const E = load();
  E.run("updRange=function(){};HOOK.human=-1;SET.np=" + np + ';G.btn=0;');
  let n = 0, seat;
  const seen = new Set(), kinds = new Set();
  for (const line of lines) {
    const v = line.split(' ');
    if (v[0] === 'H') {
      const [pot, st, agg, kind, a, b, d, e, ...bd] = v.slice(1).map(Number);
      seat = seatsOf(np, agg, kind); kinds.add(kind);
      E.ctx.__h = { raises: kind === 3 ? 2 : 1, pot, st, agg: agg < 0 ? -1 : seat[agg], seat, h: [[a, b], [d, e]], bd };
      E.run(`G.btn=0;startHand();SB=10;BB=20;{const h=globalThis.__h;S.street=1;S.board=h.bd.slice(0,3);S.d=[h.bd[4],h.bd[3]];S.pot=h.pot;S.cur=0;S.minR=20;S.agg=h.agg;S.toAct=h.seat[0];
const folds=[];S.p.forEach((p,j)=>{const k=h.seat.indexOf(j);if(k<0)folds.push({p:j,t:'f'});Object.assign(p,{stack:h.st,bet:0,contrib:k<0?0:h.pot/2,cards:k<0?p.cards:h.h[k],acted:false,folded:k<0});});
S.st=[{s:0,a:h.agg<0?folds:[...Array(h.raises).fill({p:h.agg,t:'r',amt:h.pot/2}),...folds]},{s:1,b:S.board.slice(),pot:S.pot,a:[]}];}`);
      continue;
    }
    const [pl, ix, a, to] = v.slice(1).map(Number), i = seat[pl], w = split(ix), S = E.run('S');
    assert.strictEqual(S.toAct, i, line);
    const q = E.run(`postInfo(${i})`);
    assert.deepStrictEqual([q.block, q.card], [w.block, w.card], `${line} board ${S.board}`);
    if (to >= 0) assert.strictEqual(E.run(`postTo(${i},${q.sit},${q.nr},${a})`), to, line);
    seen.add(q.block); n++;
    E.run(`act(${i},'${to >= 0 ? 'r' : q.sit ? (a ? 'c' : 'f') : 'k'}',${Math.max(0, to)})`);
  }
  assert.ok(n > 4000 && seen.size > 150, `${n} decisions, ${seen.size} blocks`);
  assert.strictEqual(kinds.size, np > 6 ? 4 : 1);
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

test('the multi tables play two-player pots only, and each at its own sizes', () => {
  const E = load(), P = E.run('STRONG_PARAMS'), seat = { lvl: 'strong', params: P, pf: true, post: true };
  for (const np of [3, 6, 7, 8]) {
    let used = 0;
    for (let h = 0; h < 150; h++) {
      const { net, S } = playHand(E, { np, btn: h % np, deckSeed: h, playSeed: h + 1, seats: Array(np).fill(seat), reader: () => 0 });
      assert.strictEqual(net.reduce((a, b) => a + b, 0), 0);
      const n = S.bl.filter((b) => b.s > 0 && b.w === 'cfr').length;
      if (n) assert.strictEqual(S.st[0].a.filter((a) => a.t === 'f').length, np - 2);
      used += n;
    }
    assert.ok(np <= 6 || E.run('POST_DATA_FULL') ? used > 20 : used === 0, `${np} players: table used ${used} times`);
  }
});
