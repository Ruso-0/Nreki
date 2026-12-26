"""
The recorded runs of the benchmark, as the scripts of this folder read them.

json.load gives Any: with a field that is missing, or that holds something
else, a script would stop far from the cause or go on to a wrong number. Here
each field is looked at when it is read.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from pathlib import Path
from typing import TypeAlias, TypedDict

Json: TypeAlias = "dict[str, Json] | list[Json] | str | int | float | bool | None"


def as_object(value: Json, where: str) -> dict[str, Json]:
    if isinstance(value, dict):
        return value
    raise ValueError(f"{where}: an object was expected")


def as_text(value: Json, where: str) -> str:
    if isinstance(value, str):
        return value
    raise ValueError(f"{where}: a text was expected")


def as_texts(value: Json, where: str) -> list[str]:
    if isinstance(value, list):
        return [as_text(item, where) for item in value]
    raise ValueError(f"{where}: a list of texts was expected")


def as_number(value: Json, where: str) -> float:
    if isinstance(value, (int, float)):
        return value
    raise ValueError(f"{where}: a number was expected")


@dataclass(frozen=True)
class Cell:
    """What one retriever did with one task. After an error the rest may be missing."""

    where: str
    result: dict[str, Json]
    metrics: Json

    @property
    def error(self) -> str:
        error = self.result.get("error")
        return as_text(error, f"{self.where}, error") if error else ""

    @property
    def retrieved_files(self) -> list[str]:
        return as_texts(self.result.get("retrieved_files", []), f"{self.where}, retrieved_files")

    def _metric(self, name: str) -> float:
        return as_number(as_object(self.metrics, f"{self.where}, metrics").get(name), f"{self.where}, {name}")

    @property
    def token_cost(self) -> float:
        return self._metric("token_cost")

    @property
    def latency_ms(self) -> float:
        return self._metric("latency_ms")


@dataclass(frozen=True)
class Task:
    instance_id: str
    repo: str
    strict_src: list[str]
    runners: dict[str, Cell | None]


class Pair(TypedDict):
    f1: str
    f2: str
    has_type_edge: bool
    has_any_edge: bool
    jaccard: float
    f1_missing: bool
    f2_missing: bool


class Classified(TypedDict):
    """A line of sprint67-buckets.jsonl, which sprint67-classify.py writes."""

    instance_id: str
    repo: str
    gt_size: int
    bucket: str
    reason: str
    pairs: list[Pair]


def _cell(value: Json, where: str) -> Cell | None:
    if not value:
        return None
    body = as_object(value, where)
    return Cell(where, as_object(body.get("result") or {}, f"{where}, result"), body.get("metrics"))


def read_tasks(path: Path) -> list[Task]:
    with open(path, encoding="utf-8") as f:
        recorded: Json = json.load(f)
    per_task = as_object(recorded, path.name).get("per_task")
    if not isinstance(per_task, list):
        raise ValueError(f"{path.name}, per_task: a list was expected")
    tasks: list[Task] = []
    for i, value in enumerate(per_task):
        where = f"{path.name}, task {i}"
        task = as_object(value, where)
        tasks.append(Task(
            instance_id=as_text(task.get("instance_id"), f"{where}, instance_id"),
            repo=as_text(task.get("repo"), f"{where}, repo"),
            strict_src=as_texts(as_object(task.get("ground_truth"), f"{where}, ground_truth").get("strict_src"), f"{where}, strict_src"),
            runners={name: _cell(cell, f"{where}, {name}")
                     for name, cell in as_object(task.get("runners"), f"{where}, runners").items()},
        ))
    return tasks


def load_runs(full: Path, hybrid: Path) -> list[Task]:
    """The tasks of `full`, each with the hybrid-rrf cell that `hybrid` has for it."""
    hybrid_by_id = {t.instance_id: t for t in read_tasks(hybrid)}
    tasks = read_tasks(full)
    for task in tasks:
        other = hybrid_by_id.get(task.instance_id)
        if other and "hybrid-rrf" in other.runners:
            task.runners["hybrid-rrf"] = other.runners["hybrid-rrf"]
    return tasks


def first_rank(retrieved: list[str], truth_set: set[str]) -> int | None:
    for i, f in enumerate(retrieved):
        if f in truth_set:
            return i + 1
    return None
