# Native Multica Docs and GitHub lookup

Use the acting role's native Multica Docs and GitHub access. Workspace Docs are the shared decision/context index; GitHub is the source for exact code, manifests, branches, PRs and checks.

- Search/list workspace Docs for the canonical Product architecture, PRD, integration/security and live-state references; open the current revision before relying on it. Use private-scope material only when explicitly authorized, and never copy private fixtures or credentials into shared issues or docs.
- Read the native Multica issue, its current workflow stage and relevant receipts for scope, owner and handoff. Docs do not replace issue state or current provider/runtime verification.
- Inspect the canonical GitHub repository and exact requested SHA. Use source manifests, tests and the current diff to establish code facts; check GitHub for the current PR head, base and checks. An open PR is not `main`, and neither a merge nor green CI proves deployment.
- Verify live provider and Coolify settings through the authorized role when the task needs runtime claims. Record what is observed separately from checked-in intent; mark unavailable evidence `NOT_VERIFIED` with its owner and re-entry condition.
- Repowise is suspended and is not the lookup authority. Do not enable it or rely on its index unless a new owner decision explicitly authorizes that use.
- Paperclip pages are preserved history only, not active Multica instructions.
