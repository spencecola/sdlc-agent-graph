# sdlc-agent-graph

A build loop for AI coding agents, where **the process is code and the agents fill the nodes**.

Backlog cards are markdown files. They move through a fixed graph:

```
Refinement ─▶ Backlog ─▶ Ready ─▶ In progress ─▶ Review ─▶ Testing ─▶ Demo ─▶ Accepted ─▶ Done
 refiner      planner    HUMAN    tester writes   reviewers  tester     demo    HUMAN      HUMAN
 writes,      plans      approves acceptance      in         verifies   agent   accepts    merges;
 planner                 the plan tests, then     parallel,  against    shows             context
 challenges                       implementer     findings   the        the               written
                                  builds          verified   criteria   evidence
     ▲                               ▲               │           │
     └── planner sends back          └── send back ──┴───────────┘   (bounded; then it waits for the human)
```

and the `sdlc` CLI **refuses** any move that is not an edge, made by the wrong role, or missing
that role's handoff. The human's gates (Ready, Accepted, Done, and unsticking a story) run only from
an interactive terminal or from a board served on localhost, where dragging a card is the gate
(or, only if you turn it on, from a transition in Jira: [`docs/jira.md`](docs/jira.md)).

Because enforcement lives in the CLI and not in the agent's instructions, any agent that can run
shell commands works. An agent that decides review isn't needed this time gets
`review → testing belongs to reviewer, not implementer`, not a skipped review.

## Why a graph

Agents are good inside a step and unreliable at deciding which step comes next. An orchestrating
agent can talk itself out of testing, approve its own work, or keep "fixing" a fix forever. So:

- **Routing is plain code.** `sdlc next` decides: write context for what was accepted, finish the
  story in flight, else start the top Ready story, then refine up to two cards.
- **No agent passes its own work.** The refiner's card is challenged by the planner; the plan is
  approved by the human; the implementer is checked by deterministic gates, then by reviewers whose
  every finding is checked by a verifier that tries to refute it, then by the tester, then the human.
- **Every step leaves a handoff** (`handoffs/NN-<role>.md`) with the same sections, and a move must
  cite the latest one, from the right role, with the right verdict.
- **A human can sit between agent steps.** `humanGates` holds the reviewer's Review → Testing and
  the tester's Testing → Demo for a person to pass or send back, so someone sees each review before
  another round starts ([`docs/loop.md`](docs/loop.md) §5).
- **Loops are bounded.** Two send-backs and the story waits for the human. Three challenges and the
  card waits for the human. A fix that patches the same mechanism a third time is a `blocked`
  handoff, not a fourth patch.

[`docs/loop.md`](docs/loop.md) has every rule and the failure that made it a rule.

## Quick start (Claude Code)

Requirements: Node 20.11+, git, and the [Claude Code](https://docs.claude.com/en/docs/claude-code)
CLI (`claude`) for the default runner.

```sh
npm install --save-dev sdlc-agent-graph     # or clone this repo and `npm link`
```

1. Add `sdlc.config.json` at your project root (every key is optional; see below), and ignore the
   loop's generated files:

   ```gitignore
   .sdlc/
   backlog/board.html
   backlog/**/.gates.json
   ```

2. Write a card: `backlog/F-001-short-slug/card.md`

   ```markdown
   ---
   id: F-001
   title: Users can reset their password
   type: feature
   state: refinement
   priority: 1
   size: M
   areas: [src/auth]
   ---
   ## Why
   Support gets ten reset requests a week.

   ## Acceptance criteria
   - [ ] AC-1: a reset link is emailed to a registered address
   - [ ] AC-2: an unregistered address gets the same response and no email
   ```

3. Create the loop's worktree once, from the commit it starts on: `npx sdlc init-loop --base main --install`.
   The loop works only there, on its own branch (`sdlc/loop`), and never pushes, merges or deploys.

4. Run the loop once and watch it: `npx sdlc run`. Each step is a `claude -p` session with the
   role's agent definition from [`agents/`](agents/). Or schedule
   [`scripts/sdlc-loop.sh`](scripts/sdlc-loop.sh) (`SDLC_ROOT=/path/to/project`) with cron or
   launchd: it takes a lock, merges your main branch into the loop branch, runs, and runs again if
   you gave it more work meanwhile.

5. Open the board: `npx sdlc serve`.

Try it on the example: `cd examples/todo-app && node ../../bin/sdlc.mjs list`, then `… board`.

## The board

`sdlc board` writes a read-only `backlog/board.html`. `sdlc serve` serves it on 127.0.0.1 with a
token printed in your terminal; there, dragging a card to another lane is your gate (approve a plan,
accept a demo, mark done, send back with a reason), and a stuck card offers *another round*,
*re-plan* or *park*, and a blocked one in In progress also *send to the tester*. A card waiting at a human gate on an agent step shows the gate's label;
opened, it shows the agent's handoff and the commits or evidence to read, with *Approve* and *Send
back*. While a run is going, the board shows each agent's latest action on its card.
Your moves that give the loop work (a plan approved, a story sent back, a story done) start a run in
the background.

The server answers only its own address and page, needs the token, and refuses a drop from a stale
board (the card moved since). `serve`, `approve` and `unstick` refuse without an interactive
terminal, so no agent can open your gates.

## The human's gates

| Command | What |
|---|---|
| `sdlc approve <id>` | Backlog → Ready (the plan), Demo → Accepted, Accepted → Done |
| `sdlc approve <id> --reject "<why>"` | Send back: guidance in Refinement, a plan back to the planner, Ready → Backlog, In progress → Ready ("not yet"), Demo → In progress |
| `sdlc unstick <id> retry\|replan\|park\|tester --reason "<guidance>"` | A story sent back too often, or blocked on a decision; `tester` (a blocked story in In progress) has the tester settle the acceptance test in question |

With `humanGates` on, `approve <id>` also passes a card waiting at a human gate on an agent step
(Review → Testing, Testing → Demo), and `--reject "<why>"` sends it back to In progress, counting
toward the send-back limit.

## Configuration

`sdlc.config.json` at the project root, merged over the defaults in
[`src/config.mjs`](src/config.mjs):

```json
{
  "human": { "role": "owner", "name": "the owner" },
  "cli": "npx sdlc",
  "idPrefix": "F",
  "contextDir": "features",
  "maxSendBacks": 2,
  "loop": { "branch": "sdlc/loop", "worktree": ".sdlc/worktrees/loop", "mainBranch": "main",
            "install": "npm ci", "prepare": ["docker compose -f docker/compose.loop.yml up -d --wait"],
            "env": { "DATABASE_URL": "postgres://app:app@localhost:55433/app" } },
  "gates": { "commands": ["npm run typecheck", "npm test"] },
  "reviewers": [
    { "agent": "code-reviewer" },
    { "agent": "security-lens", "paths": ["^src/auth/"] }
  ],
  "ownFiles": { "context-writer": ["features"], "reviewer": ["review-findings.jsonl"], "refiner": ["QUESTIONS.md"] },
  "humanGates": {
    "review>testing": { "label": "Human code review", "holdsSlot": true },
    "testing>demo":   { "label": "Human testing",     "holdsSlot": true }
  },
  "runner": { "name": "claude", "permissionMode": "auto" },
  "jira": { "enabled": true, "site": "https://your-site.atlassian.net", "project": "APP" }
}
```

`sdlc config [<key>]` prints the resolved value.

`loop.env` is the environment the loop runs in: the prepare commands, the gates and every agent
step get it over the shell's own, so the loop's tests use the loop's stack, never yours
([`docs/loop.md`](docs/loop.md) §7). It cannot carry the Jira credentials.

`humanGates` is off by default (`{}`). Each key is an agent's edge to hold for a person: only
`review>testing` and `testing>demo`, and anything else fails at load. `holdsSlot` (default `true`)
says whether a card waiting there holds the one build slot; `jiraStatus` gives it a Jira status of
its own. The example project turns both on.

## Jira Cloud

`sdlc jira sync` mirrors the backlog to a Jira Cloud project and back: a work item created in Jira
becomes a card in Refinement, a card made in the repo becomes an Epic or a Story, each state shows
as a status and an `sdlc:<state>` label, handoffs become comments, and a story that waits on you is
flagged. Jira owns the summary, priority and the description while a card is in Refinement; the
repo owns the state, the criteria after Refinement, and the handoffs. A person moving a work item
in Jira asks the graph, which refuses as it does anywhere else and puts the item back. Gates from
Jira are off unless `jira.allowGates` is on, which makes a Jira transition count as your approval.
`sdlc jira check` validates the setup first. Polling only (`sdlc jira watch`, or a pass around each
loop run); Jira Cloud only. See [`docs/jira.md`](docs/jira.md).

## Adding a reviewer lens

A lens is an agent definition that reviews a story's diff for one class of failure your project
cares about. Copy [`agents/examples/security-lens.md`](agents/examples/security-lens.md) into
`.sdlc/agents/<name>.md`, write your project's invariants into it, and list it in `reviewers` with
the path patterns (regular expressions over a card's `areas`) that should call it. It must report
`{ findings: [{ severity, file, line, title, failing_input, rule }] }` and never edit. Every finding
it reports goes to a verifier that tries to refute it before the review lead sees it.

You can override any shipped agent the same way: `.sdlc/agents/implementer.md` wins over the
package's.

## Adding a runner

A runner turns `runStep({ role, task, cwd, schema })` into an agent session and returns the parsed
answer. See [`src/runners/README.md`](src/runners/README.md); the Claude Code runner is about 150
lines.

## Commands

```
sdlc list | show <id> [--json] | validate | next | config [<key>] | loop-env
sdlc handoff <id> --from <role> [--verdict forward|send_back|blocked] [--disputes tests]
sdlc move <id> <state> --by <role> --handoff <file>
sdlc start <id> | request <id> approve-plan|accept --by <role> --handoff <file>
sdlc gates <id> | commit <id> --by <role> --message <msg>
sdlc approve <id> [--reject <why>] | unstick <id> retry|replan|park|tester --reason <words>
sdlc serve [--port <n>] | board [--out <file>]
sdlc init-loop --base <ref> [--install] | run [--today YYYY-MM-DD] [--dir <worktree>]
sdlc jira check | sync | watch [--interval <seconds>]
```

## Roadmap

- ~~**Jira sync**~~: done for Jira Cloud ([`docs/jira.md`](docs/jira.md)). Next: webhooks instead
  of polling, and other trackers (GitHub Issues, Linear) behind the same mapping.
- **A GitHub Copilot CLI runner**, and others, behind the same runner interface.
- Per-step cost and time in the run report and on the board.

## License

MIT. See [LICENSE](LICENSE).
