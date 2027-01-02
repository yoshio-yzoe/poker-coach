'use strict';
// Loads the game engine straight out of index.html into a VM context, so training and evaluation run the exact
// code the browser runs. Rendering is stubbed out; randomness and per-seat CPU settings go through RNG / HOOK.
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const ROOT = path.resolve(__dirname, '..', '..');
const INDEX = path.join(ROOT, 'index.html');
const ST = 200; // starting stack in chips (1 chip = 0.5bb), as in index.html

function scriptOf(html) {
  const m = html.match(/<script>([\s\S]*)<\/script>/);
  if (!m) throw new Error('no <script> in html');
  return m[1];
}

// Small, fast seeded PRNG (mulberry32).
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Returns {ctx, run(code)} for an engine loaded from `html` (defaults to the working-tree index.html).
// `mathRandom` replaces Math.random before the script loads (used for old builds that have no RNG hook).
function load({ html, mathRandom } = {}) {
  const src = scriptOf(html ?? fs.readFileSync(INDEX, 'utf8'));
  const el = () => ({ innerHTML: '', textContent: '', className: '', value: '', scrollIntoView() {} });
  const els = {};
  const ctx = {
    console,
    document: { getElementById: (id) => els[id] || (els[id] = el()), documentElement: {} },
    navigator: { language: 'en' },
    setTimeout: () => 0,
    clearTimeout: () => {},
  };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  if (mathRandom) {
    ctx.__rand = mathRandom;
    vm.runInContext('Math.random=()=>globalThis.__rand();', ctx);
  }
  vm.runInContext(src, ctx);
  const run = (code) => vm.runInContext(code, ctx);
  // Rendering and persistence only cost time here.
  run('renderTable=function(){};renderReview=function(){};renderStats=function(){};renderTset=function(){};saveState=function(){};');
  // Every hand starts at 100bb, as the training and the old builds assume.
  run(`SET.game='cash';SET.stackMode='reset';SET.startBB=${ST}/BB;`);
  return { ctx, run };
}

// Plays one hand with every seat driven by the bot logic. `seats[i]` = {lvl, params, pf, post}
// (pf / post: play the embedded preflop / heads-up postflop strategies; old: not the shallow postflop table).
// Seat i's actions are read assuming the strategy seat i really plays (lvl/pf), with the reading parameters of
// seat reader(i), the observer.
// Returns the chip result of each seat and the finished state.
function playHand(E, { np, btn, deckSeed, playSeed, seats, reader }) {
  const { ctx, run } = E;
  ctx.__seats = seats;
  ctx.__reader = reader;
  ctx.__deck = rng(deckSeed);
  ctx.__play = rng(playSeed);
  run(`RNG.deck=globalThis.__deck;RNG.play=globalThis.__play;HOOK.human=-1;
HOOK.lvl=i=>globalThis.__seats[i].lvl;HOOK.params=i=>globalThis.__seats[i].params;HOOK.pf=i=>!!globalThis.__seats[i].pf;HOOK.post=i=>!!globalThis.__seats[i].post;HOOK.shallow=i=>!globalThis.__seats[i].old;
HOOK.read=i=>{const a=globalThis.__seats[i],o=globalThis.__seats[globalThis.__reader(i)];return {lvl:a.lvl,pf:!!a.pf,P:o.params};};
SET.np=${np};G.btn=${(btn + np - 1) % np};startHand();`);
  const S = run('S');
  let guard = 0;
  while (!S.over) {
    if (++guard > 400) throw new Error('hand did not finish');
    ctx.bot();
  }
  return { net: S.p.map((p) => p.stack - ST), S };
}

// Observer for range reading: the first seat on the other side (heads-up: the opponent). In the real game every
// bot has the same level, so this only matters in training.
function sideReader(sides) {
  return (i) => { for (let j = 0; j < sides.length; j++) if (sides[j] !== sides[i]) return j; return i; };
}

// Plays one deal twice with the same cards and seeds, swapping which seats belong to config A and config B.
// Returns A's total chips over both plays and how many seat-hands A had.
function duplicateDeal(E, { np, seed, A, B }) {
  let net = 0, seats = 0;
  for (let swap = 0; swap < 2; swap++) {
    const sides = Array.from({ length: np }, (_, j) => (j + swap) % 2 === 0);
    const r = playHand(E, {
      np, btn: seed % np, deckSeed: seed, playSeed: (seed * 2654435761) >>> 0,
      seats: sides.map((a) => (a ? A : B)), reader: sideReader(sides),
    });
    sides.forEach((a, j) => { if (a) { net += r.net[j]; seats++; } });
  }
  return { net, seats };
}

// Chips per seat-hand -> bb/100.
const bb100 = (chips, seatHands) => (seatHands ? (chips / 2 / seatHands) * 100 : 0);

module.exports = { ROOT, INDEX, ST, rng, load, playHand, scriptOf, sideReader, duplicateDeal, bb100 };
