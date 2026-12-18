"""Copies a probe run's records into the repository in compact form.

    python3 probes/compact_records.py <raw run dir> <dest dir>

A raw `chunk-N.json` carries Gemini's full response bodies; the compact copy keeps the request facts, the response
status and token usage, and the words as arrays in the order named by `wordFields`. `probes/score-ami.mjs` reads
both forms.
"""

import json
import shutil
import sys
from pathlib import Path

WORD_FIELDS = ["speaker", "startSec", "endSec", "text"]


def compact(raw: dict) -> dict:
    body = json.loads(raw["responses"][-1]["body"])
    out = {k: v for k, v in raw.items() if k not in ("responses", "words")}
    out["responses"] = [{k: r[k] for k in ("status", "at", "headers") if k in r} for r in raw["responses"]]
    # A failed chunk has `error` instead of words; its last body is Gemini's error object.
    keys = ("error",) if "error" in raw else ("status", "usage", "model", "service_tier", "created")
    out["response"] = {k: body.get(k) for k in keys}
    out["wordFields"] = WORD_FIELDS
    out["words"] = [[w[k] for k in WORD_FIELDS] for w in raw.get("words", [])]
    return out


def main(src: Path, dest: Path) -> None:
    dest.mkdir(parents=True, exist_ok=True)
    shutil.copy(src / "run.json", dest / "run.json")
    for f in sorted(src.glob("chunk-*.json")):
        record = compact(json.loads(f.read_text()))
        (dest / f.name).write_text(json.dumps(record, separators=(",", ":"), ensure_ascii=False))


if __name__ == "__main__":
    if len(sys.argv) != 3:
        sys.exit(__doc__)
    main(Path(sys.argv[1]), Path(sys.argv[2]))
