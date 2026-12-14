---
id: T-001
title: Add a todo and see it listed
type: feature
parent:
state: in_progress
priority: 1
size: S
milestone: v0.1
areas: [src/todos.js, test/todos.test.js]
decisions: []
waiting_on: []
after: []
needs:
attempts: 0
acceptance_tests: [test/todos.test.js]
acceptance_commit:
feature_context:
approvals: [ready 2026-12-01]
updated: 2026-12-02
---
## Why
Without adding and listing, there is no app: every other story builds on it.

## Acceptance criteria
- [x] AC-1: a todo added with a title is listed with that title, not done
- [ ] AC-2: a todo with an empty or blank title is refused, and nothing is added

## Out of scope
Persistence; editing a title.
