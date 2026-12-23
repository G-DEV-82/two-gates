---
name: fresh-review
description: Independent review of finished work. Compares a diff file with its plan file through a reader that has not seen the conversation, and lists what does not match. Use it whenever a diff has to be checked against a plan, at gate 2 and again if the diff is rewritten. It starts the fresh-reviewer agent with the right instructions, so use this skill instead of calling that agent directly.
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
