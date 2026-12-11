"use client";
// /data#phase2 — plain-language explainer of the multi-objective phase, built on the N = 30 benchmark fronts.
import type { ChartConfiguration, Plugin } from "chart.js";
import { useCallback } from "react";
import fronts from "@/data/phase2_n30_fronts.json";
import phase2 from "@/data/phase2_summary.json";
import resultsN30 from "@/data/results_n30.json";
import { css, kThb, pct, secs, thb } from "@/lib/format";
import { DataTable } from "./DataTable";
import { ChartCanvas, type ThemeColors } from "./LineChart";

type P = number[]; // [cost, gross, legal cases]
const exact = fronts.exact as P[];
const wsm = fronts.wsm as P[];
const W = fronts.wsm_meta;

// The law-firm step on the exact front: best plan without court vs. the first plan with court.
const lastNoCourt = exact.filter((p) => p[2] === 0).at(-1)!;
const firstCourt = exact.find((p) => p[2] > 0)!;
const top = exact.at(-1)!;

// Section 3 example: A = weighted sum's last plan before the jump, B = cheapest court plan, C = weighted sum's first plan after the jump.
const A = wsm.find((p) => p[0] === W.jump_low)!;
const B = firstCourt;
const C = wsm.find((p) => p[0] === W.jump_high)!;
const ratio = (from: P, to: P) => (to[1] - from[1]) / (to[0] - from[0]);
const AB = ratio(A, B), BC = ratio(B, C);
const perBaht = (r: number) => (r < 1 ? `${Math.round(r * 100)} satang` : `฿${r.toFixed(2)}`);
const stepText = (from: P, to: P) => `+${thb(to[0] - from[0])} cost → +${thb(to[1] - from[1])} back (${perBaht(ratio(from, to))} per ฿1)`;
const ABC = [
  { plan: "A · no court", court: A[2], cost: A[0], gross: A[1], step: "—" },
  { plan: "B · a little court", court: B[2], cost: B[0], gross: B[1], step: stepText(A, B) },
  { plan: "C · a lot of court", court: C[2], cost: C[0], gross: C[1], step: stepText(B, C) },
];
const P1 = { cost: resultsN30.exact.cost, legal: resultsN30.exact.legal };
const COURT_RULES = [
  { rule: "฿40,000 retainer, paid once, whether 3 cases or 10", store: "Membership fee" },
  { rule: "฿8,000 + 2 % of the debt for every case", store: "Price of each item" },
  { rule: "At least 3 cases, or the law firm won’t take the job", store: "Minimum purchase to get in" },
  { rule: "At most 10 agency + court cases in total", store: "Most the store lets you buy" },
  { rule: "Only debts of ฿100,000 or more", store: "Only some items are sold there" },
];

const money = (v: number) => (v >= 1e6 ? "฿" + (v / 1e6).toFixed(2) + "M" : kThb(v));
const xy = (pts: number[][]) => pts.map((p) => ({ x: p[0], y: p[1] }));
const axes = {
  x: { type: "linear" as const, title: { display: true, text: "f₂ collection cost (฿)" }, ticks: { callback: (v: string | number) => kThb(+v) } },
  y: { title: { display: true, text: "f₁ gross recovery" }, ticks: { callback: (v: string | number) => money(+v) } },
};

/** Shades the cost range the weighted sum jumps over. */
const blindBand: Plugin<"line"> = {
  id: "blindBand",
  beforeDatasetsDraw(chart) {
    const { ctx, chartArea: a, scales } = chart;
    const x0 = scales.x.getPixelForValue(W.jump_low), x1 = scales.x.getPixelForValue(W.jump_high);
    ctx.save();
    ctx.fillStyle = css("--blind");
    ctx.fillRect(x0, a.top, x1 - x0, a.bottom - a.top);
    ctx.fillStyle = css("--m-wsm");
    ctx.font = "12px sans-serif";
    ctx.fillText("weighted sum never lands here", x0 + 8, a.top + 16);
    // Phase I budget line
    const xb = scales.x.getPixelForValue(150_000);
    ctx.strokeStyle = css("--ink");
    ctx.setLineDash([4, 4]);
    ctx.beginPath(); ctx.moveTo(xb, a.top + 24); ctx.lineTo(xb, a.bottom); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = css("--ink");
    ctx.fillText("Phase I budget ฿150k", xb + 6, a.bottom - 8);
    // A, B, C labels
    ctx.font = "bold 13px sans-serif";
    for (const [label, p] of [["A", A], ["B", B], ["C", C]] as const) {
      ctx.fillText(label, scales.x.getPixelForValue(p[0]) + 6, scales.y.getPixelForValue(p[1]) - 8);
    }
    ctx.restore();
  },
};

export function Phase2Tab() {
  const n30 = phase2.cohorts[0];
  const plainHr = n30.summary["NSGA-II (Vanilla)"]!.hr.mean;
  const n2Hr = n30.summary["NSGA-II"].hr.mean;

  const buildBlind = useCallback((t: ThemeColors): ChartConfiguration => ({
    type: "line",
    data: { datasets: [
      { label: `Exact ε-constraint front (${exact.length} plans)`, data: xy(exact), borderColor: t.ink, backgroundColor: t.ink, pointRadius: 2.5, borderWidth: 1.4 },
      { label: `Weighted sum (${wsm.length} plans)`, data: xy(wsm), borderColor: css("--m-wsm"), backgroundColor: css("--m-wsm"), showLine: false, pointStyle: "rect", pointRadius: 5 },
    ] },
    options: { maintainAspectRatio: false, animation: false, parsing: false, scales: axes, plugins: { legend: { labels: { boxWidth: 12 } } } },
    plugins: [blindBand as Plugin],
  }), []);

  const buildTricks = useCallback((t: ThemeColors): ChartConfiguration => ({
    type: "line",
    data: { datasets: [
      { label: "Exact front", data: xy(exact), borderColor: t.ink, pointRadius: 0, borderWidth: 1.4, borderDash: [5, 4] },
      { label: "Plain NSGA-II", data: xy(fronts.median.vanilla), borderColor: css("--m-van"), backgroundColor: css("--m-van"), showLine: false, pointRadius: 2.5 },
      { label: "NSGA-II + 3 tricks", data: xy(fronts.median.nsga2), borderColor: css("--m-n2"), backgroundColor: css("--m-n2"), showLine: false, pointRadius: 2.5 },
    ] },
    options: { maintainAspectRatio: false, animation: false, parsing: false, scales: axes, plugins: { legend: { labels: { boxWidth: 12 } } } },
  }), []);

  const methods = ["NSGA-II (Vanilla)", "NSGA-II", "NSGA-III", "MOSA"] as const;
  const rows = phase2.cohorts.flatMap((c) => methods.filter((m) => m in c.summary).map((m) => {
    const s = c.summary[m as keyof typeof c.summary]!;
    return { N: c.N, method: m === "NSGA-II (Vanilla)" ? "NSGA-II plain (no tricks)" : m, hr: s.hr.mean, sd: s.hr.std, time: s.time_s.mean, exactTime: c.exact_time_s };
  }));

  return (
    <div className="stack">
      <div className="kpis">
        <div className="kpi"><span>Exact trade-off front</span><b>{exact.length} plans</b><em>ε-constraint MILP, N = 30</em></div>
        <div className="kpi"><span>Weighted sum misses</span><b>{W.skipped} of {W.total}</b><em>every plan with a few court cases</em></div>
        <div className="kpi"><span>Plain NSGA-II</span><b>{pct(plainHr * 100, 1)}</b><em>of the exact front (hypervolume)</em></div>
        <div className="kpi"><span>NSGA-II + 3 tricks</span><b>{pct(n2Hr * 100, 1)}</b><em>of the exact front (hypervolume)</em></div>
      </div>

      <div className="card prose">
        <h2>1 · The idea in one minute</h2>
        <p>Phase I asked: <i>with a ฿150,000 budget, what is the single best plan?</i> Phase II drops the fixed budget and asks the
          bank’s real question: <b>how much more money do we get back for every extra baht we spend?</b></p>
        <p>So there are two goals that pull against each other:</p>
        <ul>
          <li><b>f₁, get back as much as possible</b>: total expected recovery.</li>
          <li><b>f₂, spend as little as possible</b>: total collection cost, including the law-firm fee.</li>
        </ul>
        <p>No single plan wins on both. Instead we look for the <b>Pareto front</b>, the menu of plans where you cannot recover
          more without spending more. Any plan off the front is a bad deal, because another plan recovers at least as much for
          less. Management then picks a point on the menu. The rest of this tab is about <b>how to find that menu
          correctly</b>.</p>
      </div>

      <div className="card prose">
        <h2>2 · The legal case: an all-or-nothing package</h2>
        <p>Five of the six strategies are priced <b>per customer</b>, so you can add them one at a time. Legal action is different.
          To use court <b>at all</b>, the bank must:</p>
        <ul>
          <li>pay the law firm a <b>฿40,000 retainer</b> up front,</li>
          <li>send it <b>at least 3 cases</b> (each ฿8,000 + 2 % of the debt), and</li>
          <li>send only debts of <b>฿100,000 or more</b>.</li>
        </ul>
        <p>So court is a package you switch on or off as a whole, not a dial. On the exact front that shows up as a cliff:</p>
        <ul>
          <li>Best plan <b>without</b> court: cost {thb(lastNoCourt[0])}, recovery {thb(lastNoCourt[1])}.</li>
          <li>Cheapest plan <b>with</b> court ({firstCourt[2]} cases): cost {thb(firstCourt[0])}, recovery {thb(firstCourt[1])}.</li>
        </ul>
        <p>That is <b>{thb(firstCourt[0] - lastNoCourt[0])} more spending for only {thb(firstCourt[1] - lastNoCourt[1])} more
          recovery</b>. The first court plans are barely worth it. Once the fee is paid, though, each extra court case adds a lot,
          and the front climbs again to {money(top[1])} at {kThb(top[0])} ({top[2]} cases).</p>
        <p>In shape terms the front has a <b>dent</b> (it is <i>non-convex</i>): a flat stretch, then a steep climb. This dent breaks
          any method that only moves one customer at a time or only sees the overall trend:</p>
        <ul>
          <li><b>Greedy (Phase I)</b> moves one customer at a time, and a single court case never pays for the ฿40k fee, so
            Greedy never uses court.</li>
          <li><b>Simulated annealing that starts too cold (Phase I)</b> cannot cross the barrier either.</li>
          <li><b>Weighted sum (Phase II)</b> skips the whole dent (section 3).</li>
          <li><b>Plain NSGA-II (Phase II)</b> rarely builds a valid court plan by chance (section 4).</li>
        </ul>
      </div>

      <div className="card">
        <h2>3 · Why the weighted sum can’t see the court plans</h2>

        <div className="prose">
          <h3 style={{ marginTop: 18 }}>Step 1 · How court is priced</h3>
          <p>Think of court like a warehouse store with a membership fee:</p>
        </div>
        <DataTable rows={COURT_RULES} columns={[
          { key: "rule", label: "Court rule" },
          { key: "store", label: "Store comparison" },
        ]} />

        <div className="prose">
          <h3 style={{ marginTop: 18 }}>Step 2 · Three real plans from the N = 30 front</h3>
        </div>
        <DataTable rows={ABC} columns={[
          { key: "plan", label: "Plan", render: (r) => <b>{r.plan}</b> },
          { key: "court", label: "Court cases", num: true, render: (r) => r.court },
          { key: "cost", label: "Cost", num: true, render: (r) => thb(r.cost) },
          { key: "gross", label: "Recovery", num: true, render: (r) => thb(r.gross) },
          { key: "step", label: "Step from the plan above" },
        ]} />
        <div className="prose">
          <ul>
            <li><b>A → B is a terrible step.</b> Most of the extra money goes on the ฿40,000 fee, and only 3 cases use it.</li>
            <li><b>B → C is an excellent step.</b> The fee is already paid, so every extra case is good value.</li>
          </ul>

          <h3 style={{ marginTop: 18 }}>Step 3 · What the weighted sum does</h3>
          <p>It gives every plan one score: <b>recovery − (a penalty for every baht spent)</b>. Changing the weight only changes how
            big the penalty is. The plan with the highest score wins.</p>
          <ul>
            <li><b>Big penalty</b> (spending feels expensive): the A → B step returns only {perBaht(AB)} per baht, so <b>A wins</b>.</li>
            <li><b>Small penalty</b> (spending feels cheap): any penalty small enough for B to beat A is also small enough for C to beat B,
              because B → C returns {perBaht(BC)} per baht. So <b>C wins</b>.</li>
          </ul>
          <p className="callout"><b>No weight ever makes B the winner.</b> B is a bad place to stop: you paid the expensive fee but don’t use it
            enough yet. The weighted sum only ever answers “no court” (A) or “a lot of court” (C), like a shopper who only thinks in
            value-for-money and says either “don’t join the store” or “join and buy a lot”, never “join and buy a little”.</p>

          <h3 style={{ marginTop: 18 }}>Step 4 · Why this matters</h3>
          <p>A bank with a budget between {kThb(A[0])} and {kThb(C[0])} can’t afford C. For that bank, plans with a few court cases are not bad
            deals. They are <b>the best it can do</b>.</p>
          <p className="callout"><b>Our own Phase I budget lands right in the blind range.</b> With ฿150,000, the Phase I optimum costs {thb(P1.cost)} and
            uses <b>{P1.legal} court cases</b>, and the best Phase II plan at that budget also uses {P1.legal}. But the weighted sum offers no plan
            at all between {thb(A[0])} and {thb(C[0])}, so it has nothing to offer a bank with the Phase I budget. In total it misses
            {" "}<b>{W.skipped} of the {W.total}</b> best plans.</p>
        </div>

        <ChartCanvas build={buildBlind} height={340} />
        <p className="note">Black line: the exact front. Red squares: what the weighted sum finds. Shaded: the range it jumps over, with
          plans A, B, C and the Phase I budget marked.</p>

        <div className="prose">
          <h3 style={{ marginTop: 18 }}>The fix · ε-constraint</h3>
          <p>ε-constraint doesn’t compare value-for-money. It asks one question per budget: <b>“with at most ε baht, what is the most I can
            recover?”</b> At ε = ฿150,000 the answer is a plan with {P1.legal} court cases, even though such a plan never wins on value-for-money. Asking this
            at about 65 budgets gives every plan on the front, including the middle ones. This exact front is the answer key the methods below
            are scored against. It costs one MILP per budget: {secs(phase2.cohorts[0].exact_time_s)} at N = 30, {secs(phase2.cohorts[1].exact_time_s)} at
            {" "}N = 100 and {secs(phase2.cohorts[2].exact_time_s)} at N = 300.</p>
          <p className="callout" style={{ fontSize: 14 }}><b>In one sentence:</b> the weighted sum picks the best value-for-money plan, so it skips
            any plan that is only best for a fixed budget, and the court plans are exactly those plans because of the ฿40k fee.</p>
        </div>
      </div>

      <div className="card">
        <h2>4 · The NSGA-II trick: teach the search about the law firm</h2>
        <div className="prose">
          <p><b>Plain NSGA-II</b> keeps a population of plans and repeats three steps: it mixes two parent plans customer by
            customer (crossover), randomly changes a few customers (mutation), and keeps the plans that are not beaten on both
            goals, preferring ones that are spread out along the front. In one run it returns a whole front, not just one plan.</p>
          <p>The problem is the law-firm package. A random change puts <b>one</b> customer into court, which breaks the 3-case
            minimum and gives an invalid plan. A random change that takes one customer <b>out</b> of a 3-case court plan breaks it
            too. Plain NSGA-II therefore stumbles around the cliff and rarely reaches the plans with many court cases. We added three tricks:</p>
          <ol>
            <li><b>Stratified start.</b> Do not start from random plans. Seed the first population across the whole cost range: the
              cheapest possible plan, an all-SMS/call plan, then mixes that grow from cheap to court-heavy (the chance of court rises
              from 20 % to 80 %). From generation 1 there are already plans on both sides of the cliff.</li>
            <li><b>Repair.</b> When crossover or mutation produces a broken plan, fix it instead of throwing it away. If it has 1 or 2
              court cases, top it up to 3 or remove court entirely. If it breaks the 10-case agency/court cap, the 5 visits or the
              call hours, downgrade the customers whose downgrade loses the least money.</li>
            <li><b>Law-firm toggle</b> (12 % of children). Flip the <b>whole package</b> in one move. Turning it on puts between 3 and
              10 of the best eligible debts into court together. Turning it off moves every court case to call, agency or SMS. This is
              the move that jumps over the cliff, which one-customer-at-a-time moves cannot do.</li>
          </ol>
          <p>We also keep an archive of the best valid plans found so far, so good plans are not lost between generations.</p>
        </div>
        <ChartCanvas build={buildTricks} height={320} />
        <p className="note">Median-seed run at N = 30. Plain NSGA-II tops out at {money(Math.max(...fronts.median.vanilla.map((p) => p[1])))} while
          {" "}NSGA-II with the tricks reaches {money(Math.max(...fronts.median.nsga2.map((p) => p[1])))} (exact best {money(top[1])}). Without the
          toggle, the search cannot assemble the 8–10-case court plans at the top end.</p>
      </div>

      <div className="card">
        <h2>5 · Results (10 seeds per method)</h2>
        <DataTable rows={rows} columns={[
          { key: "N", label: "N", num: true, render: (r) => r.N },
          { key: "method", label: "Method" },
          { key: "hr", label: "Share of exact front (HR)", num: true, render: (r) => `${pct(r.hr * 100, 1)} ± ${pct(r.sd * 100, 1)}` },
          { key: "time", label: "Time per run", num: true, render: (r) => secs(r.time) },
          { key: "exactTime", label: "Exact front time", num: true, render: (r) => secs(r.exactTime) },
        ]} />
        <div className="prose">
          <p><b>HR (hypervolume ratio)</b> is how much of the area under the exact front a method covers: 100 % means it found the
            exact front.</p>
          <ul>
            <li><b>The tricks matter.</b> Plain NSGA-II reaches {pct(plainHr * 100, 1)} and NSGA-II with the tricks reaches {pct(n2Hr * 100, 1)} at N = 30.</li>
            <li><b>NSGA-II vs NSGA-III: a tie on coverage.</b> The Wilcoxon test on HR gives p = {phase2.wilcoxon.n2_n3_hr.toFixed(2)}, so no
              significant difference. NSGA-II is slightly closer to the front on GD (p = {phase2.wilcoxon.n2_n3_gd.toFixed(3)}).</li>
            <li><b>MOSA is clearly worse</b> than both NSGA variants (p ≈ {phase2.wilcoxon.n2_mosa_hr.toExponential(0)}), and slower.</li>
            <li><b>Bigger portfolios are harder.</b> HR drops to about 94 % at N = 300, while the exact front takes {secs(phase2.cohorts[2].exact_time_s)}.
              The evolutionary methods trade a few percent of quality for a whole front in about 4 s.</li>
          </ul>
        </div>
      </div>

      <div className="card prose">
        <h2>Say it in 30 seconds</h2>
        <p className="callout" style={{ fontSize: 14 }}>“We stopped fixing the budget and asked for the whole trade-off between recovery and cost.
          The law firm is an all-or-nothing package (฿40k fee, at least 3 cases), so the trade-off curve has a dent. The classic
          weighted sum can’t see inside a dent; it skipped {W.skipped} of {W.total} optimal plans, exactly the ones with a few court cases. The
          ε-constraint method fixes that by capping the budget step by step, and gives us the exact answer key. Then we built NSGA-II
          with three tricks (spread-out start, repair, and a move that switches the whole law firm on or off), and it recovers
          {" "}{pct(n2Hr * 100, 1)} of the exact front, against {pct(plainHr * 100, 1)} without the tricks.”</p>
      </div>
    </div>
  );
}
