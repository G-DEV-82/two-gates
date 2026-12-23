---
paths:
  - "migrations/**"
  - "src/db/schema/**"
---

# Database migrations

- A migration that has been applied is never edited. Write a new one.
- Add first, remove later: new column, then code that uses it, then removal of the old column in a separate release.
- Every migration states in a comment how to undo it, or that it cannot be undone.
- Test it on a copy with realistic data and write down how long it took.
- Changes here are critical work: Part A first, with the plan, and no code.
