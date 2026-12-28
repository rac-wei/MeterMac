#!/usr/bin/env python3
"""Pack web/ sources and SVG wordmarks into a standalone single-file HTML."""
import base64
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "web"
DEFAULT_OUT = ROOT / "release" / "MeterMac-0.5.0-beta13.html"

JS_ORDER = [
    "protocol",
    "samples",
    "formats",
    "badges",
    "jobs",
    "segments",
    "client",
    "listener",
    "features",
]


def read_text(name: str) -> str:
    return (WEB_DIR / name).read_text(encoding="utf-8")


def main():
    out_path = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else DEFAULT_OUT
    out_path.parent.mkdir(parents=True, exist_ok=True)

    html = read_text("view.html").replace("/*STYLE*/", read_text("theme.css"))
    for mod in JS_ORDER:
        html = html.replace(f"/*{mod.upper()}*/", read_text(f"{mod}.js"))

    marks = {
        svg.stem: "data:image/svg+xml;base64," + base64.b64encode(svg.read_bytes()).decode("ascii")
        for svg in sorted((WEB_DIR / "icons").glob("*.svg"))
    }
    html = html.replace("/*ICON_SOURCES*/", json.dumps(marks, separators=(",", ":")))
    for key, uri in marks.items():
        html = html.replace("{{" + key + "}}", uri)

    out_path.write_text(html, encoding="utf-8")
    print(f"Packed standalone HTML -> {out_path} ({out_path.stat().st_size:,} bytes)")


if __name__ == "__main__":
    main()
