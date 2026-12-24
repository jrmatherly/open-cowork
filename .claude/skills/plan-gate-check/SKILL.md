---
name: plan-gate-check
description: Use before starting any plan task marked "⚠ RE-REVIEW (Gn)" in docs/superpowers/plans (including plans/completed), and whenever the user asks to re-review, re-validate or unblock a gated task. It checks the gate's assumption against the real code, the real upstream version or the real cluster, then updates the plan so the task matches reality before anyone implements it.
argument-hint: "<plan file or id> <task number>"
---

# Plan gate check

A gate marks a task written before its inputs existed. Settle the gate first, then implement.

## Steps

1. **Find the gate.** Open the task in `docs/superpowers/plans/`, or `plans/completed/` for a plan whose code has merged. Collect every `⚠ RE-REVIEW (Gn)` marker on it and the reason line beside each.
2. **Read the gate's definition** in `docs/superpowers/plans/2026-12-07-00-roadmap.md` (Re-review gates table), and the task's Interfaces block.
3. **Check each assumption against the real artefact**, never against another plan's prose:

   | Gate | Check against |
   |---|---|
   | G2 | The real files P0 created: paths, exported names, table columns (`git ls-files`, `grep -n "export"`, the migration files). |
   | G3 | The stock OpenWork desktop app at the pinned version. Use the newest desktop check in `docs/superpowers/results/` for that version, plus contract drift (`OPENWORK_SRC=… pnpm --filter @open-cowork/contract test drift`). |
   | G4, G5, G7 | The upstream release at execution time: its CRD types, plugin routes or API version. Read the tagged source, not blog posts. Never read OpenWork `ee/`. |
   | G6, G9 | A measured result in `docs/superpowers/results/`. If there isn't one, the gate is open: run the measurement task first. |
   | G8 | The D7 decision recorded in the spec's decision table. |
   | G10 | `git -C ~/dev/home-cluster diff --stat <plan baseline> HEAD -- template/`. Re-read every cited line in the files it lists. |

4. **Decide per assumption:** *holds*, *changed* (state the new fact and its source) or *unknown* (say what would settle it).
5. **Update the plan in place.**
   - Fix the task's names, paths, values and tests to match the facts.
   - Replace the marker with `✓ G<n> checked <date>: <one-line result>`.
   - If a producer's interface changed, update the roadmap's Consistency ledger and every consumer plan in the same change.
6. **Stop, or proceed.**
   - If any assumption is *unknown*, or a fix changes a decision in the spec, stop and report to the owner. Don't implement.
   - Otherwise the task is ready. Start it with the normal TDD steps.

## Output

Report the gate, each assumption with its verdict and evidence (file:line, command output or URL with version), the plan edits made, and whether the task is ready.
