'use strict';
// Trains the Strong CPU's heads-up play below 70bb: one preflop table per stack depth (pfcfr solve --stack-bb), then one
// postflop table for all of those depths, learned from the ranges of these preflop tables (postcfr).
// index.html is never changed: the result goes to <outDir>/index.trained.html until it is adopted.
//
// usage: node shallow.js preflop <outDir> [--seconds S] [--post-seconds S] [--passes N] [--threads T]
//            solves each depth for --seconds and, between passes, the flop for --post-seconds; writes <outDir>/index.preflop.html
//        node shallow.js postflop <outDir> [--until HH:MM | --seconds S] [--threads T] [--max-kb K] [--resume]
//            starts from <outDir>/index.preflop.html; writes <outDir>/index.trained.html
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { INDEX } = require('./engine');
const { encodeShallowNode, replaceBetween } = require('./embed');
const { startLines, encode, readTable, embedInto, BIN } = require('./post');

// Solved depths in bb, roughly x1.4 apart; the app plays the nearest one. From MAX_BB up the 100bb tables take over.
const DEPTHS = [3, 5, 7, 10, 14, 20, 28, 40, 55], MIN_BB = 2, MAX_BB = 70;
const PF_BIN = path.join(__dirname, 'cfr', 'bin', 'pfcfr'), CACHE = path.join(__dirname, 'cache');
const DEF_MAX_KB = 200, BR_SHARE = 0.04;

const args = process.argv.slice(2), opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
const threads = +opt('--threads', 8), out = path.resolve(args[1] || '.'), f = (n) => path.join(out, n);
const log = (s) => { const l = `[${new Date().toISOString()}] ${s}`; console.log(l); fs.appendFileSync(f('log.txt'), l + '\n'); };
const sh = (bin, argv) => new Promise((ok, ng) => {
  const p = spawn(bin, argv.map(String), { stdio: ['ignore', 'pipe', 'pipe'] }); let tail = '';
  const on = (d) => { fs.appendFileSync(f('solver.log'), d); tail = (tail + d).slice(-3000); };
  p.stdout.on('data', on); p.stderr.on('data', on); p.on('error', ng);
  p.on('close', (c) => (c === 0 ? ok(tail.trim()) : ng(new Error(`${path.basename(bin)} exit ${c}: ${tail}`))));
});
// Effective stacks for which the app plays each solved depth (nearest on a log scale).
const ranges = () => DEPTHS.map((d, k) => [k ? Math.sqrt(DEPTHS[k - 1] * d) : MIN_BB, k < DEPTHS.length - 1 ? Math.sqrt(d * DEPTHS[k + 1]) : MAX_BB]);

// Flop starts of every depth under the preflop tables in `html`.
function starts(html) {
  const groups = ranges(), L = DEPTHS.flatMap((d, g) => startLines(2, { html, bb: d }).map((l) => ({ ...l, g })));
  fs.writeFileSync(f('starts.txt'), `${L.length} ${groups.length}\n${groups.map((r) => r.join(' ')).join('\n')}\n` +
    L.map((l) => `${l.contrib} ${l.dead} ${l.agg} ${l.kind} ${l.g}\n${l.reach.map((v) => v.map((x) => +x.toPrecision(5)).join(' ')).join('\n')}\n`).join(''));
  return L.length;
}
// Solves every depth and returns the app with these tables. R: realization measured on the previous pass.
async function solveAll(pass, seconds, R) {
  const data = [];
  for (const d of DEPTHS) {
    const sol = f(`pf_${d}.json`);
    const tail = await sh(PF_BIN, ['solve', CACHE, 2, seconds, sol, '--stack-bb', d, '--all', '--threads', threads, ...(R ? ['--line-realization', R] : [])]);
    const j = JSON.parse(fs.readFileSync(sol, 'utf8'));
    data.push(`${d}:'${j.nodes.map(encodeShallowNode).join(';')}'`);
    log(`pass ${pass} ${d}bb: exploitability ${j.meta.exploitabilityMbb.toFixed(2)} mbb/hand, button ${j.meta.buttonBB100.toFixed(1)} bb/100, ${(/seat0\(\):[^|]*/.exec(tail) || [''])[0]}`);
  }
  return replaceBetween(fs.readFileSync(INDEX, 'utf8'), 'PF_SHALLOW', `{\n${data.join(',\n')}}`);
}
// Seeing the flop is worth equity x realization. That factor depends on how the flop is played, and the flop ranges
// depend on the preflop, so the two are solved in turns.
async function preflop() {
  const seconds = +opt('--seconds', 20), post = +opt('--post-seconds', 60), passes = +opt('--passes', 3);
  let R = null, html;
  for (let pass = 1; pass <= passes; pass++) {
    html = await solveAll(pass, seconds, R);
    fs.writeFileSync(f('index.preflop.html'), html);
    if (pass === passes) break;
    starts(html);
    await sh(BIN, ['solve', f('starts.txt'), post, f('pass.bin'), '--threads', threads, '--log-every', 1e9]);
    await sh(BIN, ['realize', f('starts.txt'), f('pass.bin'), Math.max(5, post / 2), f('realize.raw.txt'), '--threads', threads]);
    R = f('realize.txt'); // range number -> solved depth
    fs.writeFileSync(R, fs.readFileSync(f('realize.raw.txt'), 'utf8').trim().split('\n').map((l) => l.replace(/^\d+/, (g) => DEPTHS[+g])).join('\n') + '\n');
  }
  fs.rmSync(f('pass.bin'), { force: true });
  log(`wrote ${f('index.preflop.html')}`);
}

function deadline() {
  const u = opt('--until');
  if (!u) return Date.now() + +opt('--seconds', 3600) * 1000;
  const [h, m] = u.split(':').map(Number), d = new Date(); d.setHours(h, m, 0, 0);
  if (d <= new Date()) d.setDate(d.getDate() + 1);
  return +d;
}
async function postflop() {
  const end = deadline(), html = fs.readFileSync(f('index.preflop.html'), 'utf8'), n = starts(html);
  const total = (end - Date.now()) / 1000, br = Math.min(300, total * BR_SHARE), sec = Math.max(5, Math.round(total - 2 * br - 20));
  log(`${n} preflop lines; training ${sec}s with ${threads} threads`);
  const tail = await sh(BIN, ['solve', f('starts.txt'), sec, f('post.bin'), '--threads', threads, '--log-every', Math.max(5, Math.min(300, sec / 4)), '--br-seconds', br, ...(args.includes('--resume') ? ['--resume'] : [])]);
  tail.split('\n').slice(-3).forEach(log);
  await sh(BIN, ['dump', f('post.bin'), f('table.txt')]);
  const enc = encode(readTable(f('table.txt')), +opt('--max-kb', DEF_MAX_KB));
  fs.writeFileSync(f('index.trained.html'), embedInto(html, enc.data, 'shallow'));
  log(`table ${(enc.data.length / 1024).toFixed(0)} KB, ${enc.kept} of ${enc.total} visited spots (${(enc.share * 100).toFixed(1)}% of visits); wrote ${f('index.trained.html')}`);
}

if (require.main === module) {
  const job = { preflop, postflop }[args[0]];
  if (!job || !args[1]) { console.error('usage: see the top of shallow.js'); process.exit(2); }
  fs.mkdirSync(out, { recursive: true });
  job().catch((e) => { log('FAILED: ' + (e && e.stack || e)); process.exit(1); });
}
module.exports = { DEPTHS, ranges };
