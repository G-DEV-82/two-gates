# Eval results

Last round: 24 December 2026, Claude Code 2.1.358, model `claude-sonnet-5-6`, three runs per case, no baseline arm:

```bash
claude plugin eval . --trust-plugin --ablation none --no-publish --runs 3 --model claude-sonnet-5-6
```

They measure only whether the right skill fires from its description. They do not measure the quality of the work.

| Case | First round, 23 December | Last round, 24 December |
| :- | :- | :- |
| `premise-check-fires` | 3 of 3 | 3 of 3 |
| `sabotage-fires` | 3 of 3 | 3 of 3 |
| `gate-diff-fires` | 3 of 3 | 3 of 3 |
| `fresh-review-fires` | **1 of 3** | 3 of 3 |
| `run-artifacts-fires` | 3 of 3 | 3 of 3 |
| `no-skill-fires` (no skill must fire) | 3 of 3 | 3 of 3 |

## What went wrong in the first round

I ran `fresh-review-fires` again with nothing changed, to read the transcripts: 0 of 3. In all three, Claude started the agent `fresh-reviewer` directly and skipped the skill, which holds the full instructions. So before the correction the skill had fired once in 6.

I corrected the description of the skill once. The case did not change. After that: 3 of 3 on that case, then 3 of 3 on every case, on 23 December with Claude Code 2.1.357. Later I changed the description of the agent, to say that it is told not to change files but is not blocked from it, and ran the case again: 3 of 3.

Then I changed the description of `gate-diff`, which now records the diff and no longer empties the staging area. I ran only its case again: 3 of 3.

That description changed once more on 24 December, with the texts of three skills. The last round, above, is a full one on that version.

## What these numbers do not show

- The correction was measured on the same case that had failed, not on a new one.
- There is one negative case only.
- Each run starts in an empty folder, without Bash. The files named in the prompts do not exist, so no skill did its work to the end.
- One model, three runs: a small sample.
