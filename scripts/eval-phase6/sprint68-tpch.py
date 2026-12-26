"""
Sprint 6.8 Phase 2 + 3 — Tokens Per Correct Hit (TPCH) analysis.

Computes the pre-registered TPCH metric per retriever at K=5 with
N_retry ∈ {0, 1, 2}, plus the foveal ideal vs effective ratio.

Data sources:
  - results-c4b-full.json (per-task token_cost, retrieved_files)
  - results-c4b-v3-with-hybrid.json (hybrid-rrf cell)

Formula (frozen in sprint68-preregistration.md):
  TPCH(r, N_retry) = Σ_t tokens(t,r) × (1 + N_retry × (1 - hit_5(t,r)))
                     ─────────────────────────────────────────────────
                                   Σ_t hit_5(t, r)

Outputs:
  scripts/eval-phase6/sprint68-tpch.json
  scripts/eval-phase6/sprint68-tpch.md
"""

import json
import random
import sys
from pathlib import Path
from statistics import mean
from typing import TypedDict

from recorded_runs import Cell, first_rank, load_runs

ROOT = Path(__file__).resolve().parents[2]
FULL = ROOT / "results-c4b-full.json"
HYBRID = ROOT / "results-c4b-v3-with-hybrid.json"
OUT_JSON = ROOT / "scripts" / "eval-phase6" / "sprint68-tpch.json"
OUT_MD = ROOT / "scripts" / "eval-phase6" / "sprint68-tpch.md"

K = 5
RESAMPLES = 10_000
SEED = 42


class Observed(TypedDict):
    observed: float
    ci95_low: float
    ci95_high: float


class RunnerBlock(TypedDict):
    n: int
    hits_at_5: int
    recall_at_5: float
    tokens_p50: float
    tokens_p95: float
    tokens_mean: float
    tokens_sum: float
    tpch: dict[str, Observed]


class SubsetBlock(TypedDict):
    n: int
    hits_at_5: int
    recall_at_5: float
    tokens_p50: float
    tokens_sum: float
    tpch: dict[str, Observed]


def task_cell(cell: Cell | None, gt_strict: list[str]) -> tuple[float, int] | None:
    """Returns (tokens, hit_5), or None if the cell is missing or errored."""
    if cell is None or cell.error:
        return None
    if not gt_strict:
        return (cell.token_cost, 1)
    rank = first_rank(cell.retrieved_files, set(gt_strict))
    hit_5 = 1 if (rank is not None and rank <= K) else 0
    return (cell.token_cost, hit_5)


def percentile(xs: list[float], p: float) -> float:
    if not xs:
        return float("nan")
    s = sorted(xs)
    if len(s) == 1:
        return s[0]
    import math
    k = (p / 100) * (len(s) - 1)
    lo, hi = int(math.floor(k)), int(math.ceil(k))
    if lo == hi:
        return s[lo]
    return s[lo] + (s[hi] - s[lo]) * (k - lo)


def bootstrap_tpch(
    pairs: list[tuple[float, int]], n_retry: int, resamples: int = RESAMPLES, seed: int = SEED,
) -> tuple[float, float, float]:
    """
    pairs: list of (tokens, hit_5).
    Returns (observed_tpch, ci_low, ci_high).
    """
    if not pairs:
        return (float("nan"), float("nan"), float("nan"))
    rng = random.Random(seed)
    sims: list[float] = []
    n = len(pairs)
    for _ in range(resamples):
        num = 0.0
        denom = 0
        for _ in range(n):
            tok, h = pairs[rng.randint(0, n - 1)]
            num += tok * (1 + n_retry * (1 - h))
            denom += h
        if denom == 0:
            sims.append(float("inf"))
        else:
            sims.append(num / denom)
    sims_finite = sorted(x for x in sims if x != float("inf"))
    if not sims_finite:
        return (float("inf"), float("inf"), float("inf"))
    # observed = formula on the actual data
    num = sum(tok * (1 + n_retry * (1 - h)) for tok, h in pairs)
    denom = sum(h for _, h in pairs)
    observed = float("inf") if denom == 0 else num / denom
    lo = sims_finite[int(0.025 * (len(sims_finite) - 1))]
    hi = sims_finite[int(0.975 * (len(sims_finite) - 1))]
    return (observed, lo, hi)


def tpch_at_each_retry(pairs: list[tuple[float, int]], seed: int) -> dict[str, Observed]:
    tpch: dict[str, Observed] = {}
    for n_retry in (0, 1, 2):
        obs, lo, hi = bootstrap_tpch(pairs, n_retry, seed=seed + n_retry)
        tpch[f"n_retry_{n_retry}"] = {
            "observed": obs,
            "ci95_low": lo,
            "ci95_high": hi,
        }
    return tpch


def analyze() -> None:
    tasks = load_runs(FULL, HYBRID)
    runners = ["nreki-mbf-off", "nreki-mbf-on", "hybrid-rrf",
               "bm25", "ripgrep", "fast_grep",
               "voyage-3", "aider"]

    # Sweep N=100 ("native") and the all-runners intersection
    # subset where every measured retriever succeeded.
    successful_ids: dict[str, set[str]] = {r: set() for r in runners}
    cells: dict[str, dict[str, tuple[float, int]]] = {r: {} for r in runners}  # cells[r][instance_id] = (tokens, hit_5)
    for t in tasks:
        for r in runners:
            cell = task_cell(t.runners.get(r), t.strict_src)
            if cell is None:
                continue
            cells[r][t.instance_id] = cell
            successful_ids[r].add(t.instance_id)

    # Native (per-runner own successful subset)
    native: dict[str, RunnerBlock] = {}
    for r in runners:
        pairs = list(cells[r].values())
        if not pairs:
            continue
        tokens_all = [p[0] for p in pairs]
        hits = sum(p[1] for p in pairs)
        native[r] = {
            "n": len(pairs),
            "hits_at_5": hits,
            "recall_at_5": hits / len(pairs),
            "tokens_p50": percentile(tokens_all, 50),
            "tokens_p95": percentile(tokens_all, 95),
            "tokens_mean": mean(tokens_all),
            "tokens_sum": sum(tokens_all),
            "tpch": tpch_at_each_retry(pairs, SEED),
        }

    # Apples-to-apples: tasks where EVERY runner with N>=80 succeeded.
    # Voyage (N=16) and aider (N=13) are kept out of the intersection;
    # reported separately on their own subsets.
    full100_runners = [r for r in runners
                       if r not in ("voyage-3", "aider")
                       and len(successful_ids[r]) >= 80]
    intersection_ids: set[str] | None = None
    for r in full100_runners:
        if intersection_ids is None:
            intersection_ids = set(successful_ids[r])
        else:
            intersection_ids &= successful_ids[r]
    if intersection_ids is None:
        intersection_ids = set()

    in_subset: dict[str, SubsetBlock] = {}
    subset_runners = full100_runners + ["voyage-3", "aider"] if intersection_ids else []
    for r in subset_runners:
        pairs = [cells[r][iid] for iid in intersection_ids if iid in cells[r]]
        if not pairs:
            continue
        hits = sum(p[1] for p in pairs)
        tokens_all = [p[0] for p in pairs]
        in_subset[r] = {
            "n": len(pairs),
            "hits_at_5": hits,
            "recall_at_5": hits / len(pairs),
            "tokens_p50": percentile(tokens_all, 50),
            "tokens_sum": sum(tokens_all),
            "tpch": tpch_at_each_retry(pairs, SEED + 100),
        }

    out = {
        "version": "sprint-6.8",
        "K": K,
        "bootstrap_resamples": RESAMPLES,
        "seed": SEED,
        "per_runner": {r: native.get(r) or {"n": 0, "status": "NOT_MEASURED"} for r in runners},
        "intersection_full100_runners": sorted(full100_runners),
        "intersection_size": len(intersection_ids),
        **({"intersection_block": {r: in_subset.get(r) or {"n": 0, "status": "NOT_IN_SUBSET"} for r in subset_runners}}
           if intersection_ids else {}),
    }

    OUT_JSON.write_text(json.dumps(out, indent=2, default=str),
                        encoding="utf-8")
    print(f"Wrote {OUT_JSON}", file=sys.stderr)

    # ---- Markdown ----
    lines = ["# Sprint 6.8 — TPCH analysis", ""]
    lines.append(f"K={K}, bootstrap resamples={RESAMPLES}, seed={SEED}.")
    lines.append("Hit = ground_truth.strict_src ∩ retrieved_files[0:K] non-empty.")
    lines.append("")
    lines.append("## Per-retriever native (each retriever's own success subset)")
    lines.append("")
    lines.append("| Retriever | N | hits@5 | R@5 | tokens p50 | tokens p95 | TPCH @N=0 | TPCH @N=1 | TPCH @N=2 |")
    lines.append("|---|---|---|---|---|---|---|---|---|")

    def fmt_tpch(d: Observed) -> str:
        if d["observed"] == float("inf"):
            return "∞ (no hits)"
        return f"{d['observed']:.0f} [{d['ci95_low']:.0f}, {d['ci95_high']:.0f}]"

    for r in runners:
        body = native.get(r)
        if body is None:
            lines.append(f"| {r} | 0 | — | — | — | — | — | — | — |")
            continue
        t = body["tpch"]
        lines.append(
            f"| {r} | {body['n']} | {body['hits_at_5']} | "
            f"{body['recall_at_5']:.3f} | {body['tokens_p50']:.0f} | "
            f"{body['tokens_p95']:.0f} | "
            f"{fmt_tpch(t['n_retry_0'])} | {fmt_tpch(t['n_retry_1'])} | "
            f"{fmt_tpch(t['n_retry_2'])} |"
        )

    if intersection_ids:
        lines.append("")
        lines.append(f"## Apples-to-apples intersection (N={len(intersection_ids)} tasks where all full-100 runners succeeded)")
        lines.append("")
        lines.append("Intersection includes: " + ", ".join(sorted(full100_runners)))
        lines.append("")
        lines.append("| Retriever | n in subset | R@5 | tokens p50 | TPCH @N=0 | TPCH @N=1 | TPCH @N=2 |")
        lines.append("|---|---|---|---|---|---|---|")
        for r in runners:
            body = in_subset.get(r)
            if body is None:
                lines.append(f"| {r} | 0 | — | — | — | — | — |")
                continue
            t = body["tpch"]
            lines.append(
                f"| {r} | {body['n']} | {body['recall_at_5']:.3f} | "
                f"{body['tokens_p50']:.0f} | "
                f"{fmt_tpch(t['n_retry_0'])} | {fmt_tpch(t['n_retry_1'])} | "
                f"{fmt_tpch(t['n_retry_2'])} |"
            )
    OUT_MD.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"Wrote {OUT_MD}", file=sys.stderr)


if __name__ == "__main__":
    analyze()
