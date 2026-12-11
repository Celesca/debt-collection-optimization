"""Step 5: embed the account pool + model report into the single-file simulator.

Writes two pages from frontend/template.html:
  frontend/index.html              loads Chart.js and HiGHS from a CDN
  frontend/simulator_offline.html  same page with Chart.js and HiGHS (wasm) inlined,
                                   for demos without internet. The inlined libraries
                                   are taken from the previous simulator_offline.html.
"""
import json
import pathlib
import sys

import pandas as pd

sys.path.insert(0, "src")
from optimizer import DEFAULT_CFG, STRATEGIES

pool = pd.read_csv("data/accounts_pool.csv")
cols = ["account_id", "grade", "sub_grade", "dpd", "reachable", "balance_thb", "p_pay", "rate_if_pay", "rho"]


def phase2_summary():
    """Small 10-seed summary of the Phase II benchmark for the report table on the page."""
    path = pathlib.Path("data/phase2_benchmark.json")
    if not path.exists():
        return None
    bench = json.loads(path.read_text())
    keep = ("hr", "gd_slide", "time_s")
    cohorts = []
    for key in ("n30", "n100", "n300"):
        c = bench.get(key)
        if not c:
            continue
        cohorts.append(dict(
            N=c["N"],
            exact_points=len(c["exact_pf"]["points"]),
            exact_time_s=c["exact_pf"]["time_s"],
            summary={m: {k: {"mean": v[k]["mean"], "std": v[k]["std"]} for k in keep} for m, v in c["summary"].items()},
        ))
    w = bench["wilcoxon"]
    return dict(cohorts=cohorts, wilcoxon=dict(
        n2_n3_hr=w["NSGA-II vs NSGA-III (All 30 pairs)"]["hr_p"],
        n2_n3_gd=w["NSGA-II vs NSGA-III (All 30 pairs)"]["gd_p"],
        n2_mosa_hr=w["NSGA-II vs MOSA (All 30 pairs)"]["hr_p"],
    ))


payload = dict(
    accounts=pool[cols].round(4).to_dict("records"),
    strategies=STRATEGIES,
    cfg=DEFAULT_CFG,
    model=json.load(open("data/model_report.json")),
    python=json.load(open("data/results_N30.json"))["exact"]["objective"],
    phase2=phase2_summary(),
)
tpl = open("frontend/template.html", encoding="utf-8").read()
html = tpl.replace("/*__DATA__*/null", json.dumps(payload, separators=(",", ":")))
open("frontend/index.html", "w", encoding="utf-8").write(html)
print("wrote frontend/index.html", len(html) // 1024, "KB")

# ---- offline copy: swap the two CDN <script> tags for the inlined libraries
CDN_TAGS = ('<script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.min.js"></script>\n'
            '<script src="https://cdn.jsdelivr.net/npm/highs@1.15.3/build/highs.js"></script>\n')
CDN_LOAD = 'Module({ locateFile: f => "https://cdn.jsdelivr.net/npm/highs@1.15.3/build/" + f })'
WASM_LOAD = ("Module({ locateFile: f => f, instantiateWasm: (info, done) => { const bytes = Uint8Array.from("
             "atob(window.HIGHS_WASM_B64), c => c.charCodeAt(0)); WebAssembly.instantiate(bytes, info)"
             ".then(r => done(r.instance, r.module)); return {}; } })")
offline_path = pathlib.Path("frontend/simulator_offline.html")
if offline_path.exists():
    old = offline_path.read_text(encoding="utf-8")
    start, end = old.index("<script>/*!\n * Chart.js"), old.index("<style>")
    vendored = old[start:end]
    assert CDN_TAGS in html and CDN_LOAD in html, "template no longer matches the offline build"
    off = (html.replace(CDN_TAGS, vendored)
               .replace(CDN_LOAD, WASM_LOAD)
               .replace("<title>Debt Collection Optimizer</title>", "<title>Debt Collection Optimizer (offline)</title>"))
    offline_path.write_text(off, encoding="utf-8")
    print("wrote frontend/simulator_offline.html", len(off) // 1024, "KB")
else:
    print("skipped offline build: frontend/simulator_offline.html (vendored libraries) not found")
