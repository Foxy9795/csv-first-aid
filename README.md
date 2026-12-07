# CSV First Aid

Open a CSV, preview what needs fixing, and download a clean copy without uploading your data.

## Get started

1. Download this repository as a ZIP, extract it, and open **index.html** in a modern browser. Keep the four app files together. No server, account, installs, or internet connection needed.
2. Choose a UTF-8 file, paste data, or click **Load sample**.
3. Choose only the repairs you want, select **Analyze and preview**, and review the output before downloading a new copy. The original never changes.

## What it diagnoses and fixes

- Recognizes comma, semicolon, tab, and pipe delimiters (manual override provided).
- Handles quoted separators, doubled quotes, multiline cells, and UTF-8 BOMs.
- Reports malformed quoting and stops export; edit the flagged line in the input instead of letting the app guess how to repair it.
- Counts uneven rows, all-blank records, surrounding whitespace, and potential spreadsheet formulas.
- Optionally pads short rows to the widest record or drops blank records. It never truncates longer rows.
- Converts delimiters and optionally prefixes formula-like cells with an apostrophe. This is a mitigation, not a universal security guarantee: spreadsheet import behavior differs. It also affects legitimate values such as negative numbers. For untrusted data, import columns as text and don't enable external content.

## Scope

Maximum 5 MiB for uploads, five mebicharacters for pasted text, 300,000 cells, and a 25-row by 20-column preview. The export is UTF-8 without a BOM, with CRLF row separators. Browser textarea editing normalizes any input line endings **inside quoted values** to LF, so this is not a byte-for-byte editor. Only UTF-8 file uploads are supported; for other encodings, convert the file separately. No storage, external requests, analytics, or external libraries.

## Development

```sh
node --test csv-core.test.cjs
node browser-smoke.cjs /path/to/edge-or-chrome
```

The browser smoke test uses Chromium's local DevTools connection (Node 22+), launches a fresh temporary profile, and uses only synthetic fixtures.

MIT license.

