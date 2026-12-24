# Example project

<!-- An example to copy and adapt. Keep yours short: it is loaded in every session.
     A rule that matters only for some files belongs in .claude/rules/ with `paths`. -->

A web shop API. TypeScript, PostgreSQL, tests with `node --test`.

## Commands

- `npm run typecheck`, `npm run lint`, `npm test`. All three must be green before gate 2.
- `npm run dev` starts the server on port 3000.

## How we work

- **Gate 1, the plan.** Before writing code, write the plan and wait for an explicit yes. The plan lists the files to touch, what must stay true, and the command that will prove each point.
- **Gate 2, the diff.** When the code is done: `/two-gates:gate-diff`, `/two-gates:fresh-review`, `/two-gates:run-artifacts`. Then stop. The review ends with the code of the diff, and the yes to the commit comes only if the prompt says SAME with that code. Commit and push only after an explicit yes, one call each.
- **Critical work runs in two parts.** Part A measures and plans, with no code. Part B writes the code. Critical means payments, authentication, personal data, database migrations, CI, or anything hard to undo. When in doubt, it is critical.
- **Start with the premises.** `/two-gates:premise-check <commit>`. If something differs, stop.
- **A new check is born red.** Prove it with `/two-gates:sabotage`. If it stays green, rewrite it.

## Always true

- Prices are integers, in cents. Never floating point.
- The server computes totals. A total sent by the client is ignored.
- Never print or log the content of `.env` files.

## When something is unclear

Say what you measured, say what you do not know, and ask. Do not fill a gap with a guess.
