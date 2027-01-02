// Preflop CFR solver for the poker coach's "Strong" CPU.
//
// Solves an abstract preflop game (2-8 players, 100bb, one raise size per level) with external-sampling MCCFR.
// The tree mirrors pfOptions()/act() in index.html exactly (tools/train/test checks this). When betting closes
// with several players and no all-in, the hand is valued as pot x equity share, where each player's equity is
// scaled by an equity-realization factor R (by players at the flop, position and preflop aggression) measured
// from self-play by tools/train/calibrate.js.
//
// Subcommands:
//   eqgen  <cacheDir> [samples2] [samples3]          build 2- and 3-way class equity tables
//   solve  <cacheDir> <n> <seconds> <out.json> [--threads T] [--realization R.json] [--check-after-flop]
//          [--tau x] [--tau-dev x] [--seed s] [--log-every sec]
//          [--line-realization file]                from `postcfr realize`, used with --stack-bb
//          [--stack-bb D] [--open-bb X] [--all]     heads-up only: a D bb stack, with shoves at every level; --all writes every spot
//   tree   <n> [stackBB]                                       dump the abstract tree (key, actions, sizes)
//   evaldump <count> <seed>                          random hands and their evaluator values (for tests)
//
// Build: clang++ -std=c++17 -O3 -mcpu=native -pthread pfcfr.cpp -o pfcfr

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fstream>
#include <functional>
#include <map>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>
#include "common.h"

using namespace std;

// ---------------------------------------------------------------- constants shared with index.html
static const int SB = 1, BB = 2;                    // chips, 1 chip = 0.5bb
static int STACK = 200;                             // --stack-bb; 100bb unless a shallow table is solved
// Heads-up below 100bb: the button may also shove first in or over a limp, and every re-raise has a shove next to
// the normal size. OPEN_BB is the button's raise size. Mirrored by pfShallowOptions() in index.html.
static bool SHALLOW = false;
static double OPEN_BB = 2.5;
static const int LIMP_ALL_MAX = 6;                  // PF_LIMP_ALL_MAX
static const double COMMIT = 0.45;                  // PF_COMMIT
static const int MAXP = 8;

static vector<pair<int, int>> combosOf[NC];
static int comboCount[NC];
static void initClasses() {
  for (int a = 0; a < 52; a++) for (int b = a + 1; b < 52; b++) combosOf[classOf(a, b)].push_back({a, b});
  for (int c = 0; c < NC; c++) comboCount[c] = (int)combosOf[c].size();
}

// ---------------------------------------------------------------- equity tables
static vector<float> EQ2;     // [a*169+b] = equity of class a vs class b
static vector<double> W2;     // [a*169+b] = number of non-conflicting combo pairs
static vector<float> EQ3;     // [idx3(sorted)*3 + k] = equity of the k-th smallest class in a 3-way pot
static inline long long C3(long long x) { return x < 3 ? 0 : x * (x - 1) * (x - 2) / 6; }
static inline long long C2(long long x) { return x < 2 ? 0 : x * (x - 1) / 2; }
static inline long long idx3(int a, int b, int c) { return C3(c + 2) + C2(b + 1) + a; } // a<=b<=c
static const long long N3 = 818805; // C(171,3)

static void computeW2() {
  W2.assign(NC * NC, 0);
  for (int a = 0; a < 52; a++) for (int b = a + 1; b < 52; b++)
    for (int c = 0; c < 52; c++) for (int d = c + 1; d < 52; d++) {
      if (a == c || a == d || b == c || b == d) continue;
      W2[classOf(a, b) * NC + classOf(c, d)] += 1;
    }
}

static bool sampleHands(Rng& r, const int* cls, int k, int* cards) {
  uint64_t used = 0;
  for (int i = 0; i < k; i++) {
    bool ok = false;
    for (int t = 0; t < 50 && !ok; t++) {
      auto& v = combosOf[cls[i]];
      auto pr = v[r.below((int)v.size())];
      if ((used >> pr.first & 1) || (used >> pr.second & 1)) continue;
      used |= 1ULL << pr.first; used |= 1ULL << pr.second;
      cards[2 * i] = pr.first; cards[2 * i + 1] = pr.second; ok = true;
    }
    if (!ok) return false;
  }
  return true;
}
// Monte Carlo equity of k classes; adds win shares to eq[] and returns the number of valid samples.
static int mcEquity(Rng& r, const int* cls, int k, int samples, double* eq) {
  int cards[16], board[5], hand[7], done = 0;
  for (int s = 0; s < samples; s++) {
    if (!sampleHands(r, cls, k, cards)) continue;
    uint64_t used = 0;
    for (int i = 0; i < 2 * k; i++) used |= 1ULL << cards[i];
    for (int b = 0; b < 5;) { int c = r.below(52); if (used >> c & 1) continue; used |= 1ULL << c; board[b++] = c; }
    int vals[MAXP], best = -1, nb = 0;
    for (int i = 0; i < k; i++) {
      hand[0] = cards[2 * i]; hand[1] = cards[2 * i + 1];
      for (int b = 0; b < 5; b++) hand[2 + b] = board[b];
      vals[i] = ev7(hand, 7);
      if (vals[i] > best) { best = vals[i]; nb = 1; } else if (vals[i] == best) nb++;
    }
    for (int i = 0; i < k; i++) if (vals[i] == best) eq[i] += 1.0 / nb;
    done++;
  }
  return done;
}

static string cachePath(const string& dir, const string& f) { return dir + "/" + f; }
static bool readBin(const string& p, void* data, size_t bytes) {
  FILE* f = fopen(p.c_str(), "rb"); if (!f) return false;
  size_t n = fread(data, 1, bytes, f); fclose(f); return n == bytes;
}
static void writeBin(const string& p, const void* data, size_t bytes) {
  FILE* f = fopen(p.c_str(), "wb"); if (!f) { fprintf(stderr, "cannot write %s\n", p.c_str()); exit(1); }
  fwrite(data, 1, bytes, f); fclose(f);
}

static void parallelFor(long long n, int threads, const function<void(long long, Rng&)>& f) {
  atomic<long long> next(0);
  vector<thread> ts;
  for (int t = 0; t < threads; t++) ts.emplace_back([&, t] {
    Rng r(1234567 + t * 7919);
    for (;;) { long long i = next.fetch_add(1); if (i >= n) break; f(i, r); }
  });
  for (auto& t : ts) t.join();
}

static int cmdEqgen(const string& dir, int s2, int s3, int threads) {
  auto t0 = chrono::steady_clock::now();
  EQ2.assign(NC * NC, 0.5f);
  parallelFor((long long)NC * NC, threads, [&](long long i, Rng& r) {
    int a = (int)(i / NC), b = (int)(i % NC);
    if (a > b) return;
    if (a == b) { EQ2[a * NC + a] = 0.5f; return; } // same class: symmetric
    int cls[2] = {a, b}; double eq[2] = {0, 0};
    int n = mcEquity(r, cls, 2, s2, eq);
    if (n == 0) return; // impossible matchup (e.g. AA vs AA is possible; only true conflicts end here)
    EQ2[a * NC + b] = (float)(eq[0] / n);
    EQ2[b * NC + a] = (float)(eq[1] / n);
  });
  writeBin(cachePath(dir, "eq2.bin"), EQ2.data(), EQ2.size() * sizeof(float));
  fprintf(stderr, "eq2 done in %.1fs\n", chrono::duration<double>(chrono::steady_clock::now() - t0).count());
  EQ3.assign(N3 * 3, 1.0f / 3);
  parallelFor((long long)NC * NC, threads, [&](long long i, Rng& r) {
    int b = (int)(i / NC), c = (int)(i % NC);
    if (b > c) return;
    for (int a = 0; a <= b; a++) {
      int cls[3] = {a, b, c}; double eq[3] = {0, 0, 0};
      int n = mcEquity(r, cls, 3, s3, eq);
      long long id = idx3(a, b, c);
      if (n == 0) continue;
      for (int k = 0; k < 3; k++) EQ3[id * 3 + k] = (float)(eq[k] / n);
    }
  });
  writeBin(cachePath(dir, "eq3.bin"), EQ3.data(), EQ3.size() * sizeof(float));
  fprintf(stderr, "eq3 done in %.1fs\n", chrono::duration<double>(chrono::steady_clock::now() - t0).count());
  return 0;
}

static void loadTables(const string& dir) {
  EQ2.assign(NC * NC, 0); EQ3.assign(N3 * 3, 0);
  if (!readBin(cachePath(dir, "eq2.bin"), EQ2.data(), EQ2.size() * sizeof(float)) ||
      !readBin(cachePath(dir, "eq3.bin"), EQ3.data(), EQ3.size() * sizeof(float))) {
    fprintf(stderr, "missing equity tables in %s (run eqgen first)\n", dir.c_str()); exit(1);
  }
  computeW2();
}

static int MC4 = 16; // boards sampled per 4+-way terminal visit (unbiased, so MCCFR averages the noise out)

// Equity shares of the classes cls[0..k-1] (no card removal between them). For 4+ players the tables would be
// too large, so `cards` (the dealt hole cards, 2 per live slot) and `rest` (the undealt cards) are used for a
// small Monte Carlo instead.
static void equityOf(const int* cls, int k, double* e, const int* cards = nullptr, const int* rest = nullptr, int nRest = 0, Rng* rng = nullptr) {
  if (k == 2) { e[0] = EQ2[cls[0] * NC + cls[1]]; e[1] = EQ2[cls[1] * NC + cls[0]]; return; }
  if (k == 3) {
    int o[3] = {0, 1, 2};
    sort(o, o + 3, [&](int x, int y) { return cls[x] < cls[y]; });
    long long id = idx3(cls[o[0]], cls[o[1]], cls[o[2]]);
    for (int j = 0; j < 3; j++) e[o[j]] = EQ3[id * 3 + j];
    return;
  }
  for (int i = 0; i < k; i++) e[i] = 0;
  int pick[52], hand[7];
  for (int s = 0; s < MC4; s++) {
    for (int b = 0; b < 5; b++) { int j = b + rng->below(nRest - b); pick[b] = j; }
    int board[5], tmp[52];
    for (int b = 0; b < nRest; b++) tmp[b] = rest[b];
    for (int b = 0; b < 5; b++) { swap(tmp[b], tmp[pick[b]]); board[b] = tmp[b]; }
    int vals[MAXP], best = -1, nb = 0;
    for (int i = 0; i < k; i++) {
      hand[0] = cards[2 * i]; hand[1] = cards[2 * i + 1];
      for (int b = 0; b < 5; b++) hand[2 + b] = board[b];
      vals[i] = ev7(hand, 7);
      if (vals[i] > best) { best = vals[i]; nb = 1; } else if (vals[i] == best) nb++;
    }
    for (int i = 0; i < k; i++) if (vals[i] == best) e[i] += 1.0 / nb;
  }
  for (int i = 0; i < k; i++) e[i] /= MC4;
}

// ---------------------------------------------------------------- realization factors
// R[k][pos][agg]: k = players at the flop (0: two, 1: three, 2: four+), pos 0 OOP / 1 middle / 2 IP,
// agg 1 if this player made the last preflop raise.
static double RZ[3][3][2];
// Shallow tables: per flop line and hand class, measured by `postcfr realize`. A line is its chips per player and
// its last raiser (0 OOP, 1 IP, -1 limped); rows are "stackBB contribBB agg position" and then 169 factors.
struct LineR { int contrib, agg; vector<double> r[2]; };
static vector<LineR> LINE_R;
static void loadLineRealization(const string& path) {
  ifstream f(path); if (!f) { fprintf(stderr, "cannot read %s\n", path.c_str()); exit(1); }
  double d, contrib; int agg, pos;
  while (f >> d >> contrib >> agg >> pos) {
    vector<double> v(NC); for (double& x : v) f >> x;
    if (!f || pos < 0 || pos > 1) { fprintf(stderr, "bad realization file %s\n", path.c_str()); exit(1); }
    if (fabs(d * BB - STACK) > 1e-6) continue;
    int c = (int)lround(contrib * BB); LineR* L = nullptr;
    for (auto& x : LINE_R) if (x.contrib == c && x.agg == agg) L = &x;
    if (!L) { LINE_R.push_back({c, agg, {}}); L = &LINE_R.back(); }
    L->r[pos] = v;
  }
}
static void defaultRealization(bool checkAfterFlop) {
  for (int k = 0; k < 3; k++) for (int p = 0; p < 3; p++) for (int a = 0; a < 2; a++)
    RZ[k][p][a] = checkAfterFlop ? 1.0 : (p == 2 ? 1.08 : p == 0 ? 0.9 : 1.0) * (a ? 1.04 : 1.0);
}
static void loadRealization(const string& path) {
  ifstream f(path); if (!f) { fprintf(stderr, "cannot read %s\n", path.c_str()); exit(1); }
  stringstream ss; ss << f.rdbuf(); string s = ss.str();
  // Expects {"R":[18 numbers]} ordered k, pos, agg.
  size_t p = s.find('['); vector<double> v;
  while (p != string::npos && v.size() < 18) { p++; char* end; double x = strtod(s.c_str() + p, &end); if (end == s.c_str() + p) break; v.push_back(x); p = s.find_first_of(",]", end - s.c_str()); if (s[p] == ']') break; }
  if (v.size() != 18) { fprintf(stderr, "bad realization file %s\n", path.c_str()); exit(1); }
  int i = 0;
  for (int k = 0; k < 3; k++) for (int q = 0; q < 3; q++) for (int a = 0; a < 2; a++) RZ[k][q][a] = v[i++];
}

// ---------------------------------------------------------------- abstract game tree
struct GState {
  int n, btn, cur, minR, lvl, agg;
  int bet[MAXP], stack[MAXP];
  bool folded[MAXP], acted[MAXP], vol[MAXP];
};
struct Act { char t; int to; };
struct Node {
  int player = -1;          // -1 for terminals
  int nA = 0;
  char t[4];
  int to[4];
  int child[4];
  long long off = 0;        // offset of this node's [class][action] block
  // terminal data
  int kind = -1;            // 0 fold, 1 all-in showdown, 2 see flop
  int winner = -1, pot = 0, nLive = 0, agg = -1;
  int contrib[MAXP];
  int lineR = -1;           // index into LINE_R
  int live[MAXP];           // live players in postflop action order
  int posCls[MAXP];         // per live slot: 0 OOP, 1 middle, 2 IP
  string key;
};

struct Tree {
  int n;
  vector<Node> nodes;
  long long size = 0;       // floats per array
};

static int sbSeat(const GState& s) { return s.n == 2 ? s.btn : (s.btn + 1) % s.n; }
static int bbSeat(const GState& s) { return s.n == 2 ? (s.btn + 1) % 2 : (s.btn + 2) % s.n; }
static int actOrder(const GState& s, int i) { return (i - s.btn - 1 + s.n) % s.n; }
static bool inPos(const GState& s, int i) {
  for (int j = 0; j < s.n; j++) if (j != i && !s.folded[j] && actOrder(s, j) >= actOrder(s, i)) return false;
  return true;
}
static bool canAct(const GState& s, int i) { return !s.folded[i] && s.stack[i] > 0; }
static int nextActor(const GState& s, int from) {
  int live = 0, one = -1;
  for (int j = 0; j < s.n; j++) if (canAct(s, j)) { live++; one = j; }
  if (!live || (live == 1 && s.bet[one] >= s.cur)) return -1;
  for (int k = 1; k <= s.n; k++) { int j = (from + k) % s.n; if (canAct(s, j) && (!s.acted[j] || s.bet[j] < s.cur)) return j; }
  return -1;
}
static int jsRound(double x) { return (int)floor(x + 0.5); }

static vector<Act> options(const GState& s, int i) {
  vector<Act> o;
  int L = s.lvl, toCall = s.cur - s.bet[i], maxTo = s.bet[i] + s.stack[i];
  auto size = [&](double to) -> int { int t = max(jsRound(to), s.cur + s.minR); return t > maxTo * COMMIT ? -1 : t; };
  auto add = [&](char t, int to) {
    if (t == 'r' && to < 0) { t = 'a'; to = maxTo; }
    for (auto& x : o) if (x.t == t) return;
    o.push_back({t, to});
  };
  if (L == 0) {
    int limpers = 0;
    for (int j = 0; j < s.n; j++) if (j != bbSeat(s) && !s.folded[j] && s.bet[j] == BB) limpers++;
    if (toCall == 0) { add('k', 0); add('r', size(s.cur * (inPos(s, i) ? 3 : 4) + limpers * BB)); }
    else {
      add('f', 0);
      if (s.n <= LIMP_ALL_MAX || i == sbSeat(s)) add('c', 0);
      add('r', size((s.n > 2 && i == sbSeat(s) ? 3 : OPEN_BB) * BB + limpers * BB));
    }
    if (SHALLOW) add('a', maxTo);
  } else if (L < 4) {
    add('f', 0);
    if (L == 1 || s.vol[i]) add('c', 0);
    if (L == 1) {
      int callers = 0;
      for (int j = 0; j < s.n; j++) if (j != i && j != s.agg && !s.folded[j] && s.bet[j] == s.cur) callers++;
      add('r', size(s.cur * ((inPos(s, i) ? 3 : 4) + callers)));
    } else if (L == 2) add('r', size(s.cur * 2.3));
    if (L >= 2 || SHALLOW) add('a', maxTo);
  } else { add('f', 0); add('c', 0); }
  return o;
}
static void put(GState& s, int i, int a) { a = min(a, s.stack[i]); s.stack[i] -= a; s.bet[i] += a; }

// Applies abstract action a for player i like act() in index.html. Returns the next actor or -1 (round over),
// or -2 when only one player is left.
static int apply(GState& s, int i, const Act& a) {
  int toCall = s.cur - s.bet[i];
  if (a.t == 'f') {
    s.folded[i] = true;
    int left = 0; for (int j = 0; j < s.n; j++) if (!s.folded[j]) left++;
    if (left == 1) return -2;
  } else if (a.t == 'k') {
  } else if (a.t == 'c') {
    put(s, i, min(toCall, s.stack[i]));
    s.vol[i] = true;
  } else {
    int was = s.cur, to = min(max(a.to, 0), s.bet[i] + s.stack[i]);
    if (to <= was) { put(s, i, to - s.bet[i]); }
    else {
      put(s, i, to - s.bet[i]);
      int rs = to - was;
      if (rs >= s.minR) { s.minR = rs; for (int j = 0; j < s.n; j++) if (j != i) s.acted[j] = false; }
      s.cur = to; s.agg = i;
    }
    s.vol[i] = true;
    if (a.t == 'r') s.lvl++; else s.lvl = 4;
  }
  s.acted[i] = true;
  return nextActor(s, i);
}

static int build(Tree& T, GState s, int actor, const string& key, int code) {
  int id = (int)T.nodes.size();
  T.nodes.emplace_back();
  T.nodes[id].key = key;
  if (code == -2 || code == -1) {
    Node& nd = T.nodes[id];
    if (code == -2) {
      nd.kind = 0;
      for (int j = 0; j < s.n; j++) if (!s.folded[j]) nd.winner = j;
    } else {
      // endRound(): return the uncalled part of the top bet.
      int top = 0; for (int j = 1; j < s.n; j++) if (s.bet[j] > s.bet[top]) top = j;
      int second = 0; for (int j = 0; j < s.n; j++) if (j != top) second = max(second, s.bet[j]);
      if (s.bet[top] > second) { s.stack[top] += s.bet[top] - second; s.bet[top] = second; }
      int liveCanAct = 0; for (int j = 0; j < s.n; j++) if (canAct(s, j)) liveCanAct++;
      nd.kind = liveCanAct <= 1 ? 1 : 2;
    }
    nd.pot = 0;
    for (int j = 0; j < s.n; j++) { nd.contrib[j] = s.bet[j]; nd.pot += s.bet[j]; }
    vector<int> live; for (int j = 0; j < s.n; j++) if (!s.folded[j]) live.push_back(j);
    sort(live.begin(), live.end(), [&](int a, int b) { return actOrder(s, a) < actOrder(s, b); });
    nd.nLive = (int)live.size();
    for (int k = 0; k < nd.nLive; k++) { nd.live[k] = live[k]; nd.posCls[k] = k == 0 ? 0 : k == nd.nLive - 1 ? 2 : 1; }
    nd.agg = s.agg;
    if (SHALLOW && nd.kind == 2) for (size_t k = 0; k < LINE_R.size(); k++) {
      const LineR& L = LINE_R[k]; int g = s.agg < 0 ? -1 : s.agg == nd.live[1];
      if (L.contrib == s.bet[nd.live[0]] && L.agg == g && !L.r[0].empty() && !L.r[1].empty()) nd.lineR = (int)k;
    }
    return id;
  }
  auto o = options(s, actor);
  T.nodes[id].player = actor;
  T.nodes[id].nA = (int)o.size();
  for (int a = 0; a < (int)o.size(); a++) { T.nodes[id].t[a] = o[a].t; T.nodes[id].to[a] = o[a].to; }
  for (int a = 0; a < (int)o.size(); a++) {
    GState c = s;
    int nx = apply(c, actor, o[a]);
    int ch = build(T, c, nx, key + o[a].t, nx);
    T.nodes[id].child[a] = ch;
  }
  return id;
}

static Tree makeTree(int n) {
  Tree T; T.n = n;
  GState s{}; s.n = n; s.btn = 0; s.cur = BB; s.minR = BB; s.lvl = 0; s.agg = -1;
  for (int j = 0; j < n; j++) { s.stack[j] = STACK; s.bet[j] = 0; s.folded[j] = s.acted[j] = s.vol[j] = false; }
  put(s, sbSeat(s), SB); put(s, bbSeat(s), BB);
  int first = nextActor(s, bbSeat(s));
  build(T, s, first, "", first);
  long long off = 0;
  for (auto& nd : T.nodes) if (nd.player >= 0) { nd.off = off; off += (long long)NC * nd.nA; }
  T.size = off;
  return T;
}

// Payoff (chips) for every seat at terminal `nd` given each seat's class.
// `deal` (2 cards per seat, then the undealt rest of the deck) and `rng` are needed only for 4+-way pots.
static void payoff(const Node& nd, const int* cls, double* u, int n, const int* deal = nullptr, Rng* rng = nullptr) {
  for (int j = 0; j < n; j++) u[j] = -nd.contrib[j];
  if (nd.kind == 0) { u[nd.winner] += nd.pot; return; }
  int lc[MAXP], lcards[2 * MAXP]; double e[MAXP];
  for (int k = 0; k < nd.nLive; k++) { lc[k] = cls[nd.live[k]]; if (deal) { lcards[2 * k] = deal[2 * nd.live[k]]; lcards[2 * k + 1] = deal[2 * nd.live[k] + 1]; } }
  equityOf(lc, nd.nLive, e, lcards, deal ? deal + 2 * n : nullptr, 52 - 2 * n, rng);
  if (nd.kind == 2) {
    int kk = min(nd.nLive, 4) - 2; double t = 0;
    for (int k = 0; k < nd.nLive; k++) {
      e[k] *= nd.lineR >= 0 ? LINE_R[nd.lineR].r[k][lc[k]] : RZ[kk][nd.posCls[k]][nd.live[k] == nd.agg ? 1 : 0]; t += e[k];
    }
    for (int k = 0; k < nd.nLive; k++) e[k] = t > 0 ? e[k] / t : 1.0 / nd.nLive;
  }
  for (int k = 0; k < nd.nLive; k++) u[nd.live[k]] += e[k] * nd.pot;
}

// ---------------------------------------------------------------- MCCFR
struct Solver {
  Tree T;
  vector<float> regret, avg;
  atomic<long long> iters{0};
  atomic<bool> stop{false};
  double weightScale = 1e-6; // linear averaging: weight grows with the iteration count

  explicit Solver(int n) : T(makeTree(n)) { regret.assign(T.size, 0.f); avg.assign(T.size, 0.f); }

  inline void strategy(const Node& nd, int c, double* s) const {
    const float* r = &regret[nd.off + (long long)c * nd.nA];
    double t = 0;
    for (int a = 0; a < nd.nA; a++) { s[a] = r[a] > 0 ? r[a] : 0; t += s[a]; }
    for (int a = 0; a < nd.nA; a++) s[a] = t > 0 ? s[a] / t : 1.0 / nd.nA;
  }

  double traverse(int id, int p, const int* cls, const int* deal, Rng& rng, float w) {
    const Node& nd = T.nodes[id];
    if (nd.player < 0) { double u[MAXP]; payoff(nd, cls, u, T.n, deal, &rng); return u[p]; }
    int c = cls[nd.player];
    double s[4];
    strategy(nd, c, s);
    if (nd.player == p) {
      double v[4], ev = 0;
      for (int a = 0; a < nd.nA; a++) { v[a] = traverse(nd.child[a], p, cls, deal, rng, w); ev += s[a] * v[a]; }
      float* r = &regret[nd.off + (long long)c * nd.nA];
      for (int a = 0; a < nd.nA; a++) r[a] += (float)(w * (v[a] - ev));
      return ev;
    }
    float* g = &avg[nd.off + (long long)c * nd.nA];
    for (int a = 0; a < nd.nA; a++) g[a] += (float)(w * s[a]);
    double x = rng.unif(); int a = 0;
    for (; a < nd.nA - 1; a++) { x -= s[a]; if (x < 0) break; }
    return traverse(nd.child[a], p, cls, deal, rng, w);
  }

  void worker(uint64_t seed) {
    Rng rng(seed);
    int deck[52], cls[MAXP];
    for (int i = 0; i < 52; i++) deck[i] = i;
    while (!stop.load(memory_order_relaxed)) {
      for (int k = 0; k < 2 * T.n; k++) { int j = k + rng.below(52 - k); swap(deck[k], deck[j]); }
      for (int i = 0; i < T.n; i++) cls[i] = classOf(deck[2 * i], deck[2 * i + 1]);
      long long it = iters.fetch_add(1, memory_order_relaxed);
      float w = (float)(1.0 + it * weightScale);
      for (int p = 0; p < T.n; p++) traverse(0, p, cls, deck, rng, w);
    }
  }

  // Average strategy of node nd for class c (falls back to the current strategy where it was never sampled).
  void avgStrategy(const Node& nd, int c, double* s) const {
    const float* g = &avg[nd.off + (long long)c * nd.nA];
    double t = 0;
    for (int a = 0; a < nd.nA; a++) t += g[a];
    if (t <= 0) { strategy(nd, c, s); return; }
    for (int a = 0; a < nd.nA; a++) s[a] = g[a] / t;
  }

  // Heads-up only: exact best response on the class-level game. Returns exploitability in mbb/hand.
  vector<double> br(int id, int p, const vector<double>& oppReach) {
    const Node& nd = T.nodes[id];
    vector<double> v(NC, 0.0);
    if (nd.player < 0) {
      int cls[2]; double u[MAXP];
      for (int c = 0; c < NC; c++) {
        double acc = 0;
        for (int d = 0; d < NC; d++) {
          double w = oppReach[d] * W2[c * NC + d];
          if (w == 0) continue;
          cls[p] = c; cls[1 - p] = d;
          payoff(nd, cls, u, 2);
          acc += w * u[p];
        }
        v[c] = acc;
      }
      return v;
    }
    if (nd.player == p) {
      for (int c = 0; c < NC; c++) v[c] = -1e300;
      for (int a = 0; a < nd.nA; a++) {
        auto ch = br(nd.child[a], p, oppReach);
        for (int c = 0; c < NC; c++) v[c] = max(v[c], ch[c]);
      }
      return v;
    }
    for (int a = 0; a < nd.nA; a++) {
      vector<double> r(NC);
      double s[4];
      for (int d = 0; d < NC; d++) { avgStrategy(nd, d, s); r[d] = oppReach[d] * s[a]; }
      auto ch = br(nd.child[a], p, r);
      for (int c = 0; c < NC; c++) v[c] += ch[c];
    }
    return v;
  }
  // Heads-up: the button's expected result (bb/100) when both play the average strategy.
  double buttonValue() {
    double tot = 0, pairs = 0;
    function<double(int, vector<double>, vector<double>)> ev = [&](int id, vector<double> a, vector<double> b) -> double {
      const Node& nd = T.nodes[id];
      if (nd.player < 0) {
        double acc = 0, u[MAXP]; int cls[2];
        for (int c = 0; c < NC; c++) for (int d = 0; d < NC; d++) {
          double w = a[c] * b[d] * W2[c * NC + d]; if (w == 0) continue;
          cls[0] = c; cls[1] = d; payoff(nd, cls, u, 2); acc += w * u[0];
        }
        return acc;
      }
      double v = 0, s[4];
      for (int k = 0; k < nd.nA; k++) {
        auto x = nd.player == 0 ? a : b;
        for (int c = 0; c < NC; c++) { avgStrategy(nd, c, s); x[c] *= s[k]; }
        v += nd.player == 0 ? ev(nd.child[k], x, b) : ev(nd.child[k], a, x);
      }
      return v;
    };
    for (double w : W2) pairs += w;
    tot = ev(0, vector<double>(NC, 1.0), vector<double>(NC, 1.0));
    return tot / pairs / BB * 100;
  }
  double exploitability() {
    double total = 0, pairs = 0;
    for (int c = 0; c < NC; c++) for (int d = 0; d < NC; d++) pairs += W2[c * NC + d];
    for (int p = 0; p < 2; p++) {
      vector<double> reach(NC, 1.0);
      auto v = br(0, p, reach);
      double s = 0; for (int c = 0; c < NC; c++) s += v[c];
      total += s / pairs;
    }
    return total / 2 / 2 * 1000; // chips -> bb -> mbb
  }

  // Probability, under the average strategies, that the first player to act at each unopened seat
  // (everyone before folded) opens / limps; used as a sanity summary.
  string summary() {
    ostringstream o;
    int id = 0;
    vector<double> rng(NC); for (int c = 0; c < NC; c++) rng[c] = comboCount[c];
    double tot = 1326;
    for (int step = 0; step < T.n - 1; step++) {
      const Node& nd = T.nodes[id];
      if (nd.player < 0) break;
      double pa[4] = {0, 0, 0, 0}, s[4];
      for (int c = 0; c < NC; c++) { avgStrategy(nd, c, s); for (int a = 0; a < nd.nA; a++) pa[a] += rng[c] * s[a] / tot; }
      o << "seat" << nd.player << "(" << nd.key << "):";
      for (int a = 0; a < nd.nA; a++) o << " " << nd.t[a] << "=" << (int)lround(pa[a] * 100) << "%";
      o << " | ";
      int f = -1; for (int a = 0; a < nd.nA; a++) if (nd.t[a] == 'f') f = a;
      if (f < 0) break;
      id = nd.child[f];
    }
    return o.str();
  }

  // Writes the strategies of nodes worth embedding: reached with probability >= tau on the equilibrium path,
  // or >= tauDev after one player (the human) deviates once.
  // A negative tau keeps every node.
  void write(const string& path, double tau, double tauDev, const string& meta) {
    vector<char> keep(T.nodes.size(), 0);
    if (tau < 0) for (size_t id = 0; id < T.nodes.size(); id++) keep[id] = T.nodes[id].player >= 0;
    vector<vector<double>> ranges(T.n, vector<double>(NC));
    for (int p = 0; p < T.n; p++) for (int c = 0; c < NC; c++) ranges[p][c] = comboCount[c];
    function<void(int, double, bool)> dfs = [&](int id, double reach, bool dev) {
      const Node& nd = T.nodes[id];
      if (nd.player < 0) return;
      if (reach >= (dev ? tauDev : tau)) keep[id] = 1;
      if (reach < min(tau, tauDev)) return;
      int p = nd.player; auto saved = ranges[p];
      double tot = 0; for (int c = 0; c < NC; c++) tot += saved[c];
      for (int a = 0; a < nd.nA; a++) {
        double pa = 0, s[4];
        vector<double> nr(NC);
        for (int c = 0; c < NC; c++) { avgStrategy(nd, c, s); nr[c] = saved[c] * s[a]; pa += nr[c]; }
        pa = tot > 0 ? pa / tot : 0;
        double sum = 0; for (double x : nr) sum += x;
        ranges[p] = sum > 1e-9 ? nr : saved;
        if (pa > 0) dfs(nd.child[a], reach * pa, dev);
        if (!dev) dfs(nd.child[a], reach, true);
        ranges[p] = saved;
      }
    };
    dfs(0, 1.0, false);
    FILE* f = fopen(path.c_str(), "w");
    if (!f) { fprintf(stderr, "cannot write %s\n", path.c_str()); exit(1); }
    fprintf(f, "{\"n\":%d,\"meta\":%s,\"nodes\":[", T.n, meta.c_str());
    bool first = true; int kept = 0;
    for (size_t id = 0; id < T.nodes.size(); id++) {
      if (!keep[id]) continue;
      const Node& nd = T.nodes[id];
      fprintf(f, "%s\n{\"key\":\"%s\",\"acts\":\"%.*s\",\"to\":[", first ? "" : ",", nd.key.c_str(), nd.nA, nd.t);
      for (int a = 0; a < nd.nA; a++) fprintf(f, "%s%d", a ? "," : "", nd.to[a]);
      fprintf(f, "],\"p\":[");
      double s[4];
      for (int c = 0; c < NC; c++) { avgStrategy(nd, c, s); for (int a = 0; a < nd.nA; a++) fprintf(f, "%s%.4f", (c || a) ? "," : "", s[a]); }
      fprintf(f, "]}");
      first = false; kept++;
    }
    fprintf(f, "\n]}\n");
    fclose(f);
    fprintf(stderr, "wrote %d of %zu decision nodes to %s\n", kept, T.nodes.size(), path.c_str());
  }
};

// ---------------------------------------------------------------- commands
static int cmdTree(int n) {
  Tree T = makeTree(n);
  for (auto& nd : T.nodes) {
    if (nd.player < 0) continue;
    printf("%s %d", nd.key.c_str(), nd.player);
    for (int a = 0; a < nd.nA; a++) printf(" %c%d", nd.t[a], nd.to[a]);
    printf("\n");
  }
  return 0;
}

static int cmdEvaldump(int count, uint64_t seed) {
  Rng r(seed);
  for (int i = 0; i < count; i++) {
    int d[52]; for (int k = 0; k < 52; k++) d[k] = k;
    int n = 5 + i % 3;
    for (int k = 0; k < n; k++) { int j = k + r.below(52 - k); swap(d[k], d[j]); }
    for (int k = 0; k < n; k++) printf("%d ", d[k]);
    printf("%d\n", ev7(d, n));
  }
  return 0;
}

static int cmdSolve(int argc, char** argv) {
  string dir = argv[2]; int n = atoi(argv[3]); double seconds = atof(argv[4]); string out = argv[5];
  int threads = max(1, (int)thread::hardware_concurrency() - 1);
  string rz, lineR; bool caf = false; double tau = 0.002, tauDev = 0.005, logEvery = 60; uint64_t seed = 1;
  for (int i = 6; i < argc; i++) {
    string a = argv[i];
    if (a == "--threads") threads = atoi(argv[++i]);
    else if (a == "--realization") rz = argv[++i];
    else if (a == "--check-after-flop") caf = true;
    else if (a == "--tau") tau = atof(argv[++i]);
    else if (a == "--tau-dev") tauDev = atof(argv[++i]);
    else if (a == "--seed") seed = strtoull(argv[++i], nullptr, 10);
    else if (a == "--log-every") logEvery = atof(argv[++i]);
    else if (a == "--mc4") MC4 = atoi(argv[++i]);
    else if (a == "--stack-bb") { STACK = jsRound(atof(argv[++i]) * BB); SHALLOW = true; }
    else if (a == "--line-realization") lineR = argv[++i];
    else if (a == "--all") tau = tauDev = -1;
    else if (a == "--open-bb") OPEN_BB = atof(argv[++i]);
    else { fprintf(stderr, "unknown option %s\n", a.c_str()); return 2; }
  }
  if (SHALLOW && n != 2) { fprintf(stderr, "--stack-bb is for heads-up tables only\n"); return 2; }
  loadTables(dir);
  defaultRealization(caf);
  if (!rz.empty() && !caf) loadRealization(rz);
  if (!lineR.empty()) loadLineRealization(lineR);
  Solver S(n);
  int dec = 0; for (auto& nd : S.T.nodes) if (nd.player >= 0) dec++;
  fprintf(stderr, "n=%d decision nodes=%d infoset floats=%lld (%.2f GB for both tables) threads=%d budget=%.0fs\n",
          n, dec, S.T.size, S.T.size * 8.0 / 1e9, threads, seconds);
  auto t0 = chrono::steady_clock::now();
  vector<thread> ts;
  for (int t = 0; t < threads; t++) ts.emplace_back([&S, t, seed] { S.worker(seed * 1000003ULL + t); });
  double nextLog = logEvery;
  for (;;) {
    this_thread::sleep_for(chrono::milliseconds(200));
    double el = chrono::duration<double>(chrono::steady_clock::now() - t0).count();
    if (el >= seconds) break;
    if (el >= nextLog) {
      nextLog += logEvery;
      string ex = n == 2 ? ("exploitability=" + to_string(S.exploitability()) + "mbb/h ") : "";
      fprintf(stderr, "[n=%d %.0fs] iters=%lld %s%s\n", n, el, S.iters.load(), ex.c_str(), S.summary().c_str());
    }
  }
  S.stop = true;
  for (auto& t : ts) t.join();
  double el = chrono::duration<double>(chrono::steady_clock::now() - t0).count();
  string ex = n == 2 ? to_string(S.exploitability()) : "null";
  fprintf(stderr, "[n=%d done %.0fs] iters=%lld exploitability=%s %s\n", n, el, S.iters.load(), ex.c_str(), S.summary().c_str());
  double value = n == 2 ? S.buttonValue() : 0;
  if (n == 2) fprintf(stderr, "stack %.1fbb, open %.2fbb: button wins %+.2f bb/100\n", STACK / (double)BB, OPEN_BB, value);
  ostringstream meta;
  meta << "{\"stackBB\":" << STACK / (double)BB << ",\"openBB\":" << OPEN_BB << ",\"buttonBB100\":" << value << ",\"seconds\":" << el << ",\"iters\":" << S.iters.load() << ",\"threads\":" << threads << ",\"seed\":" << seed
       << ",\"checkAfterFlop\":" << (caf ? "true" : "false") << ",\"exploitabilityMbb\":" << ex << ",\"tau\":" << tau
       << ",\"tauDev\":" << tauDev << ",\"R\":[";
  for (int k = 0, i = 0; k < 3; k++) for (int q = 0; q < 3; q++) for (int a = 0; a < 2; a++, i++) meta << (i ? "," : "") << RZ[k][q][a];
  meta << "]}";
  S.write(out, tau, tauDev, meta.str());
  return 0;
}

int main(int argc, char** argv) {
  initClasses();
  if (argc < 2) { fprintf(stderr, "usage: pfcfr eqgen|solve|tree|evaldump ...\n"); return 2; }
  string cmd = argv[1];
  int hw = max(1, (int)thread::hardware_concurrency() - 1);
  if (cmd == "eqgen" && argc >= 3) return cmdEqgen(argv[2], argc > 3 ? atoi(argv[3]) : 20000, argc > 4 ? atoi(argv[4]) : 2000, hw);
  if (cmd == "solve" && argc >= 6) return cmdSolve(argc, argv);
  if (cmd == "tree" && argc >= 4) { STACK = jsRound(atof(argv[3]) * BB); SHALLOW = true; }
  if (cmd == "tree" && argc >= 3) return cmdTree(atoi(argv[2]));
  if (cmd == "evaldump" && argc >= 4) return cmdEvaldump(atoi(argv[2]), strtoull(argv[3], nullptr, 10));
  fprintf(stderr, "bad arguments\n");
  return 2;
}
