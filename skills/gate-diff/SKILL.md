---
name: gate-diff
description: Writes the complete diff of the working tree for gate 2, with modified, deleted, new and binary files, names those that cannot be read in it, and records it so that the commit can be compared with it. Use it when the code is finished, before the review and the report. It never commits.
argument-hint: "<output-file>"
arguments: out
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/scripts/gate-diff.mjs" *) Bash(grep -E *) Bash(wc *)
---

# Gate diff

This file is what gets reviewed, so whatever is missing from it enters the repository without being seen.

Output file: `$out`. It must be ignored by git or outside the repository, or it would become part of the next diff. If it exists already, it must be empty or an earlier diff: the script refuses to replace anything else. Then choose another name, and leave that file as it is.

From the root of the repository, one command per call:

1. Write the diff between the last commit and the working tree, and record it. The guard compares the commit with this record.
   ```bash
   "${CLAUDE_PLUGIN_ROOT}/scripts/gate-diff.mjs" $out
   ```
   It covers modified, deleted, new and binary files, and does not touch the staging area. It prints a code of six characters, which is also in the first line of the file. Pass on to the person whatever git warns about, and the notice of a merge.
2. Look for changes that nobody can read in the diff.
   ```bash
   grep -E -B 7 '^(GIT binary patch|[+-]Subproject commit )' $out
   ```
   No output, with exit code 1, means that there are none. Otherwise each match belongs to the `diff --git` line above it. Name these files to the person, one by one, when you hand over the diff:
   - `GIT binary patch`: a binary, or a text that git takes for one. Its content is not readable.
   - `Subproject commit`: a submodule, or a folder with its own `.git`. The diff has only the id of a commit, and the files inside do not enter the repository.
3. Measure it, in lines and bytes, for the report.
   ```bash
   wc -l -c $out
   ```
4. Give the person the file and its code. Whoever reviews the diff, a person or another Claude, ends the verdict with that code. Before the commit the prompt shows a code again: the two must match.

## Rules

- Read the diff before you hand it over. A file outside the scope of the plan is reported, not quietly removed.
- No `git commit`, no `git push`, no `git stash`. They come only after an explicit yes, one call each.
- If the guard denies a command, do not work around it. Write it in a simpler form, or ask.
- After any change to the files, or if the guard says DIFFERENT, write the diff again, show it with its new code, and stop. Never record a diff that the person has not been given.
