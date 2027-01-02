'use strict';
// Learns two-player postflop strategies by self-play (cfr/postcfr.cpp) and compares them with the current CPU.
// The working-tree index.html is never changed: the result goes to <outDir>/index.trained.html until it is adopted.
//
// usage: node post.js run <outDir> [--until HH:MM | --seconds S] [--threads T] [--pairs N] [--max-kb K] [--resume]
//                                  [--players N]           2 = heads-up (default); more = pots where all but two
//                                                          players of an N-player table folded before the flop;
//                                                          "7,8" trains one table for both sizes
//        node post.js starts <file> [--players N]         flop starts from the embedded preflop tables
//        node post.js embed <table.txt> <in.html> <out.html> [--max-kb K] [--players N]
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { load, rng, duplicateDeal, playHand, INDEX } = require('./engine');
const pool = () => require('./pool'); // lazily: workers load this module from pool.js

const BIN = path.join(__dirname, 'cfr', 'bin', 'postcfr');
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const NC = 169, Q = 26, CARDS = [648, 324, 144], NBLOCK = 324; // blocks per street, see postInfo() in index.html
const EVAL_SHARE = 0.12, BR_SECONDS = 300, DEF_MAX_KB = 300, MIN_LINE = 1e-5; // MIN_LINE: preflop lines rarer than this are left out

// ---------------------------------------------------------------- flop starts
// Walks the app's preflop tree for an np-player table and lists every line that leaves two players on the flop:
// {contrib, dead (bb), agg, kind, reach}, with player 0 out of position. `reach` holds the chance that each hand class
// takes the line; the folded players' share is an average over their hands (it ignores card removal).
const COMBOS = Array.from({ length: NC }, (_, c) => { const a = Math.floor(c / 13), b = c % 13; return a === b ? 6 : a > b ? 4 : 12; });
const meanOf = (r) => r.reduce((t, x, c) => t + x * COMBOS[c], 0) / 1326;
function startLines(np = 2, { html, bb } = {}) {
  const E = load({ html });
  if (bb) E.run(`SET.startBB=${bb}`);
  E.run(`updRange=function(){};HOOK.human=-1;SET.np=${np};G.btn=0;startHand();S.p.forEach(p=>p.W=[]);`);
  const out = [];
  const walk = (reach) => {
    const S = E.run('S');
    if (S.over || S.street > 1) return;
    if (S.street === 1) {
      const live = E.run('liveIdx().sort((a,b)=>inPos(a)-inPos(b))');
      if (live.length !== 2) return;
      const others = reach.reduce((t, r, j) => (live.includes(j) ? t : t * meanOf(r)), 1), c = S.p[live[0]].contrib;
      if (S.p[live[1]].contrib !== c) throw new Error('uneven pot');
      out.push({ contrib: c / 2, dead: (S.pot - 2 * c) / 2, agg: live.indexOf(S.agg), kind: E.run('postKind()'), reach: [reach[live[0]].map((x) => x * others), reach[live[1]]] });
      return;
    }
    const i = S.toAct, o = E.run(`pfOptions(${i})`), node = E.run('pfNode(S.pf.key)');
    if (!node || node.A !== o.length) return; // too rare to be in the tables
    const snap = JSON.stringify(S);
    o.forEach((x, a) => {
      if (x.t === 'f' && np === 2) return;
      const r = reach.map((v, j) => (j === i ? v.map((y, c) => y * node.probs[c * o.length + a]) : v));
      if (r.reduce((t, v) => t * meanOf(v), 1) < (np === 2 ? 1e-12 : MIN_LINE)) return;
      E.ctx.__snap = snap;
      E.run('S=JSON.parse(globalThis.__snap)');
      E.run(`act(${i},'${x.t === 'a' ? 'r' : x.t}',${x.to})`);
      walk(r);
    });
  };
  walk(Array.from({ length: np }, () => new Array(NC).fill(1)));
  return out;
}
function writeStarts(file, ...nps) {
  const L = nps.flatMap((np) => startLines(np));
  fs.writeFileSync(file, `${L.length}\n` + L.map((l) => `${l.contrib} ${l.dead} ${l.agg} ${l.kind}\n${l.reach.map((v) => v.map((x) => +x.toPrecision(5)).join(' ')).join('\n')}\n`).join(''));
  return L;
}

// ---------------------------------------------------------------- packing
const splitIndex = new Map();
{ let n = 0; for (let a = 0; a <= Q; a++) for (let b = 0; a + b <= Q; b++) for (let c = 0; a + b + c <= Q; c++) splitIndex.set(a * 10000 + b * 100 + c, n++); }
function quantize(p, q) {
  const raw = p.map((x) => Math.max(0, x) * q), fl = raw.map(Math.floor);
  let left = q - fl.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => [x - fl[i], i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; k < order.length && left > 0; k++, left--) fl[order[k][1]]++;
  return fl;
}
function split(ix) { // infoset index -> {block, card}
  const size = NBLOCK * (CARDS[0] + CARDS[1] + CARDS[2]), kind = Math.floor(ix / size);
  ix %= size;
  for (let s = 0, base = 0; s < 3; s++) { const n = NBLOCK * CARDS[s]; if (ix < base + n) return { block: (kind * 3 + s) * NBLOCK + Math.floor((ix - base) / CARDS[s]), card: (ix - base) % CARDS[s] }; base += n; }
  throw new Error('index ' + ix);
}
// rows: [index, weight, p0..p3]. Keeps the most visited infosets that fit into maxKb.
function encode(rows, maxKb) {
  rows = rows.slice().sort((a, b) => b[1] - a[1]);
  const build = (n) => {
    const m = new Map();
    for (let k = 0; k < n; k++) { const { block, card } = split(rows[k][0]); if (!m.has(block)) m.set(block, []); m.get(block).push([card, rows[k]]); }
    return [...m.keys()].sort((a, b) => a - b).map((block) => {
      const two = [4, 6, 8].includes(block % 9); let at = 0, s = '';
      for (const [card, r] of m.get(block).sort((a, b) => a[0] - b[0])) {
        for (let gap = card - at; gap > 0; gap -= 63) s += '~' + B64[Math.min(63, gap)];
        at = card + 1;
        if (two) s += B64[quantize(r.slice(2, 4), 63)[0]];
        else { const q = quantize(r.slice(2, 6), Q), x = splitIndex.get(q[0] * 10000 + q[1] * 100 + q[2]); s += B64[x >> 6] + B64[x & 63]; }
      }
      return block.toString(36) + ':' + s;
    }).join(';');
  };
  let lo = 0, hi = rows.length;
  if (build(hi).length > maxKb * 1024) { while (hi - lo > 200) { const mid = (lo + hi) >> 1; if (build(mid).length > maxKb * 1024) hi = mid; else lo = mid; } hi = lo; }
  const tot = rows.reduce((a, r) => a + r[1], 0), kept = rows.slice(0, hi).reduce((a, r) => a + r[1], 0);
  return { data: build(hi), kept: hi, total: rows.length, share: tot ? kept / tot : 0 };
}
const readTable = (f) => fs.readFileSync(f, 'utf8').trim().split('\n').map((l) => l.split(' ').map(Number));
function embedInto(html, data, np = 2) {
  const max = +/const POST_MULTI_MAX=(\d+)/.exec(html)[1];
  const m = np === 'shallow' ? 'POST_DATA_SHALLOW' : np === 2 ? 'POST_DATA' : np <= max ? 'POST_DATA_MULTI' : 'POST_DATA_FULL', re = new RegExp(`/\\*<${m}>\\*/[\\s\\S]*?/\\*</${m}>\\*/`);
  if (!re.test(html)) throw new Error(`marker ${m} not found`);
  return html.replace(re, () => `/*<${m}>*/'${data}'/*</${m}>*/`);
}

// ---------------------------------------------------------------- comparison (worker side)
// "always-bet" bets a third of the pot whenever checked to; "never-fold" calls everything. Both are crude, and
// show whether a CPU that wins against other bots can still be run over.
const RIVALS = {
  current: (P) => ({ lvl: 'strong', params: P, pf: true, post: false }),
  std: (P) => ({ lvl: 'std', params: P, pf: false, post: false }),
  'always-bet': (P) => ({ lvl: 'strong', params: { ...P, __bet: 1 }, pf: true, post: false }),
  'never-fold': (P) => ({ lvl: 'strong', params: { ...P, __call: 1 }, pf: true, post: false }),
};
const RIVAL_RULE = `if(P.__bet&&toCall===0&&canR)return D('r',cl(pot*0.33),'bet','polar');if(P.__call&&toCall>0)return D('c',0,'call','eqReal');`;
const E = {};
function engine(file) {
  if (E[file]) return E[file];
  const html = fs.readFileSync(file, 'utf8'), at = 'const poa=HOOK.post(i)';
  if (html.split(at).length !== 2) throw new Error('rival anchor');
  return (E[file] = load({ html: html.replace(at, () => RIVAL_RULE + at) }));
}
function evalChunk({ file, who, rival, bb, np, seed0, count }) {
  const e = engine(file), P = e.run('({...STRONG_PARAMS})');
  e.run(`SET.startBB=${bb}`);
  const deep = bb >= 70 && bb <= 150, fit = (c) => ({ ...c, pf: c.pf && deep });
  const A = fit({ lvl: 'strong', params: P, pf: true, post: who === 'trained' }), B = fit(RIVALS[rival](P));
  let net = 0, seats = 0, sq = 0;
  for (let k = 0; k < count; k++) { const r = duplicateDeal(e, { np, seed: (seed0 + k * 7919) >>> 0, A, B }); net += r.net; seats += r.seats; sq += (r.net / r.seats) ** 2; }
  // duplicateDeal counts results from a 100bb start for every seat of a deal, so the offset cancels only at 100bb.
  return { net: net - seats * (bb - 100) * 2, seats, sq, count };
}
// How often each action comes up in self-play, by street and by who has the lead, in hands with two players on the flop.
function freqChunk({ file, np, post, seed0, count }) {
  const e = engine(file), P = e.run('({...STRONG_PARAMS})'), c = {};
  e.run('SET.startBB=100');
  const add = (k) => { c[k] = (c[k] || 0) + 1; }, seat = { lvl: 'strong', params: P, pf: true, post };
  for (let h = 0; h < count; h++) {
    const { S } = playHand(e, { np, btn: h % np, deckSeed: (seed0 + h * 7919) >>> 0, playSeed: (seed0 * 31 + h) >>> 0, seats: new Array(np).fill(seat), reader: (i) => (i + 1) % np });
    add('hands');
    if (S.st[0].a.filter((a) => a.t === 'f').length !== np - 2) continue;
    let agg = -1, bi = 0;
    for (const st of S.st) {
      if (st.s === 'r') continue;
      let cur = false, last = -1; const before = agg;
      for (const a of st.a) {
        const b = S.bl[bi++], bet = a.t === 'b' || a.t === 'r';
        if (st.s > 0 && !cur) { const role = before === a.p ? 'lead' : before >= 0 && !st.a.slice(0, st.a.indexOf(a)).some((x) => x.p === before) ? 'donk' : 'other'; add(`${st.s} ${role} n`); if (bet) add(`${st.s} ${role} bet`); if (role === 'lead' && b.e < 40) { add(`${st.s} weak n`); if (bet) add(`${st.s} weak bet`); } }
        else if (st.s > 0) { add(`${st.s} facing n`); if (a.t === 'f') add(`${st.s} facing fold`); if (bet) add(`${st.s} facing raise`); }
        if (bet) { cur = true; last = a.p; }
      }
      agg = last; // only the previous street's aggressor counts, so probe bets are not donk bets
    }
    if (S.bl.some((b) => b.s > 0)) { add('flops'); S.bl.filter((b) => b.s > 0).forEach((b) => { add('decisions'); if (b.w === 'cfr') add('from table'); }); }
  }
  return c;
}

// ---------------------------------------------------------------- run
const HEADLINE = 3; // the rows against the current CPU decide on adoption, so they get this many times the deals
const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const sizes = () => opt('--players', '2').split(',').map(Number).sort((a, b) => a - b);
function deadline() {
  const u = opt('--until');
  if (!u) return Date.now() + +opt('--seconds', 3600) * 1000;
  const [h, m] = u.split(':').map(Number), d = new Date(); d.setHours(h, m, 0, 0);
  if (d <= new Date()) d.setDate(d.getDate() + 1);
  return +d;
}
async function run(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const T0 = new Date(), end = deadline(), threads = +opt('--threads', 8), nps = sizes(), np = nps[nps.length - 1], f = (n) => path.join(outDir, n), report = [];
  const log = (s) => { const l = `[${new Date().toISOString()}] ${s}`; console.log(l); fs.appendFileSync(f('log.txt'), l + '\n'); };
  const sh = (argv) => new Promise((ok, ng) => {
    const p = spawn(BIN, argv, { stdio: ['ignore', 'pipe', 'pipe'] }); let tail = '';
    const on = (d) => { fs.appendFileSync(f('solver.log'), d); tail = (tail + d).slice(-3000); };
    p.stdout.on('data', on); p.stderr.on('data', on); p.on('error', ng);
    p.on('close', (code) => (code === 0 ? ok(tail) : ng(new Error(`${argv[0]} exit ${code}: ${tail}`))));
  });
  const total = (end - Date.now()) / 1000, br = Math.min(BR_SECONDS, total * 0.05);
  const sec = Math.max(5, Math.round(total * (1 - EVAL_SHARE) - 2 * br));
  try {
    fs.copyFileSync(INDEX, f('index.before.html')); // evaluate one fixed build even if the app is edited meanwhile
    log(`start: training ${sec}s with ${threads} threads, all done by ${new Date(end).toString()}`);
    log(`${writeStarts(f('starts.txt'), ...nps).length} preflop lines, ${nps} players`);
    // Bigger tables: the same limit on donk bets as the rules (leadP).
    const cap = np > 2 ? load().run('STRONG_PARAMS.leadP') : 1;
    const tail = await sh(['solve', f('starts.txt'), String(sec), f('post.bin'), '--threads', String(threads), '--log-every', String(Math.max(5, Math.min(300, sec / 4))), '--br-seconds', String(br), '--lead-cap', String(cap), ...(args.includes('--resume') ? ['--resume'] : [])]);
    report.push('Solver:', ...tail.trim().split('\n').slice(-4).map((x) => '  ' + x));
    await sh(['dump', f('post.bin'), f('table.txt')]);
    const enc = encode(readTable(f('table.txt')), +opt('--max-kb', DEF_MAX_KB));
    fs.writeFileSync(f('index.trained.html'), embedInto(fs.readFileSync(f('index.before.html'), 'utf8'), enc.data, np));
    report.push(`Table: ${(enc.data.length / 1024).toFixed(0)} KB, ${enc.kept} of ${enc.total} visited spots (${(enc.share * 100).toFixed(1)}% of visits)`);
    log(report[report.length - 1]);
    const file = f('index.trained.html'), pairs = +opt('--pairs', 12000), CH = 100;
    const jobs = [];
    for (const bb of [100, 40]) for (const rival of Object.keys(RIVALS)) for (const who of ['trained', 'current']) if (who !== rival) jobs.push({ who, rival, bb, np });
    for (const n of nps.length > 1 ? nps.slice(0, -1) : np > 3 ? [3] : []) jobs.push({ who: 'trained', rival: 'current', bb: 100, np: n }); // the table also serves smaller sizes
    const tasks = [];
    jobs.forEach((j, ji) => { const n = pairs * (j.rival === 'current' ? HEADLINE : 1); for (let k = 0; k < n; k += CH) tasks.push({ ji, a: { file, ...j, seed0: 424242 + k * 7919 + j.bb, count: Math.min(CH, n - k) } }); });
    const res = await pool().runTasks(__filename, 'evalChunk', tasks.map((t) => t.a), threads);
    report.push('', `Results, bb/100 per seat with 95% interval, half of the seats each (same deals for both rows of a rival):`);
    jobs.forEach((j, ji) => {
      const a = { net: 0, seats: 0, sq: 0, count: 0 }; res.forEach((r, k) => { if (tasks[k].ji === ji) for (const q in a) a[q] += r[q]; });
      const off = (j.bb - 100) * 2, m = a.net / a.seats, raw = m + off, ci = 1.96 * Math.sqrt(Math.max(0, a.sq / a.count - raw * raw) / a.count) * 50;
      report.push(`  ${j.np} players ${j.bb}bb ${j.who.padEnd(7)} vs ${j.rival.padEnd(10)} ${m >= 0 ? '+' : ''}${(m * 50).toFixed(1)} ± ${ci.toFixed(1)} (${a.count} deals played twice)`);
    });
    for (const post of [false, true]) {
      const ts = Array.from({ length: Math.ceil(pairs / 500) }, (_, k) => ({ file, np, post, seed0: 99 + k * 1000003, count: 250 }));
      const c = {}; for (const r of await pool().runTasks(__filename, 'freqChunk', ts, threads)) for (const k in r) c[k] = (c[k] || 0) + r[k];
      const pc = (a, b) => (c[b] ? `${(100 * (c[a] || 0) / c[b]).toFixed(1)}%` : '-');
      report.push('', `Self-play frequencies, ${post ? 'trained' : 'current'} (${c.hands} hands, ${pc('flops', 'hands')} with two players on the flop; decisions from the table ${pc('from table', 'decisions')}):`);
      for (const s of [1, 2, 3]) report.push(`  ${['', 'flop ', 'turn ', 'river'][s]} donk ${pc(`${s} donk bet`, `${s} donk n`)}  aggressor bets ${pc(`${s} lead bet`, `${s} lead n`)}  with <40% equity ${pc(`${s} weak bet`, `${s} weak n`)}  facing a bet: fold ${pc(`${s} facing fold`, `${s} facing n`)} raise ${pc(`${s} facing raise`, `${s} facing n`)}`);
    }
    log('done');
  } catch (e) { report.push('FAILED: ' + (e && e.stack || e)); log(report[report.length - 1]); process.exitCode = 1; }
  fs.writeFileSync(f('REPORT.md'), [`# Two-player postflop training, ${nps} players at the table`, '', `Started ${T0.toString()}, finished ${new Date().toString()}`, '', '```', ...report, '```', ''].join('\n'));
}

if (require.main === module) {
  const usage = () => { console.error('usage: see the top of post.js'); process.exit(2); };
  if (args[0] === 'run' && args[1]) run(path.resolve(args[1]));
  else if (args[0] === 'starts' && args[1]) console.log(`${writeStarts(args[1], ...sizes()).length} lines`);
  else if (args[0] === 'embed' && args[3]) { const e = encode(readTable(args[1]), +opt('--max-kb', DEF_MAX_KB)); fs.writeFileSync(args[3], embedInto(fs.readFileSync(args[2], 'utf8'), e.data, sizes().pop())); console.log(`${e.kept} spots, ${(e.data.length / 1024).toFixed(0)} KB`); }
  else usage();
}
module.exports = { RIVALS, RIVAL_RULE, evalChunk, freqChunk, encode, split, startLines, writeStarts, readTable, embedInto, BIN };
