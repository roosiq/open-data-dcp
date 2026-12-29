# Contributing to Open Data DCP

Thanks for taking the time to improve the protocol, the reference implementation, or the verification pipeline.

## Ground rules

- Keep publisher rows out of durable output, logs, caches, replay tokens, URLs, fixtures and issue reports.
- Licence and origin changes require explicit evidence. Do not widen `data/publisher-origins.json` from catalogue metadata alone.
- Preserve the existing API shapes and error codes unless a change is discussed in an issue or spec first.
- Keep test fixtures deterministic and offline. No test should depend on a live publisher.

## Development

```bash
git clone https://github.com/roosiq/open-data-dcp.git
cd open-data-dcp
npm install
npm test
node server/origin.mjs
```

The test suite uses Node's built-in test runner. Add a focused test for every behaviour change. If you change the public shell, run the browser verification after updating it (requires Chrome/Chromium and Playwright available locally).

## Pull requests

1. Open an issue for ambiguous protocol or product decisions.
2. Keep changes focused; include the tests and docs that explain the change.
3. Describe verification commands and results in the pull request.
4. Do not commit credentials, host-specific paths, temporary files, or generated caches.

## Reporting security issues

Please follow [SECURITY.md](SECURITY.md) and avoid public issues for vulnerabilities.
