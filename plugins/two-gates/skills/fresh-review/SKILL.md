---
name: fresh-review
description: Reviews a diff against its plan with fresh eyes, in a subagent that has not seen the conversation. Use it at gate 2, after gate-diff and before the report, and again whenever the diff is rewritten.
argument-hint: "<plan-file> <diff-file>"
arguments: plan diff
context: fork
agent: two-gates:fresh-reviewer
background: false
---

You have not seen the conversation. You have two files:

- Plan: `$plan`
- Diff: `$diff`

Read all of the plan, then all of the diff. Then list only the deviations that affect correctness or a requirement written in the plan:

- a requirement that is not implemented, or only in part;
- a change that is outside the scope of the plan;
- a missing proof: something is stated as true, but no command or test shows it;
- a proof that does not measure what it claims;
- a contradiction between two parts of the diff, or between the diff and the plan.

One line each: `file:line, what, why it matters`. If you need a fact from the repository, check it with a read-only command and quote the command.

If you find nothing, write "No deviations found" and list the commands you used to check each point of the plan.
