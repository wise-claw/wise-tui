"""Offline ScreenSpot-v2 desktop point accuracy for Wise's local icon and OCR locator.

Place screenspot_desktop_v2.json and screenspotv2_image.zip from
https://huggingface.co/datasets/OS-Copilot/ScreenSpot-v2/tree/5efbb1f1b5463a575f2eb7bc30fe29e49c15f93c
in a directory and run python3 scripts/bench-computer-use-screenspot.py DIRECTORY.
Default mode needs no VM, network or external model. To evaluate a local
OpenAI-compatible model also set --local-model MODEL --port PORT and, if
needed, the WISE_SCREENSPOT_KEY environment variable. Add --batch with the
Wise MAI-UI-2B or GTA1-7B adapter to time one request per screenshot.
--model-revision records a caller-supplied revision, not a server attestation.
--ocr-start ready and bilingual report initialization separately for the
optimized and original languages. Use starting to submit the first frame as
soon as gateway preheating starts. Use pending to keep the accurate recognizer
waiting throughout the run. Use failed to simulate unsuccessful initialization.
Cold (default) skips preheating. The local run records firstRequestMs and englishReadyAtEnd.
No live clicks.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import zipfile

ANNOTATIONS = "screenspot_desktop_v2.json"
ARCHIVE = "screenspotv2_image.zip"
SHA256 = {
    ANNOTATIONS: "96f494e0b28eead9187c67794b02bde63350b9cb753acc5fc0384fa77c7182a4",
    ARCHIVE: "750555b8b06e3898634c610cd904600feb7ec7ca530e625a00c1416a73d829ee",
}


def verify(directory):
    for name, expected in SHA256.items():
        digest = hashlib.sha256()
        with (directory / name).open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                digest.update(chunk)
        if digest.hexdigest() != expected:
            raise ValueError(f"Wrong ScreenSpot-v2 revision or truncated file: {name}")


def run(directory, work, cases, model, port, batch=False, ocr_start="cold"):
    # The predictor sees only image pixels and original instructions.
    queries = {}
    with zipfile.ZipFile(directory / ARCHIVE) as archive:
        for idx, case in enumerate(cases):
            name = case["img_filename"]
            if name not in queries:
                (work / name).write_bytes(archive.read("screenspotv2_image/" + name))
            queries.setdefault(name, []).append([idx, case["instruction"]])
    (work / "queries.json").write_text(json.dumps(queries))
    env = {**os.environ, "WISE_SCREENSPOT_DIR": str(work)}
    if ocr_start != "cold" and model:
        raise ValueError("--ocr-start requires local OCR mode")
    env["WISE_SCREENSPOT_OCR_START"] = ocr_start
    env.pop("WISE_SCREENSPOT_BATCH", None)
    if batch:
        if model not in ("GTA1-7B", "MAI-UI-2B") or len(env.get("WISE_SCREENSPOT_KEY", "").strip()) < 16:
            raise ValueError("--batch needs --local-model GTA1-7B or MAI-UI-2B and WISE_SCREENSPOT_KEY")
        env["WISE_SCREENSPOT_BATCH"] = "1"
    if model:
        env.update(WISE_SCREENSPOT_MODEL=model, WISE_SCREENSPOT_PORT=str(port))
    else:
        env.pop("WISE_SCREENSPOT_MODEL", None)
        env.pop("WISE_SCREENSPOT_KEY", None)
    subprocess.run(
        ["cargo", "test", "--lib", "computer_use::native_tests::screenspot_desktop",
         "--", "--ignored", "--exact", "--nocapture"],
        cwd=Path(__file__).resolve().parents[1] / "src-tauri", env=env, check=True,
    )
    predictions = json.loads((work / "points.json").read_text())
    if set(predictions) != {str(i) for i in range(len(cases))}:
        raise ValueError("Incomplete ScreenSpot predictions")
    return [predictions[str(i)] for i in range(len(cases))]


def score(cases, points):
    totals = {}
    for case, point in zip(cases, points, strict=True):
        left, top, width, height = case["bbox"]
        hit = (point is not None and left <= point[0] <= left + width
               and top <= point[1] <= top + height)
        for category in ["all", case["data_type"], case["data_source"]]:
            row = totals.setdefault(category, dict(hits=0, total=0, abstained=0))
            row["hits"] += int(hit)
            row["abstained"] += int(point is None)
            row["total"] += 1
    for row in totals.values():
        row["accuracyPct"] = round(100 * row["hits"] / row["total"], 2)
    return totals


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--output", type=Path, help="Save metrics and predicted points")
    parser.add_argument("--local-model")
    parser.add_argument("--model-revision", help="Model repository and revision for the results file")
    parser.add_argument("--batch", action="store_true",
                        help="Group all targets on one image into a single local MLX request")
    parser.add_argument("--port", type=int, default=8080)
    parser.add_argument("--ocr-start", default="cold", choices=["cold", "starting", "ready", "bilingual", "pending", "failed"],
                        help="Choose local OCR startup state (pending waits indefinitely, failed simulates startup failure)")
    args = parser.parse_args()
    if args.ocr_start != "cold" and args.local_model:
        parser.error("--ocr-start requires local OCR mode")
    if args.model_revision and not args.local_model:
        parser.error("--model-revision requires --local-model")
    verify(args.directory)
    labels = json.loads((args.directory / ANNOTATIONS).read_text())
    with tempfile.TemporaryDirectory(prefix="wise-screenspot-") as tmp:
        predictions = run(args.directory, Path(tmp), labels, args.local_model, args.port, args.batch, args.ocr_start)
        latency = json.loads((Path(tmp) / "latency.json").read_text())
    metrics = score(labels, predictions)
    print(json.dumps(latency), file=sys.stderr)
    print(json.dumps(metrics, indent=2))
    if args.output:
        args.output.write_text(json.dumps({
            "model": args.local_model or "Wise local symbols + OCR",
            "declaredModelRevision": args.model_revision,
            "datasetSha256": SHA256, "batch": args.batch, "latency": latency,
            "metrics": metrics, "points": predictions,
        }))
