---
id: T-003
title: Due dates
type: feature
parent:
state: refinement
priority: 3
size: M
milestone: v0.2
areas: [src/todos.js]
decisions: []
waiting_on: []
after: []
needs:
attempts: 0
acceptance_tests: []
acceptance_commit:
feature_context:
approvals: []
updated: 2026-12-02
---
## Why
Some todos matter only before a date.

## Acceptance criteria
- [ ] AC-1: a todo can be added with a due date, and the list shows it
- [ ] AC-2: a due date that is not a real date is refused
- [ ] AC-3: the list puts overdue todos first

## Notes
Time zones: the date is the user's local calendar date, not an instant.
