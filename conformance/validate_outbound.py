#!/usr/bin/env python3
"""Validates captured renderer-to-agent outbound envelopes against pinned upstream v1.0 schema."""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
from typing import Any

import jsonschema
import referencing


V10_CATALOG_STUB: dict[str, Any] = {
    "$schema": "https://json-schema.org/draft/2020-12/schema",
    "$id": "https://a2ui.org/specification/v1_0/catalog.json",
    "$defs": {"anyFunction": {"type": "object", "additionalProperties": True}},
}


def build_validator(a2ui_root: Path) -> jsonschema.Draft202012Validator:
    spec_dir = a2ui_root / "specification" / "v1_0" / "json"
    common = json.loads((spec_dir / "common_types.json").read_text(encoding="utf-8"))
    r2a = json.loads((spec_dir / "renderer_to_agent.json").read_text(encoding="utf-8"))
    # Python's stdlib `re` does not implement `\p{XID_Start}`; mirror gen-ui CI's ASCII-ident patch
    # only if extensions are exercised, keeping all other schema definitions verbatim.
    common.get("$defs", {}).get("Extensions", {})["patternProperties"] = {
        "^[A-Za-z_][A-Za-z0-9_]*$": {}
    }
    registry = referencing.Registry().with_resources([
        (common["$id"], referencing.Resource.from_contents(common)),
        (r2a["$id"], referencing.Resource.from_contents(r2a)),
        (V10_CATALOG_STUB["$id"], referencing.Resource.from_contents(V10_CATALOG_STUB)),
    ])
    return jsonschema.Draft202012Validator(r2a, registry=registry)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Validate outbound A2UI v1.0 envelopes.")
    parser.add_argument("--a2ui-root", type=Path, required=True)
    parser.add_argument("--envelopes-json", type=Path, required=True)
    args = parser.parse_args(argv)

    validator = build_validator(args.a2ui_root)
    items = json.loads(args.envelopes_json.read_text(encoding="utf-8"))
    if not isinstance(items, list):
        print("Expected a JSON list of {suite, case, step, index, envelope} objects", file=sys.stderr)
        return 1

    failures: list[str] = []
    for item in items:
        where = f"{item.get('suite')}#{item.get('case')} step[{item.get('step')}] outbound[{item.get('index')}]"
        envelope = item.get("envelope")
        errs = sorted(validator.iter_errors(envelope), key=lambda e: list(e.path))
        for err in errs:
            ptr = "/" + "/".join(str(p) for p in err.path) if err.path else "/"
            failures.append(f"OUTBOUND_SCHEMA_ERROR {where} at {ptr}: {err.message}")

    if failures:
        for line in failures:
            print(line, file=sys.stderr)
        return 1

    print(f"OK outbound schema: validated {len(items)} envelopes against specification/v1_0/json/renderer_to_agent.json")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
