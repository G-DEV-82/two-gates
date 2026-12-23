---
paths:
  - "src/api/**/*.ts"
---

# Input validation

- Every handler validates its input with a schema before any other line uses it.
- Unknown fields are rejected, not ignored.
- An error message says which field is wrong. It never repeats the value it received.
- Identifiers from the client are never trusted: check that the record belongs to the user who asks.
- Each new handler has at least one test with a valid input and one with an invalid input.
