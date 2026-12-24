# Copilot instructions

Follow [AGENTS.md](../AGENTS.md) at the repository root. It holds the layout, the test commands
and the rules CI enforces.

The short version:

- The tool has no dependencies and no build step; keep it that way.
- Every setting and its default lives in `src/settings.js`.
- A check that cannot run reports an `error` finding, never a green result.
- Every pull request adds a user-facing line under `## Unreleased` in `CHANGELOG.md`, or gets the label `no changelog`.
- Code runs with Node.js 22 or newer.
- GitHub Actions are pinned by commit SHA.
