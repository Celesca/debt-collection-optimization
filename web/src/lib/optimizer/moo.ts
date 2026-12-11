// Phase II multi-objective search. Mirrors src/mo_optimizer.py:
//   f1 = expected gross recovery (maximise), f2 = cost incl. law-firm retainer (minimise).
// Feasibility = resource limits only (H, V, M, L, eligibility); the budget is what the front sweeps.
import { rng, yieldToLoop } from "./heuristics";
import { AGENCY, CALL, FIELD, type Instance, LEGAL, SMS } from "./model";

export interface MooPlan { assign: number[]; gross: number; cost: number; net: number; viol: number; legal: number }
export type FrontStep = (frac: number, front: MooPlan[]) => void | Promise<void>;

export function moEval(I: Instance, a: number[]): MooPlan {
  const c = I.cfg;
  let gross = 0, cost = 0, net = 0, hours = 0, field = 0, hard = 0, legal = 0, bad = 0;
  for (let i = 0; i < I.n; i++) {
    const k = a[i];
    gross += I.R[i][k]; cost += I.C[i][k]; net += I.V[i][k]; hours += I.hours[k];
    if (k === FIELD) field++;
    if (k === AGENCY || k === LEGAL) hard++;
    if (k === LEGAL) legal++;
    if (!I.allowed[i][k]) bad++;
  }
  const F = legal > 0 ? c.legal_retainer : 0;
  let viol = Math.max(0, hours - c.call_hours - 1e-9) * 10 + Math.max(0, field - c.field_slots) * 10
    + Math.max(0, hard - c.hard_cap) * 10 + bad * 100;
  if (legal > 0) viol += Math.max(0, c.legal_min_cases - legal) * 10;
  return { assign: a, gross, cost: cost + F, net: net - F, viol, legal };
}

/** Feasible, de-duplicated, non-dominated plans sorted by cost (filter_feasible_nondominated). */
export function ndFilter(I: Instance, assigns: number[][], maxBudget = Infinity): MooPlan[] {
  const rows = assigns.map((a) => moEval(I, a)).filter((p) => p.viol + Math.max(0, p.cost - maxBudget) / 1000 <= 1e-9);
  rows.sort((p, q) => p.cost - q.cost || q.gross - p.gross);
  const out: MooPlan[] = [];
  let bestG = -Infinity, lastC = -Infinity, lastG = -Infinity;
  for (const p of rows) {
    if (Math.abs(p.cost - lastC) < 1e-3 && Math.abs(p.gross - lastG) < 1e-3) continue;
    if (p.gross > bestG + 1e-6) { out.push(p); bestG = p.gross; lastC = p.cost; lastG = p.gross; }
  }
  return out;
}

/** Deb's constrained-domination fast non-dominated sort (feasible beats infeasible, then max g / min c). */
function cndSort(g: number[], c: number[], v: number[]) {
  const n = g.length, S: number[][] = Array.from({ length: n }, () => []), nd = new Int32Array(n), ranks = new Int32Array(n);
  const fronts: number[][] = [[]], feas = v.map((x) => x <= 1e-9);
  for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
    let pq = false, qp = false;
    if (feas[p] && !feas[q]) pq = true;
    else if (feas[q] && !feas[p]) qp = true;
    else if (!feas[p] && !feas[q]) { if (v[p] < v[q] - 1e-12) pq = true; else if (v[q] < v[p] - 1e-12) qp = true; }
    else if (g[p] >= g[q] - 1e-9 && c[p] <= c[q] + 1e-9 && (g[p] > g[q] + 1e-9 || c[p] < c[q] - 1e-9)) pq = true;
    else if (g[q] >= g[p] - 1e-9 && c[q] <= c[p] + 1e-9 && (g[q] > g[p] + 1e-9 || c[q] < c[p] - 1e-9)) qp = true;
    if (pq) { S[p].push(q); nd[q]++; } else if (qp) { S[q].push(p); nd[p]++; }
  }
  for (let p = 0; p < n; p++) if (nd[p] === 0) { ranks[p] = 0; fronts[0].push(p); }
  for (let i = 0; fronts[i].length; i++) {
    const nxt: number[] = [];
    for (const p of fronts[i]) for (const q of S[p]) if (--nd[q] === 0) { ranks[q] = i + 1; nxt.push(q); }
    fronts.push(nxt);
  }
  fronts.pop();
  return { fronts, ranks };
}

/** Crowding distance over the two objectives (minimisation form). */
export function crowding(front: number[], g: number[], c: number[]): Float64Array {
  const k = front.length, cd = new Float64Array(k);
  if (k <= 2) return cd.fill(Infinity);
  for (const vals of [front.map((i) => -g[i]), front.map((i) => c[i])]) {
    const order = vals.map((_, j) => j).sort((x, y) => vals[x] - vals[y]);
    cd[order[0]] = cd[order[k - 1]] = Infinity;
    const span = vals[order[k - 1]] - vals[order[0]];
    if (span <= 1e-12) continue;
    for (let j = 1; j < k - 1; j++) if (Number.isFinite(cd[order[j]])) cd[order[j]] += (vals[order[j + 1]] - vals[order[j - 1]]) / span;
  }
  return cd;
}

const argsortBy = (idx: number[], key: (i: number) => number) => idx.slice().sort((x, y) => key(x) - key(y));
const pick = (r: () => number, arr: number[]) => arr[Math.floor(r() * arr.length)];
function gauss(r: () => number) { let u = 0; while (u === 0) u = r(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * r()); }
const cheapest = (I: Instance) => I.allowedList.map((ks, i) => ks.reduce((b, k) => (I.C[i][k] < I.C[i][b] ? k : b), ks[0]));

/** Domain operator 1: repair H, V, M and the legal minimum L (the budget is not capped here). */
export function repair(I: Instance, a: number[]): number[] {
  const b = a.slice(), c = I.cfg, n = I.n;
  const idx = (f: (i: number) => boolean) => { const o: number[] = []; for (let i = 0; i < n; i++) if (f(i)) o.push(i); return o; };
  for (let i = 0; i < n; i++) if (!I.allowed[i][b[i]]) b[i] = I.allowed[i][CALL] ? CALL : I.allowedList[i][0];
  const leg = idx((i) => b[i] === LEGAL);
  if (leg.length > 0 && leg.length < c.legal_min_cases) {
    const elig = idx((i) => I.allowed[i][LEGAL] && b[i] !== LEGAL);
    if (leg.length + elig.length >= c.legal_min_cases && leg.length >= 2) {
      argsortBy(elig, (i) => -(I.R[i][LEGAL] - I.C[i][LEGAL])).slice(0, c.legal_min_cases - leg.length).forEach((i) => (b[i] = LEGAL));
    } else leg.forEach((i) => (b[i] = I.allowed[i][AGENCY] ? AGENCY : CALL));
  }
  const hard = idx((i) => b[i] === AGENCY || b[i] === LEGAL);
  if (hard.length > c.hard_cap) {
    const excess = hard.length - c.hard_cap;
    let dropped = 0;
    for (const i of argsortBy(hard, (j) => I.R[j][b[j]] - I.R[j][CALL])) {
      if (dropped >= excess) break;
      if (b[i] === LEGAL && b.filter((k) => k === LEGAL).length <= c.legal_min_cases) continue;
      b[i] = I.allowed[i][CALL] ? CALL : SMS;
      dropped++;
    }
    if (dropped < excess) idx((i) => b[i] === AGENCY || b[i] === LEGAL).slice(0, excess - dropped).forEach((i) => (b[i] = CALL));
  }
  const fld = idx((i) => b[i] === FIELD);
  if (fld.length > c.field_slots) argsortBy(fld, (i) => I.R[i][FIELD] - I.R[i][CALL]).slice(0, fld.length - c.field_slots).forEach((i) => (b[i] = CALL));
  const maxCalls = Math.floor(c.call_hours / Math.max(I.hours[CALL], 1e-9));
  const calls = idx((i) => b[i] === CALL);
  if (calls.length > maxCalls) {
    argsortBy(calls, (i) => I.R[i][CALL] - I.R[i][SMS]).slice(0, calls.length - maxCalls).forEach((i) => (b[i] = I.allowed[i][SMS] ? SMS : CALL));
  }
  return b;
}

/** Domain operator 2: open or close the law firm as one move (y = 0 <-> y = 1). */
export function legalToggle(I: Instance, a: number[], r: () => number): number[] {
  const b = a.slice(), L = I.cfg.legal_min_cases;
  const elig: number[] = [];
  for (let i = 0; i < I.n; i++) if (I.allowed[i][LEGAL]) elig.push(i);
  if (b.includes(LEGAL)) {
    for (let i = 0; i < I.n; i++) if (b[i] === LEGAL) { const k = pick(r, [CALL, AGENCY, SMS]); b[i] = I.allowed[i][k] ? k : CALL; }
  } else if (elig.length >= L) {
    const hi = Math.min(I.cfg.hard_cap, elig.length), m = hi >= L ? L + Math.floor(r() * (hi - L + 1)) : L;
    const vals = elig.map((i) => I.R[i][LEGAL]), mean = vals.reduce((s, x) => s + x, 0) / vals.length;
    const noise = 0.05 * Math.sqrt(vals.reduce((s, x) => s + (x - mean) ** 2, 0) / vals.length) + 1;
    const score = new Map(elig.map((i) => [i, I.R[i][LEGAL] + noise * gauss(r)]));
    argsortBy(elig, (i) => -score.get(i)!).slice(0, m).forEach((i) => (b[i] = LEGAL));
  }
  return repair(I, b);
}

/** Domain operator 3: starting plans spread from the cheapest plan to heavy legal action. */
export function stratifiedInit(I: Instance, pop: number, r: () => number): number[][] {
  const P = [cheapest(I), I.allowed.map((row) => (row[SMS] ? SMS : CALL))];
  for (let p = 2; p < pop; p++) {
    const frac = (p - 1) / Math.max(pop - 2, 1), a = Array<number>(I.n);
    for (let i = 0; i < I.n; i++) {
      let ch = I.allowedList[i];
      if (frac < 0.35) {
        const nc = ch.filter((k) => k !== LEGAL);
        if (nc.length) ch = nc;
        const w = ch.map((k) => Math.max(Math.exp(-0.002 * I.C[i][k] * (1.5 - frac)), 1e-6)), tot = w.reduce((s, x) => s + x, 0);
        let u = r() * tot, j = 0;
        while (j < ch.length - 1 && (u -= w[j]) > 0) j++;
        a[i] = ch[j];
      } else a[i] = ch.includes(LEGAL) && r() < 0.2 + 0.6 * frac ? LEGAL : pick(r, ch);
    }
    P.push(repair(I, a));
  }
  return P;
}

export interface MoeaParams { variant: "II" | "III"; specialized: boolean; pop: number; gens: number; nRefs: number; seed: number }

/** NSGA-II (Deb et al. 2002), its plain version (no domain operators) and NSGA-III (Deb & Jain 2014). */
export async function moea(I: Instance, p: MoeaParams, onStep?: FrontStep): Promise<MooPlan[]> {
  const r = rng(p.seed + 1), pm = 1.5 / I.n, pop = p.pop;
  const refs = Array.from({ length: p.nRefs }, (_, j) => { const w = j / (p.nRefs - 1); return [w, 1 - w] as const; });
  let P = p.specialized ? stratifiedInit(I, pop, r) : Array.from({ length: pop }, () => I.allowedList.map((ks) => pick(r, ks)));
  if (!p.specialized) P[0] = I.allowed.map((row) => (row[SMS] ? SMS : CALL));
  const evalAll = (M: number[][]) => { const E = M.map((a) => moEval(I, a)); return [E.map((e) => e.gross), E.map((e) => e.cost), E.map((e) => e.viol)]; };
  let [gP, cP, vP] = evalAll(P), archive: MooPlan[] = [];
  for (let gen = 0; gen < p.gens; gen++) {
    const { fronts, ranks } = cndSort(gP, cP, vP);
    const cd = new Float64Array(pop);
    if (p.variant === "II") fronts.forEach((fr) => crowding(fr, gP, cP).forEach((d, j) => (cd[fr[j]] = d)));
    const better = (x: number, y: number) => (p.variant === "II" ? ranks[x] < ranks[y] || (ranks[x] === ranks[y] && cd[x] > cd[y]) : ranks[x] <= ranks[y]);
    const tour = () => { const x = Math.floor(r() * pop), y = Math.floor(r() * pop); return P[better(x, y) ? x : y]; };
    const Q: number[][] = [];
    while (Q.length < pop) {
      const p1 = tour(), p2 = tour();
      let child = r() < 0.9 ? p1.map((v, i) => (r() < 0.5 ? v : p2[i])) : p1.slice();
      for (let i = 0; i < I.n; i++) if (r() < pm) child[i] = pick(r, I.allowedList[i]);
      if (p.specialized) child = r() < 0.12 ? legalToggle(I, child, r) : repair(I, child);
      Q.push(child);
    }
    const [gQ, cQ, vQ] = evalAll(Q);
    const R = P.concat(Q), gR = gP.concat(gQ), cR = cP.concat(cQ), vR = vP.concat(vQ);
    let next: number[] = [], lastFront: number[] = [];
    for (const fr of cndSort(gR, cR, vR).fronts) {
      if (next.length + fr.length <= pop) { next.push(...fr); continue; }
      lastFront = fr;
      break;
    }
    if (next.length < pop && lastFront.length) {
      if (p.variant === "II") {
        const d = crowding(lastFront, gR, cR);
        lastFront.map((ix, j) => [ix, d[j]]).sort((x, y) => y[1] - x[1]).slice(0, pop - next.length).forEach(([ix]) => next.push(ix));
      } else next = refPointSelect(next, lastFront, gR, cR, refs, pop, r);
    }
    P = next.map((i) => R[i]); gP = next.map((i) => gR[i]); cP = next.map((i) => cR[i]); vP = next.map((i) => vR[i]);
    archive = ndFilter(I, archive.map((x) => x.assign).concat(P.filter((_, i) => vP[i] <= 1e-9)));
    if (onStep && (gen % 5 === 4 || gen === p.gens - 1)) { await onStep((gen + 1) / p.gens, archive); await yieldToLoop(); }
  }
  return ndFilter(I, archive.map((x) => x.assign).concat(P));
}

/** NSGA-III niche selection along simplex reference lines (2 objectives). */
function refPointSelect(next: number[], lastFront: number[], gR: number[], cR: number[], refs: readonly (readonly [number, number])[], pop: number, r: () => number) {
  const comb = next.concat(lastFront), loss = comb.map((i) => -gR[i]), cost = comb.map((i) => cR[i]);
  const l0 = Math.min(...loss), l1 = Math.max(...loss), c0 = Math.min(...cost), c1 = Math.max(...cost);
  const ln = loss.map((x) => (x - l0) / Math.max(l1 - l0, 1)), cn = cost.map((x) => (x - c0) / Math.max(c1 - c0, 1));
  const units = refs.map(([a, b]) => { const s = Math.hypot(a, b) || 1e-12; return [a / s, b / s]; });
  const refIdx: number[] = [], refDist: number[] = [];
  ln.forEach((x, q) => {
    let best = 0, bestD = Infinity;
    units.forEach(([ux, uy], j) => {
      const proj = x * ux + cn[q] * uy, d = Math.max(0, x * x + cn[q] * cn[q] - proj * proj);
      if (d < bestD) { bestD = d; best = j; }
    });
    refIdx.push(best); refDist.push(Math.sqrt(bestD));
  });
  const rho = new Int32Array(refs.length);
  for (let q = 0; q < next.length; q++) rho[refIdx[q]]++;
  const out = next.slice();
  let pool: number[] = [];
  for (let q = next.length; q < comb.length; q++) pool.push(q);
  while (out.length < pop && pool.length) {
    const active = [...new Set(pool.map((q) => refIdx[q]))];
    const minRho = Math.min(...active.map((j) => rho[j]));
    const j = pick(r, active.filter((x) => rho[x] === minRho));
    const cands = pool.filter((q) => refIdx[q] === j);
    const chosen = rho[j] === 0 ? cands.reduce((b, q) => (refDist[q] < refDist[b] ? q : b), cands[0]) : pick(r, cands);
    out.push(comb[chosen]); rho[j]++;
    pool = pool.filter((q) => q !== chosen);
  }
  return out;
}

export interface MosaParams { iters: number; T0: number; alpha: number; cap: number; seed: number }

/** Archived multi-objective simulated annealing (scalarised energy with a rotating weight). */
export async function mosa(I: Instance, p: MosaParams, onStep?: FrontStep): Promise<MooPlan[]> {
  const r = rng(p.seed + 7);
  const a0 = cheapest(I), e0 = moEval(I, a0);
  const eHi = moEval(I, repair(I, I.allowed.map((row) => (row[LEGAL] ? LEGAL : row[FIELD] ? FIELD : CALL))));
  const gScale = Math.max(Math.abs(eHi.gross - e0.gross), I.acc.reduce((s, x) => s + x.balance, 0) * 0.05, 1);
  const cScale = Math.max(Math.abs(eHi.cost - e0.cost), I.cfg.budget, 1);
  let a = a0, ea = e0, arch: number[][] = ea.viol <= 1e-9 ? [a.slice()] : [], T = p.T0;
  const step = Math.max(1, Math.floor(p.iters / 40));
  for (let it = 0; it < p.iters; it++) {
    const lam = 0.02 + 0.96 * (0.5 + 0.5 * Math.sin((2 * Math.PI * it) / Math.max(p.iters / 5, 1)));
    if (arch.length && r() < 0.015) { a = arch[Math.floor(r() * arch.length)].slice(); ea = moEval(I, a); }
    let b: number[];
    if (r() < 0.06) b = legalToggle(I, a, r);
    else {
      b = a.slice();
      const i = Math.floor(r() * I.n);
      b[i] = pick(r, I.allowedList[i]);
      if (r() < 0.3) { const j = Math.floor(r() * I.n); if (I.allowed[i][a[j]] && I.allowed[j][a[i]]) { b[i] = a[j]; b[j] = a[i]; } }
      b = repair(I, b);
    }
    const eb = moEval(I, b);
    const Ea = lam * (-ea.gross / gScale) + (1 - lam) * (ea.cost / cScale) + 5 * ea.viol;
    const Eb = lam * (-eb.gross / gScale) + (1 - lam) * (eb.cost / cScale) + 5 * eb.viol;
    const dom = eb.viol <= 1e-9 && ea.viol <= 1e-9 && eb.gross >= ea.gross && eb.cost <= ea.cost && (eb.gross > ea.gross || eb.cost < ea.cost);
    const delta = Eb - Ea;
    if (dom || delta <= 0 || r() < Math.exp(-delta / Math.max(T, 1e-9))) {
      a = b; ea = eb;
      if (ea.viol <= 1e-9) {
        arch.push(a.slice());
        if (arch.length > p.cap * 2) {
          let nd = ndFilter(I, arch);
          if (nd.length > p.cap) {
            const d = crowding(nd.map((_, j) => j), nd.map((x) => x.gross), nd.map((x) => x.cost));
            nd = nd.map((x, j) => [x, d[j]] as const).sort((x, y) => y[1] - x[1]).slice(0, p.cap).map((x) => x[0]);
          }
          arch = nd.map((x) => x.assign);
        }
      }
    }
    T *= p.alpha;
    if (onStep && (it % step === step - 1 || it === p.iters - 1)) { await onStep((it + 1) / p.iters, ndFilter(I, arch)); await yieldToLoop(); }
  }
  return ndFilter(I, arch.length ? arch : [a]);
}

/** Budget levels of the exact ε-constraint sweep (same grid as exact_epsilon_front; "quick" ≈ half). */
export function epsilonGrid(I: Instance, mode: "full" | "quick"): number[] {
  const s = Math.max(1, I.n / 30), c = I.cfg, q = mode === "quick";
  const minC = I.allowedList.reduce((t, ks, i) => t + Math.min(...ks.map((k) => I.C[i][k])), 0);
  const y1 = c.legal_retainer + 10_000 * c.legal_min_cases;
  const lin = (a: number, b: number, m: number) => Array.from({ length: m }, (_, j) => (m === 1 ? a : a + ((b - a) * j) / (m - 1)));
  const pts = [minC, minC + 100 * s, minC + 300 * s,
    ...lin(Math.max(minC, 600 * s), 22_000 * s, q ? 9 : 20),
    ...lin(Math.max(24_000 * s, y1 * 0.7), Math.max(60_000 * s, y1 * 1.4), q ? 5 : 10),
    ...lin(65_000 * s, 240_000 * s, q ? 12 : 32)];
  return [...new Set(pts.map(Math.round))].sort((x, y) => x - y);
}
