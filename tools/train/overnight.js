'use strict';
// Runs the whole training pipeline within a time budget and leaves the result in index.html (uncommitted)
// plus a report in <outDir>/REPORT.md. Every stage logs to <outDir>/log.txt; a failing stage is logged and the
// pipeline continues with what it has (the previous embedded data stays in place).
//
//  1. build the solver and run the fast tests        5. tune STRONG_PARAMS (CMA-ES league)
//  2. equity tables                                   6. pass 2: recalibrate with the tuned params, re-solve,
//  3. calibrate equity realization (self-play)           keep whichever preflop evaluates better
//  4. solve preflop CFR for 2-8 players, embed        7. holdout evaluation and report
//
// usage: node overnight.js [--hours H] [--out dir] [--quick]   (--quick: ~1/50 budgets for a dry run)
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const HERE = __dirname;
const ROOT = path.resolve(HERE, '..', '..');
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : def; };
const QUICK = args.includes('--quick');
const HOURS = +opt('--hours', QUICK ? 0.2 : 8);
const OUT = path.resolve(opt('--out', path.join(HERE, 'out', QUICK ? 'quick' : 'run')));
const K = QUICK ? 1 / 50 : 1; // budget scale
const T0 = Date.now(), DEADLINE = T0 + HOURS * 3600e3;

// Preflop CFR seconds per table size (pass 2 uses half). Measured: 2-8 players reach 14M-2M iterations/s.
const CFR_SECONDS = { 2: 120, 3: 300, 4: 600, 5: 900, 6: 1200, 7: 1200, 8: 1800 };
const CALIBRATE_SECONDS = 1200, CALIBRATE2_SECONDS = 600;
const RESERVE_AFTER_TUNE = (QUICK ? 120 : 6300); // tune.js also keeps 12% of its own budget for its final pick // pass 2 + comparison + final evaluation (s)
const PF_SIZE_LIMIT_KB = 400;

fs.mkdirSync(OUT, { recursive: true });
const LOG = path.join(OUT, 'log.txt');
const report = [];
function log(s) { const line = `[${new Date().toISOString()}] ${s}`; console.log(line); fs.appendFileSync(LOG, line + '\n'); }
const left = () => (DEADLINE - Date.now()) / 1000;

function run(label, cmd, argv, { cwd = HERE, timeoutSec } = {}) {
  return new Promise((resolve) => {
    const t = Date.now();
    log(`> ${label}: ${cmd} ${argv.join(' ')}`);
    const p = spawn(cmd, argv, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const out = fs.createWriteStream(path.join(OUT, `${label}.log`));
    let tail = '';
    const onData = (d) => { out.write(d); tail = (tail + d.toString()).slice(-4000); };
    p.stdout.on('data', onData); p.stderr.on('data', onData);
    let timer = null;
    if (timeoutSec) timer = setTimeout(() => { log(`! ${label} timed out after ${timeoutSec}s, stopping it`); p.kill('SIGTERM'); }, timeoutSec * 1000);
    p.on('close', (code) => {
      clearTimeout(timer); out.end();
      log(`< ${label}: exit ${code} in ${((Date.now() - t) / 1000).toFixed(0)}s`);
      resolve({ ok: code === 0, tail });
    });
  });
}

async function solveAll(dir, R, scale) {
  fs.mkdirSync(dir, { recursive: true });
  const summary = [];
  for (let n = 2; n <= 8; n++) {
    const sec = Math.max(5, Math.round(CFR_SECONDS[n] * scale * K));
    const r = await run(`cfr_${path.basename(dir)}_n${n}`, path.join(HERE, 'cfr', 'bin', 'pfcfr'),
      ['solve', path.join(HERE, 'cache'), String(n), String(sec), path.join(dir, `pf_n${n}.json`), '--realization', R, '--log-every', String(Math.max(10, Math.round(sec / 4)))],
      { timeoutSec: sec + 600 });
    const done = (r.tail.match(/\[n=\d done[^\n]*/) || [''])[0];
    summary.push(done || `n=${n} failed`);
  }
  return summary;
}

async function evalCompare(label, pfDir, params, pairs) {
  const e1 = await run(`embed_${label}`, 'node', ['embed.js', '--pf', pfDir, '--params', params, '--note', label]);
  if (!e1.ok) return null;
  const rep = path.join(OUT, `eval_${label}.json`);
  const r = await run(`eval_${label}`, 'node', ['eval.js', rep, '--params', params, '--pairs', String(pairs), '--tables', '2,3,6,8', '--seed', '555555']);
  if (!r.ok) return null;
  const j = JSON.parse(fs.readFileSync(rep, 'utf8'));
  const w = { 2: 0.35, 3: 0.1, 6: 0.35, 8: 0.2 };
  return j.results.reduce((s, x) => s + x.bb100 * w[x.np] / 2, 0);
}

async function main() {
  log(`overnight start: budget ${HOURS}h (deadline ${new Date(DEADLINE).toISOString()}), out=${OUT}, quick=${QUICK}`);
  // 1. build + tests
  const b = await run('build', 'clang++', ['-std=c++17', '-O3', '-mcpu=native', '-pthread', 'cfr/pfcfr.cpp', '-o', 'cfr/bin/pfcfr']);
  const b2 = await run('build_post', 'clang++', ['-std=c++17', '-O3', '-mcpu=native', '-pthread', 'cfr/postcfr.cpp', '-o', 'cfr/bin/postcfr']); // its tests run below
  if (!b.ok || !b2.ok) { log('build failed; aborting'); return; }
  fs.mkdirSync(path.join(HERE, 'cache'), { recursive: true });
  // 2. equity tables (the tests below need them)
  await run('eqgen', path.join(HERE, 'cfr', 'bin', 'pfcfr'), ['eqgen', path.join(HERE, 'cache'), QUICK ? '20000' : '100000', QUICK ? '2000' : '10000']);
  const t = await run('tests', 'node', ['--test', ...fs.readdirSync(path.join(HERE, 'test')).filter((f) => f.endsWith('.test.js')).map((f) => path.join('test', f))]);
  if (!t.ok) { log('tests failed; aborting so nothing half-checked gets embedded'); return; }
  const startIndex = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  fs.writeFileSync(path.join(OUT, 'index.before.html'), startIndex);
  // 3. calibrate
  const R1 = path.join(OUT, 'R1.json');
  await run('calibrate1', 'node', ['calibrate.js', R1, '--seconds', String(Math.round(CALIBRATE_SECONDS * K))]);
  const Rfile = fs.existsSync(R1) ? R1 : null;
  if (!Rfile) { log('no realization file; aborting'); return; }
  report.push(`R (pass 1): ${JSON.stringify(JSON.parse(fs.readFileSync(R1, 'utf8')).R)}`);
  // 4. CFR pass 1 + embed
  const pf1 = path.join(OUT, 'pf1');
  report.push('CFR pass 1:', ...(await solveAll(pf1, R1, 1)).map((s) => '  ' + s));
  const e = await run('embed_pf1', 'node', ['embed.js', '--pf', pf1, '--note', 'pass 1']);
  const kb = +((e.tail.match(/([\d.]+) KB/) || [0, 0])[1]);
  report.push(`PF_DATA size: ${kb} KB` + (kb > PF_SIZE_LIMIT_KB ? ` (over the ${PF_SIZE_LIMIT_KB} KB target)` : ''));
  const smoke = await run('tests_after_embed', 'node', ['--test', 'test/engine.test.js']);
  if (!smoke.ok) { log('engine tests fail with the embedded data; restoring index.html and aborting'); fs.writeFileSync(path.join(ROOT, 'index.html'), startIndex); return; }
  // 5. tune
  const tuneDir = path.join(OUT, 'tune1');
  const tuneSec = Math.max(60, Math.round(left() - RESERVE_AFTER_TUNE));
  await run('tune1', 'node', ['tune.js', tuneDir, '--seconds', String(tuneSec), '--scale', QUICK ? '0.05' : '1', '--final-pairs', QUICK ? '300' : '20000'], { timeoutSec: tuneSec + 1800 });
  const params = path.join(tuneDir, 'params.json');
  if (!fs.existsSync(params)) {
    log('tuning produced no params; keeping the defaults');
    fs.mkdirSync(tuneDir, { recursive: true });
    fs.writeFileSync(params, JSON.stringify(require('./engine').load().run('({...STRONG_PARAMS})'), null, 1));
  }
  try { report.push('Tuning (last lines):', ...fs.readFileSync(path.join(tuneDir, 'tune_log.txt'), 'utf8').trim().split('\n').slice(-9).map((s) => '  ' + s)); } catch (err) { report.push('Tuning log missing'); }
  // 6. pass 2 (if time allows): recalibrate with the tuned params, re-solve, keep the better preflop
  let bestPf = pf1;
  const pairsCmp = QUICK ? 200 : 6000;
  if (left() > (QUICK ? 60 : 4200)) {
    const s1 = await evalCompare('pf1', pf1, params, pairsCmp);
    const R2 = path.join(OUT, 'R2.json');
    await run('calibrate2', 'node', ['calibrate.js', R2, '--seconds', String(Math.round(CALIBRATE2_SECONDS * K)), '--params', params]);
    if (fs.existsSync(R2)) {
      const pf2 = path.join(OUT, 'pf2');
      report.push(`R (pass 2): ${JSON.stringify(JSON.parse(fs.readFileSync(R2, 'utf8')).R)}`);
      report.push('CFR pass 2:', ...(await solveAll(pf2, R2, 0.5)).map((s) => '  ' + s));
      const s2 = await evalCompare('pf2', pf2, params, pairsCmp);
      report.push(`Pass comparison (weighted bb/100 vs league, same seeds): pass1 ${s1 == null ? 'n/a' : s1.toFixed(1)}, pass2 ${s2 == null ? 'n/a' : s2.toFixed(1)}`);
      if (s2 != null && (s1 == null || s2 > s1)) bestPf = pf2;
    }
  } else report.push('Pass 2 skipped (not enough time left)');
  // 7. final embed + holdout evaluation
  await run('embed_final', 'node', ['embed.js', '--pf', bestPf, '--params', params, '--note', path.basename(bestPf)]);
  report.push(`Embedded preflop: ${path.basename(bestPf)}, params: ${params}`);
  const fin = path.join(OUT, 'final_eval.json');
  const fe = await run('final_eval', 'node', ['eval.js', fin, '--params', params, '--pairs', QUICK ? '300' : '20000']);
  if (fe.ok) {
    const j = JSON.parse(fs.readFileSync(fin, 'utf8'));
    report.push('Final holdout evaluation (new Strong vs ..., bb/100 per seat, 95% CI):');
    for (const x of j.results.sort((a, b2) => a.opponent.localeCompare(b2.opponent) || a.np - b2.np)) report.push(`  vs ${x.opponent} ${x.np}p: ${x.bb100 >= 0 ? '+' : ''}${x.bb100} ± ${x.ci95} (${x.deals} deals)`);
  }
  const tests = await run('tests_final', 'node', ['--test', 'test/engine.test.js']);
  report.push(`Engine tests with final data: ${tests.ok ? 'pass' : 'FAIL'}`);
  log('done');
}

main().catch((e) => log('crashed: ' + (e && e.stack || e))).finally(() => {
  const md = ['# Overnight training report', '', `Started ${new Date(T0).toISOString()}, finished ${new Date().toISOString()}`, '', '```', ...report, '```', ''].join('\n');
  fs.writeFileSync(path.join(OUT, 'REPORT.md'), md);
  log(`report: ${path.join(OUT, 'REPORT.md')}`);
});
