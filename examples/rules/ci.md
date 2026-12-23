---
paths:
  - ".github/workflows/**"
---

# CI

- Actions are pinned to a full commit SHA, with the version in a comment.
- `permissions` is always written, and starts from `contents: read`.
- No secret is available to a job that runs code from a pull request.
- A new check is proved by making it fail once, on purpose, before it is trusted.
- Never turn a check off to make the build green. Fix the cause, or ask.
