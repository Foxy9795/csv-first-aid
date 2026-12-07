"""Command-line interface. No service, browser session, or inbound listener."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time
import unicodedata

import nbformat
from jupyter_client.kernelspec import KernelSpecManager

from . import __version__
from .report import render, selected_notebook
from .store import FINAL, RelayError, Store, job_state, resolved_state
from .worker import runs, worker

MAX_SOURCE = 20 * 1024 * 1024


def safe(value):
    return "".join(ch if ch in "\n\t" or not unicodedata.category(ch).startswith("C")
                   else f"\\u{ord(ch):04x}" for ch in str(value))


def print_json(payload):
    print(json.dumps(payload, ensure_ascii=True, separators=(",", ":")), flush=True)


def bounded(lo, hi):
    def valid(value):
        try:
            number = int(value)
        except ValueError as exc:
            raise argparse.ArgumentTypeError("expected an integer") from exc
        if not lo <= number <= hi:
            raise argparse.ArgumentTypeError(f"expected a number from {lo} to {hi}")
        return number
    return valid


def launch(store, job):
    command = [sys.executable, "-m", "notebook_relay", "--state-dir",
               str(store.root), "_worker", job]
    kwargs = ({"creationflags": subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP}
              if os.name == "nt" else {"start_new_session": True})
    with (store.folder(job) / "worker.log").open("xb") as log:
        return subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT,
            close_fds=True, **kwargs,
        )


def submit(store, args):
    source = args.notebook.expanduser().resolve()
    if source.suffix.lower() != ".ipynb" or not source.is_file():
        raise RelayError("Choose an existing .ipynb notebook file.")
    with source.open("rb") as f:
        raw = f.read(MAX_SOURCE + 1)
    if len(raw) > MAX_SOURCE:
        raise RelayError("Input notebook exceeds the 20 MiB source limit.")
    try:
        nb = nbformat.reads(raw.decode("utf-8-sig"), as_version=nbformat.NO_CONVERT)
        if nb.nbformat != 4:
            raise ValueError("Expected notebook format version 4")
        nbformat.validate(nb)
    except Exception as exc:
        raise RelayError("Input must be valid UTF-8 Jupyter notebook format 4.") from exc
    total = sum(runs(cell) for cell in nb.cells)
    if total == 0:
        raise RelayError("Notebook has no non-skipped executable cells.")
    cwd = args.cwd.expanduser().resolve() if args.cwd else source.parent
    if not cwd.is_dir():
        raise RelayError("Working directory must already exist.")
    if args.kernel not in KernelSpecManager().find_kernel_specs():
        raise RelayError("Kernel was not found. Run doctor to list installed kernels.")
    job = store.create(source.name, raw, cwd, args.kernel, args.cell_timeout, total)
    try:
        process = launch(store, job)
    except OSError:
        store.finish(job, "failed", "Could not launch detached worker.")
        raise RelayError(f"Could not launch the worker for job {job}.") from None
    if args.json:
        print_json({"id":job,"pid":process.pid,"status":"queued","cells":total})
    else:
        print(job)
    return 0


def view(job):
    # Paths are local-only and not included in shareable reports.
    return {key: value for key, value in job.items() if key != "cwd"} | {"state":job_state(job)}


def list_jobs(store, args):
    records = [view(r) for r in store.list(args.limit)]
    if args.json:
        print_json(records)
    elif not records:
        print("No jobs yet. Submit a trusted notebook to get started.")
    else:
        for row in records:
            print(f'{row["id"]}  {row["state"]:<9}  {row["done"]}/{row["total"]}  {safe(row["name"])}')
    return 0


def status(store, args):
    info = view(store.get(args.job))
    if args.json:
        print_json(info)
    else:
        print(f'{safe(info["name"])} · {info["state"]} ({info["done"]}/{info["total"]} code cells)')
        print(f'Job ID: {info["id"]}\nSource SHA-256: {info["input_sha256"]}')
        if info["output_sha256"]:
            print(f'Output SHA-256: {info["output_sha256"]}')
        if info["error"]:
            print(safe(info["error"]))
    return 0


def event_line(event):
    prefix = f'{event["sequence"]:>5} '
    if event["cell"] is not None:
        prefix += f'cell {event["cell"] + 1:>3} '
    p = event["payload"]
    if event["kind"] == "stream":
        suffix = safe(p["text"]).rstrip("\n")
        if p["truncated"]:
            suffix += " [message truncated; see saved notebook]"
        return f'{prefix}{safe(p["stream"])}: {suffix}'
    if event["kind"] == "display":
        return f'{prefix}display: {safe(", ".join(p["mimes"]))}'
    if event["kind"] in {"cell_error", "failed"}:
        return f'{prefix}{event["kind"]}: {safe(p.get("error",""))} {safe(p.get("message",""))}'.rstrip()
    return prefix + event["kind"]


def logs(store, args):
    cursor = args.after
    while True:
        state = job_state(store.get(args.job))
        events = store.events(args.job, cursor)
        for e in events:
            cursor = e["sequence"]
            if args.json:
                print_json(e)
            else:
                print(event_line(e), flush=True)
        if len(events) == 256:
            continue
        if not args.follow or state in FINAL or state == "stale":
            return 0
        time.sleep(.2)


def wait(store, args):
    deadline = time.monotonic() + args.timeout
    while True:
        record = view(store.get(args.job))
        state = record["state"]
        if state in FINAL or state == "stale":
            if args.json:
                print_json(record)
            else:
                print(state + (f': {safe(record["error"])}' if record["error"] else ""))
            return {"succeeded":0,"failed":1,"stale":3,"cancelled":4}[state]
        if time.monotonic() >= deadline:
            print("Wait timed out; the detached worker was not stopped.", file=sys.stderr)
            return 124
        time.sleep(.2)


def cancel(store, args):
    requested = store.request_cancel(args.job)
    state = job_state(store.get(args.job))
    if requested and state not in FINAL:
        print("Cancellation requested. Any running cell may finish first.")
    elif state in FINAL:
        print(f"Job is already {state}.")
    else:
        print("Cancellation was already requested.")
    return 0


def export(store, args):
    job = store.get(args.job)
    if args.format == "jsonl":
        # Finite snapshot: a busy source cannot cause the export to tail forever.
        with store.open() as conn:
            ceiling = conn.execute("SELECT COALESCE(max(sequence),0) FROM events WHERE job=?",
                                   (args.job,)).fetchone()[0]
        destination = args.output.expanduser()
        with destination.open("xb") as f:
            cursor = 0
            while cursor < ceiling:
                page = store.events(args.job, cursor)
                if not page:
                    break
                for event in page:
                    if event["sequence"] > ceiling:
                        break
                    f.write((json.dumps(event, ensure_ascii=True) + "\n").encode("utf-8"))
                    cursor = event["sequence"]
        return 0
    data = selected_notebook(store, job, partial=args.partial)
    if args.format == "html":
        data = render(job | {"status":job_state(job)}, data)
    with args.output.expanduser().open("xb") as f:
        f.write(data)
    return 0


def build_parser():
    p = argparse.ArgumentParser(description="Run trusted notebooks independent of the observing client.")
    p.add_argument("--state-dir", type=Path, default=resolved_state())
    p.add_argument("--version", action="version", version=__version__)
    cmd = p.add_subparsers(dest="command", required=True)
    s = cmd.add_parser("submit", help="snapshot and start a selected trusted notebook")
    s.add_argument("notebook", type=Path)
    s.add_argument("--trust", action="store_true", required=True,
                   help="acknowledge the notebook executes as your user with your permissions")
    s.add_argument("--cwd", type=Path, help="kernel working directory; default is the notebook folder")
    s.add_argument("--kernel", default="python3", help="installed kernelspec, default python3")
    s.add_argument("--cell-timeout", type=bounded(1,86400), default=3600)
    s.add_argument("--json", action="store_true")
    l = cmd.add_parser("list", help="show recently submitted jobs")
    l.add_argument("--limit", type=bounded(1,1000), default=30)
    l.add_argument("--json", action="store_true")
    for name, help_ in [("status", "inspect progress and checksums"), ("wait", "wait without owning the job"),
                        ("logs", "replay or follow durable events")]:
        target = cmd.add_parser(name, help=help_)
        target.add_argument("job")
        target.add_argument("--json", action="store_true")
        if name == "wait":
            target.add_argument("--timeout", type=bounded(1,86400), default=3600)
        if name == "logs":
            target.add_argument("--after", type=bounded(0,2**63-1), default=0)
            target.add_argument("--follow", action="store_true")
    cmd.add_parser("cancel", help="request a cooperative stop between cells").add_argument("job")
    x = cmd.add_parser("export", help="create a notebook, offline HTML report, or JSONL journal")
    x.add_argument("job")
    x.add_argument("--format", choices=("notebook","html","jsonl"), default="notebook")
    x.add_argument("--output", type=Path, required=True)
    x.add_argument("--partial", action="store_true", help="allow the latest complete checkpoint")
    cmd.add_parser("doctor", help="list installed kernels and state path")
    internal = cmd.add_parser("_worker")
    internal.add_argument("job")
    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        store = Store(args.state_dir)
        if args.command == "doctor":
            print(f"State: {safe(store.root)}")
            print("Installed kernels: " + safe(", ".join(sorted(KernelSpecManager().find_kernel_specs()))))
            return 0
        if args.command == "_worker":
            return worker(store, args.job)
        actions = dict(submit=submit, list=list_jobs, status=status, wait=wait, logs=logs, cancel=cancel, export=export)
        return actions[args.command](store, args)
    except BrokenPipeError:
        # Disconnecting an observer, including piped logs, never owns the worker.
        try:
            sys.stdout.close()
        except OSError:
            pass
        return 0
    except KeyboardInterrupt:
        print("Observer stopped; any detached worker continues.", file=sys.stderr)
        return 130
    except FileExistsError:
        print("Notebook Relay: a destination already exists; nothing was overwritten.", file=sys.stderr)
        return 2
    except (RelayError, OSError, sqlite3.Error, ValueError) as exc:
        print(f"Notebook Relay: {safe(exc)}", file=sys.stderr)
        return 2
