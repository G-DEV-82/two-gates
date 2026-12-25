# Two Gates

[![test](https://github.com/G-DEV-82/two-gates/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/G-DEV-82/two-gates/actions/workflows/test.yml)

A diff is reviewed. Then Claude Code asks to commit. Is it still the same diff?

This Claude Code plugin answers before you say yes. It records the diff that goes to review under a six-character code, and compares a plain `git commit` with it.

```text
$ git commit -am 'Fix rounding'
ask:  Gate 2: SAME as diff b2b38f.
      2 files, recorded just now.
      Is b2b38f the diff that was
      reviewed?

# one file edited after the review,
# and a new one staged
$ git commit -am 'Fix rounding'
ask:  Gate 2: DIFFERENT from diff b2b38f.
      Recorded just now.
      Not as in it (1):
        src/cart.js
      Never in it (1):
        src/tax.js

$ git reset --hard HEAD~1
deny: Gate 2 (git-guard): `git reset` is
      not on the allowlist. [...]
```

Real answers of its hook, wrapped; `[...]` marks a cut. See it answer your own commands on the [live page](https://g-dev-82.github.io/two-gates/).

## Use

1. When the code is done, type `/two-gates:gate-diff /tmp/review.diff`. It writes the whole diff, with the code in its first line.
2. Have that file reviewed, by another chat or by `/two-gates:fresh-review <plan> /tmp/review.diff`. The verdict ends with the code.
3. Ask Claude to commit. Say yes if the prompt says SAME, with that code. In the Claude app on a phone, tap "Show details" on the request: the answer is there, not in view.

You can also just ask Claude, for example:

- "Prove that the test for the discount can fail." It breaks the code, expects red and restores it (`sabotage`).
- "Write the diff of this work to /tmp/review.diff." It writes and records the diff, with its code (`gate-diff`).
- "Compare /tmp/review.diff with the plan in PLAN.md, with fresh eyes." A subagent that has not seen the conversation does it (`fresh-review`).

## How I work

Claude Code writes the code. A second Claude, in a separate chat, checks each plan and each diff: it runs the tests and tries to break the result. I decide what to build, carry the prompts between the two, and give every yes.

- **Gate 1, the plan.** Claude measures and writes a plan; no code until I say yes. This is a convention. Plan mode, on in the example settings, supports it.
- **Gate 2, the diff.** The checking chat ends its verdict with the code of the diff that it tested. The commit prompt shows a code too. If the two match, and it says SAME, I say yes.

The code protects against mistakes, such as an edit after the review. It is computed from the paths, modes and contents of the files, not from the text of the diff file, and nothing checks that the two agree: it does not protect against a diff file altered on purpose.

## What is inside

- `premise-check` tells Claude to stop if the repository is not in the expected state.
- `sabotage` proves that a check can fail: it breaks a file, expects red, restores the file.
- `gate-diff` writes the complete diff with its code, and records it.
- `fresh-review` compares diff and plan, in a subagent that has not seen the conversation.
- `run-artifacts` closes a run with plan, report and diff, then stops.

The hooks run local Node scripts. They send nothing anywhere. Their record, and the copies that `sabotage` makes, stay in the `.git` folder. To compare, they copy the index and the changed files to the temporary folder, and delete them after.

- `git-guard`, before every Bash and Monitor call: asks on a plain `git commit`, `push`, `merge`, `pull --ff-only` or `pull --no-rebase`, and denies any other git command it recognises that is not on its list. Plain means alone in its call. From the Monitor tool it denies the plain forms too.
- `after-commit`, after every Bash call: if it was a `git commit`, checks that the real commit is the one approved or, if it was not compared before the yes, compares it with the recorded diff.
- `file-guard`, before every edit: denies changes to the files of the gate, to the git configuration, also yours, and to the files and folders in `.claude/protected-paths.txt`.

## Why not just permission rules, or auto mode?

[Auto mode](https://code.claude.com/docs/en/permission-modes) already stops much of what is dangerous: by its documentation it blocks a force push and `git reset --hard` by default. It also lets Claude push to most branches of the repository you work in without asking. It does not say whether a commit is the diff that was reviewed.

I tried the `ask` rules of [examples/settings.json](examples/settings.json) live, without the plugin. A plain `git push` asked in Manual, `auto` and `bypassPermissions` mode. In the last two, `git -C . push` and `bash -c 'git push'` ran without asking. So did `git reset --hard HEAD~1`, but my request named these commands, and in `auto` that can lift a block. A rule [matches the text of a command](https://code.claude.com/docs/en/permissions#bash-rule-limits), so each form needs its own. That is why the guard has a list of what is allowed: its first version, a list of what is forbidden, was bypassed nine times.

If you commit first and have that commit reviewed, its hash answers the same question, and you need no plugin. Two Gates is for those who review before the commit. To really block a push, use branch protection.

## Evidence

- **Tests**: 1730 for the guards and scripts, also in CI.
- **Evals**: six cases, three runs each (24 December 2026, `claude-sonnet-5-6`, Claude Code 2.1.358). The right skill fired 15 times out of 15, and none in the 3 control runs, after I rewrote one description that had fired once in 6. They measure only whether a skill fires, not the quality of the work. [Details](evals/RESULTS.md).
- **Use**: two private projects, an online shop before launch and a trading system, now paused.

## Install

```bash
claude plugin marketplace add G-DEV-82/two-gates
claude plugin install two-gates@two-gates --scope project
```

Needs Node 22 or later, git, and Claude Code 2.1.314 or later, where hooks also see the commands of Monitor. With git older than 2.41, a text marked `-diff` stays unreadable in the diff.

After the install, copy the `ask` rules from [examples/](examples): they work even with the plugin off.

## Limits

**It protects against carelessness, not against an adversary with a shell.** From the shell, Claude can rewrite the files of the gate and the record. In some setups, [another mod that you install](https://code.claude.com/docs/en/permissions#precedence-among-rules-hooks-and-mods) can approve what a hook has denied.

**What it does not compare**
- Before the yes it compares a plain `git commit`, `-a`, `-am` and `--amend`, with `-m`, `-F`, `--trailer`, `-s` or `-S`; other forms and options, only after the commit.
- A commit that closes a merge is never compared. Nor are pushes, the contents of submodules, and files marked `assume-unchanged` or `skip-worktree`.
- The comparison runs the clean filters of the repository.

**What it does not see**
- A command held in a variable or produced by `$(...)` and passed to another program: `g='git push'; ssh host "$g"`. Nor a text that the shell expands twice, as with `${x@P}`, `PS4` or arithmetic.
- Git started by `make`, `npm version` or a script saved in a file, or named inside a longer argument of a program that is not on its list, as in `prog --cmd='git push'`; or git copied under another name.
- Some other programs that run a text or another program: `irb`, `vim`, `awk -f -`, `e` in `sed`, `bun run`. And names or syntax composed or encoded on purpose: `$a$b push`, `g[i]t`, base64.
- MCP tools (the example settings ask for a server named `github`), aliases such as `gp`, `gh`, the PowerShell tool, and shell commands embedded in skills (the example settings turn those off).
- `/ship` and `/steward`: the commits and pushes that Claude Code makes itself [run no tool hooks](https://code.claude.com/docs/en/ship-command#permission-rules-and-hooks-that-apply-to-%2Fship-and-%2Fsteward).
- Files: `rm -rf .git`, `git restore .` and `git checkout -- .` pass. It does not notice that a `cd` has moved to another repository.

**What it gets in the way of**
- Claude can no longer write `git add -A && git commit -m x`: they are two calls. `git reset`, `rebase`, `cherry-pick`, `tag`, `mv`, `rm`, `clone`, `stash drop`, writing with `git config`, a plain `pull` and heredoc commit messages are denied: you run them in your own terminal. A merge or a pull asks, NOT COMPARED.
- Python or Node code written in the command is denied if it reads what git prints: `git log | python3 -c "..."`.
- `protected-paths.txt` takes files and folders, not patterns: a line such as `*.pem` stops every edit until you correct it. List there other files that run code at a commit, such as `.pre-commit-config.yaml`, `lefthook.yml` or your `core.hooksPath` folder.

Tested on Linux, in the terminal and from the Claude app on Android. Not tested on macOS, Windows or in VS Code.

Bugs and questions: [issues](https://github.com/G-DEV-82/two-gates/issues).

Built by GCG with Claude Code.
