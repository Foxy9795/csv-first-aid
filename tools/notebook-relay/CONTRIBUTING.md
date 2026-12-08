# Contributing

Work from a virtual environment: `python -m pip install .`, then `python -m unittest discover -s tests -v`. Prefer small synthetic notebooks for bugs. Do not include real notebook outputs, credentials, state directories, or proprietary data in a report.

Useful contributions include stable kernel recipes, recovery fixtures for display updates, tested cross-platform detach behavior, and improvements to checkpoint and observer reliability. Please describe actual environment, kernel, expected state, and how the test establishes a failure. Contributions that expose notebook execution as an unattended public endpoint don't fit the security model.
