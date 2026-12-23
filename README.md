# Two Gates

[![test](https://github.com/G-DEV-82/two-gates/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/G-DEV-82/two-gates/actions/workflows/test.yml)

A Claude Code plugin with the method I use to build software with AI: critical work is not built before I approve the plan, and every commit and push by Claude Code asks for my yes. It contains five skills, a review subagent and two hooks.

## The problem

AI-written code is only as safe as the method around it. Someone still has to decide what gets built, see every change and ask for proof.

## How I work

Claude Code writes the code. I decide the architecture, approve the plan, check every diff and verify that it works. A separate chat plans and verifies; the Claude Code session executes.

- **Gate 1, the plan.** Claude measures and writes a plan; no code until I say yes. The plugin does not enforce this convention. Plan mode is its native support, and [examples/settings.json](examples/settings.json) turns it on.
- **Gate 2, the diff.** I get the complete diff, a report, and a review by a subagent that has not seen the conversation. A hook asks me before every commit and push.
- **Critical work runs in two parts**: A measures and plans, B writes the code. Other work has one gate, at the commit.
- **Premises first**: if the repository is not in the expected state, the run stops. **Three files at the end**: plan, report, diff.
- **A new check is born red**, and is proved by breaking what it protects. If it stays green, it is rewritten.

## Why the guard denies by default

The first version, in a private project, blocked only the dangerous commands. An adversarial review got past it nine times, for example with `echo "git commit" | bash`. Now an allowlist passes, a plain `git commit` or `git push` asks, and any other git command is denied.

Observed on Claude Code 2.1.357, one short session each in `default`, `acceptEdits` and `bypassPermissions`: a plain `git commit` opened the prompt; `cd . && git push`, `git -C . push`, a push in a `for` loop and one from Monitor were denied.

## What is inside

| Part | What it does |
| :- | :- |
| Skill `premise-check` | Stops the run if the repository is not in the expected state |
| Skill `sabotage` | Breaks a file, expects the check to fail, restores the file byte for byte |
| Skill `gate-diff` | Writes the complete diff and checks that no file is missing |
| Skill `fresh-review` | Compares diff and plan, in the subagent `fresh-reviewer` |
| Skill `run-artifacts` | Closes a run with plan, report and diff, then stops |
| Hooks `git-guard`, `file-guard` | Gate 2, and no edits to the files of the gate or in `.claude/protected-paths.txt` |
| Two evals | One skill must fire, none must fire. Not run yet |

[examples/](examples) has a `CLAUDE.md`, three rules and settings to copy, because a plugin does not load them. They were written from scratch for this repository and are not the ones from my projects.

## Where I use it

In two private projects: an online shop before launch and a trading system, now paused. My usual stack is Next.js, TypeScript, Vercel and Supabase. The shop has five agents, four of them with AI models. The product texts, articles, images and price changes they prepare go online only after human approval, with two exceptions: a switch, off by default, that lets articles approve themselves under fixed rules, and translations, checked by a second model.

I work from anywhere: Claude Code runs in persistent tmux sessions on a remote Linux server, and I follow it from a laptop or phone over SSH (Termius). The gates make this possible, because the run stops and waits.

## Results

In the shop, a private repository, `CLAUDE.md` went from 712 to 214 lines and from 61.6k to about 14k tokens, by moving details to path-scoped rules and other files. Here, 521 tests cover the guards and scripts: `node --test`.

## Install

Requires Claude Code 2.1.295 or later (the first where a failing hook can block the command), `node` and `git`.

```bash
claude plugin marketplace add G-DEV-82/two-gates
claude plugin install two-gates@two-gates --scope project
```

Then copy the `ask` rules from [examples/settings.json](examples/settings.json): a second protection, even with the plugin off.

## Limits

- The guard protects against carelessness, not against an adversary with a shell. No gate helps if you say yes without reading.
- It does not see git run by the `e` command of `sed`, by `make` or by a script saved in a file.
- It does not see a command held in a variable or produced by `$(...)` and passed to another program: `g='git push'; ssh host "$g"`.
- It does not see commits made by other tools (`npm version`), aliases such as `gp`, gate files rewritten from the shell, PowerShell, `gh`, or shell commands embedded in skills (the example settings turn those off).
- It guards history, not uncommitted work: `git restore .` passes. It does not follow a `cd` into another repository.
- It is strict: `git merge`, `pull`, `reset`, `clone` and commit messages in a heredoc are denied. Tested on Linux only.

Built by GCG with Claude Code.
