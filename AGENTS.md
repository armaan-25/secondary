# Project guidance

Read these before changing behavior, and check every claim in them against the code:
- **`SPEC.md`** defines v1, the rules that hold in every version, and when v1 is done.
- **`ARCHITECTURE.md`** covers what runs now, where data lives and the main flows.

With this file, `README.md` for newcomers and `LICENSE`, they are the only docs. `NOTICE` keeps the licenses of copied code. Don't add other docs.

## Rules for this repository

- **The gate.** Run `.claude/checks.sh` before calling a change done. It needs Node 24 (see `.nvmrc`).
- **One writer for each store.** The space server alone writes spaces. The CLI, extension and MCP bridge use its API. The CLI owns its local capture queue and preferences. Legacy Library imports are read-only.
- **Naming.** The upstream project's name appears only in `NOTICE`. Private project and people names appear nowhere. They're listed one per line in `.private-names`, which git ignores, so the list itself never ships. The names check enforces both, and `scripts/privacy-scan.mjs` also refuses email addresses, phone numbers, home folders and tokens that aren't plainly invented.
- **The archive is private.** `archive/` holds the old prototype and private conversation exports (`archive/research/`). It's excluded from git locally. Never commit, upload or publish anything from it. A public copy is made only with `scripts/export-release.sh`, which starts a new repository with one commit and none of this one's history.
- **Invented data only.** Tests and the smoke use invented data in sandboxes. They never read real transcripts or chat data, and never touch the real Library (`~/Secondary`) or the real app data.
- **Network boundaries.** The CLI and MCP bridge use the configured space server over HTTPS (plain HTTP only on loopback). Browser capture uses native messaging to the CLI. Keep model downloads, Wrangler deployment and optional Workers AI explicit. Do not fetch URLs from saved content.
