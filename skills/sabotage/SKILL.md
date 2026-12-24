---
name: sabotage
description: Proves that a check can fail. Breaks one file on purpose, runs the check, expects it to go red, then restores the file byte for byte. Use it for every new test, guard, lint rule or CI check, and to confirm that a harmless change stays green.
argument-hint: "<file> <check command>"
arguments: file
allowed-tools: Bash("${CLAUDE_PLUGIN_ROOT}/scripts/sabotage.sh" *)
---

# Sabotage

A check that stays green when the thing it protects is broken is not a check. Rewrite it.

- File to break: `$file`
- Check command: everything after the file in `$ARGUMENTS`
- The change to make comes from the plan or the request. If neither describes it, propose one and wait for an answer before you touch the file.

## Steps, in this order

Skipping one makes the proof worthless.

1. **Baseline.** Run the check. It must be green, and you note how many tests ran.
2. **Backup**, outside the repository: `"${CLAUDE_PLUGIN_ROOT}/scripts/sabotage.sh" backup $file`. If it refuses because there is a copy already, an earlier sabotage was not restored. Stop, give the person the place and the date that it prints, and let them decide. Do not restore or delete that copy yourself.
3. **Break it** with the edit tool: that change and nothing else. Read the file again. If the change is not there, the sabotage does not count.
4. **Run the check.** It must be red, and the cases that fail must be the ones you expected, by name. If it is green, write "sabotage had no effect" and rewrite the check. Do not adjust the sabotage until it fails.
5. **Restore**: `"${CLAUDE_PLUGIN_ROOT}/scripts/sabotage.sh" restore $file`. It first saves what it replaces, which is normally your sabotage, and prints where: if it was anything else, tell the person. Then it compares the two files and fails if they differ. If they are equal it deletes the copy, so each sabotage needs its own backup.
6. **Run the check again.** Green, with the same number of tests as the baseline.
7. **Report**, one line: `S<n>, <file>, <what was broken>, <red: which cases | no effect>, restored`

## Rules

- One sabotage at a time. Restore before you start the next one.
- Also try a harmless change that must stay green, and report it as `H<n>`. A check that fails on everything proves nothing either.
- The script refuses the files that make up the gate. To test a guard, sabotage a copy outside the repository and run the tests against the copy.
