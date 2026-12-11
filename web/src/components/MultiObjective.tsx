"use client";
// Phase II tab: multi-objective trade-off (max gross recovery f1, min cost f2).
// Each method runs on the server through POST /api/moo; progress lines stream the current front so the chart fills in live.
import type { ChartConfiguration, Plugin } from "chart.js";
import { useCallback, useMemo, useState } from "react";
import { postStream } from "@/lib/client-stream";
import { css, kThb, ms, sColor, thb } from "@/lib/format";
import { type Config, K, STRATEGIES, type Strategy, buildInstance } from "@/lib/optimizer/model";
import { type FrontPoint, type Tiers, blindSpot, frontMetrics, kmeansTiers } from "@/lib/optimizer/moo-metrics";
import type { MooMethod, MooPlanOut, MooResponse, MooSettings } from "@/lib/optimizer/types";
import phase2 from "@/data/phase2_summary.json";
import { DataTable } from "./DataTable";
import { ChartCanvas, type ThemeColors } from "./LineChart";

export const MOO_METHODS: { id: MooMethod; name: string; short: string; color: string; note: string; exact?: boolean; style: string }[] = [
  { id: "exact", name: "Exact ε-constraint", short: "Exact PF*", color: "--ink", note: "reference", exact: true, style: "circle" },
  { id: "wsm", name: "Weighted sum (MILP)", short: "Weighted sum", color: "--m-wsm", note: "ablation", exact: true, style: "rect" },
  { id: "nsga2_plain", name: "NSGA-II plain", short: "NSGA-II plain", color: "--m-van", note: "no domain tricks", style: "triangle" },
  { id: "nsga2", name: "NSGA-II", short: "NSGA-II", color: "--m-n2", note: "+ 3 tricks", style: "circle" },
  { id: "nsga3", name: "NSGA-III", short: "NSGA-III", color: "--m-n3", note: "+ 3 tricks", style: "crossRot" },
  { id: "mosa", name: "MOSA", short: "MOSA", color: "--m-mosa", note: "+ 3 tricks", style: "rectRot" },
];
/** ฿625 · ฿9,350 · ฿110k · ฿1.37M */
const money = (v: number) => (Math.abs(v) >= 1e6 ? "฿" + (v / 1e6).toFixed(2) + "M" : Math.abs(v) >= 1e4 ? kThb(v) : thb(v));
const meta = (id: MooMethod) => MOO_METHODS.find((m) => m.id === id)!;
const SEARCHES: MooMethod[] = ["nsga2_plain", "nsga2", "nsga3", "mosa"];
type Pts = [number, number][];
const toPts = (pairs: Pts): FrontPoint[] => pairs.map(([cost, gross]) => ({ cost, gross }));

export interface MooResult {
  n: number;
  fronts: Partial<Record<MooMethod, MooPlanOut[]>>;
  ms: Partial<Record<MooMethod, number>>;
  solves?: number;
}

/** All Phase II state; the Simulator renders the controls in its sidebar and the results in its main column. */
export function useMoo(cfg: Config, strategies: Strategy[]) {
  const [checked, setChecked] = useState<Record<MooMethod, boolean>>({ exact: true, wsm: true, nsga2_plain: true, nsga2: true, nsga3: true, mosa: true });
  // report defaults depend on N (120 gens / 32k MOSA steps at N = 30, 150 / 36k above); user edits override them
  const big = cfg.n > 30;
  const [overrides, setOverrides] = useState<Partial<MooSettings>>({});
  // above N = 100 the quick ε grid keeps the exact sweep well inside the 60 s server limit
  const settings: MooSettings = { seed: 0, pop: 80, gens: big ? 150 : 120, iters: big ? 36_000 : 32_000, grid: cfg.n > 100 ? "quick" : "full", weights: 51, ...overrides };
  const setSettings = (s: MooSettings) => setOverrides(s);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState<React.ReactNode>("Each method runs on the server. Press Run trade-off comparison.");
  const [live, setLive] = useState<Partial<Record<MooMethod, Pts>>>({});
  const [hist, setHist] = useState<Partial<Record<MooMethod, { x: number; y: number }[]>>>({});
  const [result, setResult] = useState<MooResult | null>(null);
  const [picked, setSel] = useState<{ mid: MooMethod; i: number } | null>(null);

  async function run() {
    const jobs = MOO_METHODS.filter((m) => checked[m.id]).map((m) => m.id);
    if (!jobs.length) { setStatus(<span className="bad">Pick at least one method.</span>); return; }
    if (checked.wsm && !checked.exact) { setStatus(<span className="bad">The weighted sum needs the exact front: tick Exact ε-constraint too.</span>); return; }
    setBusy(true); setLive({}); setHist({}); setResult(null); setSel(null); setProgress(0.01);
    const res: MooResult = { n: cfg.n, fronts: {}, ms: {} };
    let ref: Pts = [];
    try {
      for (const [j, id] of jobs.entries()) {
        const share = 1 / jobs.length, refPts = toPts(ref);
        setStatus(`${meta(id).name}…`);
        const r = await postStream<MooResponse>("/api/moo", { cfg, strategies, method: id, settings, ref }, (stage, p, front) => {
          setStatus(stage); setProgress((j + p) * share);
          if (!front) return;
          setLive((l) => ({ ...l, [id]: front }));
          if (refPts.length && !meta(id).exact && front.length) {
            const hr = frontMetrics(toPts(front), refPts).hr;
            setHist((h) => ({ ...h, [id]: [...(h[id] ?? []), { x: p * 100, y: hr }] }));
          }
        });
        res.fronts[id] = r.front; res.ms[id] = r.ms;
        res.n = r.n;
        if (id === "exact") { ref = r.front.map((q) => [q.cost, q.gross]); res.solves = r.solves; }
        setLive((l) => ({ ...l, [id]: r.front.map((q) => [q.cost, q.gross] as [number, number]) }));
      }
      setResult(res); setProgress(1);
      setStatus(<><span className="ok">Done</span> on the server · {res.n} accounts · {jobs.length} methods compared.</>);
    } catch (e) {
      setStatus(<span className="bad">{(e as Error).message}</span>);
    } finally { setBusy(false); }
  }

  // derived results
  const derived = useMemo(() => {
    if (!result) return null;
    const exact = result.fronts.exact;
    const ref: FrontPoint[] = exact?.length ? exact
      : SEARCHES.flatMap((id) => result.fronts[id] ?? []).filter((p, _, all) => !all.some((q) => q.gross >= p.gross && q.cost <= p.cost && (q.gross > p.gross || q.cost < p.cost)));
    const metrics = Object.fromEntries((Object.keys(result.fronts) as MooMethod[]).map((id) => [id, frontMetrics(result.fronts[id]!, ref)]));
    const blind = result.fronts.wsm && exact ? blindSpot(result.fronts.wsm, exact) : null;
    const tierSource: MooMethod | undefined = exact?.length ? "exact"
      : SEARCHES.filter((id) => result.fronts[id]?.length).sort((a, b) => metrics[b].hr - metrics[a].hr)[0];
    const tiers = tierSource ? kmeansTiers(result.fronts[tierSource]!) : null;
    return { ref, refIsExact: Boolean(exact?.length), metrics, blind, tierSource, tiers };
  }, [result]);

  // until the user picks a plan, show tier 2 (the cheap "calls + agency" plan in the report)
  const sel = picked ?? (derived?.tiers && derived.tierSource
    ? { mid: derived.tierSource, i: derived.tiers.reps[Math.min(1, derived.tiers.reps.length - 1)].index } : null);

  return { checked, setChecked, settings, setSettings, busy, progress, status, live, hist, result, derived, sel, setSel, run };
}
export type Moo = ReturnType<typeof useMoo>;

// ------------------------------------------------------------ sidebar
export function MooControls({ moo }: { moo: Moo }) {
  const { checked, setChecked, settings: s, setSettings } = moo;
  const set = (patch: Partial<MooSettings>) => setSettings({ ...s, ...patch });
  return (
    <>
      <div className="card">
        <h2>Methods to compare</h2>
        <div className="methods">
          {MOO_METHODS.map((m) => (
            <label key={m.id}>
              <input type="checkbox" checked={checked[m.id]} onChange={(ev) => setChecked({ ...checked, [m.id]: ev.target.checked })} />
              <span className="dot" style={{ background: `var(${m.color})` }} />{m.name}<small>{m.note}</small>
            </label>
          ))}
        </div>
        <details>
          <summary>Search settings</summary>
          <Num label="Random seed" value={s.seed} step={1} onChange={(v) => set({ seed: v })} />
          <Num label="NSGA population" value={s.pop} step={10} onChange={(v) => set({ pop: v })} />
          <Num label="NSGA generations" value={s.gens} step={10} onChange={(v) => set({ gens: v })} hint="Report: 120 at N = 30, 150 at N ≥ 100." />
          <Num label="MOSA iterations" value={s.iters} step={1000} onChange={(v) => set({ iters: v })} hint="Report: 32,000 at N = 30, 36,000 at N ≥ 100." />
          <div className="field">
            <label htmlFor="mo_grid">ε grid</label>
            <select id="mo_grid" value={s.grid} onChange={(ev) => set({ grid: ev.target.value as MooSettings["grid"] })}>
              <option value="full">Report (≈ 65 levels)</option>
              <option value="quick">Quick (≈ 30 levels)</option>
            </select>
          </div>
          <Num label="Weighted-sum weights" value={s.weights} step={1} onChange={(v) => set({ weights: v })} />
          <p className="note">Domain tricks: stratified starting plans, a resource repair step, and a 12% move that opens or closes the law firm as one bundle.</p>
        </details>
      </div>
      <div className="card">
        <div className="btns" style={{ marginTop: 0 }}>
          <button className="primary" onClick={moo.run} disabled={moo.busy}>Run trade-off comparison</button>
        </div>
        <div className="progress"><i style={{ width: `${(moo.progress * 100).toFixed(0)}%` }} /></div>
        <div className="status">{moo.status}</div>
      </div>
    </>
  );
}

function Num({ label, value, step, onChange, hint }: { label: string; value: number; step: number; onChange: (v: number) => void; hint?: string }) {
  return (
    <div className="field">
      <label>{label}</label>
      <input type="number" step={step} value={value} onChange={(ev) => onChange(+ev.target.value)} />
      {hint && <small>{hint}</small>}
    </div>
  );
}

// ------------------------------------------------------------ main column
export function MooResults({ moo, cfg, strategies, phase1 }: { moo: Moo; cfg: Config; strategies: Strategy[]; phase1?: FrontPoint }) {
  const { result, derived, sel, setSel, live, hist } = moo;
  const exact = result?.fronts.exact;
  const searchesRun = SEARCHES.filter((id) => derived?.metrics[id]);
  const bestSearch = searchesRun.reduce<MooMethod | null>((b, id) => (!b || derived!.metrics[id].hr > derived!.metrics[b].hr ? id : b), null);
  const plans = sel && result?.fronts[sel.mid];
  const plan = plans?.[sel!.i];
  const onPick = useCallback((mid: MooMethod, i: number) => { if (result?.fronts[mid]) setSel({ mid, i }); }, [result, setSel]);
  const selPt = useMemo(() => (plan ? { cost: plan.cost, gross: plan.gross } : null), [plan]);

  return (
    <section className="stack">
      <div className="kpis">
        {result && derived ? (
          <>
            {exact?.length ? <Kpi label="Exact optimal plans" value={String(exact.length)} sub={`${result.solves} ε-solves in ${ms(result.ms.exact ?? 0)}`} /> : null}
            {result.fronts.wsm && derived.blind ? <Kpi label="Weighted sum finds" value={`${result.fronts.wsm.length} plans`} sub={`misses ${derived.blind.missed} of ${exact!.length} exact plans`} /> : null}
            {bestSearch ? <Kpi label="Best search method" value={meta(bestSearch).short} sub={`covers ${(derived.metrics[bestSearch].hr * 100).toFixed(1)}% in ${ms(result.ms[bestSearch] ?? 0)}`} /> : null}
            {exact?.length ? <Kpi label="Cost range on the menu" value={`${money(exact[0].cost)} – ${money(exact.at(-1)!.cost)}`} sub={`recovery ${money(exact[0].gross)} – ${money(exact.at(-1)!.gross)}`} /> : null}
          </>
        ) : <Kpi label="Trade-off comparison" value="—" sub="press Run trade-off comparison" />}
      </div>

      <div className="card">
        <h2>Trade-off curve: gross recovery f<sub>1</sub> vs cost f<sub>2</sub></h2>
        {Object.keys(live).length ? (
          <FrontChart live={live} result={result} blind={derived?.blind ?? null} phase1={phase1} sel={selPt} onPick={onPick} />
        ) : <div className="empty" style={{ height: 400 }}>Press <b>Run trade-off comparison</b>: the exact front comes first, then each search fills in the curve live.</div>}
        <p className="note">Every point is a collection plan that no other plan beats on both goals (more recovery <i>and</i> less cost). Click a point to inspect that plan below.</p>
        {derived?.blind && derived.blind.missed > 0 && (
          <div className="callout"><b>Weighted-sum blind spot:</b> between {thb(derived.blind.lo)} and {thb(derived.blind.hi)} the weighted sum finds no plan,
            but the exact method finds <b>{derived.blind.missed}</b>. The {thb(cfg.legal_retainer)} law-firm retainer makes the curve jump here,
            and a weighted sum can only reach the convex hull.</div>
        )}
      </div>

      <div className="grid2">
        <div className="card">
          <h2>Method scoreboard</h2>
          {result && derived ? (
            <>
              <DataTable rows={MOO_METHODS.filter((m) => result.fronts[m.id])} highlight={(m) => m.id === bestSearch} columns={[
                { key: "name", label: "Method", render: (m) => <><span className="dot" style={{ background: `var(${m.color})` }} />{m.short}</> },
                { key: "plans", label: "Plans", num: true, value: (m) => result.fronts[m.id]!.length, render: (m) => result.fronts[m.id]!.length },
                { key: "hr", label: "HR", num: true, value: (m) => derived.metrics[m.id].hr, render: (m) => (derived.metrics[m.id].hr * 100).toFixed(2) + "%" },
                { key: "igd", label: "IGD", num: true, value: (m) => derived.metrics[m.id].igd, render: (m) => derived.metrics[m.id].igd.toFixed(4) },
                { key: "sp", label: "Spacing", num: true, value: (m) => derived.metrics[m.id].spacing, render: (m) => derived.metrics[m.id].spacing.toFixed(4) },
                { key: "ms", label: "Time (server)", num: true, value: (m) => result.ms[m.id] ?? 0, render: (m) => ms(result.ms[m.id] ?? 0) },
              ]} />
              <p className="note">Reference = {derived.refIsExact ? `exact front (${derived.ref.length} plans)` : "best plans found by any method"}.
                HR: share of its area covered (100% = exact). IGD: average gap from each reference plan to the nearest found plan (lower is better).
                Spacing: how evenly plans are spread. One seed ({moo.settings.seed}); the report averages 10.</p>
            </>
          ) : <div className="empty">No run yet</div>}
        </div>
        <div className="card">
          <h2>Search progress</h2>
          {Object.keys(hist).length ? <ConvChart hist={hist} /> : <div className="empty">Shows each search’s coverage of the exact front while it runs.</div>}
          <p className="note">Hypervolume ratio of each search’s best plans so far, against the exact front.</p>
        </div>
      </div>

      <div className="card">
        <h2>Pick a plan from the menu</h2>
        {result && derived?.tiers && derived.tierSource ? (
          <>
            <p className="note" style={{ marginTop: 0 }}>K-means groups the {result.fronts[derived.tierSource]!.length} {derived.tierSource === "exact" ? "exact" : "best"} plans
              into tiers of similar cost and recovery, so you choose between a few kinds of plan instead of {result.fronts[derived.tierSource]!.length} points.</p>
            <TierChart front={result.fronts[derived.tierSource]!} tiers={derived.tiers} sel={sel?.mid === derived.tierSource ? sel.i : null}
              onPick={(i) => setSel({ mid: derived.tierSource!, i })} />
            <Silhouette tiers={derived.tiers} />
            <div className="tiers" style={{ marginTop: 14 }}>
              {derived.tiers.reps.map((rep, j) => {
                const p = result.fronts[derived.tierSource!]![rep.index];
                const mix = mixOf(p.assign);
                const top = mix.map((c, k) => [c, k]).filter((x) => x[0]).sort((x, y) => y[0] - x[0])
                  .filter((x, i) => i < 3 || x[1] === 5).map(([c, k]) => `${STRATEGIES[k].key} ${c}`).join(" · ");
                const active = sel?.mid === derived.tierSource && derived.tiers!.labels[sel.i] === derived.tiers!.labels[rep.index];
                return (
                  <button key={j} className={active ? "tier sel" : "tier"} onClick={() => setSel({ mid: derived.tierSource!, i: rep.index })}>
                    <span><span className="dot" style={{ background: tierColor(j) }} />Tier {j + 1} · {rep.size} plans</span><b>{money(p.gross)}</b><em>for {thb(p.cost)}</em><em>{top}</em>
                  </button>
                );
              })}
            </div>
            <p className="note">Each card shows the tier’s most typical plan (closest to its k-means centre). Click a tier, a point on either chart, or drag the slider.</p>
          </>
        ) : <div className="empty">Run the comparison to get the plan menu.</div>}
        {plans && plan && sel && (
          <>
            <div className="picker">
              <span>Cheaper</span>
              <input type="range" min={0} max={plans.length - 1} step={1} value={sel.i} onChange={(ev) => setSel({ mid: sel.mid, i: +ev.target.value })} />
              <span>More recovery</span>
            </div>
            <p className="note">Plan {sel.i + 1} of {plans.length} on the <b>{meta(sel.mid).short}</b> front.</p>
            <PlanDetail plans={plans} i={sel.i} />
          </>
        )}
      </div>

      <div className="card">
        <h2>Plan assignment</h2>
        {plan ? <Assignment cfg={cfg} strategies={strategies} assign={plan.assign} /> : <div className="empty">No plan selected</div>}
      </div>

      <div className="card">
        <h2>Report results · 10 seeds (Python)</h2>
        <ReportTable />
      </div>
    </section>
  );
}

// ------------------------------------------------------------ k-means tiers
const tierColor = (j: number) => `var(--t${(j % 5) + 1})`;

/** Front coloured by k-means tier; the typical plan of each tier is labelled T1…Tk. */
function TierChart({ front, tiers, sel, onPick }: { front: MooPlanOut[]; tiers: Tiers; sel: number | null; onPick: (i: number) => void }) {
  const build = useCallback((t: ThemeColors): ChartConfiguration => {
    // clusters are numbered arbitrarily; tier j = j-th representative by cost
    const tierOf = new Map(tiers.reps.map((r, j) => [tiers.labels[r.index], j]));
    const idx: number[][] = tiers.reps.map(() => []);
    front.forEach((_, i) => idx[tierOf.get(tiers.labels[i]) ?? 0].push(i));
    const surface = css("--panel");
    const datasets: ChartConfiguration["data"]["datasets"] = idx.map((members, j) => ({
      type: "scatter", label: `Tier ${j + 1} (${members.length})`, data: members.map((i) => ({ x: front[i].cost, y: front[i].gross })),
      backgroundColor: css(`--t${(j % 5) + 1}`), borderColor: surface, borderWidth: 1.5, pointRadius: 5, pointHoverRadius: 7, order: 2,
    }));
    const reps = tiers.reps.map((r) => front[r.index]);
    datasets.push({ type: "scatter", label: "Typical plan", data: reps.map((p) => ({ x: p.cost, y: p.gross })),
      backgroundColor: "transparent", borderColor: t.ink, borderWidth: 2, pointRadius: 9, pointStyle: "rectRot", order: 1 });
    if (sel !== null && front[sel]) datasets.push({ type: "scatter", label: "Selected plan", data: [{ x: front[sel].cost, y: front[sel].gross }],
      backgroundColor: "transparent", borderColor: t.ink, borderWidth: 2, pointRadius: 12, order: 0 });
    const labels: Plugin = {
      id: "tierLabels",
      afterDatasetsDraw(chart) {
        const { ctx, scales: { x, y } } = chart;
        ctx.save();
        ctx.font = "600 12px sans-serif"; ctx.fillStyle = t.ink; ctx.textAlign = "left";
        reps.forEach((p, j) => ctx.fillText(`T${j + 1}`, x.getPixelForValue(p.cost) + 12, y.getPixelForValue(p.gross) + 14));
        ctx.restore();
      },
    };
    return {
      type: "scatter", data: { datasets }, plugins: [labels],
      options: {
        maintainAspectRatio: false, animation: false, parsing: false,
        scales: {
          x: { type: "linear", title: { display: true, text: "f₂ cost (฿)" }, ticks: { callback: (v) => money(+v) } },
          y: { title: { display: true, text: "f₁ gross recovery (฿)" }, ticks: { callback: (v) => money(+v) } },
        },
        plugins: {
          legend: { labels: { boxWidth: 10, usePointStyle: true, filter: (i) => i.text !== "Selected plan" } },
          tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${thb(c.parsed.y ?? 0)} recovered for ${thb(c.parsed.x ?? 0)}` } },
        },
        onClick: (_e, els) => {
          const hit = els.find((el) => el.datasetIndex < idx.length);
          if (hit) onPick(idx[hit.datasetIndex][hit.index]);
        },
      },
    };
  }, [front, tiers, sel, onPick]);
  return <ChartCanvas build={build} height={320} />;
}

/** Silhouette score for every k tried, with the chosen k highlighted. */
function Silhouette({ tiers }: { tiers: Tiers }) {
  return (
    <div style={{ marginTop: 14 }}>
      <h3>How many tiers? Silhouette score</h3>
      <div className="sil">
        {tiers.scores.map((s) => (
          <div key={s.k} className={s.k === tiers.k ? "best" : ""} style={{ display: "contents" }}>
            <span>k = {s.k}</span>
            <div className="bar"><i style={{ width: `${Math.max(0, s.silhouette) * 100}%` }} /></div>
            <span className="mono">{s.silhouette.toFixed(3)}{s.k === tiers.k ? " ← chosen" : ""}</span>
          </div>
        ))}
      </div>
      <p className="note">Silhouette runs from −1 to 1: near 1 means each plan sits much closer to its own tier than to the next tier.
        K-means tries k = {tiers.scores[0]?.k}–{tiers.scores.at(-1)?.k} on the normalised (cost, recovery) points and keeps the highest score,
        so this menu has <b>{tiers.k} tiers</b> (silhouette {tiers.silhouette.toFixed(2)}).</p>
    </div>
  );
}

const mixOf = (assign: number[]) => { const m = Array(K).fill(0); assign.forEach((k) => m[k]++); return m; };

function Kpi({ label, value, sub }: { label: string; value: string; sub: string }) {
  return <div className="kpi"><span>{label}</span><b>{value}</b><em>{sub}</em></div>;
}

function PlanDetail({ plans, i }: { plans: MooPlanOut[]; i: number }) {
  const p = plans[i], prev = plans[i - 1], n = p.assign.length, mix = mixOf(p.assign);
  const marg = prev ? (p.gross - prev.gross) / Math.max(p.cost - prev.cost, 1) : null;
  return (
    <>
      <div className="plan-kpis">
        <div><span>Cost f₂</span><b>{thb(p.cost)}</b></div>
        <div><span>Gross recovery f₁</span><b>{thb(p.gross)}</b></div>
        <div><span>Net recovery</span><b>{thb(p.net)}</b></div>
        <div><span>Return on cost</span><b>{(p.net / Math.max(p.cost, 1)).toFixed(1)}×</b></div>
        <div><span>Extra ฿1 here buys</span><b>{marg === null ? "—" : "฿" + marg.toFixed(2)}</b></div>
        <div><span>Law firm</span><b>{p.legal ? `yes · ${p.legal} cases` : "no"}</b></div>
      </div>
      <div className="mixbar">
        {mix.map((c, k) => (c ? <div key={k} title={`${STRATEGIES[k].name}: ${c}`} style={{ width: `${(c / n) * 100}%`, background: sColor(k) }} /> : null))}
      </div>
      {mix.map((c, k) => (
        <div className="mixrow" key={k}>
          <span><span className="dot" style={{ background: sColor(k) }} />{STRATEGIES[k].key}</span>
          <div className="bar"><i style={{ width: `${(c / n) * 100}%`, background: sColor(k) }} /></div>
          <span className="mono" style={{ textAlign: "right" }}>{c}</span>
        </div>
      ))}
    </>
  );
}

function Assignment({ cfg, strategies, assign }: { cfg: Config; strategies: Strategy[]; assign: number[] }) {
  const I = useMemo(() => buildInstance({ ...cfg, account_priority: "none" }, strategies), [cfg, strategies]);
  if (I.n !== assign.length) return <div className="empty">Settings changed since the run: run the comparison again.</div>;
  const rows = I.acc.map((a, i) => ({ ...a, k: assign[i], rec: I.R[i][assign[i]], cost: I.C[i][assign[i]], net: I.V[i][assign[i]] }));
  return (
    <DataTable tall rows={rows} columns={[
      { key: "account_id", label: "Account", render: (r) => <span className="mono">{r.account_id}</span> },
      { key: "sub_grade", label: "Grade" },
      { key: "dpd", label: "DPD", num: true, render: (r) => r.dpd },
      { key: "reachable", label: "Phone", render: (r) => (r.reachable ? "reachable" : <span className="bad">no</span>) },
      { key: "balance", label: "Balance", num: true, render: (r) => thb(r.balance) },
      { key: "k", label: "Strategy", render: (r) => <span className="chip" style={{ background: sColor(r.k) }}>{STRATEGIES[r.k].key}</span> },
      { key: "rec", label: "E[recovery]", num: true, render: (r) => thb(r.rec) },
      { key: "cost", label: "Cost", num: true, render: (r) => thb(r.cost) },
      { key: "net", label: "Net", num: true, render: (r) => thb(r.net) },
    ]} />
  );
}

function ReportTable() {
  const names: [string, string][] = [["NSGA-II (Vanilla)", "NSGA-II plain"], ["NSGA-II", "NSGA-II"], ["NSGA-III", "NSGA-III"], ["MOSA", "MOSA"]];
  type Row = { N: number | ""; exact: string; method: string; hr: string; igd: string; time: string };
  const rows: Row[] = phase2.cohorts.flatMap((c) => {
    const summary = c.summary as Record<string, { hr: { mean: number; std: number }; gd_slide: { mean: number }; time_s: { mean: number } }>;
    return names.filter(([key]) => summary[key]).map(([key, label], j) => ({
      N: j ? "" : c.N, exact: j ? "" : `${c.exact_points} · ${c.exact_time_s.toFixed(1)} s`, method: label,
      hr: `${(summary[key].hr.mean * 100).toFixed(2)}% ± ${(summary[key].hr.std * 100).toFixed(2)}`,
      igd: summary[key].gd_slide.mean.toFixed(4), time: summary[key].time_s.mean.toFixed(2) + " s",
    }));
  });
  const w = phase2.wilcoxon;
  return (
    <>
      <div className="scroll">
        <table>
          <thead><tr><th>N</th><th className="num">Exact plans</th><th>Method</th><th className="num">HR mean ± sd</th><th className="num">IGD mean</th><th className="num">Time mean</th></tr></thead>
          <tbody>{rows.map((r, i) => (
            <tr key={i}><td>{r.N}</td><td className="num">{r.exact}</td><td>{r.method}</td><td className="num">{r.hr}</td><td className="num">{r.igd}</td><td className="num">{r.time}</td></tr>
          ))}</tbody>
        </table>
      </div>
      <p className="note">Mean over 10 seeds from <code>data/phase2_benchmark.json</code>. Wilcoxon signed-rank: NSGA-II vs NSGA-III HR p = {w.n2_n3_hr.toFixed(3)} (no clear winner),
        IGD p = {w.n2_n3_gd.toFixed(4)}; NSGA vs MOSA p = {w.n2_mosa_hr.toExponential(1)}.</p>
    </>
  );
}

// ------------------------------------------------------------ charts
function FrontChart({ live, result, blind, phase1, sel, onPick }: {
  live: Partial<Record<MooMethod, Pts>>; result: MooResult | null; blind: { lo: number; hi: number } | null;
  phase1?: FrontPoint; sel: FrontPoint | null; onPick: (mid: MooMethod, i: number) => void;
}) {
  const build = useCallback((t: ThemeColors): ChartConfiguration => {
    const datasets: ChartConfiguration["data"]["datasets"] = [];
    const mids: (MooMethod | null)[] = [];
    for (const m of MOO_METHODS) {
      const pts = result?.fronts[m.id]?.map((p) => ({ x: p.cost, y: p.gross })) ?? live[m.id]?.map(([x, y]) => ({ x, y }));
      if (!pts?.length) continue;
      const col = m.id === "exact" ? t.ink : css(m.color);
      if (m.id === "exact") datasets.push({ type: "line", label: m.short, data: pts, borderColor: col, backgroundColor: col, borderWidth: 1.5, pointRadius: 2.5, order: 5 });
      else datasets.push({ type: "scatter", label: m.short, data: pts, backgroundColor: col, borderColor: col, pointStyle: m.style as "circle", pointRadius: m.id === "wsm" ? 4 : 3.5, order: 2 });
      mids.push(m.id);
    }
    if (phase1) { datasets.push({ type: "scatter", label: "Phase I plan", data: [{ x: phase1.cost, y: phase1.gross }], backgroundColor: css("--warn"), borderColor: t.ink, pointStyle: "star", pointRadius: 9, borderWidth: 1.5, order: 1 }); mids.push(null); }
    if (sel) { datasets.push({ type: "scatter", label: "Selected plan", data: [{ x: sel.cost, y: sel.gross }], backgroundColor: "transparent", borderColor: t.ink, pointRadius: 10, borderWidth: 2, order: 0 }); mids.push(null); }
    const shade: Plugin = {
      id: "blindSpot",
      beforeDatasetsDraw(chart) {
        if (!blind) return;
        const { ctx, chartArea: a, scales: { x } } = chart;
        const l = Math.max(a.left, x.getPixelForValue(blind.lo)), r = Math.min(a.right, x.getPixelForValue(blind.hi));
        if (r <= l) return;
        ctx.save();
        ctx.fillStyle = css("--blind"); ctx.fillRect(l, a.top, r - l, a.bottom - a.top);
        ctx.fillStyle = css("--m-wsm"); ctx.font = "11px sans-serif"; ctx.textAlign = "center";
        ctx.fillText("weighted-sum blind spot", (l + r) / 2, a.top + 14);
        ctx.restore();
      },
    };
    return {
      type: "scatter", data: { datasets }, plugins: [shade],
      options: {
        maintainAspectRatio: false, animation: false, parsing: false,
        scales: {
          x: { type: "linear", title: { display: true, text: "f₂ cost incl. law-firm retainer (฿)" }, ticks: { callback: (v) => money(+v) } },
          y: { title: { display: true, text: "f₁ expected gross recovery (฿)" }, ticks: { callback: (v) => money(+v) } },
        },
        plugins: {
          legend: { labels: { boxWidth: 10, usePointStyle: true, filter: (i) => i.text !== "Selected plan" } },
          tooltip: { callbacks: { label: (c) => `${c.dataset.label}: ${thb(c.parsed.y ?? 0)} recovered for ${thb(c.parsed.x ?? 0)}` } },
        },
        onClick: (_e, els) => {
          const hit = els.find((el) => mids[el.datasetIndex]);
          if (hit) onPick(mids[hit.datasetIndex]!, hit.index);
        },
      },
    };
  }, [live, result, blind, phase1, sel, onPick]);
  return <ChartCanvas build={build} height={400} />;
}

function ConvChart({ hist }: { hist: Partial<Record<MooMethod, { x: number; y: number }[]>> }) {
  const build = useCallback((): ChartConfiguration => ({
    type: "line",
    data: {
      datasets: SEARCHES.filter((id) => hist[id]?.length).map((id) => {
        const col = css(meta(id).color);
        return { label: meta(id).short, data: hist[id]!, borderColor: col, backgroundColor: col, pointRadius: 0, borderWidth: 2, tension: 0.2 };
      }),
    },
    options: {
      maintainAspectRatio: false, animation: false, parsing: false,
      scales: {
        x: { type: "linear", min: 0, max: 100, title: { display: true, text: "% of search run" } },
        y: { suggestedMin: 0.8, suggestedMax: 1, ticks: { callback: (v) => Math.round(+v * 100) + "%" } },
      },
      plugins: { legend: { labels: { boxWidth: 12 } }, tooltip: { callbacks: { label: (c) => `${c.dataset.label}: HR ${((c.parsed.y ?? 0) * 100).toFixed(2)}%` } } },
    },
  }), [hist]);
  return <ChartCanvas build={build} />;
}
