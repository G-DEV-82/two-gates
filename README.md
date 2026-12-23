# Two Gates

[![test](https://github.com/G-DEV-82/two-gates/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/G-DEV-82/two-gates/actions/workflows/test.yml)

A Claude Code plugin with the method I use to build software with AI, in two gates: the plan, which is a convention, and the diff, where a hook asks for my yes on a plain `git commit` or `git push` and denies the other forms it recognises. See the [Limits](#limits).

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

These are the answers of its hook, which reads each command before it runs (lines wrapped, `[...]` marks a cut).

## How I work

Claude Code writes the code. I decide the architecture, approve the plan and check every diff.

- **Gate 1, the plan.** Claude measures and writes a plan; no code until I say yes. Plan mode, on in the example settings, supports it.
- **Gate 2, the diff.** I get the complete diff, a report, and a review by a subagent that has not seen the conversation.

## Why not just permission rules?

Start with them. I tried the commit and push rules of [examples/settings.json](examples/settings.json) live, without the plugin (same date and version as the evals below, one session per mode):

- In Manual, `auto` and `bypassPermissions` mode, `git push` asked, also after `cd app &&`, in a `for` loop and in `$(...)`.
- In `auto` and `bypassPermissions`, `git -C . push`, `bash -c 'git push'` and `git reset --hard HEAD~1` **ran without asking**; in Manual they asked. My request listed these commands, which the `auto` classifier can take into account.

With the plugin, in `auto` and `bypassPermissions`, the plain push asked and all the others were denied. A rule [matches the text of a command](https://code.claude.com/docs/en/permissions#bash-rule-limits), so each form needs its rule. The guard denies any git command it recognises that is not on its list. Its first version was a list of dangerous commands, and an adversarial review got past it nine times, for example with `echo "git commit" | bash`.

The [sandbox](https://code.claude.com/docs/en/sandboxing) limits files and network without reading the command, so it also covers scripts and `make`, which the guard cannot see. But its documentation says that it "isn't a security boundary", and that in `auto` Claude can rerun a blocked command outside it without asking. Not tested here. To really block a push, use branch protection on the remote.

## What is inside

- `premise-check` stops the run if the repository is not in the expected state.
- `sabotage` proves that a check can fail: it breaks a file, expects red, restores the file byte for byte.
- `gate-diff` writes the complete diff and checks that no file is missing.
- `fresh-review` compares diff and plan, in the subagent `fresh-reviewer`.
- `run-artifacts` closes a run with plan, report and diff, then stops.
- Two hooks: `git-guard` is Gate 2, `file-guard` stops edits to the files of the gate or in `.claude/protected-paths.txt`.

## Evidence

- **Tests**: 610 for the guards and scripts, with `node --test`, also in CI.
- **Evals**: six cases, three runs each (23 December 2026, `claude-sonnet-5-6`, Claude Code 2.1.357). The right skill fired 15 times out of 15, and none fired in the 3 control runs. Before that, `fresh-review` had fired once in 6, and I rewrote its description. They measure only whether the right skill fires, not the quality of the work. [Details](plugins/two-gates/evals/RESULTS.md).
- **Use**: two private projects, an online shop before launch and a trading system, now paused.

## Install

```bash
claude plugin marketplace add G-DEV-82/two-gates
claude plugin install two-gates@two-gates --scope project
```

Needs `node`, `git` and Claude Code 2.1.295 or later, where a failing hook can block the command. Then copy the `ask` rules from [examples/](examples): they work even with the plugin off.

## Limits

- The guard protects against carelessness, not against an adversary with a shell. No gate helps if you say yes without reading. Nothing compares the commit with the diff you read.
- It does not see a command held in a variable or produced by `$(...)` and passed to another program: `g='git push'; ssh host "$g"`.
- It recognises git through a list of known shells and interpreters: a program outside the list that starts git passes. So do `make`, the `e` command of `sed`, a script saved in a file and other tools (`npm version`).
- It does not see MCP tools (the example settings ask for a server named `github`), aliases such as `gp`, gate files rewritten from the shell, PowerShell, `gh`, or shell commands embedded in skills (the example settings turn those off).
- It checks git commands, not files: `rm -rf .git` passes, like `git restore .`. It does not follow a `cd` into another repository.
- It is strict: `git merge`, `pull`, `reset`, `clone` and commit messages in a heredoc are denied. Tested on Linux only.

Built by GCG with Claude Code.
