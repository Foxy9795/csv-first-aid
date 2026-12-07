# Architecture and recoverability

## Components

- **CLI:** validates notebook v4 inputs, chooses a local kernelspec, checks explicit trust, records a source digest, detaches a single worker, and returns an ID.
- **Worker:** executes the saved source in one kernel through NBClient. Unix kernels use an owner-only temporary Unix-domain socket; Windows uses localhost TCP. Nothing serves a web port. Each job owns a separate worker and kernel.
- **SQLite journal:** job and event rows are committed using SQLite WAL with full synchronization. Durable sequence IDs make replay cursor-based, independent of any observing process.
- **Notebook files:** source is a byte-exact snapshot. A clean output-free notebook is checkpointed initially; each completed cell replaces the checkpoint through a synced temp file and same-directory rename. The final notebook is written and hashed before the terminal job transaction. Export verifies the hash.
- **Offline HTML:** an independent representation of captured output, with no external assets and no notebook JavaScript. Active HTML, SVG, JavaScript, and widget MIME are not rendered; text and validated raster image containers are supported.

## What is guaranteed by which boundary?

| Event | Expected recovery |
| --- | --- |
| Submit command exits | Worker continues with the saved source. |
| A watch command, an SSH terminal attached to it, or its pipeline ends | Worker is independent; open another session on the execution host and use the job ID. SSH logout is subject to the host process policy. |
| A cell raises or exceeds its timeout | Job fails; finished cells and the failing cell's available recorded outputs can be exported with `--partial`. New cells are not executed. |
| User requests cancellation | Current code cell is allowed to finish; no next cell starts once the worker sees the durable flag. A concurrent cell failure is still reported as failure. |
| Worker or machine is killed | No automatic retry. A nonterminal job with a heartbeat older than 20 seconds is shown as stale, distinct from failure. Last committed journal and checkpoint are available if storage survived. |
| Disk runs out or permissions fail | The job can fail or become stale if it cannot record the terminal state. The previous checkpoint is not replaced by a partial file. |

A checkpoint file and its corresponding database transaction are ordered, not one cross-file transaction: a crash may leave the checkpoint ahead of the displayed cell count. Readers never infer success merely from the existence of a result file. A result is unlocked by its successful terminal transaction and checked against the stored digest.

Cells share a single Jupyter kernel within one job. The tool doesn't checkpoint and resume arbitrary live Python state. Source data/files and project side effects are governed by your selected working directory and notebook code. Notebooks must not require stdin or an interactive browser. A notebook cell can write anywhere the launching user can; use a regular OS sandbox yourself if the work requires isolation.

The CLI uses only SQLite polling and a worker heartbeat. No public socket, no telemetry, no independent scheduler. Deployment as a multi-tenant service is intentionally out of scope.
