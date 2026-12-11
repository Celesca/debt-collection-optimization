import type { Metadata } from "next";

export const metadata: Metadata = { title: "Model & API · Debt Collection Optimizer" };

export default function About() {
  return (
    <>
      <header className="pagehead">
        <div>
          <h1>Model, algorithms &amp; API</h1>
          <p>What is optimised, which methods solve it, and how this site runs them.</p>
        </div>
      </header>
      <main className="page prose">
        <h2 className="section-title">Problem</h2>
        <p>Each delinquent account <i>i</i> gets exactly one collection strategy <i>k</i> ∈ {"{"}none, SMS/LINE, call center, field visit, agency, legal{"}"}.
          Binary <code>x[i,k]</code> = 1 if account <i>i</i> gets strategy <i>k</i>; binary <code>y</code> = 1 if the law firm is engaged.</p>
        <ul>
          <li><b>Single objective</b> — maximise expected net recovery Σ (E[R<sub>ik</sub>](1 − φ<sub>k</sub>) − c<sub>ik</sub>) x<sub>ik</sub> − F·y.</li>
          <li><b>Constraints</b> — one strategy per account; budget (incl. retainer F·y); call-center hours; field-visit slots; agency + legal cap;
            x<sub>i,legal</sub> ≤ y; at least L legal cases if y = 1; legal only for balances ≥ ฿100k; no “none” for DPD ≥ 90.</li>
          <li><b>Multi-objective (Phase II)</b> — maximise gross recovery f<sub>1</sub> and minimise cost f<sub>2</sub> (incl. the retainer). The budget becomes a trade-off instead of a constraint; the other limits stay.</li>
          <li><b>Size</b> — at N = 30 there are ≈ 5.5 × 10<sup>21</sup> feasible-by-eligibility plans, far above the course minimum of 3 × 10<sup>6</sup>.</li>
        </ul>

        <h2 className="section-title">Methods (all real, all run on the server)</h2>
        <ul>
          <li><b>Exact MILP — HiGHS</b> (branch-and-bound + cuts). The traditional mathematical-programming method and the reference optimum. Its LP relaxation gives the upper bound and shadow prices.</li>
          <li><b>Greedy</b> — best value-per-baht upgrades, run twice: from the cheapest plan and from a start that opens the law firm as one bundle (retainer + L best cases). Gap ≈ 0.8% at N = 30 (it was 15.6% when the law firm could only be opened one case at a time).</li>
          <li><b>Genetic Algorithm</b> — population 120, 400 generations, tournament(3), uniform crossover p<sub>c</sub> = 0.9, mutation 1.5/N, elitism 2, penalty for constraint violation.</li>
          <li><b>Simulated Annealing</b> — 60,000 iterations, T<sub>0</sub> = 10<sup>6</sup>, α = 0.99975, flip + swap moves, same penalty.</li>
        </ul>
        <h2 className="section-title">Phase II methods (Simulator → Phase II tab)</h2>
        <ul>
          <li><b>Exact ε-constraint</b> — max f<sub>1</sub> subject to f<sub>2</sub> ≤ ε with HiGHS over the report grid of about 65 budget levels; the reference front PF*.</li>
          <li><b>Weighted sum</b> — max w·f<sub>1</sub> − (1 − w)·f<sub>2</sub> (normalised) over up to 101 weights. It only reaches the convex hull, so it skips the plans just after the law-firm step (21 of 50 at N = 30).</li>
          <li><b>NSGA-II</b> (Deb et al. 2002), <b>NSGA-III</b> (Deb &amp; Jain 2014, 25 reference directions) and <b>MOSA</b> (archived multi-objective SA) with three domain operators: stratified starting plans, a resource repair step, and a 12% move that opens or closes the law firm as one bundle. <b>NSGA-II plain</b> has none of them.</li>
          <li><b>Quality measures</b> — hypervolume ratio HR (nadir 1.05, 1.05), IGD, spacing; K-means (k by silhouette) turns the exact front into plan tiers.</li>
        </ul>
        <p>The course asks for a math-programming method <i>and</i> a meta-heuristic “such as GA or SA”. This project implements both meta-heuristics and compares them:
          in Phase I, over 18 paired runs (6 cohorts × 3 seeds) SA had the smaller gap in 16, tied in 1 and lost 1 (mean gap 0.72% vs 1.82%, Wilcoxon p = 0.00035). GA is kept as the comparison meta-heuristic.</p>
        <p className="note">The TypeScript solvers are a port of <code>src/optimizer.py</code>; automated tests check that the server reproduces the Python optimum (฿1,099,661.34 at N = 30) and the N = 100 / 300 optima.
          GA/SA use a different random generator than numpy, so individual seeded runs differ from the Python runs while the statistics are comparable.</p>

        <h2 className="section-title">Architecture</h2>
        <pre><code>{`Browser (Next.js page)                 Server (Next.js route handlers, Node)
  Simulator form  ── POST /api/solve ──▶ parseInput → buildInstance
                  ◀── NDJSON progress ──  HiGHS MILP + LP duals, Greedy, GA, SA
  Phase II tab    ── POST /api/moo ────▶ one method per request: ε-constraint, weighted sum,
                  ◀── NDJSON + front ──   NSGA-II (plain / tuned), NSGA-III, MOSA
  Data page       ── GET  /api/data/* ─▶ datasets exported by the Python pipeline`}</code></pre>

        <h2 className="section-title">API</h2>
        <ul>
          <li><code>POST /api/solve</code> — body <code>{"{ cfg, strategies, ga, sa }"}</code> (all optional, defaults = report instance). Streams NDJSON lines <code>{"{type:\"progress\"}"}</code> then one <code>{"{type:\"result\"}"}</code>.</li>
          <li><code>POST /api/moo</code> — body <code>{"{ cfg, strategies, method, settings, ref }"}</code> with <code>method</code> one of <code>exact</code>, <code>wsm</code>, <code>nsga2_plain</code>, <code>nsga2</code>, <code>nsga3</code>, <code>mosa</code>. Progress lines carry the current front as <code>[cost, gross]</code> pairs; the result is the final front with every plan’s assignment. <code>wsm</code> needs <code>ref</code> (the exact front).</li>
          <li><code>POST /api/pareto</code> — same body as <code>/api/solve</code>; a quick 21-point ε-constraint front.</li>
          <li><code>GET /api/data</code> — dataset index; <code>GET /api/data/&lt;name&gt;</code> JSON, <code>?format=csv</code> for tables.</li>
        </ul>
        <pre><code>{`curl -N -X POST https://<your-app>.vercel.app/api/solve \\
  -H 'content-type: application/json' -d '{"cfg":{"n":100,"budget":500000}}'`}</code></pre>

        <h2 className="section-title">Data</h2>
        <p>Real defaulted LendingClub loans (Kaggle), a recovery model trained on 260,640 of them, and a 300-account baht portfolio. The full pipeline is on <a href="/data#pipeline">Data → Source &amp; pipeline</a>.</p>

        <h2 className="section-title">Assumptions</h2>
        <p>Strategy lifts (×0.3 … ×2.3) and baht costs are assumptions you can change in the simulator. DPD and phone reachability are synthetic, because LendingClub does not record them.</p>
      </main>
    </>
  );
}
