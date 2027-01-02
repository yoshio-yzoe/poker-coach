# Training the "Strong" CPU

These tools produce the two blocks of generated data in `index.html`:

- `PF_DATA`: preflop strategies for 2-8 players, solved with CFR (`cfr/pfcfr.cpp`).
- `STRONG_PARAMS`: the Strong CPU's postflop and range-reading parameters, tuned with CMA-ES (`tune.js`).

The app itself stays a single file with no build step. Everything here is only needed to regenerate that data.

## Requirements

- macOS or Linux with `clang++` (C++17) and Node.js 20 or later. No packages to install.
- About 8 hours for a full run on a 12-core machine (M4 Pro). Memory use stays under 1 GB.

## Full run

```sh
cd tools/train
caffeinate -i -s node overnight.js            # macOS: keep the machine awake; elsewhere just `node overnight.js`
```

Pass `--hours H` to change the time budget, or `--quick` for a ~12 minute dry run with tiny budgets.
The run writes the new data into `index.html` (it does not commit) and leaves a report in
`out/run/REPORT.md`, with a log of every stage in `out/run/log.txt`.

Stages:

1. Build the solver and run the tests in `test/`. Nothing is embedded if a test fails.
2. Build 2- and 3-player equity tables for the 169 starting-hand classes (`pfcfr eqgen`).
3. Measure equity realization from self-play (`calibrate.js`): how much of its all-in equity each player
   wins after the flop, by number of players, position and preflop aggression.
4. Solve the preflop for 2-8 players with external-sampling MCCFR (`pfcfr solve`). Seeing the flop is valued
   as pot × equity × realization. Heads-up, the solver also reports exact exploitability.
5. Tune `STRONG_PARAMS` with CMA-ES (`tune.js`). Candidates play duplicate deals against a league: the
   Standard CPU, the pre-training Strong CPU, the new preflop with default parameters, and recent best candidates.
6. Pass 2: measure realization again with the tuned parameters, solve again, and keep whichever preflop
   evaluates better.
7. Evaluate the result on fresh seeds against the pre-training Strong CPU and the Standard CPU (`eval.js`).

## Single steps

```sh
clang++ -std=c++17 -O3 -mcpu=native -pthread cfr/pfcfr.cpp -o cfr/bin/pfcfr
cfr/bin/pfcfr eqgen cache 100000 10000
node calibrate.js out/R.json --seconds 600
cfr/bin/pfcfr solve cache 6 1200 out/pf/pf_n6.json --realization out/R.json
node embed.js --pf out/pf                      # or --clear-pf to go back to the heuristic preflop
node tune.js out/tune --seconds 14400          # --resume continues from out/tune/tune_state.json
node embed.js --params out/tune/params.json
node eval.js out/eval.json --params out/tune/params.json
node --test test/*.test.js
```

## Two-player postflop

`post.js` learns two-player play from the flop on by self-play (external-sampling MCCFR, `cfr/postcfr.cpp`), starting
from the ranges of the embedded preflop tables. A CFR run is not steered by results against particular bots, which is
what pushed bluffs out of `STRONG_PARAMS`.

```sh
clang++ -std=c++17 -O3 -mcpu=native -pthread cfr/postcfr.cpp -o cfr/bin/postcfr
node post.js run out/post --until 04:30        # or --seconds 600; --resume continues from out/post/post.bin
```

The run leaves the working tree alone. It writes `out/post/index.trained.html` (the app with the new table in
`POST_DATA`) and `out/post/REPORT.md`: how much a best response still wins, results against the current CPU, the
Standard CPU and two crude opponents (one that always bets, one that never folds), and self-play frequencies.
To adopt a result, run `node post.js embed out/post/table.txt ../../index.html ../../index.html`.

`--players 6` (for `run` and `embed`) trains the pots of a six-player table where all but two players folded before
the flop, and uses `POST_DATA_MULTI`; the app plays it at tables of three to six players (`POST_MULTI_MAX`; at eight
it did not beat the rules, so those tables have their own data, below). Dead blinds count towards the pot. Donk bets are capped at
`STRONG_PARAMS.leadP`, so the strategy still learns to answer them. Pots with three or more players on the flop stay with the rules.

`--players 7,8` does the same for full tables (`POST_DATA_FULL`). There the spots also tell apart how strong the last
preflop raiser's range is (`postKind()`): late or blind raise, middle, early, or re-raised.

Players remember only a summary of earlier streets, so the result is an approximation, not an equilibrium. The
best-response figure is a lower bound measured inside the same abstraction.

## Heads-up below 70bb

The preflop tables above were solved at 100bb and are played at 70-150bb. `shallow.js` trains what the app plays
heads-up below that: `PF_SHALLOW`, one preflop table per depth (3 to 55bb, the nearest one is played), and
`POST_DATA_SHALLOW`, one postflop table learned from the ranges of those preflop tables. While both are empty, the app
uses the rules before the flop and the 100bb table after it.

```sh
node shallow.js preflop out/shallow                    # about 15 minutes: writes out/shallow/index.preflop.html
node shallow.js postflop out/shallow --until 06:00     # writes out/shallow/index.trained.html
node depth.js eval out/shallow/eval.json --file out/shallow/index.trained.html --who new --rivals old,std,shove-all
node depth.js profile --file out/shallow/index.trained.html
```

In these trees the button can also shove first in, and a player can shove over any raise. What a flop is worth is not taken
from `calibrate.js` but measured with the postflop solver (`postcfr realize`), per preflop line and hand class, and
the two are solved in turns. `depth.js` plays "new" against "old", the same build without the shallow tables, with
equal stacks at each depth. Neither script changes `index.html`.

## Keeping the solver and the app in sync

The abstract preflop tree is defined twice: `options()`/`apply()` in `cfr/pfcfr.cpp` and `pfOptions()`/`act()`
in `index.html`. `test/cfr.test.js` walks both trees for every table size and fails if keys, actions or raise
sizes differ. Change both together. The same test checks that both hand evaluators agree.

`cfr/postcfr.cpp` and the `post*` functions in `index.html` share the postflop abstraction in the same way;
`test/post.test.js` replays the solver's random hands through the app.

`test/engine.test.js` replays hands from the pre-training build (commit `3c77a0d`) with the same random
numbers, so the "pre-training Strong CPU" used as an opponent is exactly that build's behavior.

## Limits

- More than 2 players: CFR has no convergence guarantee. The strategies are a practical approximation,
  as in Pluribus.
- Postflop play is valued with a realization factor, not solved. The preflop strategies are only as good
  as that approximation.
- The win rates in the report are against bots. They do not prove strength against people.
