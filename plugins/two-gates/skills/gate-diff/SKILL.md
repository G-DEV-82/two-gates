---
name: gate-diff
description: Writes the complete diff of the working tree for gate 2, with modified, deleted, new and binary files, checks that nothing is missing, and records it so that the commit can be compared with it. Use it when the code is finished, before the review and the report. It never commits.
argument-hint: "<output-file>"
arguments: out
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/scripts/gate-diff.mjs" *) Bash(git status *) Bash(grep -c *) Bash(wc *)
---

# Gate diff

The person approves this file, so whatever is missing from it enters the repository without being seen.

Output file: `$out`. It must be ignored by git or outside the repository, or it would become part of the next diff.

From the root of the repository, one command per call:

1. Write the diff between the last commit and the working tree, and record it. The guard compares the commit with this record.
   ```bash
   "${CLAUDE_PLUGIN_ROOT}/scripts/gate-diff.mjs" $out
   ```
   It covers modified, deleted, new and binary files, one entry per path, and does not touch the staging area. It prints a code of six characters, which is also in the first line of the file.
2. Check that the diff is complete. The number of entries and the number of changed files must be equal.
   ```bash
   grep -c '^diff --git' $out
   git status --porcelain --no-renames --untracked-files=all | wc -l
   ```
3. Measure it, in lines and bytes, for the report.
   ```bash
   wc -l -c $out
   ```
4. Give the person the file and its code. Before the commit the prompt shows the code again, and they compare the two.

If the two numbers in step 2 differ, the diff is not complete. Find the missing path and report it. Do not hand over the file.

## Rules

- Read the diff before you hand it over. A file outside the scope of the plan is reported, not quietly removed.
- No `git commit`, no `git push`, no `git stash`. They come only after an explicit yes, one call each.
- If the guard denies a command, do not work around it. Write it in a simpler form, or ask.
- After any change to the files, or if the guard says DIFFERENT, write the diff again, show it with its new code, and stop. Never record a diff that the person has not been given.
