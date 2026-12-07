"""Turn a raw Playwright recording into the final demo MP4.

Usage:
    python scripts/demo/postprocess_demo.py RAW.webm MARKERS.json OUT.mp4 [--speed 12]

MARKERS.json is written by the demo spec:
    {"waits": [{"start": 41.2, "end": 192.7}, ...]}   # seconds from the start of the video

Each wait segment (the GPU is working, only the progress card changes) is sped up;
everything else plays at normal speed. Output: H.264, no audio, 30 fps, web-friendly.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
from pathlib import Path


def probe_duration(path: Path) -> float:
    out = subprocess.run(
        ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", str(path)],
        capture_output=True, text=True, check=True,
    ).stdout.strip()
    return float(out)


def build_segments(duration: float, waits: list[dict], speed: float) -> list[tuple[float, float, float]]:
    """Return (start, end, speed) segments covering [0, duration] in order."""
    clean = sorted(
        (max(0.0, float(w["start"])), min(duration, float(w["end"])))
        for w in waits
        if float(w["end"]) > float(w["start"])
    )
    segments: list[tuple[float, float, float]] = []
    cursor = 0.0
    for start, end in clean:
        if start < cursor:  # overlapping marker: clip it
            start = cursor
        if end - start < 1.0:
            continue
        if start > cursor:
            segments.append((cursor, start, 1.0))
        segments.append((start, end, speed))
        cursor = end
    if duration - cursor > 0.05:
        segments.append((cursor, duration, 1.0))
    return segments


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("raw", type=Path)
    ap.add_argument("markers", type=Path)
    ap.add_argument("out", type=Path)
    ap.add_argument("--speed", type=float, default=12.0)
    args = ap.parse_args()

    if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
        print("ffmpeg/ffprobe not found on PATH", file=sys.stderr)
        return 2

    duration = probe_duration(args.raw)
    # utf-8-sig: accept marker files written with a BOM (PowerShell does that by default)
    waits = json.loads(args.markers.read_text(encoding="utf-8-sig")).get("waits", []) if args.markers.exists() else []
    segments = build_segments(duration, waits, args.speed)

    parts = []
    for i, (start, end, speed) in enumerate(segments):
        parts.append(
            f"[0:v]trim=start={start:.3f}:end={end:.3f},setpts=(PTS-STARTPTS)/{speed:g},fps=30[v{i}]"
        )
    concat_inputs = "".join(f"[v{i}]" for i in range(len(segments)))
    graph = ";".join(parts) + f";{concat_inputs}concat=n={len(segments)}:v=1:a=0,format=yuv420p[out]"

    args.out.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        "ffmpeg", "-y", "-loglevel", "error", "-i", str(args.raw),
        "-filter_complex", graph, "-map", "[out]",
        "-an", "-c:v", "libx264", "-preset", "medium", "-crf", "20", "-movflags", "+faststart",
        str(args.out),
    ]
    subprocess.run(cmd, check=True)
    final = probe_duration(args.out)
    print(json.dumps({
        "raw_seconds": round(duration, 1),
        "final_seconds": round(final, 1),
        "segments": [{"start": round(s, 1), "end": round(e, 1), "speed": sp} for s, e, sp in segments],
        "out": str(args.out),
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
