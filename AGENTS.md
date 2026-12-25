# Working in dsh-ptc-runtimes

Read [DESIGN.md](DESIGN.md), [provider conformance](docs/CONFORMANCE.md) and [bundle integration](docs/BUNDLE.md) before changing a provider or its contract. A roadmap item is not authorization to implement it.

- Use Bun workspaces. Keep provider-specific code and tests under the corresponding package; shared behavioral cases belong in `tests/conformance/`.
- Treat BSH and dsh-swarm as separate repositories. Do not copy the native provider, change host profiles, install bundles or modify sibling checkouts as a side effect.
- Keep runtime selection separate from tool authority. Never re-run a failed guest program on a more privileged backend.
- Keep code, comments and commits in English. Keep the design in Chinese and update both READMEs when the project status changes.
- Run expensive builds and tests serially. Do not commit local session snapshots, benchmark output, credentials or compiled workers.

Follow the README for setup. Run source checks and tests serially. For a release build use `bun run build:release`, `bun run pack:bundle`, then `bun run smoke:bundle`. Keep all probes on disposable profiles. Never overlap benchmark and build runs. Review the diff and all untracked source files.
