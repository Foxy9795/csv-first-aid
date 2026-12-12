# Contributing to CSV First Aid

CSV First Aid is a browser tool for inspecting and repairing delimited text offline. Open `index.html` to try it. The browser app has no build step or install dependencies.

## Find a change to work on

- Browse [good first issues](https://github.com/Foxy9795/csv-first-aid/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) for scoped work with a way to verify it. Check the conversation and linked PRs before starting. A short comment with your intended approach helps avoid duplicate work.
- For a bug, open an issue with a small **synthetic** CSV, the settings you selected, the expected result, and what happened. Include your browser and OS for browser bugs. Use invented values in screenshots, quality reports, and recipes too.
- For a larger change, open an issue first so we can agree on the behavior and test cases. For the separately maintained tool under `tools/notebook-relay/`, start with [its README](tools/notebook-relay/README.md) and use `notebook-relay` in the issue title.

## Run the checks

Use Node.js 24, as in CI. From the repository root, run:

```sh
node --check app.js
node --test csv-core.test.cjs csv-workbench.test.cjs csv-import.test.cjs csv-binding.test.cjs a58-header.test.cjs
```

For changes to the browser flow, also run the smoke test with a Chromium browser. On Windows with Edge installed in its usual location:

```powershell
node browser-smoke.cjs "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
```

Pass your own Chrome or Edge executable path if it differs. The test opens the app from disk in a temporary browser profile and uses synthetic files.

## Open a pull request

Keep the change focused, link any related issue, and explain how you verified the expected behavior. Add a small regression case when fixing a bug. Put parsing, diagnostics and basic repairs in `csv-core.js`, column and recipe behavior in `csv-workbench.js`, and browser interaction in `app.js`. Preserve offline operation and keep the user's original data intact.
