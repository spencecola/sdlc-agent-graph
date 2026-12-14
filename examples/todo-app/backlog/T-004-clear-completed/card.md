---
id: T-004
title: Clear completed todos
type: feature
parent:
state: demo
priority: 4
size: S
milestone: v0.1
areas: [src/todos.js]
decisions: []
waiting_on: []
after: []
needs: accept
attempts: 1
acceptance_tests: [test/todos.test.js]
acceptance_commit:
feature_context:
approvals: [ready 2026-11-20]
updated: 2026-11-26
---
## Why
Done todos pile up and bury the open ones.

## Acceptance criteria
- [x] AC-1: clearing removes every done todo and keeps every open one
- [x] AC-2: clearing an empty list is a no-op, not an error
