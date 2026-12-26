"""
Sprint 6.7 Phase 2 — Per-bucket R@K + MRR + bootstrap CI95.

Reads:
  - scripts/eval-phase6/sprint67-buckets.jsonl  (Phase 1 output)
  - results-c4b-full.json + results-c4b-v3-with-hybrid.json  (retrieved_files)

For each bucket × each retriever:
  - mean R@1, R@5, R@10, MRR with 95% non-paired bootstrap CI
  - paired bootstrap delta for NREKI hybrid - voyage-3 over A_voyage

Outputs:
  scripts/eval-phase6/sprint67-metrics.json
  scripts/eval-phase6/sprint67-metrics.md
"""

import json
import random
import sys
from collections import defaultdict
from pathlib import Path
from typing import TypedDict

from recorded_runs import Cell, Json, Task, as_object, as_text, first_rank, load_runs

ROOT = Path(__file__).resolve().parents[2]
BUCKETS = ROOT / "scripts" / "eval-phase6" / "sprint67-buckets.jsonl"
FULL = ROOT / "results-c4b-full.json"
HYBRID = ROOT / "results-c4b-v3-with-hybrid.json"
OUT_JSON = ROOT / "scripts" / "eval-phase6" / "sprint67-metrics.json"
OUT_MD = ROOT / "scripts" / "eval-phase6" / "sprint67-metrics.md"

RESAMPLES = 10_000
SEED = 42
TOPK = 10


class TaskScore(TypedDict):
    r1: float
    r5: float
    r10: float
    mrr: float


class RunnerBlock(TypedDict):
    n: int
    n_attempted: int
    n_skipped: int
    n_errored: int
    recall_at_1: list[float] | None
    recall_at_5: list[float] | None
    recall_at_10: list[float] | None
    mrr: list[float] | None


class PairedBlock(TypedDict):
    n_pair: int
    delta_recall_at_5: list[float] | None
    delta_recall_at_10: list[float] | None
    delta_mrr: list[float] | None


class BucketBlock(TypedDict):
    n_tasks: int
    per_runner: dict[str, RunnerBlock]
    paired_hybrid_vs_voyage: PairedBlock


def load_data() -> tuple[list[Task], dict[str, str]]:
    buckets: dict[str, str] = {}
    with open(BUCKETS, encoding="utf-8") as f:
        for i, line in enumerate(f, 1):
            if not line.strip():
                continue
            where = f"{BUCKETS.name}, line {i}"
            read: Json = json.loads(line)
            b = as_object(read, where)
            buckets[as_text(b.get("instance_id"), f"{where}, instance_id")] = as_text(b.get("bucket"), f"{where}, bucket")
    return load_runs(FULL, HYBRID), buckets


def task_metric(cell: Cell | None, gt_strict: list[str]) -> TaskScore | None:
    if cell is None or cell.error:
        return None
    if not gt_strict:
        return {"r1": 1.0, "r5": 1.0, "r10": 1.0, "mrr": 1.0}
    rank = first_rank(cell.retrieved_files, set(gt_strict))
    return {
        "r1": 1.0 if rank == 1 else 0.0,
        "r5": 1.0 if (rank is not None and rank <= 5) else 0.0,
        "r10": 1.0 if (rank is not None and rank <= 10) else 0.0,
        "mrr": 0.0 if rank is None else 1.0 / rank,
    }


def bootstrap_ci(values: list[float], resamples: int = RESAMPLES, seed: int = SEED) -> tuple[float, float, float]:
    if not values:
        return (float("nan"), float("nan"), float("nan"))
    rng = random.Random(seed)
    n = len(values)
    sims: list[float] = []
    for _ in range(resamples):
        s = sum(values[rng.randint(0, n - 1)] for _ in range(n)) / n
        sims.append(s)
    sims.sort()
    return (sum(values) / n,
            sims[int(0.025 * (len(sims) - 1))],
            sims[int(0.975 * (len(sims) - 1))])


def paired_bootstrap(deltas: list[float], resamples: int = RESAMPLES, seed: int = SEED) -> tuple[float, float, float]:
    if not deltas:
        return (float("nan"), float("nan"), float("nan"))
    rng = random.Random(seed)
    n = len(deltas)
    sims: list[float] = []
    for _ in range(resamples):
        s = sum(deltas[rng.randint(0, n - 1)] for _ in range(n)) / n
        sims.append(s)
    sims.sort()
    return (sum(deltas) / n,
            sims[int(0.025 * (len(sims) - 1))],
            sims[int(0.975 * (len(sims) - 1))])


def main() -> None:
    tasks, bucket_by_id = load_data()
    runners = ["nreki-mbf-on", "hybrid-rrf", "voyage-3", "bm25", "ripgrep", "aider"]

    # Group tasks by bucket
    by_bucket: defaultdict[str, list[Task]] = defaultdict(list)
    for t in tasks:
        bucket = bucket_by_id.get(t.instance_id, "C")
        by_bucket[bucket].append(t)

    print(f"Bucket sizes: A={len(by_bucket['A'])}, "
          f"B={len(by_bucket['B'])}, C={len(by_bucket['C'])}",
          file=sys.stderr)

    buckets: dict[str, BucketBlock] = {}
    for bucket in ("A", "B", "C"):
        bucket_tasks = by_bucket[bucket]
        per_runner: dict[str, RunnerBlock] = {}
        # Per-runner: collect metric vectors only on tasks where the runner succeeded
        for r in runners:
            r1: list[float] = []
            r5: list[float] = []
            r10: list[float] = []
            mrr: list[float] = []
            n_attempted = 0
            n_skipped = 0
            n_errored = 0
            for t in bucket_tasks:
                cell = t.runners.get(r)
                if cell is None:
                    continue
                n_attempted += 1
                tm = task_metric(cell, t.strict_src)
                if tm is None:
                    if "SKIPPED" in cell.error or "subset" in cell.error.lower():
                        n_skipped += 1
                    else:
                        n_errored += 1
                    continue
                r1.append(tm["r1"])
                r5.append(tm["r5"])
                r10.append(tm["r10"])
                mrr.append(tm["mrr"])
            if r1:
                per_runner[r] = {
                    "n": len(r1),
                    "n_attempted": n_attempted,
                    "n_skipped": n_skipped,
                    "n_errored": n_errored,
                    "recall_at_1": list(bootstrap_ci(r1)),
                    "recall_at_5": list(bootstrap_ci(r5, seed=SEED + 1)),
                    "recall_at_10": list(bootstrap_ci(r10, seed=SEED + 2)),
                    "mrr": list(bootstrap_ci(mrr, seed=SEED + 3)),
                }
            else:
                per_runner[r] = {
                    "n": 0,
                    "n_attempted": n_attempted,
                    "n_skipped": n_skipped,
                    "n_errored": n_errored,
                    "recall_at_1": None,
                    "recall_at_5": None,
                    "recall_at_10": None,
                    "mrr": None,
                }

        # Paired NREKI hybrid - voyage-3 (per the H0/H1 test)
        nh = "hybrid-rrf"
        v = "voyage-3"
        deltas_r5: list[float] = []
        deltas_r10: list[float] = []
        deltas_mrr: list[float] = []
        n_pair = 0
        for t in bucket_tasks:
            nh_tm = task_metric(t.runners.get(nh), t.strict_src)
            v_tm = task_metric(t.runners.get(v), t.strict_src)
            if nh_tm is None or v_tm is None:
                continue
            n_pair += 1
            deltas_r5.append(nh_tm["r5"] - v_tm["r5"])
            deltas_r10.append(nh_tm["r10"] - v_tm["r10"])
            deltas_mrr.append(nh_tm["mrr"] - v_tm["mrr"])
        delta_block: PairedBlock = {
            "n_pair": n_pair,
            "delta_recall_at_5": list(paired_bootstrap(deltas_r5)) if deltas_r5 else None,
            "delta_recall_at_10": list(paired_bootstrap(deltas_r10, seed=SEED + 1)) if deltas_r10 else None,
            "delta_mrr": list(paired_bootstrap(deltas_mrr, seed=SEED + 2)) if deltas_mrr else None,
        }

        buckets[bucket] = {
            "n_tasks": len(bucket_tasks),
            "per_runner": per_runner,
            "paired_hybrid_vs_voyage": delta_block,
        }

    results = {
        "version": "sprint-6.7",
        "topK": TOPK,
        "bootstrap_resamples": RESAMPLES,
        "bootstrap_seed": SEED,
        "bucket_sizes": {b: len(by_bucket[b]) for b in ("A", "B", "C")},
        "buckets": buckets,
    }
    OUT_JSON.write_text(json.dumps(results, indent=2), encoding="utf-8")
    print(f"Wrote {OUT_JSON}", file=sys.stderr)

    # Markdown
    lines = ["# Sprint 6.7 — Phase 2 per-bucket metrics", ""]
    lines.append(f"Top-K={TOPK}, bootstrap resamples={RESAMPLES}, seed={SEED}.")
    lines.append(f"Bucket sizes: A={len(by_bucket['A'])}, B={len(by_bucket['B'])}, C={len(by_bucket['C'])}.")
    lines.append("")

    def fmt(triple: list[float] | None) -> str:
        if triple is None:
            return "—"
        obs, lo, hi = triple
        return f"{obs:.3f} [{lo:.3f}, {hi:.3f}]"

    for bucket in ("A", "B", "C"):
        b = buckets[bucket]
        lines.append(f"## Bucket {bucket} (N={b['n_tasks']})")
        lines.append("")
        if b["n_tasks"] == 0:
            lines.append("(empty bucket)")
            lines.append("")
            continue
        lines.append("| Retriever | N succ / N attempted | R@1 | R@5 | R@10 | MRR |")
        lines.append("|---|---|---|---|---|---|")
        for r in runners:
            pr = b["per_runner"][r]
            n_succ = pr["n"]
            n_att = pr["n_attempted"]
            if n_succ == 0:
                lines.append(f"| {r} | {n_succ}/{n_att} (skip={pr['n_skipped']}, err={pr['n_errored']}) | — | — | — | — |")
            else:
                lines.append(
                    f"| {r} | {n_succ}/{n_att} "
                    f"(skip={pr['n_skipped']}, err={pr['n_errored']}) | "
                    f"{fmt(pr['recall_at_1'])} | {fmt(pr['recall_at_5'])} | "
                    f"{fmt(pr['recall_at_10'])} | {fmt(pr['mrr'])} |"
                )
        lines.append("")
        d = b["paired_hybrid_vs_voyage"]
        lines.append(f"### Paired delta NREKI hybrid - voyage-3 (Bucket {bucket}, n_pair={d['n_pair']})")
        lines.append("")
        if d["n_pair"] == 0:
            lines.append("No tasks where both ran successfully — paired test not applicable.")
        else:
            lines.append(f"- delta R@5  : {fmt(d['delta_recall_at_5'])}")
            lines.append(f"- delta R@10 : {fmt(d['delta_recall_at_10'])}")
            lines.append(f"- delta MRR  : {fmt(d['delta_mrr'])}")
        lines.append("")

    OUT_MD.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"Wrote {OUT_MD}", file=sys.stderr)


if __name__ == "__main__":
    main()
