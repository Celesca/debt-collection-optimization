// Request / response shapes shared by the API routes and the client.
import type { GAParams, SAParams } from "./heuristics";
import type { Config, Evaluation, Strategy } from "./model";

export interface RunInput {
  cfg: Config;
  strategies: Strategy[];
  ga: GAParams;
  sa: SAParams;
}

export interface MethodResult {
  method: string;
  ms: number;
  assign: number[];
  eval: Evaluation;
  feasible: boolean;
  gapPct: number | null;
  history?: number[];
  status?: string;
}

export interface AssignmentRow {
  account_id: string;
  sub_grade: string;
  dpd: number;
  reachable: number;
  balance: number;
  rho: number;
  strategy: number;
  recovery: number;
  cost: number;
  net: number;
}

export interface RunResponse {
  instance: {
    n: number;
    totalBalance: number;
    log10Space: number;
    vars: number;
    constraints: number;
    cfg: Config;
    gaParams: GAParams;
    saParams: SAParams;
  };
  methods: MethodResult[];
  best: string;
  exactObjective: number;
  lp: { bound: number; duals: Record<string, number>; fractional: number; gapPct: number };
  assignment: AssignmentRow[];
  totalMs: number;
}

export interface ParetoPoint { eps: number; cost: number; gross: number; net: number; mix: number[] }
export interface ParetoResponse { points: ParetoPoint[]; totalMs: number }

// ---- Phase II (multi-objective): POST /api/moo runs ONE method per request.
export type MooMethod = "exact" | "wsm" | "nsga2_plain" | "nsga2" | "nsga3" | "mosa";
export interface MooSettings {
  seed: number;
  pop: number;      // NSGA population
  gens: number;     // NSGA generations
  iters: number;    // MOSA iterations
  grid: "full" | "quick";  // exact ε-constraint grid
  weights: number;  // weighted-sum weights
}
export interface MooInput {
  cfg: Config;
  strategies: Strategy[];
  method: MooMethod;
  settings: MooSettings;
  /** reference front (cost, gross) — needed by the weighted sum to normalise its weights */
  ref: [number, number][];
}
/** One plan on a front: f2 cost, f1 gross recovery, net recovery, legal cases and the strategy per account. */
export interface MooPlanOut { cost: number; gross: number; net: number; legal: number; assign: number[] }
export interface MooResponse { method: MooMethod; front: MooPlanOut[]; ms: number; solves?: number; n: number }

/** One line of the NDJSON stream returned by /api/solve, /api/pareto and /api/moo.
 *  /api/moo progress lines may carry the current front as [cost, gross] pairs. */
export type StreamEvent<T> =
  | { type: "progress"; stage: string; p: number; front?: [number, number][] }
  | { type: "result"; data: T }
  | { type: "error"; message: string };
