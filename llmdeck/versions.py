"""Compare two recipe versions: which settings changed, and (for multi-line settings) which lines."""

import difflib
from typing import Any

# Settings worth a line-by-line diff: they hold the flags and mounts people tune between benchmarks.
TEXT_FIELDS = ("command", "args", "env", "volumes", "docker_args")


def _lines(value: Any) -> list[str]:
    return [ln for ln in str(value or "").splitlines()]


def diff_snapshots(old: dict, new: dict) -> list[dict]:
    """Changed settings as [{field, from, to, lines?}], in a stable order. `lines` is a unified diff
    (without file headers) for multi-line settings."""
    out = []
    for field in sorted(set(old) | set(new)):
        a, b = old.get(field), new.get(field)
        if a == b:
            continue
        item: dict[str, Any] = {"field": field, "from": a, "to": b}
        if field in TEXT_FIELDS:
            # [2:] drops the "---" / "+++" file headers. A removed flag is also "---flag", so no prefix filter.
            item["lines"] = list(difflib.unified_diff(_lines(a), _lines(b), lineterm="", n=1))[2:]
        out.append(item)
    return out
