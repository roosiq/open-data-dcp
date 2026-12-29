# Security Policy

## Supported versions

The current `main` branch and the latest tagged release receive security fixes.

## Reporting a vulnerability

Please do not open a public issue for a vulnerability. Use GitHub's private vulnerability reporting / Security Advisory feature on this repository with:

- affected version or commit;
- reproduction steps or a proof of concept;
- impact and any known mitigation;
- whether the issue was observed on the public demo or only locally.

We will acknowledge a report as soon as practical and coordinate a disclosure timeline with the reporter.

## Scope notes

The public demo intentionally fetches only publisher origins that have been reviewed in `data/publisher-origins.json`. Unknown origins, unknown licences and private addresses are refused before content reads. If you find a path that bypasses those gates, or that exposes rows/question text in durable output, that is a security issue worth reporting privately.
