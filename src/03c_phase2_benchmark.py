"""Phase II multi-objective benchmark, ablations, statistics, clustering & figures.

Executes all required Phase II experiments sequentially (zero CPU contention for clean runtime):
  1. N=30_main:
     - Exact dense epsilon-constraint MILP reference frontier PF*
     - Ablation 1: Weighted-Sum (WSM) MILP sweep (101 weights) showing concave gap failure
     - Ablation 2: Vanilla NSGA-II vs. Operator-Enhanced NSGA-II (10 seeds each)
     - 10-seed comparison of NSGA-II, NSGA-III, and MOSA
     - Pairwise Coverage C(A, B), paired Wilcoxon signed-rank tests (n=10)
     - Post-Pareto K-means clustering & Silhouette optimization
     - LP shadow price vs. +1-unit MILP sensitivity verification
  2. Scaling cohorts N=100_prop and N=300_prop (10 seeds each of NSGA-II, NSGA-III, MOSA)
  3. Publication-grade figures saved to docs/fig_p2_*.png

Outputs:
  data/phase2_benchmark.json
  data/phase2_summary_table.csv
  data/phase2_seed_runs.csv
  data/phase2_sensitivity.csv
  data/phase2_kmeans_clusters.csv
  docs/fig_p2_pareto_ablations.png
  docs/fig_p2_metrics_boxplot.png
  docs/fig_p2_kmeans_sensitivity.png
"""
import json
import pathlib
import sys
import time

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
import pandas as pd
from scipy.stats import wilcoxon

ROOT = pathlib.Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "src"))

from optimizer import DEFAULT_CFG, K, STRATEGIES, Instance, lp_relaxation, solve_milp
from mo_optimizer import (
    binary_coverage,
    evaluate_front_metrics,
    exact_epsilon_front,
    exact_wsm_front,
    mosa,
    nsga2,
    nsga2_vanilla,
    nsga3,
    post_pareto_kmeans,
)

SEEDS = list(range(10))
DATA_DIR = ROOT / "data"
DOCS_DIR = ROOT / "docs"


def make_cfg(n: int) -> dict:
    s = n / 30.0
    return dict(
        DEFAULT_CFG,
        budget=round(DEFAULT_CFG["budget"] * s, 2),
        call_hours=round(DEFAULT_CFG["call_hours"] * s, 4),
        field_slots=int(round(DEFAULT_CFG["field_slots"] * s)),
        hard_cap=int(round(DEFAULT_CFG["hard_cap"] * s)),
        legal_retainer=DEFAULT_CFG["legal_retainer"],
        legal_min_cases=DEFAULT_CFG["legal_min_cases"],
    )


def summarize_metric_list(vals):
    arr = np.asarray(vals, dtype=float)
    return dict(
        best=float(arr.max()),
        worst=float(arr.min()),
        mean=float(arr.mean()),
        std=float(arr.std(ddof=1)) if len(arr) > 1 else 0.0,
    )


def summarize_min_metric_list(vals):
    arr = np.asarray(vals, dtype=float)
    return dict(
        best=float(arr.min()),
        worst=float(arr.max()),
        mean=float(arr.mean()),
        std=float(arr.std(ddof=1)) if len(arr) > 1 else 0.0,
    )


def run_cohort(label: str, df: pd.DataFrame, cfg: dict, include_ablations: bool = False):
    print(f"\n=== Running {label} (N={len(df)}) ===")
    inst = Instance(df, cfg)
    pf_exact = exact_epsilon_front(df, cfg)
    print(f"  Exact eps PF*: {len(pf_exact['points'])} pts, {pf_exact['total_time']:.2f}s, "
          f"cost=[{pf_exact['cost'].min():.0f}, {pf_exact['cost'].max():.0f}], "
          f"gross=[{pf_exact['gross'].min():.0f}, {pf_exact['gross'].max():.0f}]")

    # MOEA hyperparameters scaled lightly for N=100/300 convergence while keeping fair budget
    gens = 120 if len(df) == 30 else 150
    mosa_iters = 32_000 if len(df) == 30 else 36_000

    methods = [
        ("NSGA-II", lambda s: nsga2(inst, pop=80, gens=gens, seed=s)),
        ("NSGA-III", lambda s: nsga3(inst, pop=80, gens=gens, n_refs=25, seed=s)),
        ("MOSA", lambda s: mosa(inst, iters=mosa_iters, seed=s)),
    ]
    if include_ablations:
        methods.insert(0, ("NSGA-II (Vanilla)", lambda s: nsga2_vanilla(inst, pop=80, gens=gens, seed=s)))

    seed_rows = []
    fronts_by_method = {}
    metrics_by_method = {}
    times_by_method = {}
    rep_run = {}

    for mname, runner in methods:
        fronts_by_method[mname] = []
        metrics_by_method[mname] = []
        times_by_method[mname] = []
        for seed in SEEDS:
            res = runner(seed)
            m = evaluate_front_metrics(res["gross"], res["cost"], pf_exact["gross"], pf_exact["cost"])
            fronts_by_method[mname].append(dict(gross=res["gross"].tolist(), cost=res["cost"].tolist(), net=res["net"].tolist()))
            metrics_by_method[mname].append(m)
            times_by_method[mname].append(res["time"])
            seed_rows.append(dict(
                cohort=label, N=len(df), method=mname, seed=seed,
                hr=m["hr"], hv=m["hv"], gd_slide=m["gd_slide"], gd_vv=m["gd_vv"],
                spacing=m["spacing"], er=m["er"], cardinality=m["cardinality"],
                time_s=res["time"], feasible_pct=100.0 if m["cardinality"] > 0 else 0.0,
            ))
            if seed == 0:
                rep_run[mname] = res
        hrs = [x["hr"] for x in metrics_by_method[mname]]
        gds = [x["gd_slide"] for x in metrics_by_method[mname]]
        sps = [x["spacing"] for x in metrics_by_method[mname]]
        tms = times_by_method[mname]
        print(f"  {mname:18s} | HR={np.mean(hrs):.4f}+/-{np.std(hrs,ddof=1):.4f} "
              f"| GD={np.mean(gds):.4f}+/-{np.std(gds,ddof=1):.4f} "
              f"| SP={np.mean(sps):.4f}+/-{np.std(sps,ddof=1):.4f} "
              f"| t={np.mean(tms):.2f}s")

    # Coverage matrix on median-HR seed per solver
    cov_matrix = {}
    names_for_cov = [mname for mname, _ in methods]
    median_idx = {
        mname: int(np.argsort([x["hr"] for x in metrics_by_method[mname]])[len(SEEDS) // 2])
        for mname in names_for_cov
    }
    for mA in names_for_cov:
        cov_matrix[mA] = {}
        fA = fronts_by_method[mA][median_idx[mA]]
        gA, cA = np.asarray(fA["gross"]), np.asarray(fA["cost"])
        for mB in names_for_cov:
            fB = fronts_by_method[mB][median_idx[mB]]
            gB, cB = np.asarray(fB["gross"]), np.asarray(fB["cost"])
            cov_matrix[mA][mB] = binary_coverage(gA, cA, gB, cB)
        cov_matrix[mA]["Exact PF*"] = binary_coverage(gA, cA, pf_exact["gross"], pf_exact["cost"])
    cov_matrix["Exact PF*"] = {
        mB: binary_coverage(pf_exact["gross"], pf_exact["cost"],
                            np.asarray(fronts_by_method[mB][median_idx[mB]]["gross"]),
                            np.asarray(fronts_by_method[mB][median_idx[mB]]["cost"]))
        for mB in names_for_cov
    }

    summary = {}
    for mname in names_for_cov:
        ms = metrics_by_method[mname]
        summary[mname] = dict(
            hr=summarize_metric_list([x["hr"] for x in ms]),
            hv=summarize_metric_list([x["hv"] for x in ms]),
            gd_slide=summarize_min_metric_list([x["gd_slide"] for x in ms]),
            gd_vv=summarize_min_metric_list([x["gd_vv"] for x in ms]),
            spacing=summarize_min_metric_list([x["spacing"] for x in ms]),
            er=summarize_min_metric_list([x["er"] for x in ms]),
            cardinality=summarize_metric_list([x["cardinality"] for x in ms]),
            time_s=summarize_min_metric_list(times_by_method[mname]),
        )

    out = dict(
        cohort=label, N=len(df),
        exact_pf=dict(points=pf_exact["points"], time_s=pf_exact["total_time"],
                      hv_star=evaluate_front_metrics(pf_exact["gross"], pf_exact["cost"], pf_exact["gross"], pf_exact["cost"])["hv_star"]),
        summary=summary,
        coverage_median_seed=cov_matrix,
        median_seed_idx=median_idx,
        median_fronts={
            mname: fronts_by_method[mname][median_idx[mname]] for mname in names_for_cov
        },
        seed_rows=seed_rows,
    )

    if include_ablations:
        # WSM Ablation
        wsm = exact_wsm_front(df, cfg, pf_exact["gross"], pf_exact["cost"], n_weights=101)
        wsm_m = evaluate_front_metrics(wsm["gross"], wsm["cost"], pf_exact["gross"], pf_exact["cost"])
        # Exact fraction of PF* in the middle non-convex/retainer zone missed by WSM
        max_wsm_nonlegal_cost = float(max([p["cost"] for p in wsm["points"] if p["mix"]["legal"] == 0], default=0.0))
        min_wsm_legal_cost = float(min([p["cost"] for p in wsm["points"] if p["mix"]["legal"] > 0], default=0.0))
        missed_pts = [p for p in pf_exact["points"] if max_wsm_nonlegal_cost < p["cost"] < min_wsm_legal_cost]
        print(f"  WSM Ablation: {len(wsm['points'])} pts, HR={wsm_m['hr']:.4f}, GD={wsm_m['gd_slide']:.4f}; "
              f"convex-hull jump [{max_wsm_nonlegal_cost:.0f} -> {min_wsm_legal_cost:.0f}] skips {len(missed_pts)}/{len(pf_exact['points'])} exact PF* pts!")
        out["wsm_ablation"] = dict(
            points=wsm["points"], metrics=wsm_m, time_s=wsm["total_time"],
            jump_low_cost=max_wsm_nonlegal_cost, jump_high_cost=min_wsm_legal_cost,
            skipped_pf_count=len(missed_pts), total_pf_count=len(pf_exact["points"]),
        )

        # Post-Pareto K-means (both silhouette k*=2 AND k=4 operational tiers)
        km_opt = post_pareto_kmeans(pf_exact["gross"], pf_exact["cost"], k_range=(2, 3, 4, 5))
        km4 = post_pareto_kmeans(pf_exact["gross"], pf_exact["cost"], k_range=(4,))
        for r in km_opt["representatives"]:
            r["mix"] = pf_exact["points"][r["index"]]["mix"]
            r["net"] = pf_exact["points"][r["index"]]["net"]
        for r in km4["representatives"]:
            r["mix"] = pf_exact["points"][r["index"]]["mix"]
            r["net"] = pf_exact["points"][r["index"]]["net"]
        out["kmeans_opt"] = km_opt
        out["kmeans_k4"] = km4
        print(f"  Post-Pareto K-Means: k*={km_opt['best_k']} (sil={km_opt['silhouette']:.4f}); k=4 (sil={km4['silhouette']:.4f})")

        # Sensitivity +1 unit check vs LP duals
        lp = lp_relaxation(inst)
        ex = solve_milp(inst)
        sens_rows = []
        steps = [
            ("budget", "Budget B_max (+1,000 THB)", 1000.0, 1000.0),
            ("call_hours", "Call hours H (+0.75 h = 1 call)", 0.75, 350.0),
            ("field_slots", "Field visits V (+1 visit)", 1, 1800.0),
            ("hard_cap", "Hard-collection cap M (+1 acct)", 1, 0.0),
        ]
        for key, label_s, step_val, direct_cost in steps:
            c2 = dict(cfg)
            c2[key] = cfg[key] + step_val
            ex2 = solve_milp(Instance(df, c2))
            milp_gain = ex2["objective"] - ex["objective"]
            lp_per_step = lp["shadow"][key] * step_val
            sens_rows.append(dict(
                resource=key, label=label_s, step=step_val,
                lp_shadow_per_unit=float(lp["shadow"][key]),
                lp_predicted_step_gain=float(lp_per_step),
                milp_exact_step_gain=float(milp_gain),
                marginal_cost=float(direct_cost),
                worth_expanding=bool(milp_gain > direct_cost + 1.0),
            ))
        out["sensitivity"] = sens_rows
        pd.DataFrame(sens_rows).to_csv(DATA_DIR / "phase2_sensitivity.csv", index=False)

    return out


def main():
    import sys
    if "--replot" in sys.argv:
        bench = json.loads((DATA_DIR / "phase2_benchmark.json").read_text())
        df_seeds = pd.read_csv(DATA_DIR / "phase2_seed_runs.csv")
        generate_figures(bench, df_seeds)
        print("Regenerated Phase II figures cleanly from cached JSON/CSV.")
        return

    t_all = time.perf_counter()
    df30 = pd.read_csv(DATA_DIR / "accounts_N30.csv")
    df_pool = pd.read_csv(DATA_DIR / "accounts_pool.csv")
    df100 = df_pool.iloc[:100].copy()

    res_n30 = run_cohort("N30_main", df30, make_cfg(30), include_ablations=True)
    res_n100 = run_cohort("N100_prop", df100, make_cfg(100), include_ablations=False)
    res_n300 = run_cohort("N300_prop", df_pool, make_cfg(300), include_ablations=False)

    # Paired Wilcoxon signed-rank tests (across all 30 paired runs = 3 scales x 10 seeds, plus N30)
    all_seed_rows = res_n30["seed_rows"] + res_n100["seed_rows"] + res_n300["seed_rows"]
    df_seeds = pd.DataFrame(all_seed_rows)
    df_seeds.to_csv(DATA_DIR / "phase2_seed_runs.csv", index=False)

    wilcox = {}
    pairs = [("NSGA-II", "NSGA-III"), ("NSGA-II", "MOSA"), ("NSGA-III", "MOSA")]
    for a, b in pairs:
        subA = df_seeds[df_seeds["method"] == a].sort_values(["N", "seed"])
        subB = df_seeds[df_seeds["method"] == b].sort_values(["N", "seed"])
        stat_hr, p_hr = wilcoxon(subA["hr"], subB["hr"])
        stat_gd, p_gd = wilcoxon(subA["gd_slide"], subB["gd_slide"])
        wilcox[f"{a} vs {b} (All 30 pairs)"] = dict(
            hr_W=float(stat_hr), hr_p=float(p_hr),
            gd_W=float(stat_gd), gd_p=float(p_gd),
        )
    # N30 Vanilla vs Operator-Enhanced NSGA-II
    sub_v = df_seeds[(df_seeds["N"] == 30) & (df_seeds["method"] == "NSGA-II (Vanilla)")].sort_values("seed")
    sub_n2 = df_seeds[(df_seeds["N"] == 30) & (df_seeds["method"] == "NSGA-II")].sort_values("seed")
    w_v, p_v = wilcoxon(sub_n2["hr"], sub_v["hr"])
    wilcox["NSGA-II vs Vanilla (N30, n=10)"] = dict(hr_W=float(w_v), hr_p=float(p_v))

    # Build clean summary CSV
    sum_rows = []
    for coh in (res_n30, res_n100, res_n300):
        for mname, d in coh["summary"].items():
            sum_rows.append(dict(
                cohort=coh["cohort"], N=coh["N"], method=mname,
                hr_mean=d["hr"]["mean"], hr_std=d["hr"]["std"], hr_best=d["hr"]["best"],
                gd_mean=d["gd_slide"]["mean"], gd_std=d["gd_slide"]["std"],
                sp_mean=d["spacing"]["mean"], sp_std=d["spacing"]["std"],
                card_mean=d["cardinality"]["mean"],
                time_mean_s=d["time_s"]["mean"],
            ))
    df_sum = pd.DataFrame(sum_rows)
    df_sum.to_csv(DATA_DIR / "phase2_summary_table.csv", index=False)

    # Save K-means reps CSV
    km_rows = []
    for k_lbl, km_obj in [(f"k_opt_{res_n30['kmeans_opt']['best_k']}", res_n30["kmeans_opt"]), ("k_4", res_n30["kmeans_k4"])]:
        for r in km_obj["representatives"]:
            km_rows.append(dict(scheme=k_lbl, k=km_obj["best_k"], silhouette=km_obj["silhouette"],
                                cluster=r["cluster"], size=r["size"], cost=r["cost"], gross=r["gross"], net=r["net"],
                                **{f"mix_{k}": v for k, v in r["mix"].items()}))
    pd.DataFrame(km_rows).to_csv(DATA_DIR / "phase2_kmeans_clusters.csv", index=False)

    bench = dict(
        n30=res_n30, n100=res_n100, n300=res_n300,
        wilcoxon=wilcox, total_runtime_s=time.perf_counter() - t_all,
    )
    (DATA_DIR / "phase2_benchmark.json").write_text(json.dumps(bench, indent=2))
    generate_figures(bench, df_seeds)

    print(f"\nALL PHASE II EXPERIMENTS COMPLETE in {bench['total_runtime_s']:.1f}s")
    print("Wilcoxon summary:", json.dumps(wilcox, indent=2))


def generate_figures(bench: dict, df_seeds: pd.DataFrame):
    """Render all 3 Phase II publication figures in Clear Sans (docs/fig_p2_*.png)."""
    from plot_style import PALETTE, apply_clear_sans_style

    res_n30 = bench["n30"]
    apply_clear_sans_style()

    # Fig 1: WSM Ablation + Solver Overlay (N30_main)
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(10.6, 4.1))
    eps_pts = res_n30["exact_pf"]["points"]
    eps_c = [p["cost"] / 1e3 for p in eps_pts]
    eps_g = [p["gross"] / 1e6 for p in eps_pts]
    wsm_pts = res_n30["wsm_ablation"]["points"]
    wsm_c = [p["cost"] / 1e3 for p in wsm_pts]
    wsm_g = [p["gross"] / 1e6 for p in wsm_pts]

    ax1.plot(eps_c, eps_g, "o-", color=PALETTE["dark"], ms=3.5, lw=1.6, label=rf"Exact $\varepsilon$-Constraint PF* ({len(eps_pts)} pts)")
    ax1.scatter(wsm_c, wsm_g, color=PALETTE["crimson"], edgecolor="white", lw=0.5, marker="s", s=40, zorder=5, label=f"Weighted Sum MILP ({len(wsm_pts)} pts)")
    jl = res_n30["wsm_ablation"]["jump_low_cost"] / 1e3
    jh = res_n30["wsm_ablation"]["jump_high_cost"] / 1e3
    ax1.axvspan(jl, jh, color=PALETTE["crimson"], alpha=0.09, label=f"WSM Blind Spot ({res_n30['wsm_ablation']['skipped_pf_count']} PF* pts missed)")
    ax1.axvline(150.0, color=PALETTE["blue"], ls="--", lw=1.4, label="Phase I Budget (150k THB)")
    ax1.set_title("(a) Ablation 1: Weighted Sum Misses Retainer Region")
    ax1.set_xlabel(r"Out-of-Pocket Cost + Retainer $f_2$ (thousand THB)")
    ax1.set_ylabel(r"Expected Gross Recovery $f_1$ (million THB)")
    ax1.legend(loc="lower right")

    ax2.plot(eps_c, eps_g, "-", color=PALETTE["dark"], lw=2.0, alpha=0.85, label="Exact PF* (MILP)", zorder=3)
    styles = [
        ("NSGA-II (Vanilla)", PALETTE["slate"], "^", 28, 0.78),
        ("MOSA", PALETTE["amber"], "d", 28, 0.88),
        ("NSGA-II", PALETTE["blue"], "o", 26, 0.88),
        ("NSGA-III", PALETTE["teal"], "x", 30, 0.94),
    ]
    for mname, col, mk, sz, alp in styles:
        mf = res_n30["median_fronts"][mname]
        hr_m = res_n30["summary"][mname]["hr"]["mean"]
        ax2.scatter(np.array(mf["cost"]) / 1e3, np.array(mf["gross"]) / 1e6,
                    color=col, marker=mk, s=sz, alpha=alp, label=f"{mname} (HR={hr_m:.3f})", zorder=4)
    ax2.set_title("(b) Ablation 2 & MOEA Frontier (N=30, Median Seed)")
    ax2.set_xlabel(r"Out-of-Pocket Cost + Retainer $f_2$ (thousand THB)")
    ax2.set_ylabel(r"Expected Gross Recovery $f_1$ (million THB)")
    ax2.legend(loc="lower right")
    fig.tight_layout()
    fig.savefig(DOCS_DIR / "fig_p2_pareto_ablations.png")
    plt.close(fig)

    # Fig 2: Scaling Barplots HR and GD across 10 seeds
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(10.6, 3.9))
    cohorts = [("N30_main", "N=30"), ("N100_prop", "N=100"), ("N300_prop", "N=300")]
    solvers = [("NSGA-II", PALETTE["blue"]), ("NSGA-III", PALETTE["teal"]), ("MOSA", PALETTE["amber"])]
    x_pos = np.arange(len(cohorts))
    width = 0.25
    for idx_s, (sname, col) in enumerate(solvers):
        means = [df_seeds[(df_seeds["cohort"] == c) & (df_seeds["method"] == sname)]["hr"].mean() for c, _ in cohorts]
        stds = [df_seeds[(df_seeds["cohort"] == c) & (df_seeds["method"] == sname)]["hr"].std(ddof=1) for c, _ in cohorts]
        ax1.bar(x_pos + (idx_s - 1) * width, means, width, yerr=stds, capsize=3, color=col, edgecolor="white", lw=0.6, alpha=0.92, label=sname)
    ax1.set_xticks(x_pos)
    ax1.set_xticklabels([lbl for _, lbl in cohorts])
    ax1.set_ylim(0.75, 1.03)
    ax1.axhline(1.0, color=PALETTE["dark"], ls=":", lw=1.2, label="Exact PF* (HR=1.0)")
    ax1.set_ylabel("Normalized Hypervolume Ratio (HR)")
    ax1.set_title(r"(a) Hypervolume Ratio Scaling (10 Seeds, Mean $\pm$ SD)")
    ax1.legend(loc="lower left")

    for idx_s, (sname, col) in enumerate(solvers):
        means = [df_seeds[(df_seeds["cohort"] == c) & (df_seeds["method"] == sname)]["gd_slide"].mean() for c, _ in cohorts]
        stds = [df_seeds[(df_seeds["cohort"] == c) & (df_seeds["method"] == sname)]["gd_slide"].std(ddof=1) for c, _ in cohorts]
        ax2.bar(x_pos + (idx_s - 1) * width, means, width, yerr=stds, capsize=3, color=col, edgecolor="white", lw=0.6, alpha=0.92, label=sname)
    v_gd = df_seeds[(df_seeds["cohort"] == "N30_main") & (df_seeds["method"] == "NSGA-II (Vanilla)")]["gd_slide"].mean()
    ax2.scatter([0], [v_gd], color=PALETTE["slate"], edgecolor="white", lw=0.6, marker="^", s=85, zorder=6, label=f"NSGA-II Vanilla N30 ({v_gd:.3f})")
    ax2.set_xticks(x_pos)
    ax2.set_xticklabels([lbl for _, lbl in cohorts])
    ax2.set_ylabel("Slide GD / IGD (Lower = Better)")
    ax2.set_title("(b) Proximity Error Across Portfolio Scale")
    ax2.legend(loc="upper left")
    fig.tight_layout()
    fig.savefig(DOCS_DIR / "fig_p2_metrics_boxplot.png")
    plt.close(fig)

    # Fig 3: Post-Pareto K-means + Sensitivity Value vs Cost
    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(10.6, 3.9))
    km4 = res_n30["kmeans_k4"]
    lbls4 = np.array(km4["labels"])
    reps_sorted = sorted(km4["representatives"], key=lambda r: r["cost"])
    orig_to_tier = {r["cluster"] - 1: t_idx for t_idx, r in enumerate(reps_sorted)}
    cols4 = [PALETTE["violet"], PALETTE["teal"], PALETTE["amber"], PALETTE["navy"]]
    tier_names = ["T1 Digital", "T2 Agency", "T3 Balanced", "T4 Full Legal"]
    offsets = [(11, -3), (11, -4), (-10, -16), (-18, -16)]
    for raw_idx, t_idx in sorted(orig_to_tier.items(), key=lambda kv: kv[1]):
        mask = lbls4 == raw_idx
        ax1.scatter(np.array(eps_c)[mask], np.array(eps_g)[mask], color=cols4[t_idx], edgecolor="white", lw=0.4, s=42, label=tier_names[t_idx])
    for t_idx, r in enumerate(reps_sorted):
        ax1.scatter([r["cost"] / 1e3], [r["gross"] / 1e6], color="#FACC15", edgecolor=PALETTE["dark"], lw=1.0, marker="*", s=185, zorder=6)
        ax1.annotate(f"T{t_idx+1} ({r['cost']/1e3:.1f}k)" if r["cost"] < 5000 else f"T{t_idx+1} ({r['cost']/1e3:.0f}k)",
                     (r["cost"] / 1e3, r["gross"] / 1e6),
                     textcoords="offset points", xytext=offsets[t_idx], fontsize=8.0, fontweight="bold", color=PALETTE["dark"])
    best_k = res_n30["kmeans_opt"]["best_k"]
    ax1.set_title(f"(a) Post-Pareto K-Means Tiers (k*={best_k}, sil={km4['silhouette']:.3f})")
    ax1.set_xlabel(r"Collection Cost $f_2$ (thousand THB)")
    ax1.set_ylabel(r"Gross Recovery $f_1$ (million THB)")
    ax1.legend(loc="lower right")

    sens = res_n30["sensitivity"]
    labels_s = ["Budget\n(+1,000)", "Call Hr\n(+0.75h)", "Field Visit\n(+1 slot)", "Hard Cap\n(+1 acct)"]
    milp_g = [r["milp_exact_step_gain"] for r in sens]
    lp_g = [r["lp_predicted_step_gain"] for r in sens]
    mc_g = [r["marginal_cost"] for r in sens]
    xs = np.arange(len(sens))
    ax2.bar(xs - 0.22, milp_g, 0.26, color=PALETTE["navy"], edgecolor="white", lw=0.6, label="Exact MILP Gain (THB)")
    ax2.bar(xs + 0.04, lp_g, 0.26, color=PALETTE["light_blue"], edgecolor="white", lw=0.6, label="LP Dual Prediction")
    ax2.bar(xs + 0.30, mc_g, 0.22, color=PALETTE["crimson"], edgecolor="white", lw=0.6, alpha=0.88, label="Direct Unit Cost (THB)")
    ax2.set_xticks(xs + 0.04)
    ax2.set_xticklabels(labels_s, fontsize=8.2)
    ax2.set_ylabel("Marginal Net Gain per +1 Step (THB)")
    ax2.set_title("(b) Shadow-Price vs. Exact +1 Resource Sensitivity (N=30)")
    ax2.legend(loc="upper left")
    fig.tight_layout()
    fig.savefig(DOCS_DIR / "fig_p2_kmeans_sensitivity.png")
    plt.close(fig)


if __name__ == "__main__":
    main()
