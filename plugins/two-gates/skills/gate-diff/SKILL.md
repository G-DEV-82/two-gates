---
name: gate-diff
description: Writes the complete diff of the working tree for gate 2, with modified, deleted, new and binary files, checks that nothing is missing, and records it so that the commit can be compared with it. Use it when the code is finished, before the review and the report. It never commits.
argument-hint: "<output-file>"
arguments: out
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/scripts/gate-diff.mjs" *) Bash(git status *) Bash(grep -c *) Bash(wc *)
---

# Gate diff

The person approves this file, so whatever is missing from it enters the repository without being seen.

Output file: `$out`. It must be ignored by git or outside the repository, or it would become part of the next diff. If it exists already, it must be empty or an earlier diff: the script refuses to replace anything else. Then choose another name, and leave that file as it is.

From the root of the repository, one command per call:

1. Write the diff between the last commit and the working tree, and record it. The guard compares the commit with this record.
   ```bash
   "${CLAUDE_PLUGIN_ROOT}/scripts/gate-diff.mjs" $out
   ```
   It covers modified, deleted, new and binary files, and does not touch the staging area. It prints a code of six characters, which is also in the first line of the file.
2. Check that the diff is complete: count its entries and the changed files.
   ```bash
   grep -c '^diff --git' $out
   git status --porcelain --no-renames --untracked-files=all | wc -l
   ```
   If the two numbers differ, list both sides, the first command without `-c` and the second without `| wc -l`. Find the path and explain the difference in the report. Nothing is missing in these cases:
   - A file replaced by a link, or a link by a file: 2 entries, 1 line. Git writes a deletion and a new file.
   - A file added with `git add` and then deleted: 0 entries, 1 line. It is neither in the last commit nor in the working tree.
   - A change staged and then undone: 0 entries, 1 line. The file is again as in the last commit.
   - A submodule with changes inside that it has not committed: 0 entries, 1 line. This commit cannot contain them.

   A change is missing when a path is not the same in the last commit and in the working tree, none of these cases explains it, and the diff has no entry for it. Only then stop: report the path and do not hand over the file.
3. Measure it, in lines and bytes, for the report.
   ```bash
   wc -l -c $out
   ```
4. Give the person the file and its code. Before the commit the prompt shows the code again, and they compare the two.

## Rules

- Read the diff before you hand it over. A file outside the scope of the plan is reported, not quietly removed.
- No `git commit`, no `git push`, no `git stash`. They come only after an explicit yes, one call each.
- If the guard denies a command, do not work around it. Write it in a simpler form, or ask.
- After any change to the files, or if the guard says DIFFERENT, write the diff again, show it with its new code, and stop. Never record a diff that the person has not been given.
