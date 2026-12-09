"""Multi-objective Phase II solvers, ablations, indicators, and post-Pareto clustering.

Reuses Instance, STRATEGIES, DEFAULT_CFG, and solve_milp from src/optimizer.py
without mutating Phase I single-objective APIs.

Algorithms:
  - Exact dense epsilon-constraint MILP reference frontier (PF*)
  - Weighted-Sum MILP sweep (Ablation 1: demonstrates non-convex blind spots)
  - Vanilla NSGA-II (Ablation 2: unseeded uniform crossover without repair/legal-toggle)
  - Constrained NSGA-II (Deb et al., 2002) with stratified init + batch legal toggle
  - Reference-Point NSGA-III (Deb & Jain, 2014) along simplex reference rays
  - Archived Multi-Objective Simulated Annealing (MOSA) with Pareto archive & T0 cooling

Metrics (computed on min-max normalized minimization space wrt exact PF* box):
  - Hypervolume (HV) & Hypervolume Ratio (HR = HV / HV*) wrt nadir (1.05, 1.05)
  - IGD / Lec 14-3 Slide 16 GD (1/|S*| sum_{r in S*} min d_rx) and Van Veldhuizen GD
  - Schott Spacing (L1 neighbor distance std divided by n - 1)
  - Binary Coverage C(A, B) & unique non-dominated cardinality |PF|
"""
import math
import time

import numpy as np

from optimizer import (
    AGENCY,
    CALL,
    DEFAULT_CFG,
    FIELD,
    K,
    LEGAL,
    NONE,
    PHI,
    SMS,
    STRATEGIES,
    Instance,
    build_lp,
    solve_milp,
)
from scipy.optimize import Bounds, LinearConstraint, milp


# ==============================================================================
# 1. VECTORIZED BATCH EVALUATION & PARETO UTILITIES
# ==============================================================================

def batch_evaluate(inst: Instance, pop: np.ndarray):
    """Vectorized evaluation of assignment matrix pop (M, n).

    Returns (gross, cost, net, viol) each shape (M,) matching inst.evaluate/violation.
    """
    pop = np.asarray(pop, dtype=int)
    single = pop.ndim == 1
    if single:
        pop = pop[None, :]
    m, n = pop.shape
    cols = np.arange(n)[None, :]

    is_legal = (pop == LEGAL)
    legal_cnt = is_legal.sum(axis=1)
    y = (legal_cnt > 0).astype(float)
    F = inst.cfg["legal_retainer"] * y

    gross = inst.R[cols, pop].sum(axis=1)
    direct_cost = inst.C[cols, pop].sum(axis=1)
    cost = direct_cost + F
    net = inst.V[cols, pop].sum(axis=1) - F

    call_hours = inst.hours[pop].sum(axis=1)
    field_cnt = (pop == FIELD).sum(axis=1)
    hard_cnt = ((pop == AGENCY) | is_legal).sum(axis=1)
    bad_allowed = (~inst.allowed[cols, pop]).sum(axis=1)

    viol = np.maximum(0.0, cost - inst.cfg["budget"]) / 1000.0
    viol += np.maximum(0.0, call_hours - inst.cfg["call_hours"]) * 10.0
    viol += np.maximum(0.0, field_cnt - inst.cfg["field_slots"]) * 10.0
    viol += np.maximum(0.0, hard_cnt - inst.cfg["hard_cap"]) * 10.0
    viol += np.where(y > 0, np.maximum(0, inst.cfg["legal_min_cases"] - legal_cnt) * 10.0, 0.0)
    viol += bad_allowed * 100.0

    if single:
        return float(gross[0]), float(cost[0]), float(net[0]), float(viol[0])
    return gross, cost, net, viol


def batch_resource_violation(inst: Instance, pop: np.ndarray) -> np.ndarray:
    """Constraint violation WITHOUT budget cap (used when sweeping cost/gross trade-off)."""
    pop = np.asarray(pop, dtype=int)
    if pop.ndim == 1:
        pop = pop[None, :]
    cols = np.arange(inst.n)[None, :]
    is_legal = (pop == LEGAL)
    legal_cnt = is_legal.sum(axis=1)
    y = (legal_cnt > 0).astype(float)
    call_hours = inst.hours[pop].sum(axis=1)
    field_cnt = (pop == FIELD).sum(axis=1)
    hard_cnt = ((pop == AGENCY) | is_legal).sum(axis=1)
    bad_allowed = (~inst.allowed[cols, pop]).sum(axis=1)

    viol = np.maximum(0.0, call_hours - inst.cfg["call_hours"]) * 10.0
    viol += np.maximum(0.0, field_cnt - inst.cfg["field_slots"]) * 10.0
    viol += np.maximum(0.0, hard_cnt - inst.cfg["hard_cap"]) * 10.0
    viol += np.where(y > 0, np.maximum(0, inst.cfg["legal_min_cases"] - legal_cnt) * 10.0, 0.0)
    viol += bad_allowed * 100.0
    return viol


def nondominated_mask(gross: np.ndarray, cost: np.ndarray, tol: float = 1e-6) -> np.ndarray:
    """Boolean mask of non-dominated unique points for (max gross, min cost)."""
    n = len(gross)
    if n == 0:
        return np.zeros(0, dtype=bool)
    # Sort ascending by cost, descending by gross
    order = np.lexsort((-gross, cost))
    keep = np.zeros(n, dtype=bool)
    best_g = -np.inf
    last_c, last_g = -np.inf, -np.inf
    for idx in order:
        c, g = float(cost[idx]), float(gross[idx])
        if abs(c - last_c) < 1e-3 and abs(g - last_g) < 1e-3:
            continue  # drop duplicate objective vector
        if g > best_g + tol:
            keep[idx] = True
            best_g = g
            last_c, last_g = c, g
    return keep


def filter_feasible_nondominated(inst: Instance, pop: np.ndarray, max_budget: float = 1e12):
    """Return deduplicated feasible non-dominated assignments and objective arrays."""
    if len(pop) == 0:
        return pop, np.array([]), np.array([]), np.array([])
    gross, cost, net, _ = batch_evaluate(inst, pop)
    viol = batch_resource_violation(inst, pop) + np.maximum(0.0, cost - max_budget) / 1000.0
    feas = viol <= 1e-9
    if not feas.any():
        return np.zeros((0, inst.n), dtype=int), np.array([]), np.array([]), np.array([])
    pop_f = pop[feas]
    g_f, c_f, n_f = gross[feas], cost[feas], net[feas]
    nd = nondominated_mask(g_f, c_f)
    order = np.argsort(c_f[nd])
    return pop_f[nd][order], g_f[nd][order], c_f[nd][order], n_f[nd][order]


# ==============================================================================
# 2. EXACT EPSILON-CONSTRAINT & WEIGHTED SUM (ABLATION 1) MILP FRONTS
# ==============================================================================

def _solve_milp_gross_cost(inst: Instance, w_gross: float, w_cost: float, budget_cap: float, time_limit: float = 30.0):
    """Solve single MILP maximizing w_gross * gross - w_cost * cost subject to cost <= budget_cap."""
    c_cfg = dict(inst.cfg, budget=float(budget_cap), strategy_priority=[1.0] * K, account_priority="none")
    inst2 = Instance(inst.df, c_cfg)
    c, A, lo, hi, lb, ub, _ = build_lp(inst2)
    nv = len(c)
    Y = inst2.n * K
    c_obj = np.zeros(nv)
    c_obj[:Y] = (-w_gross * inst2.R + w_cost * inst2.C).ravel()
    c_obj[Y] = w_cost * inst2.cfg["legal_retainer"]

    t0 = time.perf_counter()
    res = milp(c_obj, constraints=LinearConstraint(A, lo, hi), integrality=np.ones_like(c_obj),
               bounds=Bounds(lb, ub), options=dict(time_limit=time_limit))
    dt = time.perf_counter() - t0
    if not res.success or res.x is None:
        return None
    a = np.round(res.x[:-1]).astype(int).reshape(inst2.n, K).argmax(1)
    ev = inst2.evaluate(a)
    return dict(assign=a, time=dt, gross=ev["gross_recovery"], cost=ev["cost"], net=ev["net_recovery"], mix=ev["mix"])


def exact_epsilon_front(df, cfg, budgets=None, time_limit=20.0):
    """Dense epsilon-constraint MILP sweeping both y=0 low-cost and y=1 legal regimes."""
    t0 = time.perf_counter()
    inst = Instance(df, dict(cfg, strategy_priority=[1.0] * K, account_priority="none"))
    if budgets is None:
        s = max(1.0, len(df) / 30.0)
        # Exact minimum feasible cost + dense coverage across both y=0 and fixed-retainer y=1 onset
        min_c = float(sum(inst.C[i, inst.allowed[i]].min() for i in range(inst.n)))
        y1_floor = float(inst.cfg["legal_retainer"] + 10_000.0 * inst.cfg["legal_min_cases"])
        b_min = np.array([min_c, min_c + 100 * s, min_c + 300 * s])
        b_low = np.linspace(max(min_c, 600 * s), 22_000 * s, 20)
        b_mid = np.linspace(max(24_000 * s, y1_floor * 0.7), max(60_000 * s, y1_floor * 1.4), 10)
        b_hi = np.linspace(65_000 * s, 240_000 * s, 32)
        budgets = np.unique(np.round(np.concatenate([b_min, b_low, b_mid, b_hi])))

    raw = []
    assigns = []
    for eps in budgets:
        r = _solve_milp_gross_cost(inst, 1.0, 0.0, float(eps), time_limit=time_limit)
        if r is not None:
            raw.append(r)
            assigns.append(r["assign"])
    if not assigns:
        return dict(points=[], assigns=np.zeros((0, inst.n), int), gross=np.array([]), cost=np.array([]), net=np.array([]), total_time=0.0, raw_count=0)

    assign_arr = np.array(assigns, dtype=int)
    p_nd, g_nd, c_nd, n_nd = filter_feasible_nondominated(inst, assign_arr, max_budget=float(max(budgets) + 1.0))
    pts = []
    for a, g, c, net in zip(p_nd, g_nd, c_nd, n_nd):
        mix = {STRATEGIES[k]["key"]: int((a == k).sum()) for k in range(K)}
        pts.append(dict(gross=float(g), cost=float(c), net=float(net), mix=mix))
    return dict(
        points=pts, assigns=p_nd, gross=g_nd, cost=c_nd, net=n_nd,
        total_time=time.perf_counter() - t0, raw_count=len(raw),
    )


def exact_wsm_front(df, cfg, pf_gross, pf_cost, n_weights=101):
    """Ablation 1: Weighted Sum MILP sweep maximizing w * norm_f1 - (1-w) * norm_f2."""
    t0 = time.perf_counter()
    inst = Instance(df, dict(cfg, budget=1e12, strategy_priority=[1.0] * K, account_priority="none"))
    g_min, g_max = float(pf_gross.min()), float(pf_gross.max())
    c_min, c_max = float(pf_cost.min()), float(pf_cost.max())
    g_span = max(g_max - g_min, 1.0)
    c_span = max(c_max - c_min, 1.0)

    assigns = []
    weights = np.linspace(0.0, 1.0, n_weights)
    for w in weights:
        w_g = float(w) / g_span
        w_c = float(1.0 - w) / c_span
        if w_g == 0 and w_c == 0:
            continue
        r = _solve_milp_gross_cost(inst, w_g, w_c, 1e12)
        if r is not None:
            assigns.append(r["assign"])

    p_nd, g_nd, c_nd, n_nd = filter_feasible_nondominated(inst, np.array(assigns, dtype=int))
    pts = [
        dict(gross=float(g), cost=float(c), net=float(n),
             mix={STRATEGIES[k]["key"]: int((a == k).sum()) for k in range(K)})
        for a, g, c, n in zip(p_nd, g_nd, c_nd, n_nd)
    ]
    return dict(points=pts, assigns=p_nd, gross=g_nd, cost=c_nd, net=n_nd,
                total_time=time.perf_counter() - t0, weights_tested=len(weights))


# ==============================================================================
# 3. DOMAIN OPERATORS & REPAIR (ABLATION 2)
# ==============================================================================

def _repair_resources(inst: Instance, a: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Repair H, V, M, and legal_min_cases L without capping total budget cost."""
    b = a.copy()
    cfg = inst.cfg
    n = inst.n
    # 1. Enforce allowed strategies
    bad = ~inst.allowed[np.arange(n), b]
    if bad.any():
        for i in np.flatnonzero(bad):
            b[i] = CALL if inst.allowed[i, CALL] else int(np.flatnonzero(inst.allowed[i])[0])

    # 2. Repair legal minimum cases L: either promote or drop legal
    leg_idx = np.flatnonzero(b == LEGAL)
    if 0 < len(leg_idx) < cfg["legal_min_cases"]:
        elig = np.flatnonzero(inst.allowed[:, LEGAL] & (b != LEGAL))
        if len(leg_idx) + len(elig) >= cfg["legal_min_cases"] and len(leg_idx) >= 2:
            need = cfg["legal_min_cases"] - len(leg_idx)
            # promote top balance/rho eligible
            scores = inst.R[elig, LEGAL] - inst.C[elig, LEGAL]
            picks = elig[np.argsort(-scores)[:need]]
            b[picks] = LEGAL
        else:
            # Drop legal cleanly to CALL/AGENCY
            for i in leg_idx:
                b[i] = AGENCY if inst.allowed[i, AGENCY] else CALL

    # 3. Trim hard cap M (prefer dropping agency before high-value legal, or lowest marginal loss)
    hard_idx = np.flatnonzero((b == AGENCY) | (b == LEGAL))
    if len(hard_idx) > cfg["hard_cap"]:
        excess = len(hard_idx) - cfg["hard_cap"]
        # Sort by ascending gross recovery difference to CALL (lowest loss downgraded first)
        loss = inst.R[hard_idx, b[hard_idx]] - inst.R[hard_idx, CALL]
        drop_order = hard_idx[np.argsort(loss)]
        dropped = 0
        for i in drop_order:
            if dropped >= excess:
                break
            if b[i] == LEGAL and (b == LEGAL).sum() <= cfg["legal_min_cases"]:
                continue
            b[i] = CALL if inst.allowed[i, CALL] else SMS
            dropped += 1
        if dropped < excess:
            rem_hard = np.flatnonzero((b == AGENCY) | (b == LEGAL))
            b[rem_hard[: excess - dropped]] = CALL

    # 4. Trim field visits V
    fld_idx = np.flatnonzero(b == FIELD)
    if len(fld_idx) > cfg["field_slots"]:
        excess = len(fld_idx) - cfg["field_slots"]
        loss = inst.R[fld_idx, FIELD] - inst.R[fld_idx, CALL]
        b[fld_idx[np.argsort(loss)[:excess]]] = CALL

    # 5. Trim call center hours H
    max_calls = int(cfg["call_hours"] // max(inst.hours[CALL], 1e-9))
    call_idx = np.flatnonzero(b == CALL)
    if len(call_idx) > max_calls:
        excess = len(call_idx) - max_calls
        loss = inst.R[call_idx, CALL] - inst.R[call_idx, SMS]
        for i in call_idx[np.argsort(loss)[:excess]]:
            b[i] = SMS if inst.allowed[i, SMS] else CALL
    return b


def _batch_legal_toggle(inst: Instance, a: np.ndarray, rng: np.random.Generator) -> np.ndarray:
    """Specialized jump operator: toggles y=0 <-> y=1 (batch L..M legal accounts)."""
    b = a.copy()
    L = inst.cfg["legal_min_cases"]
    elig = np.flatnonzero(inst.allowed[:, LEGAL])
    if (b == LEGAL).any():
        # Turn off law firm -> downgrade legal accounts to AGENCY / CALL / SMS
        leg = np.flatnonzero(b == LEGAL)
        repl = rng.choice([CALL, AGENCY, SMS], size=len(leg))
        for idx, k_new in zip(leg, repl):
            b[idx] = k_new if inst.allowed[idx, k_new] else CALL
    elif len(elig) >= L:
        # Turn on law firm -> activate m in [L, min(M, len(elig))] top accounts
        m = int(rng.integers(L, min(inst.cfg["hard_cap"], len(elig)) + 1))
        scores = inst.R[elig, LEGAL] + rng.normal(0, 0.05 * inst.R[elig, LEGAL].std() + 1.0, len(elig))
        picks = elig[np.argsort(-scores)[:m]]
        b[picks] = LEGAL
    return _repair_resources(inst, b, rng)


def _stratified_init(inst: Instance, pop: int, rng: np.random.Generator) -> np.ndarray:
    """Build budget-diverse population spanning cheapest allowed (y=0) to legal saturation (y=1)."""
    n = inst.n
    P = []
    # Anchor 0: minimum allowed cost
    cheapest = np.array([int(np.flatnonzero(inst.allowed[i])[np.argmin(inst.C[i, inst.allowed[i]])]) for i in range(n)])
    P.append(cheapest)
    # Anchor 1: all SMS / CALL
    P.append(np.where(inst.allowed[:, SMS], SMS, CALL))

    # Sweeps of randomized marginal greediness / legal probabilities
    for p_idx in range(2, pop):
        frac = (p_idx - 1) / max(pop - 2, 1)
        a = np.zeros(n, dtype=int)
        for i in range(n):
            choices = np.flatnonzero(inst.allowed[i])
            if frac < 0.35:
                # Favor low-cost y=0 region (exclude legal)
                nc = choices[choices != LEGAL]
                choices = nc if len(nc) else choices
                w = np.exp(-0.002 * inst.C[i, choices] * (1.5 - frac))
                w = np.maximum(w, 1e-6)
                a[i] = int(rng.choice(choices, p=w / w.sum()))
            else:
                # High recovery + legal inclusion
                if LEGAL in choices and rng.random() < (0.2 + 0.6 * frac):
                    a[i] = LEGAL
                else:
                    a[i] = int(rng.choice(choices))
        P.append(_repair_resources(inst, a, rng))
    return np.array(P, dtype=int)


# ==============================================================================
# 4. CONSTRAINED NON-DOMINATED SORTING & CROWDING DISTANCE (NSGA-II)
# ==============================================================================

def constrained_nondominated_sort(gross: np.ndarray, cost: np.ndarray, viol: np.ndarray):
    """Deb's constrained-domination fast sort: feasible > infeasible; max gross, min cost."""
    n = len(gross)
    feas = viol <= 1e-9
    S = [[] for _ in range(n)]
    n_dom = np.zeros(n, dtype=int)
    fronts = [[]]

    for p in range(n):
        for q in range(p + 1, n):
            p_dom_q = False
            q_dom_p = False
            if feas[p] and not feas[q]:
                p_dom_q = True
            elif feas[q] and not feas[p]:
                q_dom_p = True
            elif not feas[p] and not feas[q]:
                if viol[p] < viol[q] - 1e-12:
                    p_dom_q = True
                elif viol[q] < viol[p] - 1e-12:
                    q_dom_p = True
            else:
                if gross[p] >= gross[q] - 1e-9 and cost[p] <= cost[q] + 1e-9 and (gross[p] > gross[q] + 1e-9 or cost[p] < cost[q] - 1e-9):
                    p_dom_q = True
                elif gross[q] >= gross[p] - 1e-9 and cost[q] <= cost[p] + 1e-9 and (gross[q] > gross[p] + 1e-9 or cost[q] < cost[p] - 1e-9):
                    q_dom_p = True
            if p_dom_q:
                S[p].append(q)
                n_dom[q] += 1
            elif q_dom_p:
                S[q].append(p)
                n_dom[p] += 1

    ranks = np.empty(n, dtype=int)
    for p in range(n):
        if n_dom[p] == 0:
            ranks[p] = 0
            fronts[0].append(p)
    i = 0
    while fronts[i]:
        nxt = []
        for p in fronts[i]:
            for q in S[p]:
                n_dom[q] -= 1
                if n_dom[q] == 0:
                    ranks[q] = i + 1
                    nxt.append(q)
        i += 1
        fronts.append(nxt)
    fronts.pop()
    return fronts, ranks


def crowding_distance(front: list, gross: np.ndarray, cost: np.ndarray) -> np.ndarray:
    """Lec 13-2 Slide 8 exact crowding distance over normalized 2 objectives."""
    k = len(front)
    cd = np.zeros(k, dtype=float)
    if k <= 2:
        cd[:] = np.inf
        return cd
    objs = [-gross[front], cost[front]]  # minimization form
    for vals in objs:
        order = np.argsort(vals)
        cd[order[0]] = np.inf
        cd[order[-1]] = np.inf
        span = vals[order[-1]] - vals[order[0]]
        if span <= 1e-12:
            continue
        for j in range(1, k - 1):
            if math.isinf(cd[order[j]]):
                continue
            cd[order[j]] += (vals[order[j + 1]] - vals[order[j - 1]]) / span
    return cd


def _nsga2_core(inst: Instance, pop=80, gens=120, pc=0.9, pm=None, seed=0,
                specialized=True, method_name="NSGA-II", max_budget=1e12):
    rng = np.random.default_rng(seed)
    pm = pm or (1.5 / inst.n)
    t0 = time.perf_counter()

    if specialized:
        P = _stratified_init(inst, pop, rng)
    else:
        P = np.array([[rng.choice(np.flatnonzero(inst.allowed[i])) for i in range(inst.n)] for _ in range(pop)], dtype=int)
        P[0] = np.where(inst.allowed[:, SMS], SMS, CALL)

    def eval_pop(mat):
        g, c, _, _ = batch_evaluate(inst, mat)
        v = batch_resource_violation(inst, mat) + np.maximum(0.0, c - max_budget) / 1000.0
        return g, c, v

    archive_X = np.zeros((0, inst.n), dtype=int)
    gP, cP, vP = eval_pop(P)

    for _gen in range(gens):
        fronts, ranks = constrained_nondominated_sort(gP, cP, vP)
        cd_all = np.zeros(pop, dtype=float)
        for fr in fronts:
            cd_all[fr] = crowding_distance(fr, gP, cP)

        # Binary crowded-comparison tournament + crossover + mutation
        off = []
        while len(off) < pop:
            a_i, b_i = rng.integers(pop, size=2)
            p1 = P[a_i] if (ranks[a_i] < ranks[b_i] or (ranks[a_i] == ranks[b_i] and cd_all[a_i] > cd_all[b_i])) else P[b_i]
            c_i, d_i = rng.integers(pop, size=2)
            p2 = P[c_i] if (ranks[c_i] < ranks[d_i] or (ranks[c_i] == ranks[d_i] and cd_all[c_i] > cd_all[d_i])) else P[d_i]

            child = np.where(rng.random(inst.n) < 0.5, p1, p2) if rng.random() < pc else p1.copy()
            mut_mask = rng.random(inst.n) < pm
            for idx in np.flatnonzero(mut_mask):
                child[idx] = rng.choice(np.flatnonzero(inst.allowed[idx]))
            if specialized:
                if rng.random() < 0.12:
                    child = _batch_legal_toggle(inst, child, rng)
                else:
                    child = _repair_resources(inst, child, rng)
            off.append(child)
        Q = np.array(off[:pop], dtype=int)
        gQ, cQ, vQ = eval_pop(Q)

        R = np.vstack([P, Q])
        gR = np.concatenate([gP, gQ])
        cR = np.concatenate([cP, cQ])
        vR = np.concatenate([vP, vQ])

        frontsR, _ = constrained_nondominated_sort(gR, cR, vR)
        next_idx = []
        for fr in frontsR:
            if len(next_idx) + len(fr) <= pop:
                next_idx.extend(fr)
            else:
                cds = crowding_distance(fr, gR, cR)
                need = pop - len(next_idx)
                top = np.argsort(-cds)[:need]
                next_idx.extend([fr[t] for t in top])
                break
        P = R[next_idx]
        gP, cP, vP = gR[next_idx], cR[next_idx], vR[next_idx]

        # Maintain external feasible non-dominated archive so good points aren't lost
        feas = vP <= 1e-9
        if feas.any():
            cand = np.vstack([archive_X, P[feas]]) if len(archive_X) else P[feas]
            archive_X, _, _, _ = filter_feasible_nondominated(inst, cand, max_budget=max_budget)

    # Combine final pop + external archive cleanly
    final_pool = np.vstack([archive_X, P]) if len(archive_X) else P
    a_nd, g_nd, c_nd, n_nd = filter_feasible_nondominated(inst, final_pool, max_budget=max_budget)
    dt = time.perf_counter() - t0
    return dict(method=method_name, assigns=a_nd, gross=g_nd, cost=c_nd, net=n_nd,
                time=dt, feasible_count=int(len(a_nd)), final_pop_feasible=int((vP <= 1e-9).sum()))


def nsga2(inst, pop=80, gens=120, pc=0.9, pm=None, seed=0, max_budget=1e12):
    return _nsga2_core(inst, pop=pop, gens=gens, pc=pc, pm=pm, seed=seed,
                       specialized=True, method_name="NSGA-II", max_budget=max_budget)


def nsga2_vanilla(inst, pop=80, gens=120, pc=0.9, pm=None, seed=0, max_budget=1e12):
    return _nsga2_core(inst, pop=pop, gens=gens, pc=pc, pm=pm, seed=seed,
                       specialized=False, method_name="NSGA-II (Vanilla)", max_budget=max_budget)


# ==============================================================================
# 5. NSGA-III (REFERENCE-POINT NICHE PRESERVATION, DEB & JAIN 2014)
# ==============================================================================

def _associate_reference_points(loss_norm: np.ndarray, cost_norm: np.ndarray, ref_dirs: np.ndarray):
    """Associate normalized points (M, 2) to closest simplex reference line by perp distance."""
    pts = np.column_stack([loss_norm, cost_norm])  # shape (K, 2)
    norms = np.linalg.norm(ref_dirs, axis=1, keepdims=True)  # (R, 1)
    unit_dirs = ref_dirs / np.maximum(norms, 1e-12)
    # Projection length t = pts @ unit_dirs^T -> shape (K, R)
    proj = pts @ unit_dirs.T
    # Perpendicular dist^2 = ||pts||^2 - proj^2
    pts_sq = np.sum(pts ** 2, axis=1, keepdims=True)
    perp_sq = np.maximum(0.0, pts_sq - proj ** 2)
    nearest_ref = np.argmin(perp_sq, axis=1)
    nearest_dist = np.sqrt(perp_sq[np.arange(len(pts)), nearest_ref])
    return nearest_ref, nearest_dist


def nsga3(inst: Instance, pop=80, gens=120, n_refs=25, pc=0.9, pm=None, seed=0, max_budget=1e12):
    """Deb & Jain (2014) NSGA-III adapted with constrained domination and 2D hyperplane niche selection."""
    rng = np.random.default_rng(seed)
    pm = pm or (1.5 / inst.n)
    t0 = time.perf_counter()

    # Das-Dennis 2D simplex reference points w_r = (w, 1 - w)
    ws = np.linspace(0.0, 1.0, n_refs)
    ref_dirs = np.column_stack([ws, 1.0 - ws])

    P = _stratified_init(inst, pop, rng)

    def eval_pop(mat):
        g, c, _, _ = batch_evaluate(inst, mat)
        v = batch_resource_violation(inst, mat) + np.maximum(0.0, c - max_budget) / 1000.0
        return g, c, v

    gP, cP, vP = eval_pop(P)
    archive_X = np.zeros((0, inst.n), dtype=int)

    for _gen in range(gens):
        fronts, ranks = constrained_nondominated_sort(gP, cP, vP)
        off = []
        while len(off) < pop:
            a_i, b_i = rng.integers(pop, size=2)
            p1 = P[a_i] if ranks[a_i] <= ranks[b_i] else P[b_i]
            c_i, d_i = rng.integers(pop, size=2)
            p2 = P[c_i] if ranks[c_i] <= ranks[d_i] else P[d_i]
            child = np.where(rng.random(inst.n) < 0.5, p1, p2) if rng.random() < pc else p1.copy()
            for idx in np.flatnonzero(rng.random(inst.n) < pm):
                child[idx] = rng.choice(np.flatnonzero(inst.allowed[idx]))
            child = _batch_legal_toggle(inst, child, rng) if rng.random() < 0.12 else _repair_resources(inst, child, rng)
            off.append(child)

        Q = np.array(off[:pop], dtype=int)
        gQ, cQ, vQ = eval_pop(Q)
        R = np.vstack([P, Q])
        gR = np.concatenate([gP, gQ])
        cR = np.concatenate([cP, cQ])
        vR = np.concatenate([vP, vQ])

        frontsR, _ = constrained_nondominated_sort(gR, cR, vR)
        next_idx = []
        last_front = []
        for fr in frontsR:
            if len(next_idx) + len(fr) <= pop:
                next_idx.extend(fr)
            else:
                last_front = fr
                break

        if len(next_idx) < pop and last_front:
            comb = next_idx + last_front
            # Ideal normalization across S_t = F_1..F_l
            loss_all = -gR[comb]
            cost_all = cR[comb]
            z1_min, z1_max = loss_all.min(), loss_all.max()
            z2_min, z2_max = cost_all.min(), cost_all.max()
            loss_n = (loss_all - z1_min) / max(z1_max - z1_min, 1.0)
            cost_n = (cost_all - z2_min) / max(z2_max - z2_min, 1.0)
            ref_idx, ref_dist = _associate_reference_points(loss_n, cost_n, ref_dirs)

            # Niche counts from already-accepted fronts next_idx
            m_fixed = len(next_idx)
            rho_j = np.zeros(n_refs, dtype=int)
            for k_idx in range(m_fixed):
                rho_j[ref_idx[k_idx]] += 1

            # Candidate slots inside last_front
            rem_pool = list(range(m_fixed, len(comb)))
            while len(next_idx) < pop and rem_pool:
                active_refs = {ref_idx[p_pos] for p_pos in rem_pool}
                j_min_rho = min(rho_j[r_i] for r_i in active_refs)
                tied_refs = [r_i for r_i in active_refs if rho_j[r_i] == j_min_rho]
                chosen_ref = int(rng.choice(tied_refs))
                cands = [p_pos for p_pos in rem_pool if ref_idx[p_pos] == chosen_ref]
                if rho_j[chosen_ref] == 0:
                    # Pick candidate closest to the reference line
                    pick_pos = min(cands, key=lambda p_pos: ref_dist[p_pos])
                else:
                    pick_pos = int(rng.choice(cands))
                next_idx.append(comb[pick_pos])
                rho_j[chosen_ref] += 1
                rem_pool.remove(pick_pos)

        P = R[next_idx]
        gP, cP, vP = gR[next_idx], cR[next_idx], vR[next_idx]
        feas = vP <= 1e-9
        if feas.any():
            cand = np.vstack([archive_X, P[feas]]) if len(archive_X) else P[feas]
            archive_X, _, _, _ = filter_feasible_nondominated(inst, cand, max_budget=max_budget)

    final_pool = np.vstack([archive_X, P]) if len(archive_X) else P
    a_nd, g_nd, c_nd, n_nd = filter_feasible_nondominated(inst, final_pool, max_budget=max_budget)
    dt = time.perf_counter() - t0
    return dict(method="NSGA-III", assigns=a_nd, gross=g_nd, cost=c_nd, net=n_nd,
                time=dt, feasible_count=int(len(a_nd)), n_refs=n_refs)


# ==============================================================================
# 6. ARCHIVED MULTI-OBJECTIVE SIMULATED ANNEALING (MOSA)
# ==============================================================================

def mosa(inst: Instance, iters=32_000, T0=0.25, alpha=0.99982, archive_cap=120, seed=0, max_budget=1e12):
    """Archived Multi-Objective Simulated Annealing (AMOSA-inspired archive + Chebyshev scalarized energy)."""
    rng = np.random.default_rng(seed)
    t0 = time.perf_counter()

    # Estimate natural gross/cost scale from cheap baseline & legal-saturated anchor
    a0 = np.array([int(np.flatnonzero(inst.allowed[i])[np.argmin(inst.C[i, inst.allowed[i]])]) for i in range(inst.n)])
    g0, c0, _, _ = batch_evaluate(inst, a0)
    a_hi = np.where(inst.allowed[:, LEGAL], LEGAL, np.where(inst.allowed[:, FIELD], FIELD, CALL))
    a_hi = _repair_resources(inst, a_hi, rng)
    g_hi, c_hi, _, _ = batch_evaluate(inst, a_hi)
    g_scale = max(abs(g_hi - g0), inst.df["balance_thb"].sum() * 0.05, 1.0)
    c_scale = max(abs(c_hi - c0), inst.cfg["budget"], 1.0)

    def eval_one(vec):
        g, c, _, _ = batch_evaluate(inst, vec)
        v = float(batch_resource_violation(inst, vec)[0] + max(0.0, c - max_budget) / 1000.0)
        return g, c, v

    a = a0.copy()
    ga, ca, va = eval_one(a)
    arch_X = [a.copy()] if va <= 1e-9 else []
    T = float(T0)

    for it in range(iters):
        # Periodically diversify across trade-off weights and restart from random archive member
        lam = 0.02 + 0.96 * (0.5 + 0.5 * math.sin(2.0 * math.pi * it / max(iters / 5.0, 1.0)))
        if arch_X and rng.random() < 0.015:
            a = arch_X[int(rng.integers(len(arch_X)))].copy()
            ga, ca, va = eval_one(a)

        if rng.random() < 0.06:
            b = _batch_legal_toggle(inst, a, rng)
        else:
            b = a.copy()
            i = int(rng.integers(inst.n))
            b[i] = int(rng.choice(np.flatnonzero(inst.allowed[i])))
            if rng.random() < 0.30:
                j = int(rng.integers(inst.n))
                if inst.allowed[i, a[j]] and inst.allowed[j, a[i]]:
                    b[i], b[j] = a[j], a[i]
            b = _repair_resources(inst, b, rng)

        gb, cb, vb = eval_one(b)

        ea = lam * (-ga / g_scale) + (1.0 - lam) * (ca / c_scale) + 5.0 * va
        eb = lam * (-gb / g_scale) + (1.0 - lam) * (cb / c_scale) + 5.0 * vb
        b_dom_a = (vb <= 1e-9 and va <= 1e-9 and gb >= ga and cb <= ca and (gb > ga or cb < ca))
        delta = eb - ea
        if b_dom_a or delta <= 0.0 or rng.random() < math.exp(-delta / max(T, 1e-9)):
            a, ga, ca, va = b, gb, cb, vb
            if va <= 1e-9:
                arch_X.append(a.copy())
                if len(arch_X) > archive_cap * 2:
                    mat, gf, cf, _ = filter_feasible_nondominated(inst, np.array(arch_X, dtype=int), max_budget=max_budget)
                    if len(mat) > archive_cap:
                        cd = crowding_distance(list(range(len(mat))), gf, cf)
                        mat = mat[np.argsort(-cd)[:archive_cap]]
                    arch_X = [row.copy() for row in mat]
        T *= alpha

    if not arch_X:
        arch_X = [a]
    a_nd, g_nd, c_nd, n_nd = filter_feasible_nondominated(inst, np.array(arch_X, dtype=int), max_budget=max_budget)
    dt = time.perf_counter() - t0
    return dict(method="MOSA", assigns=a_nd, gross=g_nd, cost=c_nd, net=n_nd,
                time=dt, feasible_count=int(len(a_nd)))


# ==============================================================================
# 7. MULTI-OBJECTIVE METRICS SUITE & POST-PARETO K-MEANS CLUSTERING
# ==============================================================================

def normalize_min_space(gross: np.ndarray, cost: np.ndarray, pf_gross: np.ndarray, pf_cost: np.ndarray):
    """Map (max gross, min cost) to minimization cube [0,1]^2 anchored by exact PF* box."""
    g_min, g_max = float(pf_gross.min()), float(pf_gross.max())
    c_min, c_max = float(pf_cost.min()), float(pf_cost.max())
    f1_loss = (g_max - gross) / max(g_max - g_min, 1.0)
    f2_cost = (cost - c_min) / max(c_max - c_min, 1.0)
    return np.column_stack([f1_loss, f2_cost])


def hypervolume_2d_nadir(pts_min: np.ndarray, nadir=(1.05, 1.05)) -> float:
    """Exact 2D hypervolume wrt nadir reference point for minimization objective vectors."""
    if len(pts_min) == 0:
        return 0.0
    # Filter points inside nadir & non-dominated
    in_box = (pts_min[:, 0] < nadir[0]) & (pts_min[:, 1] < nadir[1])
    pts = pts_min[in_box]
    if len(pts) == 0:
        return 0.0
    # Keep strictly non-dominated in minimization sense
    order = np.lexsort((pts[:, 1], pts[:, 0]))
    pts = pts[order]
    nd = []
    best_y = np.inf
    for x, y in pts:
        if y < best_y - 1e-12:
            nd.append((float(x), float(y)))
            best_y = y
    hv = 0.0
    for i, (x, y) in enumerate(nd):
        next_x = nd[i + 1][0] if i + 1 < len(nd) else nadir[0]
        hv += (next_x - x) * (nadir[1] - y)
    return float(hv)


def evaluate_front_metrics(gross, cost, pf_gross, pf_cost, nadir=(1.05, 1.05)):
    """Compute HV, HR, GD (Lec 14-3 |S*| convention), GD_vv, Spacing (L1, n-1), ER, |PF|."""
    if len(gross) == 0:
        return dict(hv=0.0, hr=0.0, gd_slide=float("inf"), gd_vv=float("inf"),
                    spacing=float("inf"), er=1.0, cardinality=0)
    pts = normalize_min_space(gross, cost, pf_gross, pf_cost)
    ref = normalize_min_space(pf_gross, pf_cost, pf_gross, pf_cost)
    hv_star = hypervolume_2d_nadir(ref, nadir=nadir)
    hv = hypervolume_2d_nadir(pts, nadir=nadir)
    hr = hv / max(hv_star, 1e-12)

    # Pairwise Euclidean distance matrix (|ref| x |pts|)
    diff = ref[:, None, :] - pts[None, :, :]
    dmat = np.sqrt(np.sum(diff ** 2, axis=2))
    gd_slide = float(dmat.min(axis=1).mean())  # Lec 14-3 Slide 16: mean over r in S*
    gd_vv = float(math.sqrt(np.sum(dmat.min(axis=0) ** 2)) / len(pts))

    # Schott Spacing (L1 nearest-neighbor distance, denominator n - 1)
    if len(pts) >= 2:
        l1_mat = np.sum(np.abs(pts[:, None, :] - pts[None, :, :]), axis=2)
        np.fill_diagonal(l1_mat, np.inf)
        d_i = l1_mat.min(axis=1)
        d_bar = d_i.mean()
        spacing = float(np.sqrt(np.sum((d_bar - d_i) ** 2) / (len(pts) - 1)))
    else:
        spacing = 0.0

    # Error ratio wrt normalized exact points (tol 1e-3)
    matched = (dmat.min(axis=0) <= 1e-3).sum()
    er = float(1.0 - matched / len(pts))

    return dict(
        hv=float(hv), hv_star=float(hv_star), hr=float(hr),
        gd_slide=gd_slide, gd_vv=gd_vv, spacing=spacing, er=er, cardinality=int(len(pts)),
    )


def binary_coverage(gA, cA, gB, cB, tol=1e-6) -> float:
    """Zitzler C(A, B): fraction of solutions in B weakly dominated by at least one solution in A."""
    if len(gB) == 0 or len(gA) == 0:
        return 0.0
    dom = ((gA[:, None] >= gB[None, :] - tol) & (cA[:, None] <= cB[None, :] + tol)).any(axis=0)
    return float(dom.mean())


def post_pareto_kmeans(gross: np.ndarray, cost: np.ndarray, k_range=(2, 3, 4, 5), seed=613):
    """Lec 14-2 Post-Pareto K-means + Average Silhouette Width + closest representatives."""
    pts = normalize_min_space(gross, cost, gross, cost)
    n = len(pts)
    rng = np.random.default_rng(seed)

    def silhouette(X, labels, k_val):
        if k_val <= 1 or k_val >= len(X):
            return -1.0
        s_vals = []
        dmat = np.sqrt(np.sum((X[:, None, :] - X[None, :, :]) ** 2, axis=2))
        for i in range(len(X)):
            same = (labels == labels[i])
            if same.sum() <= 1:
                s_vals.append(0.0)
                continue
            a_i = dmat[i, same].sum() / (same.sum() - 1)
            b_i = min(dmat[i, labels == other].mean() for other in range(k_val) if other != labels[i] and (labels == other).any())
            s_vals.append((b_i - a_i) / max(a_i, b_i, 1e-12))
        return float(np.mean(s_vals))

    best = None
    scores = {}
    for k_val in k_range:
        if k_val >= n:
            continue
        # K-means++ / quantile deterministic initialization across sorted frontier + restarts
        best_sse, best_lbl, best_ctr = np.inf, None, None
        for r_try in range(15):
            if r_try == 0:
                q_idx = np.linspace(0, n - 1, k_val, dtype=int)
                ctrs = pts[q_idx].copy()
            else:
                ctrs = pts[rng.choice(n, size=k_val, replace=False)].copy()
            for _ in range(50):
                d = np.sqrt(np.sum((pts[:, None, :] - ctrs[None, :, :]) ** 2, axis=2))
                lbl = d.argmin(axis=1)
                new_c = np.array([pts[lbl == j].mean(axis=0) if (lbl == j).any() else ctrs[j] for j in range(k_val)])
                if np.allclose(new_c, ctrs):
                    break
                ctrs = new_c
            sse = float(sum(np.sum((pts[lbl == j] - ctrs[j]) ** 2) for j in range(k_val)))
            if sse < best_sse:
                best_sse, best_lbl, best_ctr = sse, lbl, ctrs

        sil = silhouette(pts, best_lbl, k_val)
        scores[int(k_val)] = dict(silhouette=sil, sse=best_sse)
        if best is None or sil > best["silhouette"]:
            reps = []
            for j in range(k_val):
                idx_j = np.flatnonzero(best_lbl == j)
                if len(idx_j) == 0:
                    continue
                d_j = np.sqrt(np.sum((pts[idx_j] - best_ctr[j]) ** 2, axis=1))
                rep_i = int(idx_j[np.argmin(d_j)])
                reps.append(dict(cluster=int(j + 1), size=int(len(idx_j)), index=rep_i,
                                 cost=float(cost[rep_i]), gross=float(gross[rep_i])))
            best = dict(best_k=int(k_val), silhouette=sil, sse=best_sse, labels=best_lbl.tolist(), representatives=reps)
    if best is not None:
        best["k_scores"] = scores
    return best
