---
name: run-artifacts
description: Closes a run with exactly three files, the updated plan, one report and the complete diff, then stops and waits for gate 2. Use it at the end of a run, or at the end of Part A (measure and plan, no code) or Part B (code).
argument-hint: "<run-name> [A | B]"
arguments: run part
---

# Run artifacts

Three files in the root of the repository, ignored by git: `PLAN_$run.md`, `REPORT_$run.md`, `$run.diff`. If they are not ignored, say so and propose the lines for `.gitignore`. Never one file per phase, never a fourth file.

1. **Plan.** The one approved at gate 1, updated: completed steps are ticked, and each divergence is noted next to the step that caused it. Do not rewrite history. What changed is marked, not deleted.
2. **Report.** One file, in this order:
   - **Premises**: the line written by `/two-gates:premise-check`.
   - **Steps**: for each one, the files touched, what is now guaranteed, and the proof (command and result).
   - **Sabotages**: the lines written by `/two-gates:sabotage`, including the harmless changes that stayed green.
   - **Numbers**: each one with the command that produced it. Never from memory, never copied from a document.
   - **Divergences from the plan**: what and why.
   - **Not done, not verified**: stated openly, with who has to deal with it.
   - **To decide**: open choices, without choosing for the person.
3. **Diff.** Written by `/two-gates:gate-diff $run.diff`. If the part is A, there is no code: the diff is empty by design, and the report says so.

Then show where the three files are, with the code of the diff, and **stop**. No commit, no push, nothing staged. Gate 2 is opened by the person.

Part given: `$part`
