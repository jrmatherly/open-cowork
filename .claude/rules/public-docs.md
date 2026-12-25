---
paths:
    - "docs/**"
    - "**/README.md"
    - "CONTRIBUTING.md"
---

# Public docs

- This repo is public. `docs/` outside `docs/superpowers/` is the public project documentation: setup and decisions, written for readers of the repo.
- `docs/superpowers/` (plans, spec, handoff, results) and `research/` are local and gitignored.
  - Never link to them from public docs, and never copy their cluster-specific content.
  - Execution evidence goes to `docs/superpowers/results/`.
- **Public docs must not contain:**
  - IP addresses, MAC addresses or email addresses;
  - real hostnames: use `${SECRET_DOMAIN}`-style placeholders such as `cowork.${SECRET_DOMAIN}`;
  - node or host names, or vault, item or field names;
  - tokens or keys, even as examples beyond the documented prefix format;
  - how upstream model accounts are provisioned or shared.
- **The scrub test** in `packages/core/src/repo-rules.test.ts` checks every Markdown file in the repo, `NOTICE` and everything under `docs/`. It uses a committed generic set plus owner patterns from the local, ignored `docs/superpowers/scrub-patterns.txt`. A failure names the file and line, never the text.
- Write in plain English, with short declarative sentences. Each page opens with what it covers.
