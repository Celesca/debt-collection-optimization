"use client";
// /data#phase2 — plain-language explainer of the multi-objective phase, built on the N = 30 benchmark fronts.
import type { ChartConfiguration, Plugin } from "chart.js";
import { useCallback } from "react";
import fronts from "@/data/phase2_n30_fronts.json";
import phase2 from "@/data/phase2_summary.json";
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
        <h2>3 · Why the weighted sum is blind to the court plans</h2>
        <ChartCanvas build={buildBlind} height={340} />
        <div className="prose">
          <p>The weighted sum turns two goals into one score, <code>w × recovery − (1 − w) × cost</code>, and solves the MILP
            for many values of <code>w</code> (we tried 101). Picture it as <b>pressing a straight ruler against the front</b>
            and tilting it: <code>w</code> sets the angle, and the plan the ruler touches first wins.</p>
          <p>A straight ruler can only touch the <b>outer corners</b> of the front. Inside a dent, the ruler always touches one of
            the two edges first. Here the edges are “no court, {kThb(W.jump_low)}” and “{wsm.find((p) => p[0] >= W.jump_high)?.[2]} court cases,
            {" "}{kThb(W.jump_high)}”. Every plan in between sits below the straight line joining them, so no weight ever picks it.</p>
          <p className="callout">Result at N = 30: the weighted sum returns {wsm.length} plans and jumps straight from {thb(W.jump_low)} to
            {" "}{thb(W.jump_high)}. It misses <b>{W.skipped} of the {W.total}</b> optimal plans, including every plan with {firstCourt[2]}–6 court cases. Those are exactly the plans a bank with a mid-sized budget would want.</p>
          <p><b>The fix is the ε-constraint method.</b> Instead of a ruler, use a <b>fence</b>: “spend at most ε, and recover as much as
            possible”. Moving the fence step by step (about 65 budget levels) finds the best plan at every budget, including
            inside the dent. This exact front is the answer key that every other method below is scored against. It costs one MILP per
            fence position: {secs(phase2.cohorts[0].exact_time_s)} at N = 30, {secs(phase2.cohorts[1].exact_time_s)} at N = 100 and
            {" "}{secs(phase2.cohorts[2].exact_time_s)} at N = 300.</p>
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
