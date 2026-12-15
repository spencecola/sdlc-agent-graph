# The build loop

A backlog of cards in `backlog/`, moved through nine states by agents that check each other. The
human owns the gates. Everything else is agents, and no agent passes its own work.

| | |
|---|---|
| **The graph** | [`src/core.mjs`](../src/core.mjs), behind the [`sdlc`](../bin/sdlc.mjs) CLI |
| **One run** | [`src/run.mjs`](../src/run.mjs), steps through a [runner](../src/runners/README.md) |
| **The stances** | [`agents/`](../agents/) |
| **The scheduled entry** | [`scripts/sdlc-loop.sh`](../scripts/sdlc-loop.sh) |
| **The Jira Cloud sync** | [`src/jira/`](../src/jira/), [`jira.md`](jira.md) |

---

## 1. The graph is code; the agents fill the nodes

```
Refinement ─▶ Backlog ─▶ Ready ─▶ In progress ─▶ Review ─▶ Testing ─▶ Demo ─▶ Accepted ─▶ Done
 refiner      planner    HUMAN    tester writes   reviewers  tester     demo    HUMAN      HUMAN
 writes,      plans,     approves acceptance      in         verifies   agent   accepts    merges and
 planner      human      the plan tests, then     parallel,  against    builds             deploys;
 challenges   ranks               implementer     findings   the        the                context
                                  builds          verified   criteria   evidence           written
     ▲                               ▲               │           │
     └── planner sends back          └── send back ──┴───────────┘   (2 send-backs, then it waits for the human)
```

`sdlc move` is the only way a card changes state. It refuses:

- a move that is not an edge above;
- a move by the wrong role (`--by`), or without the latest handoff from that role carrying the
  verdict the edge needs (`forward`, or `send_back` for a send-back) and a summary;
- a third send-back: the card is flagged `needs: <human role>` instead, and holds the build slot
  until the human unsticks it (`sdlc unstick <id> retry|replan|park|tester --reason "<guidance>"`, or the
  card's buttons on the served board). *Retry* is another round in In progress with the count at
  zero, once per approved plan; *replan* returns it to Backlog for the planner, whose new plan the
  human approves again; *park* returns it to Backlog waiting on plan approval, so the next Ready
  story builds meanwhile. Re-planned and parked stories leave their earlier code on the loop
  branch, and the next plan says what to keep. A story whose implementer, reviewer or tester handed
  back `blocked` waits on the human the same way, with the same ways out: run again, that agent
  would block again. A blocked story in In progress with acceptance tests has a fourth: *send to
  the tester* (below);
- a fourth round of refinement: after three challenges the planner sent back, the card waits for
  the human's guidance (`sdlc approve <id> --reject "<guidance>"` in Refinement), which restarts
  the count;
- the human's gates (Ready, Accepted, Done) unless run from an interactive terminal through
  `approve`, or dropped on the board that `serve` runs from one. `serve` refuses without a terminal
  too; the page it opens carries a token that only that terminal printed, and the server answers
  only its own address and page. A gate commits the card's folder alone, never code an agent has in
  progress in the worktree;
- In progress → Review until `sdlc gates` has passed on the commit being moved (a commit since
  that touches only the backlog, such as the handoff, does not count as a change);
- a commit by any role but the implementer or tester that takes code: the others commit their card
  and their own files only (`ownFiles` in the config);
- starting a story whose `after: [...]` names a story the human has not accepted yet: it is
  planned, but the next Ready story builds instead. One started too early holds the slot until the
  human sends it back to Ready ("Not yet" on the board, or `approve <id> --reject "<why>"`);
- a demo asking for acceptance with no screenshot (`.png`/`.jpg` in the card's `demo/`); the board
  shows the first one on the card;
- Done without a validated feature context file;
- an agent's move on a card that waits at a human gate on an agent step (§5), and the reviewer's
  or tester's forward move itself where the project gates it: that move is recorded and held for
  the human instead;
- a gate given anywhere but `approve` or the served board, unless the config opens the one other
  door: `jira.allowGates`, where a person's transition in Jira asks the same gate through the same
  checks ([`jira.md`](jira.md)). An agent's move made in Jira is refused and put back.

**An acceptance test the implementer disputes goes to the tester.** The implementer may not edit
the acceptance tests (the gates check them against `acceptance_commit`), so a wrong test used to be
a dead end. Now the implementer hands back
`sdlc handoff <id> --from implementer --verdict blocked --disputes tests`, naming the file and line,
the output, why the test is wrong (against the criterion, a decision or the code) and the change it
proposes. Only an implementer's blocked handoff may dispute; any other `--disputes` is refused. Such
a card does not wait on the human: the next step is the tester's (Job 3), who either fixes that
assertion to test what the criterion means, re-records `acceptance_commit` and hands forward
(`Settled the disputed test: fixed.`), or changes nothing and sends back with the reason
(`Settled the disputed test: it stands.`). The card stays in In progress and the implementer runs
again. The first dispute per approved plan goes to the tester on its own; a second dispute after
the tester has settled one on the same plan waits on the human. The human can also send any blocked
story in In progress with acceptance tests to the tester (`sdlc unstick <id> tester --reason "..."`,
or *Send to the tester* on the board): the card stays in In progress, its send-back count is kept,
and it does not use the plan's one extra round. `show --json` and the board data say
`tester_settles: true` while the tester's step is next.

**An orchestrator agent is deliberately not in charge of routing.** An agent that routes can decide
review isn't needed this time. Routing is `sdlc next`, which is plain code: finish what is in
flight, then start the highest-priority Ready story, then refine. The model's judgement is used
inside each node, where it is needed.

## 2. Who checks whom

| State | Does the work | Checked by | Rule that makes it a check |
|---|---|---|---|
| Refinement | `refiner` | `planner` | The planner can send a card back; the refiner cannot move it out |
| Backlog | `planner` (the plan) | **the human** | Ready is human-only |
| In progress | `tester` first, then `implementer` | gates (code) | The implementer may not edit the acceptance tests; `gates` proves it |
| Review | `code-reviewer` and the project's lenses, chosen by the paths the story touches | a refuting verifier per finding, which also sorts it: **story** (breaks an acceptance criterion or the plan), **gap** (real, never promised), **pre_existing** | Only a high or medium *story* finding sends back; a gap or pre-existing finding becomes a follow-up story in Refinement. When most findings are in the last round's fixes, the review lead hands the story to the human instead. Reviewers describe the failure, never the fix |
| Testing | `tester` | — | Verifies each acceptance criterion against evidence, not the implementer's summary |
| Demo | `demo` | **the human** | Accepted is human-only |
| Accepted | `context-writer` | a checker step + `validate` | Done needs a context file whose every cited path exists |

**Deterministic checks are never an agent:** the configured gate commands, `sdlc validate`, and the
untouched-acceptance-tests check all run inside `sdlc gates`.

## 3. Cards and handoffs

```
backlog/F-014-account-time-zone/
  card.md                         state, priority, acceptance criteria, decisions, what it waits on
  handoffs/01-refiner.md          one per step, numbered, never edited after the step
  handoffs/02-planner.md
  demo.md                         the evidence the human accepts from
  demo/01-after.png               the screenshot the board shows
```

Card front matter is one `key: value` per line, lists as `[a, b]`: `id, title, type
(feature|story), parent, state, priority, size (S|M|L), milestone, areas, decisions, waiting_on,
after, needs, attempts, acceptance_tests, acceptance_commit, feature_context, approvals`. The body
has `## Why` and `## Acceptance criteria` with `- [ ] AC-n: …` lines.

Every handoff has the same sections, so the next agent reads data, not a story:

```markdown
---
from: implementer
verdict: forward        # forward | send_back | blocked
at: 2026-11-18
---
## Summary            what this step did, in two or three lines
## Acceptance criteria  each AC-n: met / not met / not touched, with the evidence
## Evidence           commands run and their results; files changed
## For the next step  what to look at first, what is risky, what is unproven
```

**Features and stories.** A feature is split into stories by the refiner, each one run's worth: a
vertical slice with its own acceptance criteria. A feature with stories shows on the board in the
column of its least advanced story. A small feature can be its own story.

## 4. One run

`sdlc run` (what the loop script calls) does, in order:

1. **Dispatch:** `sdlc next` names the work.
2. **Context**, if a story was accepted: write its feature context, check it with a separate step
   that defaults to failing it, fix what that finds.
3. **Build**, if a story is in flight or Ready: take it as far as it goes in this run (In progress
   → Review → Testing → Demo), with send-backs bounded; a disputed acceptance test is settled by
   the tester before the implementer runs again. It stops when the story waits on the human,
   when a step is `blocked`, or when a step did not move the card.
4. **Refine:** up to two refinement steps on other cards (refine, challenge, or plan).
5. **Board:** regenerate `backlog/board.html`.

The orchestrator reads card state from the graph module directly, never through an agent's output,
and treats an answer it cannot parse as a step that did not finish. (An earlier version asked an
agent to run the CLI and relay its JSON; a reply cut off mid-JSON crashed the whole run.)

**One story is built at a time,** in In progress, Review or Testing. A story in Demo or Accepted
waits on the human, not on the loop, so the next Ready story starts. Everything runs in the loop
worktree on the loop branch, so the branch carries every story built and not yet merged, each on
top of the last. A later story may build on an earlier one the human has not accepted; if they
send the earlier one back, its fix lands on top of both. Review still sees every story before the
human does.

## 5. Human gates on agent steps

A project can put the human between two agent steps: after the review lead forwards a story to
Testing, or after the tester forwards it to Demo.

```json
"humanGates": {
  "review>testing": { "label": "Human code review", "holdsSlot": true },
  "testing>demo":   { "label": "Human testing",     "holdsSlot": true }
}
```

**Why.** The review rounds are where a story can run away. Each send-back is another implementer
round, and each round's fixes are reviewed again; a human who sees every review before the next
round starts can stop a story that is going in circles at round two. Without it, one story went
eleven rounds before anyone looked. Gating Testing → Demo is the same for verification: the human
reads the tester's evidence before the demo is built from it.

**How it works.** When the agent that owns a gated edge makes that move, `sdlc move` records its
handoff as usual, leaves the card where it is, and sets `needs: human:<from>><to>` (for example
`human:review>testing`). The move succeeds and says the card waits for the gate's label, so the
agent's step is done and the orchestrator stops on the card with *waits for Human code review*;
it does not run the agent again. Then the human, through the same doors as every other gate:

- **passes it**: `sdlc approve <id>`, the card's *Approve* on the served board, or a drag to the
  held move's lane. The card makes the held move (to Testing or Demo) with the human's handoff,
  `needs` is cleared, and a run starts;
- **sends it back**: `sdlc approve <id> --reject "<why>"`, *Send back* on the board, or a drag to
  In progress. A reason is required. The card goes to In progress with the human's `send_back`
  handoff, and it counts toward `maxSendBacks` exactly as the agent's send-back would: at the limit,
  the card stays where it is and is flagged for the human to unstick (retry, re-plan or park).

Only an agent's forward move out of a state that agent can also send back from can be gated, so the
human's send-back follows the agent's own: in this graph, `review>testing` and `testing>demo`. Any
other key fails when the config loads, and so does an unknown setting. Send-backs are never gated.
No agent can pass the gate: `approve` and `serve` need an interactive terminal, and every agent move
on a waiting card is refused.

On the served board the card carries a chip with the gate's label, and is in *Only what needs me*.
Opened, it shows the agent's latest handoff, and what to read: for code review, the story's commits
since the one that moved it to In progress (and this round's, after a send-back); for testing, the
tester's evidence.

**`holdsSlot`** (default `true`): a card waiting at the gate holds the one build slot, like a story
sent back too often, so no new story starts while it waits. With `false` it waits like a story in
Demo, and the next Ready story builds meanwhile. Holding is slower, but a send-back's fixes then land
directly on that story's own code. Not holding keeps the loop busy, but the next story is built on
top of code the human has not passed; a send-back's fix then lands on the loop branch after another
story's commits, and the two are mixed in the history the human reviews and merges.

## 6. Feature context, written on acceptance

When a story is accepted, `context-writer` writes or extends `features/<feature id>-<slug>.md`, and
the index `features/README.md` maps paths and topics to those files. Point your agent instructions
file (CLAUDE.md, AGENTS.md) there, so any agent reads it before working in a path a feature covers.
A context file says what was built and how it fits together, cites code and tests, and links the
project's docs rather than restating them. `validate` checks every cited path exists.

## 7. Running it

```sh
npx sdlc list                           # the board, in the terminal
npx sdlc approve F-014                  # a human gate: Ready, Accepted, Done, or --reject "why"
npx sdlc serve                          # the board, live: drag a card to approve or send it back
npx sdlc unstick F-014 replan --reason "why"   # a story that waits on you: retry, replan, park or tester
                                        # (a card you send to In progress or Ready starts a run)
npx sdlc board                          # backlog/board.html (read-only)
npx sdlc init-loop --base main --install   # once: create the loop worktree
SDLC_ROOT=$PWD node_modules/sdlc-agent-graph/scripts/sdlc-loop.sh   # one run, headless (what a schedule calls)
```

**The loop's own test environment.** The loop runs on your machine beside you, so its gates must
not use your development database. Give the loop a stack of its own, start it in `loop.prepare`,
and point the loop at it with `loop.env`:

```json
"loop": {
  "prepare": ["docker compose -f docker/compose.loop.yml -p myapp-loop up -d --wait", "npm run db:migrate"],
  "env": {
    "DATABASE_URL": "postgres://app:app@localhost:55433/app",
    "CACHE_URL": "redis://localhost:56380"
  }
}
```

with the compose file publishing its services on ports of its own (here 55433 and 56380, not the
5432 and 6379 your own stack uses). The loop script exports `loop.env` before the prepare commands
(`sdlc loop-env` prints the exports), and the gates and every agent step get it too. **`loop.env`
wins over the shell's environment**, unlike most tools' defaults: a variable exported in your shell
profile must not redirect the loop to your database, which is the failure this guards against. The
Jira credential variables are removed after the merge, so `loop.env` cannot hand them to an agent.

**Before it runs unattended:** the work it builds on is committed and merged, the loop worktree
exists with its dependencies installed, and two or three runs have been watched. Install the
schedule by hand, not from an agent.

## 8. Known constraints

- **The loop shares your machine.** Test suites that race on a shared local database flake when
  you and the loop run them at once; give the loop its own stack (`loop.env`, §7).
- **It never pushes, deploys, merges, or contacts anyone.** Merging and deploying are the human's.
- **A permission mode is the real boundary.** The graph refuses moves that are not an agent's, but
  what an agent can do in the worktree is decided by the runner's permission settings.

## Why each rule exists

Each rule above was added after the loop did the wrong thing without it.

| Rule | What happened first |
|---|---|
| A project can put a human gate on Review → Testing and Testing → Demo (`humanGates`) | A story went eleven review rounds before anyone looked at it |
| A story sent back for a new plan takes the first refine slot | A re-plan the human was waiting on queued behind two new features being challenged |
| Review sends back only for what the story promised; gaps become follow-up stories | Reviewers kept finding real but unpromised edge cases; each fix added code, and the next review found the edges of that code |
| Findings mostly in the last round's fixes go to the human, not another round; reviewers describe failures, not fixes | A story went nine review rounds, each finding caused by the previous fix, with reviewers designing the patches |
| An acceptance test the implementer disputes goes to the tester, who fixes it or says why it stands; the human can send a blocked story to the tester without using the plan's one retry | A story stalled two rounds on one assertion that compared a rounded display figure with the exact value: the implementer could not edit it, and the retry ran the implementer again, which blocked again |
| The loop's gates and steps run in `loop.env`, over the shell's environment | A gates run fell back to the developer's database, because the loop's own stack was never wired in, and failed for that alone |
| A `blocked` handoff waits on the human with the unstick options | A blocked implementer showed as an ordinary In progress card, and the next run would have blocked again |
| Approving a plan clears acceptance tests written for an earlier plan | A re-planned story's implementer refused to build because the old acceptance tests asserted the plan that was replaced |
| Only the implementer and tester commit code | A planner's commit, made beside a build in the same worktree, swept that build's half-finished code into a "plan" commit |
| The human can send a Ready story back to the planner | A Ready story depended on code that had just been re-planned, and there was no way to say "plan this again" |
| Stories name what they build on (`after`) and wait for it to be accepted | A story started on code that was being re-planned underneath it |
| The implementer reviews its own diff through the reviewers' lenses first; a third fix to the same mechanism is `blocked` | Each review round cost a full build, for cases the implementer could have found by reading its own diff |
| Another round is allowed once per approved plan | Retrying the same approach after a story got stuck produced the same findings |
| A story sent back twice can be unstuck (retry, replan, park), and each choice starts a run | A story sent back twice held the only build slot with no way out |
| The loop script relaunches itself by an absolute path | A relaunch by a relative path from inside the worktree ran the worktree's older copy of the script, which looked for the worktree inside itself |
| One story *built* at a time; Demo and Accepted don't hold the slot | A story waiting days for acceptance blocked every other story |
| The human's moves start a run; a run asked for during a run runs again after it | Sending a card back meant waiting for the next scheduled run, and a request made mid-run was lost |
| Gates commit nothing but the card; refusals are thrown, not exits | The board server died on a refusal, and a gate once committed an agent's work in progress |
