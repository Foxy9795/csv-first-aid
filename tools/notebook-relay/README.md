# Notebook Relay

**Close the terminal. Keep the run.** Notebook Relay gives a trusted Jupyter notebook its own local worker, durable event log, and downloadable result. Watch a run from one terminal, disconnect, and replay everything from another. No Jupyter server extension, login, cloud service, or persistent master daemon required.

Built for people who run long notebook experiments over SSH or on a workstation and need the computation, stdout/stderr, and notebook outputs to outlive the observing client. This is one independent execution job, **not** a patch to an already-running interactive browser kernel. See [the Jupyter Server reconnect report](https://github.com/jupyter-server/jupyter_server/issues/1274).

## Install and run

Requires Python 3.11+, and installs the default Python kernel with its dependencies. Install in a virtual environment:

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install .
notebook-relay doctor
```

On Windows, activate from PowerShell with `.\.venv\Scripts\Activate.ps1`, or invoke `.\.venv\Scripts\notebook-relay.exe` directly. The detached worker should run on the machine where the computation belongs. If that machine sleeps or shuts down, the computation will not keep running.

### Prove the reconnect, with actual output

```sh
python examples/make_demo.py demo.ipynb --pause 4
JOB=$(notebook-relay submit demo.ipynb --trust)
notebook-relay logs "$JOB" --follow
# After “progress 1/3”, press Ctrl-C. The observer stops, not the kernel.
notebook-relay logs "$JOB" --follow
notebook-relay wait "$JOB" --timeout 30
notebook-relay export "$JOB" --output completed.ipynb
notebook-relay export "$JOB" --format html --output completed.html
```

Open either output file. You should find three progress messages, a real inline PNG, and `checksum: 5`. The original notebook is unchanged. Export refuses to overwrite a destination. The HTML report escapes text, renders only a small set of MIME types, and can be viewed offline without executing notebook scripts.

## Real work

- `submit research.ipynb --trust --cwd /my/experiment --cell-timeout 1800` takes a checked snapshot of the notebook and starts a detached worker; existing notebook outputs are not reused. Use `--kernel NAME` to pick a local kernelspec; the default is `python3`.
- `list` and `status JOB --json` show jobs, progress, state, and source/result SHA-256. A cell only counts as completed after its checkpoint is written.
- `logs JOB --follow` replays journal events then tails new ones. `logs JOB --json --after SEQUENCE` continues after a cursor. `export JOB --format jsonl --output events.jsonl` saves a finite journal snapshot.
- `cancel JOB` requests a stop at the next cell boundary, or after the cell timeout if applicable. It never sends a signal by PID. `wait JOB` reports completion and exits 0, failure 1, stale worker 3, cancellation 4, wait timeout 124; CLI/input errors exit 2.
- `export JOB --partial --output partial.ipynb` saves the last available checkpoint from a running, cancelled, or failed job. Use a different output filename for a later snapshot.
- Point `--state-dir` (before the subcommand) or `NOTEBOOK_RELAY_HOME` to a local disk to pick a workspace. Use the same state directory when reconnecting from another terminal. `doctor` reports its location.

## Boundaries that matter

**Only execute notebooks you trust.** Cells execute with your user privileges and can access local files or network resources available to that user. Notebook Relay is not a sandbox, public service, JupyterHub replacement, or way to safely run arbitrary uploaded code. Notebook output can be sensitive. Treat its saved notebooks, logs, reports, and database as private. Use a private local state directory; do not put SQLite state on a network-shared filesystem.

The worker survives losing a client, not a server reboot, forced process termination, host logout policy that kills processes, disk failure, or kernel crash. There is no restoration of in-memory Python objects after a worker crash. Previously committed events and the last replaced checkpoint remain readable if storage is intact. Late messages after a cell finishes and interactive widgets are not made durable by this implementation. Streams over one million characters in one IOPub message are explicitly marked truncated in the journal; the notebook checkpoint still uses NBClient's output representation. There is no automatic retention: archive and remove finished state manually when you no longer need it. [Architecture and failure semantics](docs/architecture.md).

## Verify or contribute

```sh
python -m unittest discover -s tests -v
```

The tests run actual Python kernels. On Unix, they need local Unix-domain sockets; Windows uses localhost TCP as supported by the Jupyter kernel. A key test kills the observer process while the first cell is still running, then starts a new observer and verifies saved text, image, and error-safe HTML. See [CONTRIBUTING.md](CONTRIBUTING.md) and the [MIT license](LICENSE).
