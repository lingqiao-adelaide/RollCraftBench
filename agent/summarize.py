#!/usr/bin/env python3
"""Summarizes run_batch.py results: one row per results file (= one experimental condition), plus per level.

    python agent/summarize.py results/*.jsonl
    python agent/summarize.py results/haiku-vision.jsonl results/haiku-state.jsonl --levels

Win rate is over episodes (levels × seeds); ± is the binomial standard error.
"""

from __future__ import annotations

import argparse
import json
import math
from collections import defaultdict
from pathlib import Path


def load(path: Path) -> list[dict]:
    return [json.loads(l) for l in path.read_text().splitlines() if l.strip()]


def stats(rows: list[dict]) -> dict:
    n = len(rows)
    won = sum(bool(r.get("won")) for r in rows)
    p = won / n if n else 0.0
    wins = [r for r in rows if r.get("won")]
    cost = sum(float(r.get("cost_usd") or 0) for r in rows)
    out_tok = sum(int((r.get("tokens") or {}).get("output", 0)) for r in rows)
    return {
        "n": n, "won": won, "rate": p, "se": math.sqrt(p * (1 - p) / n) if n else 0.0,
        "steps_to_win": sum(r.get("steps") or 0 for r in wins) / len(wins) if wins else None,
        "cost": cost, "out_tok": out_tok,
    }


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("files", nargs="+", type=Path)
    p.add_argument("--levels", action="store_true", help="also show the win rate per level for each file")
    args = p.parse_args()

    data = {f.stem: load(f) for f in args.files}
    print(f"{'condition':28} {'model':18} {'episodes':>8} {'won':>5} {'win rate':>14} {'steps/win':>9} {'cost $':>8} {'out tok':>9}")
    for name, rows in data.items():
        s = stats(rows)
        model = rows[0].get("model") or rows[0].get("backend") if rows else ""
        spw = f"{s['steps_to_win']:.1f}" if s["steps_to_win"] is not None else "—"
        print(f"{name[:28]:28} {str(model)[:18]:18} {s['n']:>8} {s['won']:>5} {s['rate']:>7.0%} ±{s['se']:>4.0%}  {spw:>9} {s['cost']:>8.3f} {s['out_tok']:>9}")

    if args.levels:
        levels = sorted({r["level"] for rows in data.values() for r in rows})
        names = list(data)
        print("\n" + f"{'level':24}" + "".join(f" {n[:14]:>14}" for n in names))
        for lv in levels:
            cells = []
            for n in names:
                rs = [r for r in data[n] if r["level"] == lv]
                cells.append(f"{sum(bool(r.get('won')) for r in rs)}/{len(rs)}" if rs else "—")
            print(f"{lv[:24]:24}" + "".join(f" {c:>14}" for c in cells))

    failures = defaultdict(int)
    for rows in data.values():
        for r in rows:
            if not r.get("won"):
                failures[r.get("stop_reason") or r.get("status")] += 1
    if failures:
        print("\nWhy episodes ended without a win: " + ", ".join(f"{k} {v}" for k, v in sorted(failures.items(), key=lambda x: -x[1])))


if __name__ == "__main__":
    main()
