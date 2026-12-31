// Shared by the preflop (pfcfr.cpp) and postflop (postcfr.cpp) solvers: RNG, hand evaluator, hand classes.
#pragma once
#include <algorithm>
#include <cstdint>
using namespace std;

static const int NC = 169;                          // starting-hand classes

// ---------------------------------------------------------------- RNG
struct Rng {
  uint64_t s;
  explicit Rng(uint64_t seed) : s(seed * 0x9E3779B97F4A7C15ULL + 1) {}
  uint64_t next() { s += 0x9E3779B97F4A7C15ULL; uint64_t z = s; z = (z ^ (z >> 30)) * 0xBF58476D1CE4E5B9ULL; z = (z ^ (z >> 27)) * 0x94D049BB133111EBULL; return z ^ (z >> 31); }
  double unif() { return (next() >> 11) * (1.0 / 9007199254740992.0); }
  int below(int n) { return (int)((next() >> 33) % (uint64_t)n); }
};

// ---------------------------------------------------------------- hand evaluator (same encoding as ev7 in index.html)
static inline int strt(int x) {
  for (int h = 12; h >= 4; h--) { int nd = 0x1F << (h - 4); if ((x & nd) == nd) return h; }
  return (x & 0x100F) == 0x100F ? 3 : -1;
}
static inline int enc(int c, int a, int b, int d, int e, int f) { return ((((c * 13 + a) * 13 + b) * 13 + d) * 13 + e) * 13 + f; }
static inline void topn(int x, int n, int e1, int e2, int* K) {
  int k = 0;
  for (int r = 12; r >= 0 && k < n; r--) if (((x >> r) & 1) && r != e1 && r != e2) K[k++] = r;
  for (; k < 5; k++) K[k] = 0;
}
static int ev7(const int* c, int n) {
  int rc[13] = {0}, sc[4] = {0}, sm[4] = {0}, m = 0, K[5];
  for (int i = 0; i < n; i++) { int r = c[i] % 13, s = c[i] / 13; rc[r]++; sc[s]++; sm[s] |= 1 << r; m |= 1 << r; }
  int fs = -1;
  for (int s = 0; s < 4; s++) if (sc[s] >= 5) fs = s;
  if (fs >= 0) { int sf = strt(sm[fs]); if (sf >= 0) return enc(8, sf, 0, 0, 0, 0); }
  int q = -1, t1 = -1, t2 = -1, p1 = -1, p2 = -1;
  for (int r = 12; r >= 0; r--) {
    int k = rc[r];
    if (k == 4) { if (q < 0) q = r; }
    else if (k == 3) { if (t1 < 0) t1 = r; else if (t2 < 0) t2 = r; }
    else if (k == 2) { if (p1 < 0) p1 = r; else if (p2 < 0) p2 = r; }
  }
  if (q >= 0) { topn(m, 1, q, -1, K); return enc(7, q, K[0], 0, 0, 0); }
  if (t1 >= 0 && (t2 >= 0 || p1 >= 0)) return enc(6, t1, max(t2, p1), 0, 0, 0);
  if (fs >= 0) { topn(sm[fs], 5, -1, -1, K); return enc(5, K[0], K[1], K[2], K[3], K[4]); }
  int st = strt(m);
  if (st >= 0) return enc(4, st, 0, 0, 0, 0);
  if (t1 >= 0) { topn(m, 2, t1, -1, K); return enc(3, t1, K[0], K[1], 0, 0); }
  if (p2 >= 0) { topn(m, 1, p1, p2, K); return enc(2, p1, p2, K[0], 0, 0); }
  if (p1 >= 0) { topn(m, 3, p1, -1, K); return enc(1, p1, K[0], K[1], K[2], 0); }
  topn(m, 5, -1, -1, K);
  return enc(0, K[0], K[1], K[2], K[3], K[4]);
}

// ---------------------------------------------------------------- classes (same grid as CLS in index.html)
static int classOf(int a, int b) {
  int ra = a % 13, rb = b % 13, hi = max(ra, rb), lo = min(ra, rb);
  if (hi == lo) return hi * 13 + hi;
  return (a / 13 == b / 13) ? hi * 13 + lo : lo * 13 + hi;
}
