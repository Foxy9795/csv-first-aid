"""Offline, script-free visual report; active notebook MIME is never rendered."""
import base64
import binascii
from html import escape
from pathlib import Path

import nbformat
from .store import RelayError, digest

STYLE = """
:root{color-scheme:dark;--ink:#eef6f5;--muted:#b2c4c5;--surface:#152525;--line:#315454;--accent:#81e7c9}
*{box-sizing:border-box}body{margin:0;background:#101b1c;color:var(--ink);
 font:1rem/1.58 system-ui,sans-serif}.wrap{max-width:64rem;padding:2rem 1.25rem;margin:auto}
 header{padding:1.5rem;background:#16302e;border:1px solid var(--line);border-radius:1rem}
 h1,p{margin:.35rem 0}.kicker{color:var(--accent);font-weight:750;text-transform:uppercase;letter-spacing:.12em}
 h2{margin:.15rem 0 .55rem}section{margin:1rem 0;padding:1rem;background:var(--surface);
 border:1px solid var(--line);border-radius:.7rem}.muted,dt{color:var(--muted)}
 pre{overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;background:#0a1717;padding:.75rem;
 border-radius:.35rem;font-size:.91rem}img{max-width:100%;height:auto;background:#fff}
 details{margin:.5rem 0}summary{cursor:pointer}dd{margin-left:0;overflow-wrap:anywhere}
 a{color:var(--accent)}
"""


def selected_notebook(store, job, *, partial=False):
    folder = store.folder(job["id"])
    final = job["status"] == "succeeded"
    if not (final or partial):
        raise RelayError("There is no finished notebook yet. Pass --partial for the latest checkpoint.")
    path = folder / ("result.ipynb" if final else "checkpoint.ipynb")
    if not path.is_file():
        raise RelayError("No notebook checkpoint has been written.")
    payload = path.read_bytes()
    if final and digest(payload) != job["output_sha256"]:
        raise RelayError("Saved notebook checksum does not match its completion record.")
    return payload


def plain(text):
    if isinstance(text, list):
        return "".join(str(x) for x in text)
    return str(text)


def raster_value(value, mime):
    encoded = plain(value)
    if len(encoded) > 12_000_000:
        return None
    try:
        data = base64.b64decode(encoded, validate=True)
    except (binascii.Error, ValueError):
        return None
    signature = b"\x89PNG\r\n\x1a\n" if mime == "image/png" else b"\xff\xd8\xff"
    if not data.startswith(signature):
        return None
    return encoded


def render(job, payload):
    nb = nbformat.reads(payload.decode("utf-8"), as_version=4)
    escaped = lambda value: escape(plain(value), quote=True)
    rows = []
    for i, cell in enumerate(nb.cells, 1):
        if cell.cell_type != "code":
            continue
        output = []
        for item in cell.outputs:
            kind = item.output_type
            if kind == "stream":
                output.append(f"<p>{escaped(item.name)}</p><pre>{escaped(item.text)}</pre>")
            elif kind == "error":
                output.append(f"<p>{escaped(item.ename)}</p><pre>{escaped(item.evalue)}</pre>")
            elif "data" in item:
                data = item.data
                if "text/plain" in data:
                    output.append(f"<pre>{escaped(data['text/plain'])}</pre>")
                for mime in ("image/png", "image/jpeg"):
                    if mime in data and (image := raster_value(data[mime], mime)):
                        output.append(f'<img alt="Notebook output from cell {i}" src="data:{mime};base64,{image}">')
                unsupported = sorted(set(data) - {"text/plain", "image/png", "image/jpeg"})
                if unsupported:
                    output.append(f'<p class="muted">Not rendered: {escaped(", ".join(unsupported))}</p>')
        body = "\n".join(output) or '<p class="muted">No output recorded in this checkpoint.</p>'
        rows.append(f"""<section><h2>Cell {i}</h2><details><summary>Source</summary>
                    <pre>{escaped(cell.source)}</pre></details>{body}</section>""")
    return f"""<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>{escaped(job["name"])} · Notebook Relay</title><style>{STYLE}</style></head>
<body><main class="wrap"><header><p class="kicker">Notebook Relay</p>
<h1>{escaped(job["name"])}</h1><p>{escaped(job["status"])} · {job["done"]} / {job["total"]} code cells completed</p>
<dl><dt>Job ID</dt><dd>{escaped(job["id"])}</dd><dt>Source SHA-256</dt><dd>{escaped(job["input_sha256"])}</dd></dl>
<p>{escaped(job["error"] or "")}</p></header>
<p class="muted">Offline snapshot. Interactive content and embedded scripts are intentionally disabled.</p>
{"".join(rows)}</main></body></html>""".encode("utf-8")
