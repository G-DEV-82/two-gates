---
name: premise-check
description: Opening check of a run. Compares the current commit, the working tree and any other measurable premise with what the request expects, and stops the run if one differs. Use it as the first step of every session that starts from a written request or an approved plan, before reading or changing any file.
argument-hint: "<expected-commit> [name=value ...]"
---

# Premise check

A plan is written against a precise state of the repository. If the state has changed, the plan is wrong before it starts, and it is cheaper to find out now.

Expected values, from the request: `$ARGUMENTS`

The first value is the commit. The others are optional pairs such as `claude-md-lines=180` or `migrations=12`. If no commit is given, look for it in the request. If it is not there either, ask for it: do not take the current commit as the expected one.

## Measure

From the root of the repository, in one Bash call. Every command only reads.

```bash
echo "COMMIT=$(git rev-parse --short HEAD)"; echo "BRANCH=$(git branch --show-current)"; echo "TREE=[$(git status --porcelain)]"
```

`TREE=[]` means a clean tree. For each extra pair, use the simplest read-only command that measures it, for example `wc -l CLAUDE.md`, and write that command next to the number.

## Decide

1. Compare each expected value with the measured one. The tree must be clean, unless the request names the files that are already modified. In that case only those files may appear.
2. If anything differs, write `Premise check failed: <what>, expected <x>, measured <y>` and **stop**. Do not fix it, do not touch any file, do not continue with the next step. The person decides.
3. If everything matches, write one line for the report and continue: `Premise check: <commit>, <branch>, tree <clean or list>, <name>=<value> ...`

A number that you did not measure in this session does not count.
