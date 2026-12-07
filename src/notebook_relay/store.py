"""Local durable index, journal and atomically replaced notebook files."""
from __future__ import annotations

from contextlib import contextmanager
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import time
import uuid

FINAL = frozenset(("succeeded", "failed", "cancelled"))
STALE_SECONDS = 20
ID = re.compile(r"[0-9a-f]{32}\Z")
SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL,
    submitted REAL NOT NULL, updated REAL NOT NULL,
    input_sha256 TEXT NOT NULL, cwd TEXT NOT NULL, kernel TEXT NOT NULL,
    timeout INTEGER NOT NULL, done INTEGER NOT NULL, total INTEGER NOT NULL,
    error TEXT, output_sha256 TEXT, cancel_requested INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS events (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT, job TEXT NOT NULL REFERENCES jobs(id),
    kind TEXT NOT NULL, cell INTEGER, timestamp REAL NOT NULL, payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS event_cursor ON events(job, sequence);
"""


class RelayError(Exception):
    """An actionable local job error."""


def digest(payload: bytes) -> str:
    return sha256(payload).hexdigest()


def write_atomic(destination: Path, payload: bytes) -> str:
    """Preserve the previous valid checkpoint until the next one is complete."""
    fd, name = tempfile.mkstemp(dir=destination.parent, prefix=".checkpoint-")
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(payload)
            f.flush()
            os.fsync(f.fileno())
        for retry in range(5):
            try:
                os.replace(name, destination)
                break
            except PermissionError:
                # On Windows a concurrent reader or antivirus can briefly hold the destination.
                if os.name != "nt" or retry == 4:
                    raise
                time.sleep(.025 * (retry + 1))
        if os.name != "nt":
            dfd = os.open(destination.parent, os.O_RDONLY)
            try:
                os.fsync(dfd)
            finally:
                os.close(dfd)
    finally:
        Path(name).unlink(missing_ok=True)
    return digest(payload)


def resolved_state() -> Path:
    path = os.getenv("NOTEBOOK_RELAY_HOME")
    if path:
        return Path(path).expanduser()
    if os.name == "nt" and os.getenv("LOCALAPPDATA"):
        return Path(os.environ["LOCALAPPDATA"]) / "notebook-relay"
    state = os.getenv("XDG_STATE_HOME")
    return (Path(state) if state else Path.home() / ".local/state") / "notebook-relay"


class Store:
    def __init__(self, root: Path):
        self.root = root.expanduser().resolve()
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.jobs = self.root / "jobs"
        self.jobs.mkdir(mode=0o700, exist_ok=True)
        self.db = self.root / "relay.sqlite3"
        with self.open() as c:
            c.execute("PRAGMA journal_mode = WAL")
            c.executescript(SCHEMA)

    @contextmanager
    def open(self):
        connection = sqlite3.connect(self.db, timeout=10)
        connection.row_factory = sqlite3.Row
        try:
            connection.execute("PRAGMA foreign_keys = ON")
            connection.execute("PRAGMA synchronous = FULL")
            with connection:
                yield connection
        finally:
            connection.close()

    def folder(self, job: str) -> Path:
        if ID.fullmatch(job) is None:
            raise RelayError("Invalid job ID; use the exact ID printed by submit or list.")
        return self.jobs / job

    @staticmethod
    def event(c, job, kind, cell=None, **payload):
        c.execute(
            "INSERT INTO events(job,kind,cell,timestamp,payload) VALUES (?,?,?,?,?)",
            (job, kind, cell, time.time(), json.dumps(payload, ensure_ascii=True, allow_nan=False)),
        )

    def create(self, name, contents, cwd, kernel, timeout, total):
        job = uuid.uuid4().hex
        folder = self.folder(job)
        folder.mkdir(mode=0o700)
        sha = write_atomic(folder / "source.ipynb", contents)
        now = time.time()
        with self.open() as c:
            c.execute(
                "INSERT INTO jobs (id,name,status,submitted,updated,input_sha256,cwd,kernel,"
                "timeout,done,total) VALUES (?,?,'queued',?,?,?,?,?,?,0,?)",
                (job, name, now, now, sha, str(cwd), kernel, timeout, total),
            )
            self.event(c, job, "queued", source_sha256=sha, cells=total)
        return job

    def get(self, job):
        self.folder(job)
        with self.open() as c:
            row = c.execute("SELECT * FROM jobs WHERE id=?", (job,)).fetchone()
        if row is None:
            raise RelayError("Job was not found in this state directory.")
        return dict(row)

    def list(self, limit):
        with self.open() as c:
            return [dict(r) for r in c.execute(
                "SELECT * FROM jobs ORDER BY submitted DESC, id DESC LIMIT ?", (limit,))]

    def claim(self, job):
        with self.open() as c:
            result = c.execute(
                "UPDATE jobs SET status='running',updated=? WHERE id=? AND status='queued'",
                (time.time(), job),
            )
            if result.rowcount:
                self.event(c, job, "worker_started")
        return bool(result.rowcount)

    def beat(self, job):
        with self.open() as c:
            c.execute("UPDATE jobs SET updated=? WHERE id=? AND status='running'",
                      (time.time(), job))

    def emit(self, job, kind, cell=None, **payload):
        with self.open() as c:
            self.event(c, job, kind, cell, **payload)

    def advance(self, job, cell):
        with self.open() as c:
            c.execute("UPDATE jobs SET updated=?,done=done+1 WHERE id=? AND status='running'",
                      (time.time(), job))
            self.event(c, job, "cell_finished", cell)

    def request_cancel(self, job):
        self.get(job)
        with self.open() as c:
            result = c.execute(
                "UPDATE jobs SET cancel_requested=1 WHERE id=? AND cancel_requested=0 "
                "AND status IN ('queued','running')", (job,),
            )
            if result.rowcount:
                self.event(c, job, "cancel_requested")
        return bool(result.rowcount)

    def finish(self, job, status, error=None, output=None):
        if status not in FINAL:
            raise ValueError(status)
        with self.open() as c:
            c.execute("BEGIN IMMEDIATE")
            pending = c.execute("SELECT cancel_requested FROM jobs WHERE id=?", (job,)).fetchone()
            if pending and pending[0] and status == "succeeded":
                status, error, output = "cancelled", None, None
            result = c.execute(
                "UPDATE jobs SET status=?, updated=?, error=?, output_sha256=? "
                "WHERE id=? AND status IN ('queued','running')", (status, time.time(), error, output, job),
            )
            if result.rowcount:
                self.event(c, job, status, error=error, output_sha256=output)

    def events(self, job, after):
        with self.open() as c:
            rows = c.execute(
                "SELECT sequence,kind,cell,timestamp,payload FROM events "
                "WHERE job=? AND sequence>? ORDER BY sequence LIMIT 256", (job, after),
            ).fetchall()
        return [dict(r, payload=json.loads(r["payload"])) for r in rows]


def job_state(job, now=None):
    current = time.time() if now is None else now
    if job["status"] not in FINAL and current - job["updated"] > STALE_SECONDS:
        return "stale"
    return job["status"]
