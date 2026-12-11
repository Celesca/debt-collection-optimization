// Worked examples of the three NSGA-II domain operators on the N = 30 instance (shown on /data#phase2).
// Pure and deterministic: everything comes from the same operators the simulator's NSGA-II uses.
import { rng } from "./heuristics";
import { AGENCY, CALL, DEFAULT_CONFIG, FIELD, type Instance, LEGAL, STRATEGIES, buildInstance } from "./model";
import { type MooPlan, legalToggle, moEval, repair, stratifiedInit } from "./moo";

export interface RuleCheck { label: string; value: string; limit: string; ok: boolean }

/** The resource rules a plan must meet, with this plan's value for each. */
export function ruleChecks(I: Instance, a: number[]): RuleCheck[] {
  const c = I.cfg, count = (k: number) => a.filter((x) => x === k).length;
  const legal = count(LEGAL), hard = count(AGENCY) + legal, field = count(FIELD), hours = count(CALL) * I.hours[CALL];
  return [
    { label: "Court cases", value: String(legal), limit: `0 or at least ${c.legal_min_cases}`, ok: legal === 0 || legal >= c.legal_min_cases },
    { label: "Agency + court", value: String(hard), limit: `at most ${c.hard_cap}`, ok: hard <= c.hard_cap },
    { label: "Field visits", value: String(field), limit: `at most ${c.field_slots}`, ok: field <= c.field_slots },
    { label: "Call hours", value: hours.toFixed(2), limit: `at most ${c.call_hours}`, ok: hours <= c.call_hours + 1e-9 },
  ];
}

export interface TrickDemos {
  n: number;
  start: { random: MooPlan[]; stratified: MooPlan[] };
  repair: { before: number[]; after: number[] } | null;
  toggle: { base: number[]; oneMove: number[]; oneMoveRepaired: number[]; toggled: number[] } | null;
}

export function trickDemos(seed = 1): TrickDemos {
  const I = buildInstance({ ...DEFAULT_CONFIG, account_priority: "none" }, STRATEGIES.map((s) => ({ ...s, priority: 1 })));
  const pop = 80;
  // 1. starting populations: plain NSGA-II picks each customer's strategy at random; the trick spreads them by cost
  const r1 = rng(seed);
  const random = Array.from({ length: pop }, () => I.allowedList.map((ks) => ks[Math.floor(r1() * ks.length)]));
  const stratified = stratifiedInit(I, pop, rng(seed));
  // 2. repair: the first random plan that breaks the 3-case court minimum with 2 cases (repair tops it up)
  const broken = random.find((a) => a.filter((k) => k === LEGAL).length === 2) ?? random.find((a) => moEval(I, a).viol > 0);
  // 3. toggle: best valid plan without court in the stratified start
  const base = stratified.map((a) => moEval(I, a)).filter((p) => p.viol === 0 && p.legal === 0).sort((p, q) => q.gross - p.gross)[0]?.assign;
  let toggle: TrickDemos["toggle"] = null;
  if (base) {
    const elig = I.allowedList.map((ks, i) => (ks.includes(LEGAL) ? i : -1)).filter((i) => i >= 0);
    const one = elig.reduce((b, i) => (I.R[i][LEGAL] > I.R[b][LEGAL] ? i : b), elig[0]);
    const oneMove = base.slice(); oneMove[one] = LEGAL;
    toggle = { base, oneMove, oneMoveRepaired: repair(I, oneMove), toggled: legalToggle(I, base, rng(seed + 7)) };
  }
  return {
    n: I.n,
    start: { random: random.map((a) => moEval(I, a)), stratified: stratified.map((a) => moEval(I, a)) },
    repair: broken ? { before: broken, after: repair(I, broken) } : null,
    toggle,
  };
}

/** Instance used by the demos (for rule checks and per-customer values in the UI). */
export const demoInstance = () => buildInstance({ ...DEFAULT_CONFIG, account_priority: "none" }, STRATEGIES.map((s) => ({ ...s, priority: 1 })));
