# CSV First Aid

Open a CSV, preview what needs fixing, and download a clean copy without uploading your data.

## Related tools maintained here

Each tool keeps its own interface and setup. Start in its README; it does not need the other tools installed. File issues in this repository and include the tool name.

| Tool | What it does |
| --- | --- |
| [notebook-relay](tools/notebook-relay/README.md) | Run trusted notebooks locally with durable logs and results. |

## Get started

1. Download this repository as a ZIP, extract it, and open **index.html** in a modern browser. Keep the HTML, CSS and three app scripts together. No server, account, installs, or internet connection needed.
2. Choose a UTF-8 file, paste data, or click **Load sample**.
3. Choose only the repairs you want, select **Analyze and preview**, and review the output before downloading a new copy. The original never changes.

## What it diagnoses and fixes

- Recognizes comma, semicolon, tab, and pipe delimiters (manual override provided).
- Handles quoted separators, doubled quotes, multiline cells, and UTF-8 BOMs.
- Reports malformed quoting and stops export; edit the flagged line in the input instead of letting the app guess how to repair it.
- Counts uneven rows, all-blank records, surrounding whitespace, and potential spreadsheet formulas.
- Optionally pads short rows to the widest record or drops blank records. It never truncates longer rows.
- Converts delimiters and optionally prefixes formula-like cells with an apostrophe. This is a mitigation, not a universal security guarantee: spreadsheet import behavior differs. It also affects legitimate values such as negative numbers. For untrusted data, import columns as text and don't enable external content.

## Reconcile an export before importing it elsewhere

Open **Column layout, duplicate review, and recipes** and click **Load workbench demo**. The [synthetic orders fixture](examples/orders.csv) shows three different cases: a repeat of order **0007** that can be removed, conflicting records for **0008** that are all kept, and a row without a key. The preview also demonstrates a reordered, renamed schema. Review the omitted column count, then check the explicit confirmation to enable the CSV download.

- Keys are one or more original **1-based** columns (e.g. `1,3`). They compare the exact source values, before any trimming, case changes or spreadsheet protection. A repeat is removed only when the entire key group has identical source records. Conflicts and incomplete keys are never deduplicated. This is not fuzzy matching or a business-rule merge.
- Output column numbers can reorder or exclude fields. The preview shows how many columns and nonempty source cells the selection excludes; any exclusion requires confirmation on every fresh analysis. A chosen position absent from a short record emits an empty cell. Use **First record contains headers** and one `2=Customer name` mapping per line for header renames. Repeated or empty headers are reported, not silently normalized.
- **Check original columns** optionally validates known formats such as `2=date!` and `3=decimal` before any edits or projection. Use `integer`, `decimal` (dot separator), or `date` (valid Gregorian YYYY-MM-DD); append `!` to flag missing values as well. Checks ignore outer whitespace, do not rewrite values or block exports, and show original record numbers even when widths match. The JSON report lists counts and sample record numbers, not cell contents. These checks are not automatic type inference and cannot detect changes that still match the declared formats.
- **Download quality report** saves a versioned JSON receipt of counts, findings and input record numbers. It does not contain source cell values, key values, or paths. Record numbers count parsed records, so they are not physical line numbers inside multiline quoted cells.
- **Create recipe text** produces a small JSON block to copy somewhere safe. Paste it into the recipe box and click **Apply recipe text** to reuse the options on another export with the same original column order. Recipes contain options and custom column names, not data records. Imported recipes never authorize column omission automatically.
- New upload, paste or option changes invalidate the preview and approved download. The original file is never updated. Automated repair cannot resolve conflicting business records, infer data types, or reconstruct missing values.

## Scope

Maximum 5 MiB for uploads, five mebicharacters for pasted text, 300,000 cells, and a 25-row by 20-column preview. The export is UTF-8 without a BOM, with CRLF row separators. Browser textarea editing normalizes any input line endings **inside quoted values** to LF, so this is not a byte-for-byte editor. Only UTF-8 file uploads are supported; for other encodings, convert the file separately. No storage, external requests, analytics, or external libraries.

## Development

```sh
node --test csv-core.test.cjs csv-workbench.test.cjs
node browser-smoke.cjs /path/to/edge-or-chrome
```

The browser smoke test uses Chromium's local DevTools connection (Node 22+), launches a fresh temporary profile, and uses only synthetic fixtures.

MIT license.
