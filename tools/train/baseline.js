'use strict';
// STRONG_PARAMS values that reproduce the pre-training Strong CPU (commit 3c77a0d) when the preflop tables are
// off. Opponents named "strong-old" always use these, whatever index.html currently holds;
// test/engine.test.js checks that they replay that build exactly.
const BASELINE_PARAMS = Object.freeze({
  vt: 0.64, tt: 0.55, slowP: 0.15, flopAggFrac: 0.33, midFrac: 0.66, rivFrac: 0.75, smallFrac: 0.33, raiseMult: 0.8,
  bluffHU: 1.2, bluffMulti: 0.3, bluffEq: 0.25, semiHU: 0.6, semiMulti: 0.25, cbetRange: 0.5, thinAgg: 0.7, thinOther: 0.3, semiRaise: 0.2,
  rlRiv: 0.9, rlIP: 0.95, rlOOP: 0.85, drawFactor: 0.75, raiseAdd: 0.12, raiseP: 0.7, bluffRead: 0.6, checkStrongW: 0.5, commit: 0.45, leadP: 1,
});
module.exports = { BASELINE_PARAMS };
