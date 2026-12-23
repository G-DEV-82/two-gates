---
name: gate-diff
description: Writes the complete diff of the working tree for gate 2, with modified, deleted, new and binary files, checks that nothing is missing, and leaves the staging area empty. Use it when the code is finished, before the review and the report. It never commits.
argument-hint: "<output-file>"
arguments: out
allowed-tools: Bash(git add -A -N .) Bash(git diff *) Bash(git restore --staged .) Bash(git status *) Bash(grep -c *) Bash(wc *)
---

# Gate diff

The person approves this file, so whatever is missing from it enters the repository without being seen.

Output file: `$out`. It must be ignored by git or outside the repository, or it would become part of the next diff.

From the root of the repository, one command per call:

1. Mark new files so that the diff can see them. Their content is not staged.
   ```bash
   git add -A -N .
   ```
2. Write the diff between the last commit and the working tree.
   ```bash
   git diff --binary --no-renames HEAD > $out
   ```
   - `HEAD` matters: step 1 records deletions in the index, and a plain `git diff` would not show them.
   - `--binary` matters: without it an image or a font is one line, "Binary files differ", and its bytes are committed without passing the gate.
   - `--no-renames` gives one entry per path, so that step 5 can compare exact numbers.
3. Empty the staging area.
   ```bash
   git restore --staged .
   ```
4. Check that it is empty. The exit code must be 0.
   ```bash
   git diff --cached --quiet
   ```
5. Check that the diff is complete. The number of entries and the number of changed files must be equal.
   ```bash
   grep -c '^diff --git' $out
   git status --porcelain --untracked-files=all | wc -l
   ```
6. Measure it, in lines and bytes, for the report.
   ```bash
   wc -l -c $out
   ```

If the two numbers in step 5 differ, the diff is not complete. Find the missing path and report it. Do not hand over the file.

## Rules

- Read the diff before you hand it over. A file outside the scope of the plan is reported, not quietly removed.
- No `git commit`, no `git push`, no `git stash`. They come only after an explicit yes, one call each.
- If the guard denies a command, do not work around it. Write it in a simpler form, or ask.
- In a repository without commits `HEAD` does not exist and step 2 fails. Say so and ask how to proceed.
