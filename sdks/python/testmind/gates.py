"""Quality gates, identical semantics to the TypeScript SDK/CLI: "passRate>=95,failed<=0,total>=1"."""
from __future__ import annotations

import operator
import re
from dataclasses import dataclass
from typing import Any, Dict, List

METRICS = ("total", "passed", "failed", "errors", "skipped", "passRate")
DEFAULT_GATES = "total>=1,failed<=0,errors<=0"
_OPS = {">=": operator.ge, "<=": operator.le, ">": operator.gt, "<": operator.lt, "==": operator.eq, "!=": operator.ne}
_RE = re.compile(r"^([A-Za-z]+)\s*(>=|<=|==|!=|>|<)\s*(-?\d+(?:\.\d+)?)$")


@dataclass(frozen=True)
class Gate:
    metric: str
    op: str
    value: float
    expr: str


def parse_gates(spec: str) -> List[Gate]:
    gates = []
    for raw in [s.strip() for s in spec.split(",") if s.strip()]:
        m = _RE.match(raw)
        if not m or m.group(1) not in METRICS:
            raise ValueError(f'Invalid gate "{raw}". Use <metric><op><number> with metric in {", ".join(METRICS)}')
        gates.append(Gate(m.group(1), m.group(2), float(m.group(3)), raw))
    if not gates:
        raise ValueError("At least one gate is required")
    return gates


def metrics_of(results: Dict[str, Any]) -> Dict[str, float]:
    r = results.get("results", [])
    count = lambda s: sum(1 for x in r if x.get("status") == s)  # noqa: E731
    passed, failed, errors, skipped = count("passed"), count("failed"), count("error"), count("skipped")
    executed = passed + failed + errors
    return {"total": len(r), "passed": passed, "failed": failed, "errors": errors, "skipped": skipped,
            "passRate": round(passed / executed * 100, 2) if executed else 0}


def evaluate_gates(results: Dict[str, Any], gates: List[Gate]) -> Dict[str, Any]:
    metrics = metrics_of(results)
    checks = [{"expr": g.expr, "actual": metrics[g.metric], "passed": _OPS[g.op](metrics[g.metric], g.value)} for g in gates]
    return {"passed": all(c["passed"] for c in checks), "metrics": metrics, "checks": checks}
