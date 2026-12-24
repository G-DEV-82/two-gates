# Two Gates

[![test](https://github.com/G-DEV-82/two-gates/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/G-DEV-82/two-gates/actions/workflows/test.yml)

A Claude Code plugin with the method I use to build software with AI, in two gates: the plan, a convention, and the diff, where a hook asks for my yes on a plain `git commit` or `git push` and denies the other forms it recognises.

```text
$ git push origin main
ask:  Gate 2: this sends commits to the
      remote. Approve only if you have
      read the diff.

$ cd app && git push
deny: Gate 2 (git-guard): `git push` is
      not in the plain form. [...]

$ git reset --hard HEAD~1
deny: Gate 2 (git-guard): `git reset` is
      not on the allowlist. [...]

$ git commit --no-verify -m wip
deny: Gate 2 (git-guard): `--no-verify`
      on `git commit` skips the
      repository's own pre-commit
      checks. Fix the cause instead.
```

Real answers of its hook, wrapped; `[...]` marks a cut.

## How I work

Claude Code writes the code. I decide the architecture, approve the plan and check every diff.

- **Gate 1, the plan.** Claude measures and writes a plan; no code until I say yes. Plan mode, on in the example settings, supports it.
- **Gate 2, the diff.** I get the complete diff, a report, and a review by a subagent that has not seen the conversation.

## Why not just permission rules?

I tried the commit and push rules of [examples/settings.json](examples/settings.json) live, without the plugin (same date and version as the evals below, one session per mode):

- In Manual, `auto` and `bypassPermissions` mode, `git push` asked, also after `cd app &&`, in a `for` loop and in `$(...)`.
- In `auto` and `bypassPermissions`, `git -C . push`, `bash -c 'git push'` and `git reset --hard HEAD~1` **ran without asking**; in Manual they asked. My request listed these commands, which the `auto` classifier can weigh.

With the plugin, in `auto` and `bypassPermissions`, the plain push asked and all the others were denied. A rule [matches the text of a command](https://code.claude.com/docs/en/permissions#bash-rule-limits), so each form needs its rule. The guard denies any git command it recognises that is not on its list. Its first version, a denylist, was bypassed nine times.

The [sandbox](https://code.claude.com/docs/en/sandboxing) limits files and network without reading the command, so it also covers scripts and `make`. By its documentation it "isn't a security boundary", and in `auto` Claude can rerun a blocked command outside it without asking. Not tested here. To really block a push, use branch protection.

## What is inside

- `premise-check` stops the run if the repository is not in the expected state.
- `sabotage` proves that a check can fail: it breaks a file, expects red, restores the file.
- `gate-diff` writes the complete diff with a short code, and records it.
- `fresh-review` compares diff and plan, in a subagent.
- `run-artifacts` closes a run with plan, report and diff, then stops.
- Three hooks: `git-guard` is Gate 2 and says if a commit is the recorded diff, `after-commit` checks the real commit, `file-guard` stops edits to the files of the gate or in `.claude/protected-paths.txt`.

## Evidence

- **Tests**: 1592 for the guards and scripts, also in CI.
- **Evals**: six cases, three runs each (23 December 2026, `claude-sonnet-5-6`, Claude Code 2.1.357). The right skill fired 15 times out of 15, and none in the 3 control runs, after I rewrote one description that had fired once in 6. They measure only whether a skill fires, not the quality of the work. [Details](plugins/two-gates/evals/RESULTS.md).
- **Use**: two private projects, an online shop before launch and a trading system, now paused.

## Install

```bash
claude plugin marketplace add G-DEV-82/two-gates
claude plugin install two-gates@two-gates --scope project
```

Needs `node`, `git` and Claude Code 2.1.295 or later, where a failing hook can block the command. Then copy the `ask` rules from [examples/](examples): they work even with the plugin off.

## Limits

- The guard protects against carelessness, not against an adversary with a shell. It knows which diff was recorded, not whether you read it: compare the code in the prompt with the one in the file.
- Before the yes it compares only a plain `git commit`, `-a`, `-am` and `--amend`; other forms, after the commit. This runs the repository's clean filters. Pushes, submodule contents and files marked `assume-unchanged` are not compared.
- It does not see a command held in a variable or produced by `$(...)` and passed to another program: `g='git push'; ssh host "$g"`.
- It recognises git through a list of known shells and interpreters: a program outside the list that starts git passes. So do `make`, `e` in `sed`, a script saved in a file and tools such as `npm version`.
- It does not see MCP tools (the example settings ask for a server named `github`), aliases such as `gp`, gate files or the record rewritten from the shell, PowerShell, `gh`, or shell commands embedded in skills (the example settings turn those off).
- It checks git commands, not files: `rm -rf .git` passes, like `git restore .`. It does not follow a `cd` into another repository.
- Strict: `git reset`, `clone`, `pull` and heredoc commit messages are denied. `merge` and `pull --ff-only`/`--no-rebase` ask, NOT COMPARED. Tested on Linux only.

Built by GCG with Claude Code.
