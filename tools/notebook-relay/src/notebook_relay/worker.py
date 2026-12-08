"""Detached nbclient worker; all durable state lives outside the observing CLI."""
from __future__ import annotations

import os
from pathlib import Path
import tempfile
import threading

import nbformat
from nbclient import NotebookClient
from nbclient.exceptions import CellExecutionError, CellTimeoutError, DeadKernelError

from .store import RelayError, digest, write_atomic

MAX_EVENT_TEXT = 1_048_576
SKIP = "skip-execution"


class Cancelled(Exception):
    """The operator chose to stop between cells."""


def runs(cell):
    return (cell.cell_type == "code" and bool(cell.source.strip()) and
            SKIP not in cell.metadata.get("tags", []))


def clean(nb):
    nb.metadata.pop("widgets", None)
    for cell in nb.cells:
        cell.metadata.pop("trusted", None)
        cell.metadata.pop("execution", None)
        if cell.cell_type == "code":
            cell.execution_count = None
            cell.outputs = []
    return nb


def snapshot(nb, path):
    return write_atomic(path, nbformat.writes(nb).encode("utf-8"))


class JournalClient(NotebookClient):
    def __init__(self, nb, store, job, checkpoint, transport_root, **options):
        super().__init__(nb, **options)
        self.store = store
        self.job = job
        self.checkpoint = checkpoint
        self.transport_root = transport_root

    def create_kernel_manager(self):
        manager = super().create_kernel_manager()
        if os.name == "nt":
            manager.ip = "127.0.0.1"
        else:
            manager.transport = "ipc"
            manager.ip = str(self.transport_root / "socket")
        manager.connection_file = str(self.transport_root / "kernel.json")
        return manager

    def check_cancel(self):
        if self.store.get(self.job)["cancel_requested"]:
            raise Cancelled()

    async def async_execute_cell(self, cell, cell_index, *args, **kwargs):
        self.check_cancel()
        code = runs(cell)
        if not code:
            return await super().async_execute_cell(cell, cell_index, *args, **kwargs)
        self.store.emit(self.job, "cell_started", cell_index)
        try:
            result = await super().async_execute_cell(cell, cell_index, *args, **kwargs)
        except Exception:
            snapshot(self.nb, self.checkpoint)
            self.store.emit(self.job, "cell_interrupted", cell_index)
            raise
        snapshot(self.nb, self.checkpoint)
        self.store.advance(self.job, cell_index)
        return result

    def process_message(self, msg, cell, cell_index):
        typ, content = msg["msg_type"], msg["content"]
        if typ == "stream":
            text = content.get("text", "")
            self.store.emit(self.job, "stream", cell_index,
                            stream=content.get("name", "stdout"), text=text[:MAX_EVENT_TEXT],
                            truncated=len(text) > MAX_EVENT_TEXT)
        elif typ in ("display_data", "execute_result", "update_display_data"):
            self.store.emit(self.job, "display", cell_index,
                            mimes=sorted(content.get("data", {})), update=typ == "update_display_data")
        elif typ == "clear_output":
            self.store.emit(self.job, "clear", cell_index, wait=bool(content.get("wait")))
        elif typ == "error":
            self.store.emit(self.job, "cell_error", cell_index,
                            error=str(content.get("ename", "Error"))[:256],
                            message=str(content.get("evalue", ""))[:8192])
        return super().process_message(msg, cell, cell_index)


def worker(store, job_id):
    meta = store.get(job_id)
    if not store.claim(job_id):
        raise RelayError("A worker has already claimed or finished this job.")
    finished = threading.Event()

    def heartbeat():
        while not finished.wait(2):
            store.beat(job_id)

    thread = threading.Thread(target=heartbeat, daemon=True)
    thread.start()
    folder = store.folder(job_id)
    checkpoint = folder / "checkpoint.ipynb"
    result = None
    error = None
    cancelled = False
    nb = None
    try:
        contents = (folder / "source.ipynb").read_bytes()
        if digest(contents) != meta["input_sha256"]:
            raise RelayError("Source snapshot checksum mismatch; work was not executed.")
        nb = clean(nbformat.reads(contents.decode("utf-8-sig"), as_version=4))
        snapshot(nb, checkpoint)
        # IPC on Unix has no TCP listener; the short socket path lives inside
        # an owner-only temp directory. Windows kernels use loopback TCP.
        with tempfile.TemporaryDirectory(prefix="nbr-", dir=None if os.name == "nt" else "/tmp") as transport:
            client = JournalClient(
                nb, store, job_id, checkpoint, Path(transport), kernel_name=meta["kernel"],
                timeout=meta["timeout"], iopub_timeout=15, raise_on_iopub_timeout=True,
                force_raise_errors=True, skip_cells_with_tag=SKIP,
                allow_errors=False, record_timing=True,
            )
            client.check_cancel()
            client.execute(cwd=meta["cwd"])
            client.check_cancel()
            result = snapshot(nb, folder / "result.ipynb")
    except Cancelled:
        cancelled = True
    except (CellExecutionError, CellTimeoutError, DeadKernelError) as exc:
        error = {"CellExecutionError": "A notebook cell raised an exception.",
                 "CellTimeoutError": "A notebook cell exceeded its time limit.",
                 "DeadKernelError": "The Jupyter kernel exited unexpectedly."}[type(exc).__name__]
    except Exception as exc:
        detail = str(exc).splitlines()
        error = f"{type(exc).__name__}: {detail[0][:512] if detail else 'worker stopped'}"
    finally:
        finished.set()
        thread.join()
    if error and nb is not None:
        try:
            snapshot(nb, checkpoint)
        except (OSError, ValueError) as exc:
            store.emit(job_id, "checkpoint_error", error=type(exc).__name__)
    store.finish(job_id, "failed" if error else "cancelled" if cancelled else "succeeded", error, result)
    return int(error is not None or cancelled)
