# Security policy

## Supported versions

Tabber is an early preview without tagged releases. Security fixes currently target the latest code on the `main` branch.

## Report a vulnerability

Please do not open a public issue for a vulnerability or include secrets, tokens, private URLs, or browsing data in a report.

Email **maksim.peterburgskiy@gmail.com** with:

- a description of the issue and its impact;
- the affected component and commit, if known;
- clear reproduction steps or a minimal proof of concept; and
- any suggested mitigation.

For ordinary hardening ideas that do not expose users or data, open a GitHub issue instead.

## Deployment notes

The optional sync server handles browsing metadata and does not provide end-to-end encryption. Operators should set a long `TABBER_SYNC_TOKEN`, terminate remote traffic with HTTPS/WSS, restrict network access where possible, protect backups, and keep the host and dependencies updated.
