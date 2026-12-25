# Working in dsh-ptc-runtimes

Read [DESIGN.md](DESIGN.md) before changing a provider or its contract. The current milestone is a design-only scaffold. A roadmap item is not authorization to implement it.

- Use Bun workspaces. Keep provider-specific code and tests under the corresponding package; shared behavioral cases belong in `tests/conformance/`.
- Treat BSH and dsh-swarm as separate repositories. Do not copy the native provider, change host profiles, install bundles or modify sibling checkouts as a side effect.
- Keep runtime selection separate from tool authority. Never re-run a failed guest program on a more privileged backend.
- Keep code, comments and commits in English. Keep the design in Chinese and update both READMEs when the project status changes.
- Run expensive builds and tests serially. Do not commit local session snapshots, benchmark output, credentials or compiled workers.

For this milestone, verify the workspace with `bun pm ls` and review the Git diff. There is no executable test suite yet.
