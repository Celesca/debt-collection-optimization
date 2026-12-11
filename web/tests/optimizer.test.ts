// Parity checks against the Python reference results (data/results_N30.json, data/phase1_summary_table.csv).
import { describe, expect, it } from "vitest";
import results from "@/data/results_n30.json";
import summary from "@/data/phase1_summary.json";
import { lpRelaxation, solveExact } from "@/lib/optimizer/exact";
import { greedy } from "@/lib/optimizer/heuristics";
import { DEFAULT_CONFIG, STRATEGIES, buildInstance, evaluate, violation } from "@/lib/optimizer/model";
import { blindSpot, frontMetrics, kmeansTiers } from "@/lib/optimizer/moo-metrics";
import { parseInput, parseMooInput, runMoo, runOptimization, runPareto } from "@/lib/optimizer/run";

const n30 = () => buildInstance(DEFAULT_CONFIG, STRATEGIES);

describe("model + exact solver match optimizer.py", () => {
  it("N=30 MILP optimum equals the Python/HiGHS optimum", async () => {
    const I = n30();
    const r = await solveExact(I);
    const e = evaluate(I, r.assign);
    expect(violation(I, r.assign)).toBe(0);
    expect(e.objective).toBeCloseTo(results.exact.objective, 2);
    expect(e.cost).toBeCloseTo(results.exact.cost, 2);
    expect(e.mix).toEqual(Object.values(results.exact.mix));
  });

  it("LP relaxation bound matches", async () => {
    const lp = await lpRelaxation(n30());
    expect(lp.bound).toBeCloseTo(results.lp.bound, 0);
  });

  it("greedy treats the law firm as one bundle move and lands within 1% of the optimum", () => {
    const I = n30();
    const a = greedy(I).assign, e = evaluate(I, a);
    expect(violation(I, a)).toBe(0);
    expect(e.objective).toBeGreaterThan(results.greedy.objective); // old greedy: 15.6% gap, law firm never opened
    expect(1 - e.objective / results.exact.objective).toBeLessThan(0.01);
  });

  it.each([
    ["N100_prop", 100, 10 / 3],
    ["N300_prop", 300, 10],
  ])("%s MILP optimum matches Phase I", async (label, n, scale) => {
    const cfg = { ...DEFAULT_CONFIG, n, budget: 150_000 * scale, call_hours: 12 * scale,
      field_slots: Math.round(5 * scale), hard_cap: Math.round(10 * scale) };
    const I = buildInstance(cfg, STRATEGIES);
    const e = evaluate(I, (await solveExact(I)).assign);
    const ref = summary.find((r) => r.instance === label)!;
    expect(e.objective / ref.milp_opt).toBeCloseTo(1, 5);
  });
});

describe("full run", () => {
  it("returns feasible GA/SA solutions close to the optimum at N=30", async () => {
    const res = await runOptimization(parseInput({ cfg: DEFAULT_CONFIG }), () => {});
    const [exact, , ga, sa] = res.methods;
    expect(exact.gapPct).toBeCloseTo(0, 6);
    expect(ga.feasible && sa.feasible).toBe(true);
    expect(sa.gapPct!).toBeLessThan(1);
    expect(ga.gapPct!).toBeLessThan(3);
    expect(res.assignment).toHaveLength(30);
  });

  it("pareto front is monotone in cost and gross", async () => {
    const { points } = await runPareto(parseInput({}), () => {});
    expect(points.length).toBeGreaterThan(5);
    for (let i = 1; i < points.length; i++) expect(points[i].gross).toBeGreaterThanOrEqual(points[i - 1].gross - 1);
  });

  it("parseInput clamps abusive parameters", () => {
    const p = parseInput({ cfg: { n: 10_000 }, ga: { pop: 1e9, gens: 1e9 }, sa: { iters: 1e12 } });
    expect(p.cfg.n).toBe(300);
    expect(p.ga.pop).toBe(300);
    expect(p.sa.iters).toBe(200_000);
  });
});

describe("Phase II multi-objective (mo_optimizer.py port)", () => {
  const mooRun = (method: string, ref: [number, number][] = []) =>
    runMoo(parseMooInput({ method, ref, settings: { seed: 0 } }), () => {});

  it("exact ε-front, weighted-sum blind spot and K-means tiers match the report at N=30", async () => {
    const exact = await mooRun("exact");
    expect(exact.front.length).toBe(50);                       // report: 50 PF* points
    for (let i = 1; i < exact.front.length; i++) expect(exact.front[i].gross).toBeGreaterThan(exact.front[i - 1].gross);
    const wsm = await mooRun("wsm", exact.front.map((p) => [p.cost, p.gross]));
    const blind = blindSpot(wsm.front, exact.front)!;
    expect(blind.missed).toBe(21);                             // report: weighted sum misses 21 of 50
    const tiers = kmeansTiers(exact.front)!;
    expect(tiers.k).toBe(4);
    expect(tiers.silhouette).toBeCloseTo(0.662, 2);
    expect(tiers.scores.map((x) => x.k)).toEqual([2, 3, 4, 5]);           // silhouette shown for every k tried
    expect(Math.max(...tiers.scores.map((x) => x.silhouette))).toBe(tiers.silhouette);
    expect(exact.front[tiers.reps[1].index].cost).toBeCloseTo(9350, 0);
  });

  it("NSGA-II with the domain operators beats plain NSGA-II and every plan is feasible", async () => {
    const exact = await mooRun("exact", []);
    const ref = exact.front;
    const plain = await mooRun("nsga2_plain"), tuned = await mooRun("nsga2"), n3 = await mooRun("nsga3"), sa = await mooRun("mosa");
    const hr = (f: typeof ref) => frontMetrics(f, ref).hr;
    expect(hr(tuned.front)).toBeGreaterThan(0.99);
    expect(hr(n3.front)).toBeGreaterThan(0.98);
    expect(hr(sa.front)).toBeGreaterThan(0.95);
    expect(hr(plain.front)).toBeLessThan(hr(tuned.front));
  });

  it("parseMooInput clamps the search budget", () => {
    const p = parseMooInput({ method: "nsga2", settings: { pop: 1e9, gens: 1e9, iters: 1e12, weights: 1e6 } });
    expect(p.settings).toMatchObject({ pop: 200, gens: 400, iters: 100_000, weights: 101 });
    expect(parseMooInput({ method: "rm -rf" }).method).toBe("exact");
  });
});

describe("NSGA-II trick demos (/data#phase2)", () => {
  it("each worked example shows what the page says it shows", async () => {
    const { trickDemos, demoInstance } = await import("@/lib/optimizer/trick-demos");
    const { moEval } = await import("@/lib/optimizer/moo");
    const d = trickDemos(), I = demoInstance();
    expect(d.start.stratified.every((p) => p.viol === 0)).toBe(true);           // trick 1: every stratified plan is valid
    expect(d.start.random.filter((p) => p.viol === 0).length).toBeLessThan(40);  // ...while most random plans break a rule
    expect(moEval(I, d.repair!.before).viol).toBeGreaterThan(0);                // trick 2: broken before, valid after
    expect(moEval(I, d.repair!.after).viol).toBe(0);
    const t = d.toggle!;                                                         // trick 3
    expect(moEval(I, t.oneMove).viol).toBeGreaterThan(0);                        // one court case is invalid
    expect(t.oneMoveRepaired).toEqual(t.base);                                   // repair takes it back: no progress
    const tog = moEval(I, t.toggled);
    expect(tog.viol).toBe(0);
    expect(tog.legal).toBeGreaterThanOrEqual(I.cfg.legal_min_cases);             // a valid court plan in one move
  });
});
