"use client";
// /data#phase2 section 4: the three NSGA-II domain operators, each shown on a real N = 30 example
// computed with the same operators the simulator uses (src/lib/optimizer/trick-demos.ts).
import type { ChartConfiguration, Plugin } from "chart.js";
import { useCallback, useMemo } from "react";
import fronts from "@/data/phase2_n30_fronts.json";
import { css, kThb, sColor, thb } from "@/lib/format";
import { STRATEGIES } from "@/lib/optimizer/model";
import { type MooPlan, moEval } from "@/lib/optimizer/moo";
import { demoInstance, ruleChecks, trickDemos } from "@/lib/optimizer/trick-demos";
import { ChartCanvas, type ThemeColors } from "./LineChart";

const LETTER = ["N", "S", "C", "F", "A", "L"];
const NAME = ["none", "SMS", "call", "field visit", "agency", "court"];
const exact = fronts.exact.map((p) => ({ x: p[0], y: p[1] }));
const money = (v: number) => (v >= 1e6 ? "฿" + (v / 1e6).toFixed(2) + "M" : kThb(v));
const axes = (xMax: number) => ({
  x: { type: "linear" as const, min: 0, max: xMax, title: { display: true, text: "cost (฿)" }, ticks: { callback: (v: string | number) => kThb(+v) } },
  y: { min: 0, max: 1.5e6, title: { display: true, text: "recovery" }, ticks: { callback: (v: string | number) => money(+v) } },
});

export function NsgaTricks() {
  const I = useMemo(() => demoInstance(), []);
  const d = useMemo(() => trickDemos(), []);
  const ev = (a: number[]) => moEval(I, a);

  const startStats = (ps: MooPlan[]) => ({
    valid: ps.filter((p) => p.viol === 0).length,
    cheapest: Math.min(...ps.filter((p) => p.viol === 0).map((p) => p.cost)),
    court: ps.filter((p) => p.viol === 0 && p.legal > 0).length,
  });
  const rs = startStats(d.start.random), ss = startStats(d.start.stratified);

  return (
    <div className="stack">
      {/* ---------------- how plain NSGA-II works */}
      <div className="prose">
        <h3 style={{ marginTop: 4 }}>First: how plain NSGA-II works</h3>
      </div>
      <div className="flow">
        <div><b>1 · Start</b><span>Make 80 plans</span></div>
        <i>→</i>
        <div><b>2 · Make children</b><span>Mix two parent plans customer by customer, then randomly change a few customers</span></div>
        <i>→</i>
        <div><b>3 · Keep the best 80</b><span>Plans no other plan beats on both goals, spread along the curve</span></div>
        <i>↻</i>
        <div><b>Repeat 120 times</b><span>The kept plans are the trade-off curve</span></div>
      </div>
      <p className="callout"><b>Where it gets stuck:</b> every step changes <b>one customer at a time</b>. Court needs <b>at least 3
        customers at once</b> plus the ฿40,000 fee, so one-at-a-time changes keep breaking the rules. Each trick below fixes one
        part of that.</p>

      {/* ---------------- trick 1 */}
      <div className="trick">
        <h3>Trick 1 · Stratified start: begin with plans across the whole price range</h3>
        <p><b>Problem:</b> plain NSGA-II starts with plans where each customer’s strategy is picked at random. Most of them break a rule,
          and none of them is cheap. <b>Fix:</b> build the starting plans on purpose, from the cheapest possible plan up to court-heavy plans.</p>
        <div className="grid2">
          <StartChart title="Plain: random start" plans={d.start.random} color="--m-van" />
          <StartChart title="Trick: stratified start" plans={d.start.stratified} color="--m-n2" />
        </div>
        <table className="compare">
          <thead><tr><th>80 starting plans</th><th>Random start</th><th>Stratified start</th></tr></thead>
          <tbody>
            <tr><td>Valid plans (break no rule)</td><td>{rs.valid} of 80</td><td><b>{ss.valid} of 80</b></td></tr>
            <tr><td>Cheapest valid plan</td><td>{thb(rs.cheapest)}</td><td><b>{thb(ss.cheapest)}</b></td></tr>
            <tr><td>Valid plans without court</td><td>{rs.valid - rs.court}</td><td><b>{ss.valid - ss.court}</b></td></tr>
            <tr><td>Valid plans with court</td><td>{rs.court}</td><td><b>{ss.court}</b></td></tr>
          </tbody>
        </table>
        <p className="note">Filled dots are valid plans, hollow dots break a rule. The black line is the exact trade-off curve the search is trying to find.</p>
      </div>

      {/* ---------------- trick 2 */}
      {d.repair && (
        <div className="trick">
          <h3>Trick 2 · Repair: fix broken plans instead of throwing them away</h3>
          <p><b>Problem:</b> mixing and random changes often produce a plan that breaks a rule. Plain NSGA-II just ranks it low, so the
            work is wasted. <b>Fix:</b> repair it with simple rules: top 1–2 court cases up to 3 (or remove court), and move the least
            valuable customers off anything over its limit.</p>
          <StripLegend />
          <Strip title="Before repair" a={d.repair.before} plan={ev(d.repair.before)} />
          <Strip title="After repair" a={d.repair.after} plan={ev(d.repair.after)} prev={d.repair.before} />
          <RuleTable before={ruleChecks(I, d.repair.before)} after={ruleChecks(I, d.repair.after)} />
        </div>
      )}

      {/* ---------------- trick 3 */}
      {d.toggle && (
        <div className="trick">
          <h3>Trick 3 · Law-firm toggle: switch the whole court package on or off in one move</h3>
          <p><b>Problem:</b> to reach a court plan one change at a time, the search has to send one customer to court first, which breaks
            the 3-case minimum. Plain NSGA-II ranks that plan last and drops it. With repair (trick 2) it fares no better: repair can’t
            make 3 cases from 1, so it takes court back out. Either way the search is back where it started. <b>Fix:</b> in 12 % of
            children, flip the whole package: switch court on for 3–10 of the best eligible debts at once, or switch it off for all of them.</p>
          <StripLegend />
          <Strip title="Starting plan (no court)" a={d.toggle.base} plan={ev(d.toggle.base)} />
          <div className="paths">
            <div>
              <h4>One-customer move: send 1 customer to court</h4>
              <Strip title="After the move" a={d.toggle.oneMove} plan={ev(d.toggle.oneMove)} prev={d.toggle.base} />
              <Strip title="After repair" a={d.toggle.oneMoveRepaired} plan={ev(d.toggle.oneMoveRepaired)} prev={d.toggle.oneMove} />
              <p className="verdict bad">✗ 1 case breaks the 3-case minimum. Plain NSGA-II drops the plan, and repair takes court back
                out. Either way the search is back at the starting plan.</p>
            </div>
            <div>
              <h4>Trick: switch the law firm on</h4>
              <Strip title="After the toggle" a={d.toggle.toggled} plan={ev(d.toggle.toggled)} prev={d.toggle.base} />
              <p className="verdict ok">✓ {ev(d.toggle.toggled).legal} court cases at once: a valid court plan, on the other side of the
                cliff.</p>
            </div>
          </div>
          <JumpChart base={ev(d.toggle.base)} toggled={ev(d.toggle.toggled)} />
        </div>
      )}
    </div>
  );
}

/* ------------------------------------------------------------ pieces */

function StartChart({ title, plans, color }: { title: string; plans: MooPlan[]; color: string }) {
  const build = useCallback((t: ThemeColors): ChartConfiguration => {
    const c = css(color), xy = (ps: MooPlan[]) => ps.map((p) => ({ x: p.cost, y: p.gross }));
    return {
      type: "scatter",
      data: { datasets: [
        { type: "line", label: "Exact curve", data: exact, borderColor: t.ink, borderWidth: 1.5, pointRadius: 0 },
        { label: "Valid", data: xy(plans.filter((p) => p.viol === 0)), backgroundColor: c, borderColor: css("--panel"), borderWidth: 1, pointRadius: 4.5 },
        { label: "Breaks a rule", data: xy(plans.filter((p) => p.viol > 0)), backgroundColor: "transparent", borderColor: c, borderWidth: 1.5, pointRadius: 4.5 },
      ] },
      options: {
        maintainAspectRatio: false, animation: false, parsing: false, scales: axes(250_000),
        plugins: {
          title: { display: true, text: title, color: t.ink, font: { weight: "bold" } },
          legend: { labels: { boxWidth: 10, usePointStyle: true } },
          tooltip: { callbacks: { label: (x) => `${x.dataset.label}: ${thb(x.parsed.y ?? 0)} for ${thb(x.parsed.x ?? 0)}` } },
        },
      },
    };
  }, [plans, color, title]);
  return <div className="card" style={{ padding: 10 }}><ChartCanvas build={build} height={260} /></div>;
}

/** One plan as a strip of customers, one cell per customer (letter + strategy color); changed cells are outlined. */
function Strip({ title, a, plan, prev }: { title: string; a: number[]; plan: MooPlan; prev?: number[] }) {
  const changed = prev ? a.filter((k, i) => k !== prev[i]).length : 0;
  return (
    <div className="strip-wrap">
      <div className="strip-head">
        <b>{title}</b>
        <span>{thb(plan.cost)} cost · {thb(plan.gross)} recovery · {plan.legal} court</span>
        <span className={plan.viol === 0 ? "ok" : "bad"}>{plan.viol === 0 ? "✓ valid" : "✗ breaks a rule"}</span>
        {prev && <span className="muted">{changed} customer{changed === 1 ? "" : "s"} changed</span>}
      </div>
      <div className="strip" role="img" aria-label={`${title}: ${a.map((k) => NAME[k]).join(", ")}`}>
        {a.map((k, i) => (
          <div key={i} className={prev && prev[i] !== k ? "cell changed" : "cell"} title={`Customer ${i + 1}: ${STRATEGIES[k].name}`}>
            <i style={{ background: sColor(k) }} /><span>{LETTER[k]}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function StripLegend() {
  return (
    <div className="legend-row">
      {LETTER.map((l, k) => <span key={k}><span className="dot" style={{ background: sColor(k) }} />{l} = {NAME[k]}</span>)}
      <span><span className="dot outline" />outlined = changed</span>
    </div>
  );
}

function RuleTable({ before, after }: { before: ReturnType<typeof ruleChecks>; after: ReturnType<typeof ruleChecks> }) {
  return (
    <>
      <table className="compare">
        <thead><tr><th>Rule</th><th>Limit</th><th>Before</th><th>After</th></tr></thead>
        <tbody>
          {before.map((b, j) => (
            <tr key={b.label}>
              <td>{b.label}</td><td>{b.limit}</td>
              <td className={b.ok ? "" : "bad"}>{b.value} {b.ok ? "✓" : "✗"}</td>
              <td className={after[j].ok ? "ok" : "bad"}>{after[j].value} {after[j].ok ? "✓" : "✗"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

/** The toggle's jump across the law-firm cliff, drawn on the exact curve. */
function JumpChart({ base, toggled }: { base: MooPlan; toggled: MooPlan }) {
  const build = useCallback((t: ThemeColors): ChartConfiguration => {
    const arrow: Plugin = {
      id: "jump",
      afterDatasetsDraw(chart) {
        const { ctx, scales: { x, y } } = chart;
        const x0 = x.getPixelForValue(base.cost), y0 = y.getPixelForValue(base.gross);
        const x1 = x.getPixelForValue(toggled.cost), y1 = y.getPixelForValue(toggled.gross);
        ctx.save();
        ctx.strokeStyle = t.ink; ctx.fillStyle = t.ink; ctx.lineWidth = 1.5; ctx.setLineDash([5, 4]);
        ctx.beginPath(); ctx.moveTo(x0 + 8, y0 - 3); ctx.lineTo(x1 - 10, y1 + 3); ctx.stroke(); ctx.setLineDash([]);
        const ang = Math.atan2(y1 - y0, x1 - x0);
        ctx.beginPath(); ctx.moveTo(x1 - 8, y1 + 2);
        ctx.lineTo(x1 - 8 - 9 * Math.cos(ang - 0.4), y1 + 2 - 9 * Math.sin(ang - 0.4));
        ctx.lineTo(x1 - 8 - 9 * Math.cos(ang + 0.4), y1 + 2 - 9 * Math.sin(ang + 0.4)); ctx.fill();
        ctx.font = "12px sans-serif";
        ctx.fillText("one toggle", (x0 + x1) / 2 - 20, (y0 + y1) / 2 - 10);
        ctx.restore();
      },
    };
    return {
      type: "scatter", plugins: [arrow],
      data: { datasets: [
        { type: "line", label: "Exact curve", data: exact, borderColor: t.ink, borderWidth: 1.5, pointRadius: 0 },
        { label: "Starting plan (no court)", data: [{ x: base.cost, y: base.gross }], backgroundColor: css("--m-van"), borderColor: css("--panel"), borderWidth: 1.5, pointRadius: 7 },
        { label: `After toggle (${toggled.legal} court cases)`, data: [{ x: toggled.cost, y: toggled.gross }], backgroundColor: css("--m-n2"), borderColor: css("--panel"), borderWidth: 1.5, pointRadius: 7 },
      ] },
      options: {
        maintainAspectRatio: false, animation: false, parsing: false, scales: axes(250_000),
        plugins: {
          legend: { labels: { boxWidth: 10, usePointStyle: true } },
          tooltip: { callbacks: { label: (x) => `${x.dataset.label}: ${thb(x.parsed.y ?? 0)} for ${thb(x.parsed.x ?? 0)}` } },
        },
      },
    };
  }, [base, toggled]);
  return (
    <>
      <ChartCanvas build={build} height={260} />
      <p className="note">The toggle jumps from a plan with no court straight into the court region of the curve (from {kThb(base.cost)} to {kThb(toggled.cost)}).
        A one-customer move never gets there, because every intermediate step breaks the 3-case rule.</p>
    </>
  );
}
