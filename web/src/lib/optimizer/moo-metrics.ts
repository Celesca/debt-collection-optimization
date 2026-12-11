// Quality measures for Phase II fronts (evaluate_front_metrics / post_pareto_kmeans in src/mo_optimizer.py).
// Pure functions: used by the server tests and by the browser (live progress chart, scoreboard, plan tiers).

export interface FrontPoint { cost: number; gross: number }

/** Map (max gross, min cost) into the [0,1]² minimisation box of the reference front. */
export function normPts(front: FrontPoint[], ref: FrontPoint[]): [number, number][] {
  const gs = ref.map((p) => p.gross), cs = ref.map((p) => p.cost);
  const g0 = Math.min(...gs), g1 = Math.max(...gs), c0 = Math.min(...cs), c1 = Math.max(...cs);
  return front.map((p) => [(g1 - p.gross) / Math.max(g1 - g0, 1), (p.cost - c0) / Math.max(c1 - c0, 1)]);
}

/** Exact 2-D hypervolume against the nadir (1.05, 1.05). */
export function hv2d(pts: [number, number][], nadir: [number, number] = [1.05, 1.05]): number {
  const inBox = pts.filter(([x, y]) => x < nadir[0] && y < nadir[1]).sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const nd: [number, number][] = [];
  let bestY = Infinity;
  for (const [x, y] of inBox) if (y < bestY - 1e-12) { nd.push([x, y]); bestY = y; }
  return nd.reduce((hv, [x, y], i) => hv + ((i + 1 < nd.length ? nd[i + 1][0] : nadir[0]) - x) * (nadir[1] - y), 0);
}

export interface FrontMetrics { hr: number; igd: number; spacing: number; card: number }

/** HR = HV / HV(ref); IGD = mean distance from each reference plan to the nearest found plan
 *  (called "GD" in the Python code, Lecture 14-3 convention); Schott spacing (L1, n − 1). */
export function frontMetrics(front: FrontPoint[], ref: FrontPoint[]): FrontMetrics {
  if (!front.length || !ref.length) return { hr: 0, igd: Infinity, spacing: Infinity, card: front.length };
  const P = normPts(front, ref), S = normPts(ref, ref);
  const hr = hv2d(P) / Math.max(hv2d(S), 1e-12);
  const igd = S.reduce((t, [x, y]) => t + Math.min(...P.map(([u, v]) => Math.hypot(x - u, y - v))), 0) / S.length;
  let spacing = 0;
  if (P.length >= 2) {
    const d = P.map(([x, y], i) => Math.min(...P.map(([u, v], j) => (i === j ? Infinity : Math.abs(x - u) + Math.abs(y - v)))));
    const m = d.reduce((t, x) => t + x, 0) / d.length;
    spacing = Math.sqrt(d.reduce((t, x) => t + (m - x) ** 2, 0) / (d.length - 1));
  }
  return { hr, igd, spacing, card: front.length };
}

/** Cost range the weighted sum never reaches (between its last no-legal plan and first legal plan). */
export function blindSpot(wsm: (FrontPoint & { legal: number })[], exact: FrontPoint[]) {
  const noLegal = wsm.filter((p) => !p.legal).map((p) => p.cost), withLegal = wsm.filter((p) => p.legal).map((p) => p.cost);
  if (!noLegal.length || !withLegal.length) return null;
  const lo = Math.max(...noLegal), hi = Math.min(...withLegal);
  if (hi <= lo) return null;
  return { lo, hi, missed: exact.filter((p) => p.cost > lo && p.cost < hi).length };
}

function seeded(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** scores: silhouette for every k tried (k = 2..5), so the UI can show why k was chosen. */
export interface Tiers { k: number; silhouette: number; labels: number[]; reps: { index: number; size: number }[]; scores: { k: number; silhouette: number }[] }

/** Post-Pareto K-means (k = 2..5 chosen by silhouette); representatives sorted by cost. */
export function kmeansTiers(front: FrontPoint[]): Tiers | null {
  const n = front.length;
  if (n < 4) return null;
  const X = normPts(front, front), r = seeded(613), dist = (p: number[], q: number[]) => Math.hypot(p[0] - q[0], p[1] - q[1]);
  let best: Tiers | null = null;
  const scores: Tiers["scores"] = [];
  for (let k = 2; k <= 5 && k < n; k++) {
    let bs = Infinity, bl: number[] = [], bc: number[][] = [];
    for (let t = 0; t < 15; t++) {
      let ctr: number[][];
      if (t === 0) ctr = Array.from({ length: k }, (_, j) => X[Math.floor((j * (n - 1)) / (k - 1))].slice());
      else {
        const idx = [...Array(n).keys()];
        for (let i = n - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
        ctr = idx.slice(0, k).map((i) => X[i].slice());
      }
      let lbl: number[] = [];
      for (let it = 0; it < 50; it++) {
        lbl = X.map((p) => ctr.reduce((b, c, j) => (dist(p, c) < dist(p, ctr[b]) ? j : b), 0));
        const nc = ctr.map((c, j) => {
          const m = X.filter((_, i) => lbl[i] === j);
          return m.length ? [m.reduce((s, p) => s + p[0], 0) / m.length, m.reduce((s, p) => s + p[1], 0) / m.length] : c;
        });
        const moved = nc.some((c, j) => Math.abs(c[0] - ctr[j][0]) > 1e-8 || Math.abs(c[1] - ctr[j][1]) > 1e-8);
        ctr = nc;
        if (!moved) break;
      }
      const sse = X.reduce((s, p, i) => s + dist(p, ctr[lbl[i]]) ** 2, 0);
      if (sse < bs) { bs = sse; bl = lbl; bc = ctr; }
    }
    const sil = X.reduce((s, p, i) => {
      const same = X.filter((_, j) => bl[j] === bl[i] && j !== i);
      if (!same.length) return s;
      const a = same.reduce((t, q) => t + dist(p, q), 0) / same.length;
      let b = Infinity;
      for (let o = 0; o < k; o++) if (o !== bl[i]) {
        const m = X.filter((_, j) => bl[j] === o);
        if (m.length) b = Math.min(b, m.reduce((t, q) => t + dist(p, q), 0) / m.length);
      }
      return s + (b - a) / Math.max(a, b, 1e-12);
    }, 0) / n;
    scores.push({ k, silhouette: sil });
    if (!best || sil > best.silhouette) {
      const reps: Tiers["reps"] = [];
      for (let j = 0; j < k; j++) {
        const members = X.map((_, i) => i).filter((i) => bl[i] === j);
        if (members.length) reps.push({ index: members.reduce((b, i) => (dist(X[i], bc[j]) < dist(X[b], bc[j]) ? i : b), members[0]), size: members.length });
      }
      best = { k, silhouette: sil, labels: bl, reps: reps.sort((x, y) => front[x.index].cost - front[y.index].cost), scores };
    }
  }
  return best;
}
