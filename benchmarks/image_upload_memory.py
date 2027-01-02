"""Benchmark real upload processing with synthetic photos and no external I/O.

Run from the repo in a Linux container with --network=none --memory=512m
--memory-swap=512m. Run this same script against each checkout to compare them.
"""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import os
from pathlib import Path
import resource
import shutil
import subprocess
import sys
import tempfile
from threading import Barrier
from time import perf_counter
from unittest.mock import patch


CASES = {
    "jpeg12": ("JPEG", 4000, 3000),
    "jpeg24": ("JPEG", 6000, 4000),
    "jpeg48": ("JPEG", 8000, 6000),
    "jpeg49": ("JPEG", 8064, 6048),
    "progressive24": ("JPEG", 6000, 4000),
    "progressive48": ("JPEG", 8000, 6000),
    "progressive44424": ("JPEG", 6000, 4000),
    "progressive44448": ("JPEG", 8000, 6000),
    "png12": ("PNG", 4000, 3000),
    "png24": ("PNG", 6000, 4000),
    "png25text": ("PNG", 5000, 5000),
    "png48": ("PNG", 8000, 6000),
    "webp12": ("WEBP", 4000, 3000),
    "webp13": ("WEBP", 4160, 3125),
    "webp24": ("WEBP", 6000, 4000),
    "webp48": ("WEBP", 8000, 6000),
}


def fixture(name, path):
    from PIL import Image
    from PIL.PngImagePlugin import PngInfo

    fmt, width, height = CASES[name]
    with Image.new("RGB" if fmt == "JPEG" else "RGBA", (width, height)) as image:
        for top in range(0, height, 128):
            image.paste((186, 90, 51), (0, top, width // 2, min(top + 128, height)))
            image.paste(
                (32, 54, 91) if fmt == "JPEG" else (32, 54, 91, top // 128 % 256),
                (width // 2, top, width, min(top + 128, height)),
            )
        exif = Image.Exif()
        exif[274] = 6
        pnginfo = None
        if name == "png25text":
            pnginfo = PngInfo()
            for index in range(60):
                pnginfo.add_text(f"Comment {index}", "A" * (1024 * 1024), zip=True)
        image.save(path, format=fmt, exif=exif, progressive=name.startswith("progressive"),
                   subsampling=0 if "444" in name else 2, pnginfo=pnginfo, method=0,
                   lossless=name in ("webp24", "webp48"))


def rss_mib():
    # Linux reports the native process high-water mark in KiB.
    return round(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss / 1024, 2)


def run(name, path, workers, rounds):
    sys.path.insert(0, str(Path.cwd()))
    os.environ["PYTHON_DOTENV_DISABLED"] = "1"
    from fastapi import HTTPException, UploadFile
    from starlette.datastructures import Headers
    import main  # Include the full application's startup imports in baseline RSS.
    from routers import media

    fmt, width, height = CASES[name]
    start = Barrier(workers)

    class Trace:
        def __init__(self):
            self.ms = {}

        @contextmanager
        def step(self, name):
            started = perf_counter()
            try:
                yield
            finally:
                self.ms[name] = round((perf_counter() - started) * 1000, 2)

    def upload(_):
        trace = Trace()
        with tempfile.SpooledTemporaryFile(max_size=1024 * 1024) as spool:
            with path.open("rb") as source:
                shutil.copyfileobj(source, spool)
            file = UploadFile(spool, headers=Headers({"content-type": f"image/{fmt.lower()}"}))
            start.wait(timeout=10)
            started = perf_counter()
            try:
                media._process_upload("synthetic", file, None, trace)
                status = 200
            except HTTPException as error:
                status = error.status_code
            trace.ms["total"] = round((perf_counter() - started) * 1000, 2)
            return {"status": status, "ms": trace.ms}

    with (
        patch.object(media, "get_supabase", return_value=None),
        patch.object(media, "get_event_by_slug", return_value={"id": 1, "folder_id": "test"}),
        patch.object(media, "has_event_access", return_value=True),
        patch.object(media, "get_drive_service", return_value=None),
        patch.object(media, "upload_file_to_drive", return_value="original"),
        patch.object(media, "get_or_create_child_folder", return_value="variants"),
        patch.object(media, "upload_bytes_to_drive", return_value="variant"),
        patch.object(media, "save_media_record", return_value={"id": "eaa7df25-8f72-4561-ae47-05bb65a18cb8"}),
        ThreadPoolExecutor(max_workers=workers) as pool,
    ):
        base = rss_mib()
        print(json.dumps({"case": name, "pixels": width * height, "uploads": workers,
                          "input_bytes": path.stat().st_size, "base_mib": base}), flush=True)
        requests = []
        for _ in range(rounds):
            requests.extend(pool.map(upload, range(workers)))
        print(json.dumps({"case": name, "uploads": workers, "peak_mib": rss_mib(),
                          "requests": requests}), flush=True)


def oom_kills():
    try:
        events = dict(line.split() for line in Path("/sys/fs/cgroup/memory.events").read_text().splitlines())
        return int(events["oom_kill"])
    except (OSError, KeyError, ValueError):
        return None


def describe_exit(code, previous_kills):
    observed_kills = oom_kills()
    return {
        "exit": code,
        "oom_kill": observed_kills > previous_kills
        if observed_kills is not None and previous_kills is not None else None,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--cases", nargs="+", choices=CASES, default=list(CASES))
    parser.add_argument("--workers", nargs="+", type=int, choices=(1, 2, 3), default=[1, 2, 3])
    parser.add_argument("--rounds", type=int, default=1, help="Repeat the workload in the same process")
    parser.add_argument("--child", choices=("fixture", "run"), help=argparse.SUPPRESS)
    parser.add_argument("--path", type=Path, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.rounds < 1:
        parser.error("--rounds must be at least 1")
    if args.child:
        if args.child == "fixture":
            fixture(args.cases[0], args.path)
        else:
            run(args.cases[0], args.path, args.workers[0], args.rounds)
        return

    with tempfile.TemporaryDirectory() as temp_dir:
        path = str(Path(temp_dir) / "photo")
        for name in args.cases:
            cmd = [sys.executable, __file__, "--path", path, "--cases", name]
            before_fixture = oom_kills()
            try:
                made = subprocess.run(cmd + ["--child", "fixture"], timeout=90)
            except subprocess.TimeoutExpired:
                print(json.dumps({"case": name, "fixture": {"timeout": True}}), flush=True)
                continue
            if made.returncode:
                print(json.dumps({"case": name, "fixture": describe_exit(made.returncode, before_fixture)}),
                      flush=True)
                continue
            for count in args.workers:
                before_processing = oom_kills()
                try:
                    result = subprocess.run(
                        cmd + ["--child", "run", "--workers", str(count), "--rounds", str(args.rounds)],
                        timeout=90,
                    )
                    if result.returncode:
                        print(json.dumps({"case": name, "uploads": count,
                                          "processing": describe_exit(result.returncode, before_processing)}),
                              flush=True)
                except subprocess.TimeoutExpired:
                    print(json.dumps({"case": name, "uploads": count, "timeout": True}), flush=True)


if __name__ == "__main__":
    main()
