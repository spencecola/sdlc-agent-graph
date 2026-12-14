---
id: T-002
title: Mark a todo done
type: feature
parent:
state: backlog
priority: 2
size: S
milestone: v0.1
areas: [src/todos.js]
decisions: []
waiting_on: []
after: [T-001]
needs: approve-plan
attempts: 0
acceptance_tests: []
acceptance_commit:
feature_context:
approvals: []
updated: 2026-12-02
---
## Why
A list you cannot tick off is a list you stop using.

## Acceptance criteria
- [ ] AC-1: marking a todo done shows it as done in the list
- [ ] AC-2: marking an id that does not exist is refused and changes nothing
