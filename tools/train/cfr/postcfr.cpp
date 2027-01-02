// Two-player postflop CFR solver for the poker coach's "Strong" CPU: heads-up tables, or bigger tables where all
// but two players folded before the flop.
//
// Self-play with external-sampling MCCFR on an abstract heads-up game that starts on the flop. The preflop is
// fixed: starts.txt (written by post.js from the app's own preflop tables) lists every line that reaches the flop
// with the chance that each starting-hand class takes it. Chips and cards are simulated exactly; what is
// abstracted is what a player remembers (an "infoset"):
//   street, stack-to-pot ratio at the start of the street, who bet last on the previous street,
//   the betting situation on this street, board texture, and hand strength / draw on this board,
//   and at full tables how strong the last preflop raiser's range is ("kind", from postKind() in index.html).
// So a player forgets details of earlier streets (imperfect recall). That keeps the table small enough to embed
// and lets it work at any stack depth, but CFR's convergence guarantee does not strictly apply.
//
// The abstraction (infoset index, bet sizes) is mirrored by postInfo()/postAct() in index.html; keep the two in
// sync (test/post.test.js replays hands from `walk` through the app).
//
// Subcommands:
//   solve <starts.txt> <seconds> <out.bin> [--threads T] [--seed s] [--log-every sec] [--br-seconds s] [--resume]
//         [--lead-cap x]   bet into the previous street's aggressor at most this often (default 1 = no limit)
//         out.bin: header + average-strategy sums + regrets; rewritten at every log line, so a stopped run is usable
//   dump  <out.bin> <table.txt>     one line per visited infoset: index weight p0 p1 p2 p3
//   realize <starts.txt> <out.bin> <seconds> <file> [--threads T]   how much of its all-in equity each hand class wins
//         on each preflop line when both play the learned strategy; input for `pfcfr solve --line-realization`.
//         Needs starts.txt with depth ranges; rows start with the number of the line's range
//   walk  <starts.txt> <count> <seed>   random playouts for the parity test
//
// Build: clang++ -std=c++17 -O3 -mcpu=native -pthread postcfr.cpp -o bin/postcfr
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <string>
#include <thread>
#include <vector>
#include "common.h"

static const int BBC = 20;             // big blind in solver chips (fine enough that rounding does not matter)
static const int NSTATE = 18;          // 6 stack-to-pot buckets x 3 previous-street aggressors
static const int NNODE = 18;           // 2 positions x 9 betting situations
static const int CARDS[3] = {18 * 36, 9 * 36, 9 * 16};
static const int BASE[3] = {0, NSTATE * NNODE * 18 * 36, NSTATE * NNODE * (18 * 36 + 9 * 36)};
static const int NINFO = NSTATE * NNODE * (18 * 36 + 9 * 36 + 9 * 16);
static const int NKIND = 4, NALL = NKIND * NINFO; // infoset = kind * NINFO + the rest; kind is 0 at smaller tables
static const double SPR_CUT[5] = {1, 2.5, 6, 12, 30};
static const double BET[3] = {0.33, 0.75, 1.5}, RAISE = 0.8, ALLIN = 0.66;
static const double CUT_FT[11] = {0.25, 0.4, 0.5, 0.6, 0.7, 0.78, 0.85, 0.9, 0.94, 0.97, 0.99};
static const double CUT_R[15] = {0.14, 0.26, 0.36, 0.45, 0.54, 0.62, 0.7, 0.77, 0.83, 0.88, 0.92, 0.95, 0.97, 0.985, 0.995};

// ---------------------------------------------------------------- cards
static int texture(const int* bd, int n) {
  int sc[4] = {0}, m = 0, top = 0; bool paired = false;
  for (int i = 0; i < n; i++) { int r = bd[i] % 13; sc[bd[i] / 13]++; if (m >> r & 1) paired = true; m |= 1 << r; top = max(top, r); }
  int mx = max(max(sc[0], sc[1]), max(sc[2], sc[3]));
  int fl = min(2, max(0, mx - (n == 3 ? 1 : 2)));
  int x = m << 1 | (m >> 12 & 1); // bit 0 = low ace
  bool st = false;
  for (int l = 0; l <= 9; l++) if (__builtin_popcount(x >> l & 31) >= 3) st = true;
  int t = fl * 3 + (paired ? 2 : st ? 1 : 0);
  return n == 3 ? t * 2 + (top >= 10 ? 1 : 0) : t;
}
// 0 none, 1 gutshot, 2 flush draw or 8+ straight outs. Made straights and better count as no draw.
static int drawClass(int a, int b, const int* bd, int n, int val) {
  if (val / 371293 >= 4) return 0;
  int sc[4] = {0}, m = 0;
  for (int i = 0; i < n; i++) { sc[bd[i] / 13]++; m |= 1 << (bd[i] % 13); }
  for (int s = 0; s < 4; s++) { int h = (a / 13 == s) + (b / 13 == s); if (h && sc[s] + h == 4) return 2; }
  int all = m | 1 << (a % 13) | 1 << (b % 13), outs = 0;
  for (int r = 0; r < 13; r++) if (!(all >> r & 1) && strt(all | 1 << r) >= 0 && strt(m | 1 << r) < 0) outs++;
  return outs >= 2 ? 2 : outs;
}
struct Board {
  int bd[5]; vector<int> so[3]; int tex[3];
  void init(const int* c) {
    for (int i = 0; i < 5; i++) bd[i] = c[i];
    for (int s = 0; s < 3; s++) {
      int n = s + 3, h[7]; uint64_t dead = 0;
      for (int i = 0; i < n; i++) { h[2 + i] = bd[i]; dead |= 1ULL << bd[i]; }
      so[s].clear();
      for (int a = 0; a < 52; a++) if (!(dead >> a & 1)) for (int b = a + 1; b < 52; b++) if (!(dead >> b & 1)) { h[0] = a; h[1] = b; so[s].push_back(ev7(h, n + 2)); }
      sort(so[s].begin(), so[s].end());
      tex[s] = texture(bd, n);
    }
  }
  int bucket(int s, int a, int b, int* valOut = nullptr) const {
    int n = s + 3, h[7] = {a, b}; for (int i = 0; i < n; i++) h[2 + i] = bd[i];
    int v = ev7(h, n + 2); if (valOut) *valOut = v;
    double lo = lower_bound(so[s].begin(), so[s].end(), v) - so[s].begin(), hi = upper_bound(so[s].begin(), so[s].end(), v) - so[s].begin();
    double p = (lo + hi) / 2 / so[s].size();
    int k = 0;
    if (s == 2) { while (k < 15 && p >= CUT_R[k]) k++; return tex[s] * 16 + k; }
    while (k < 11 && p >= CUT_FT[k]) k++;
    return tex[s] * 36 + k * 3 + drawClass(a, b, bd, n, v);
  }
};

// ---------------------------------------------------------------- the betting game. Player 0 = out of position.
struct St {
  int street, pot, cur, minR, nr, last, prev; // pot = chips from earlier streets; last/prev = last aggressor (-1 none)
  int stack[2], bet[2]; bool acted[2]; int kind;
};
static inline int sprBucket(const St& s) {
  double r = (double)min(s.stack[0] + s.bet[0], s.stack[1] + s.bet[1]) / s.pot; int k = 0;
  while (k < 5 && r >= SPR_CUT[k]) k++;
  return k;
}
static inline int jsRound(double x) { return (int)floor(x + 0.5); }
// Betting situation: 0 nothing to call; 1-3 facing a bet of up to 0.5 / 1.1 / more x pot, 4 facing an all-in bet;
// 5/6 facing a raise (not / all-in); 7/8 facing a re-raise or more (not / all-in).
static inline int situation(const St& s, int i) {
  int tc = s.cur - s.bet[i]; if (tc <= 0) return 0;
  bool all = s.stack[1 - i] == 0 || tc >= s.stack[i];
  if (s.nr >= 3) return all ? 8 : 7;
  if (s.nr == 2) return all ? 6 : 5;
  if (all) return 4;
  double r = (double)tc / (s.pot + s.bet[0] + s.bet[1] - tc);
  return r <= 0.5 ? 1 : r <= 1.1 ? 2 : 3;
}
static inline int infoIndex(const St& s, int i, int sit, int card) {
  int st = sprBucket(s) * 3 + (s.prev + 1);
  return s.kind * NINFO + BASE[s.street] + (st * NNODE + i * 9 + sit) * CARDS[s.street] + card;
}
static inline int numActions(int sit) { return sit == 4 || sit == 6 || sit == 8 ? 2 : 4; }
// Target of a bet/raise slot: at least the minimum raise, all-in once it takes 66% of what can still go in.
static inline int slotTo(const St& s, int i, int sit, int a) {
  int mx = min(s.bet[0] + s.stack[0], s.bet[1] + s.stack[1]), tc = s.cur - s.bet[i];
  if (sit == 0) { int t = max(jsRound(BET[a - 1] * s.pot), s.cur + s.minR); return t >= ALLIN * mx ? mx : t; }
  if (a == 3 || s.nr >= 3) return mx;
  int t = max(jsRound(s.cur + RAISE * (s.pot + s.bet[0] + s.bet[1] + tc)), s.cur + s.minR);
  return t >= ALLIN * mx ? mx : t;
}
// Applies slot a. Returns -2 fold, -1 hand goes to showdown, else the next player to act (the street may advance).
static inline int applySlot(St& s, int i, int sit, int a) {
  if (sit && a == 0) return -2;
  s.acted[i] = true;
  if (a >= 1 && !(sit && a == 1)) {
    int to = slotTo(s, i, sit, a), rs = to - s.cur;
    s.stack[i] -= to - s.bet[i]; s.bet[i] = to; if (rs > s.minR) s.minR = rs;
    s.cur = to; s.nr++; s.last = i;
    return 1 - i;
  }
  if (sit) { int c = min(s.cur - s.bet[i], s.stack[i]); s.stack[i] -= c; s.bet[i] += c; }
  else if (!s.acted[1 - i]) return 1 - i;
  int m = min(s.bet[0], s.bet[1]);
  for (int k = 0; k < 2; k++) s.stack[k] += s.bet[k] - m;
  s.pot += 2 * m; s.bet[0] = s.bet[1] = 0;
  if (s.street == 2 || !s.stack[0] || !s.stack[1]) return -1;
  s.street++; s.prev = s.last; s.last = -1; s.cur = 0; s.minR = BBC; s.nr = 0; s.acted[0] = s.acted[1] = false;
  return 0;
}

// ---------------------------------------------------------------- flop starts
struct Line { double contribBB, deadBB; int agg, kind, group; }; // chips of each player / of folded players; agg = preflop aggressor or -1
static vector<Line> LINES;
static vector<float> LINEP[2][NC]; // [player][class][line]: chance to take the line
static vector<pair<double, double>> GROUPS; // depth range (bb) of each set of lines; empty = one set for every depth
static double START_MAX = 0;       // largest total chance of any two hands to reach the flop; scales the sampling
static void loadStarts(const char* f) {
  FILE* h = fopen(f, "r"); if (!h) { fprintf(stderr, "cannot read %s\n", f); exit(1); }
  // "n", or "n g" followed by g depth ranges; then every line also names its range.
  char head[64]; int n = 0, g = 0; if (!fgets(head, sizeof head, h) || sscanf(head, "%d %d", &n, &g) < 1) exit(1);
  for (int k = 0; k < g; k++) { double lo, hi; if (fscanf(h, "%lf %lf", &lo, &hi) != 2) exit(1); GROUPS.push_back({lo, hi}); }
  for (int k = 0; k < n; k++) {
    Line L; if (fscanf(h, "%lf %lf %d %d", &L.contribBB, &L.deadBB, &L.agg, &L.kind) != 4) exit(1);
    L.group = 0; if (g && (fscanf(h, "%d", &L.group) != 1 || L.group < 0 || L.group >= g)) exit(1);
    for (int q = 0; q < 2; q++) for (int c = 0; c < NC; c++) { float x; if (fscanf(h, "%f", &x) != 1) exit(1); LINEP[q][c].push_back(x); }
    LINES.push_back(L);
  }
  fclose(h);
  for (int a = 0; a < NC; a++) for (int b = 0; b < NC; b++) {
    vector<double> t(max(1, g), 0.0); for (int k = 0; k < n; k++) t[LINES[k].group] += (double)LINEP[0][a][k] * LINEP[1][b][k];
    for (double x : t) START_MAX = max(START_MAX, x);
  }
}
// With depth ranges: log-uniform over all of them (they are adjacent), and `group` gets the one it falls in.
static double sampleDepth(Rng& r, int& group) {
  group = 0;
  if (!GROUPS.empty()) {
    double lo = GROUPS.front().first, d = lo * pow(GROUPS.back().second / lo, r.unif());
    while (group + 1 < (int)GROUPS.size() && d >= GROUPS[group].second) group++;
    return d;
  }
  return r.unif() < 0.5 ? 100 : 20 * pow(10, r.unif()); // bb; half at 100, rest 20-200
}
// Picks a preflop line for the two hands; false when the hand ends (or is all-in) before the flop.
static bool sampleStart(Rng& r, const int* cls, double depth, int group, St& s, int* line = nullptr) {
  double x = r.unif() * START_MAX; const float *pa = LINEP[0][cls[0]].data(), *pb = LINEP[1][cls[1]].data();
  for (size_t k = 0; k < LINES.size(); k++) {
    if (LINES[k].group != group) continue;
    x -= (double)pa[k] * pb[k];
    if (x < 0) {
      const Line& L = LINES[k]; if (line) *line = (int)k;
      if (L.contribBB >= depth * 0.8) return false;
      int c = jsRound(L.contribBB * BBC), st = jsRound(depth * BBC) - c;
      s = St{0, 2 * c + jsRound(L.deadBB * BBC), 0, BBC, 0, -1, L.agg, {st, st}, {0, 0}, {false, false}, L.kind};
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------- MCCFR
struct Deal { int bk[2][3]; int val[2]; };
struct Solver {
  vector<float> reg, avg, brReg; vector<float> frozen;
  atomic<long long> deals{0}; atomic<bool> stop{false};
  Solver() : reg(NALL * 4LL, 0.f), avg(NALL * 4LL, 0.f) {}
  static void match(const float* r, int A, double* s) {
    double t = 0; for (int a = 0; a < A; a++) { s[a] = r[a] > 0 ? r[a] : 0; t += s[a]; }
    for (int a = 0; a < A; a++) s[a] = t > 0 ? s[a] / t : 1.0 / A;
  }
  // Keeps donk bets (player 0 betting into the aggressor of the previous street) to leadCap of the time. They still
  // happen, so the other player learns how to answer them.
  double leadCap = 1;
  void capLead(const St& s, int i, int sit, double* g) const {
    if (leadCap >= 1 || sit || i || s.prev != 1 || 1 - g[0] <= leadCap) return;
    double k = leadCap / (1 - g[0]); g[0] = 1 - leadCap; for (int a = 1; a < 4; a++) g[a] *= k;
  }
  static double payoff(const St& s, int p, int code, int folder, const Deal& d) {
    // value = chips won from here on, counting the pot on the flop as already in the middle
    if (code == -2) return folder == p ? 0 : s.pot + s.bet[0] + s.bet[1];
    return d.val[p] > d.val[1 - p] ? s.pot : d.val[p] == d.val[1 - p] ? s.pot / 2.0 : 0;
  }
  // mode 0: self-play. mode 1: player p learns a best response against the frozen average strategy.
  double go(const St& s, int i, int p, const Deal& d, Rng& rng, float w, int start, int mode) {
    int sit = situation(s, i), A = numActions(sit), ix = infoIndex(s, i, sit, d.bk[i][s.street]);
    double sg[4];
    auto next = [&](int a) {
      St c = s; int nx = applySlot(c, i, sit, a);
      if (nx < 0) return payoff(c, p, nx, i, d) - (start - (c.stack[p]));
      return go(c, nx, p, d, rng, w, start, mode);
    };
    if (i == p) {
      float* r = &(mode ? brReg : reg)[ix * 4LL];
      match(r, A, sg); capLead(s, i, sit, sg);
      double v[4], ev = 0;
      for (int a = 0; a < A; a++) { v[a] = next(a); ev += sg[a] * v[a]; }
      for (int a = 0; a < A; a++) r[a] += (float)(w * (v[a] - ev) / BBC);
      return ev;
    }
    if (mode) for (int a = 0; a < A; a++) sg[a] = frozen[ix * 4LL + a];
    else { match(&reg[ix * 4LL], A, sg); capLead(s, i, sit, sg); float* g = &avg[ix * 4LL]; for (int a = 0; a < A; a++) g[a] += (float)(w * sg[a]); }
    double x = rng.unif(); int a = 0;
    for (; a < A - 1; a++) { x -= sg[a]; if (x < 0) break; }
    return next(a);
  }
  // Deals share a runout in batches: ranking all hands on a board is the expensive part.
  void worker(uint64_t seed, int mode, double* brSum, long long* brN) {
    Rng rng(seed); int dk[52]; for (int i = 0; i < 52; i++) dk[i] = i; Board B;
    double sum = 0; long long cnt = 0;
    while (!stop.load(memory_order_relaxed)) {
      for (int k = 0; k < 5; k++) swap(dk[k], dk[k + rng.below(52 - k)]);
      B.init(dk);
      long long n0 = deals.fetch_add(256, memory_order_relaxed);
      float w = (float)(1.0 + n0 * 1e-6);
      for (int t = 0; t < 256; t++) {
        for (int k = 5; k < 9; k++) swap(dk[k], dk[k + rng.below(52 - k)]);
        int cls[2] = {classOf(dk[5], dk[6]), classOf(dk[7], dk[8])}; St s;
        int group = 0; double depth = mode && GROUPS.empty() ? 100 : sampleDepth(rng, group);
        if (!sampleStart(rng, cls, depth, group, s)) { cnt++; continue; }
        Deal d; for (int q = 0; q < 2; q++) for (int k = 0; k < 3; k++) d.bk[q][k] = B.bucket(k, dk[5 + 2 * q], dk[6 + 2 * q], &d.val[q]);
        for (int p = 0; p < 2; p++) sum += go(s, 0, p, d, rng, w, s.stack[p], mode) - (mode ? s.pot / 2.0 : 0);
        cnt++;
      }
    }
    if (brSum) { *brSum = sum; *brN = cnt; }
  }
  void average(int ix, int A, double* s) const {
    const float* g = &avg[ix * 4LL]; double t = 0; for (int a = 0; a < A; a++) t += g[a];
    if (t > 0) for (int a = 0; a < A; a++) s[a] = g[a] / t; else match(&reg[ix * 4LL], A, s);
  }
};
static int actionsOf(int ix) {
  ix %= NINFO;
  int s = ix >= BASE[2] ? 2 : ix >= BASE[1] ? 1 : 0;
  return numActions((ix - BASE[s]) / CARDS[s] % NNODE % 9);
}
static const char MAGIC[8] = {'P', 'O', 'S', 'T', 'C', 'F', 'R', '2'};
static void save(const Solver& S, const string& f) {
  string t = f + ".tmp"; FILE* h = fopen(t.c_str(), "wb"); if (!h) { fprintf(stderr, "cannot write %s\n", t.c_str()); exit(1); }
  long long d = S.deals; bool ok = fwrite(MAGIC, 1, 8, h) == 8 && fwrite(&d, 8, 1, h) == 1 && fwrite(S.avg.data(), 4, S.avg.size(), h) == S.avg.size() && fwrite(S.reg.data(), 4, S.reg.size(), h) == S.reg.size();
  if (fclose(h) || !ok) { fprintf(stderr, "write failed (disk full?)\n"); return; } // the previous checkpoint stays
  rename(t.c_str(), f.c_str());
}
static bool loadFile(Solver& S, const string& f) {
  FILE* h = fopen(f.c_str(), "rb"); if (!h) return false;
  char m[8]; long long d; bool ok = fread(m, 1, 8, h) == 8 && !memcmp(m, MAGIC, 8) && fread(&d, 8, 1, h) == 1 && fread(S.avg.data(), 4, S.avg.size(), h) == S.avg.size() && fread(S.reg.data(), 4, S.reg.size(), h) == S.reg.size();
  fclose(h); if (ok) S.deals = d; return ok;
}
static const char* opt(int c, char** v, const char* k, const char* d) { for (int i = 0; i + 1 < c; i++) if (!strcmp(v[i], k)) return v[i + 1]; return d; }

// Runs mode-1 learning for `sec` seconds, then measures the learned response for as long again.
// Exploitability is a lower bound: the response lives in the same abstraction and has finite time to learn.
static void bestResponse(Solver& S, double sec, int T, uint64_t seed) {
  S.frozen.assign(NALL * 4LL, 0.f); S.brReg.assign(NALL * 4LL, 0.f);
  for (int ix = 0; ix < NALL; ix++) { double s[4]; int A = actionsOf(ix); S.average(ix, A, s); for (int a = 0; a < A; a++) S.frozen[ix * 4LL + a] = (float)s[a]; }
  for (int phase = 0; phase < 2; phase++) {
    S.stop = false; vector<thread> th; vector<double> sum(T); vector<long long> n(T);
    for (int t = 0; t < T; t++) th.emplace_back([&, t] { S.worker(seed + 1000 * (phase + 1) + t, 1, &sum[t], &n[t]); });
    this_thread::sleep_for(chrono::duration<double>(sec)); S.stop = true; for (auto& x : th) x.join();
    double a = 0; long long m = 0; for (int t = 0; t < T; t++) { a += sum[t]; m += n[t]; }
    if (phase) printf("best response wins at least %.1f bb/100 (%s, average of both positions, %lld deals)\n", a / m / 2 / BBC * 100 * START_MAX, GROUPS.empty() ? "100bb" : "all trained depths", m); // per 100 deals of two hands, whether or not they reach the flop
  }
}

static int cmdSolve(int c, char** v) {
  if (c < 5) return 2;
  loadStarts(v[2]); double sec = atof(v[3]); string out = v[4];
  int T = atoi(opt(c, v, "--threads", "8")); uint64_t seed = strtoull(opt(c, v, "--seed", "1"), 0, 10);
  double every = atof(opt(c, v, "--log-every", "300")), brs = atof(opt(c, v, "--br-seconds", "0"));
  Solver S; S.leadCap = atof(opt(c, v, "--lead-cap", "1")); for (int i = 0; i < c; i++) if (!strcmp(v[i], "--resume")) printf("resume: %s\n", loadFile(S, out) ? "ok" : "no checkpoint, starting fresh");
  auto t0 = chrono::steady_clock::now(); auto el = [&] { return chrono::duration<double>(chrono::steady_clock::now() - t0).count(); };
  vector<thread> th; for (int t = 0; t < T; t++) th.emplace_back([&, t] { S.worker(seed * 7919 + S.deals + t, 0, nullptr, nullptr); });
  double nextLog = every; vector<float> prev;
  while (el() < sec) {
    this_thread::sleep_for(chrono::duration<double>(min(1.0, max(0.01, sec - el()))));
    if (el() >= nextLog) {
      nextLog += every;
      // How much the average strategy still moves between checkpoints, weighted by how often each spot comes up.
      double mv = 0, tw = 0; vector<float> now(NALL * 4LL);
      for (int ix = 0; ix < NALL; ix++) { double s[4], w = 0; int A = actionsOf(ix); S.average(ix, A, s); for (int a = 0; a < A; a++) { w += S.avg[ix * 4LL + a]; now[ix * 4LL + a] = (float)s[a]; }
        if (!prev.empty()) { double q = 0; for (int a = 0; a < A; a++) q += fabs(s[a] - prev[ix * 4LL + a]); mv += w * q / 2; } tw += w; }
      printf("[%.0fs] deals=%lld%s\n", el(), (long long)S.deals, prev.empty() ? "" : (" strategy change " + to_string(100 * mv / tw) + "%").c_str());
      prev.swap(now); fflush(stdout); save(S, out);
    }
  }
  S.stop = true; for (auto& x : th) x.join();
  save(S, out); printf("done: %.0fs deals=%lld infosets=%d\n", el(), (long long)S.deals, NALL);
  if (brs > 0) bestResponse(S, brs, T, seed);
  return 0;
}
static int cmdDump(int c, char** v) {
  if (c < 4) return 2;
  Solver S; if (!loadFile(S, v[2])) { fprintf(stderr, "cannot load %s\n", v[2]); return 1; }
  FILE* h = fopen(v[3], "w"); if (!h) return 1;
  for (int ix = 0; ix < NALL; ix++) {
    int A = actionsOf(ix); double w = 0, s[4] = {0}; for (int a = 0; a < A; a++) w += S.avg[ix * 4LL + a];
    if (w <= 0) continue; S.average(ix, A, s);
    fprintf(h, "%d %.6g %.4f %.4f %.4f %.4f\n", ix, w, s[0], s[1], s[2], s[3]);
  }
  fclose(h); return 0;
}
// Share of the flop pot won / all-in equity, by line, position and class. The equity uses the same runout as the
// play, so both sums see the same luck. Classes that rarely take a line are pulled towards the line's average.
static const double SHRINK = 2000;
static int cmdRealize(int c, char** v) {
  if (c < 6) return 2;
  loadStarts(v[2]); if (GROUPS.empty()) { fprintf(stderr, "realize needs depth ranges\n"); return 1; }
  Solver S; if (!loadFile(S, v[3])) { fprintf(stderr, "cannot load %s\n", v[3]); return 1; }
  double sec = atof(v[4]); int T = atoi(opt(c, v, "--threads", "8"));
  size_t cells = LINES.size() * 2 * NC; vector<vector<double>> sh(T, vector<double>(cells, 0)), eq = sh, cnt = sh;
  vector<thread> th; atomic<bool> stop{false};
  for (int t = 0; t < T; t++) th.emplace_back([&, t] {
    Rng r(777 + t); int dk[52]; for (int i = 0; i < 52; i++) dk[i] = i; Board B;
    while (!stop) {
      for (int k = 0; k < 5; k++) swap(dk[k], dk[k + r.below(52 - k)]);
      B.init(dk);
      for (int n = 0; n < 256; n++) {
        for (int k = 5; k < 9; k++) swap(dk[k], dk[k + r.below(52 - k)]);
        int cls[2] = {classOf(dk[5], dk[6]), classOf(dk[7], dk[8])}, group, line; St s; double depth = sampleDepth(r, group);
        if (!sampleStart(r, cls, depth, group, s, &line)) continue;
        Deal d; for (int q = 0; q < 2; q++) for (int k = 0; k < 3; k++) d.bk[q][k] = B.bucket(k, dk[5 + 2 * q], dk[6 + 2 * q], &d.val[q]);
        int pot = s.pot, st0 = s.stack[0], i = 0, who = 0, code = 0;
        while (true) {
          int sit = situation(s, i), A = numActions(sit); double g[4]; S.average(infoIndex(s, i, sit, d.bk[i][s.street]), A, g);
          double x = r.unif(); int a = 0; for (; a < A - 1; a++) { x -= g[a]; if (x < 0) break; }
          who = i; code = applySlot(s, i, sit, a); if (code < 0) break; i = code;
        }
        double u = (Solver::payoff(s, 0, code, who, d) - (st0 - s.stack[0])) / pot, e = d.val[0] > d.val[1] ? 1 : d.val[0] == d.val[1] ? 0.5 : 0;
        for (int q = 0; q < 2; q++) { size_t ix = (line * 2 + q) * NC + cls[q]; sh[t][ix] += q ? 1 - u : u; eq[t][ix] += q ? 1 - e : e; cnt[t][ix]++; }
      }
    }
  });
  this_thread::sleep_for(chrono::duration<double>(sec)); stop = true; for (auto& x : th) x.join();
  for (int t = 1; t < T; t++) for (size_t k = 0; k < cells; k++) { sh[0][k] += sh[t][k]; eq[0][k] += eq[t][k]; cnt[0][k] += cnt[t][k]; }
  FILE* h = fopen(v[5], "w"); if (!h) return 1;
  for (size_t l = 0; l < LINES.size(); l++) for (int q = 0; q < 2; q++) {
    double a = 0, b = 0, n = 0; size_t o = (l * 2 + q) * NC; for (int k = 0; k < NC; k++) { a += sh[0][o + k]; b += eq[0][o + k]; n += cnt[0][o + k]; }
    double R = n > SHRINK && b > 0 ? a / b : 1, me = n > 0 ? b / n : 0.5;
    fprintf(h, "%d %g %d %d", LINES[l].group, LINES[l].contribBB, LINES[l].agg, q);
    for (int k = 0; k < NC; k++) fprintf(h, " %.4f", max(0.02, (sh[0][o + k] + SHRINK * R * me) / (eq[0][o + k] + SHRINK * me)));
    fprintf(h, "\n");
    printf("range %d, %g bb each, last raiser %s, %s: %.3f of its equity (%.0f hands)\n", LINES[l].group, LINES[l].contribBB, LINES[l].agg < 0 ? "none" : LINES[l].agg ? "IP" : "OOP", q ? "IP" : "OOP", R, n);
  }
  fclose(h); return 0;
}
// "H pot stack agg kind btnCards bbCards board" then "N player index slot targetOrMinus1" per decision.
static int cmdWalk(int c, char** v) {
  if (c < 5) return 2;
  loadStarts(v[2]); int n = atoi(v[3]); Rng r(strtoull(v[4], 0, 10)); int dk[52]; for (int i = 0; i < 52; i++) dk[i] = i; Board B;
  while (n > 0) {
    for (int k = 0; k < 9; k++) swap(dk[k], dk[k + r.below(52 - k)]);
    int cls[2] = {classOf(dk[5], dk[6]), classOf(dk[7], dk[8])}; St s; int group; double depth = sampleDepth(r, group); if (!sampleStart(r, cls, depth, group, s)) continue;
    n--; B.init(dk);
    printf("H %d %d %d %d %d %d %d %d", s.pot, s.stack[0], s.prev, s.kind, dk[5], dk[6], dk[7], dk[8]); for (int k = 0; k < 5; k++) printf(" %d", dk[k]); puts("");
    for (int i = 0; i >= 0;) {
      int sit = situation(s, i), A = numActions(sit), a = r.below(A), to = a >= 1 && !(sit && a == 1) ? slotTo(s, i, sit, a) : -1;
      if (sit && a == 0 && r.unif() < 0.8) a = 1, to = -1; // mostly keep going
      printf("N %d %d %d %d\n", i, infoIndex(s, i, sit, B.bucket(s.street, dk[5 + 2 * i], dk[6 + 2 * i])), a, to);
      i = applySlot(s, i, sit, a);
    }
  }
  return 0;
}
int main(int c, char** v) {
  string m = c > 1 ? v[1] : ""; int r = m == "solve" ? cmdSolve(c, v) : m == "realize" ? cmdRealize(c, v) : m == "dump" ? cmdDump(c, v) : m == "walk" ? cmdWalk(c, v) : 2;
  if (r == 2) fprintf(stderr, "usage: see the top of postcfr.cpp\n");
  return r;
}
