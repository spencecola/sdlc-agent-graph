# Jira Cloud sync

The backlog stays in the repo, and the graph in [`src/core.mjs`](../src/core.mjs) stays the only
thing that changes a card's state. The sync mirrors cards to a Jira Cloud project and brings back
what people do there: new work items, edits to the fields Jira owns, and (if you allow it) the
human's gates.

| | |
|---|---|
| **HTTP client** | [`src/jira/client.mjs`](../src/jira/client.mjs): global `fetch`, no dependencies |
| **Mapping** | [`src/jira/map.mjs`](../src/jira/map.mjs): pure functions, card ↔ work item, ADF |
| **One pass** | [`src/jira/sync.mjs`](../src/jira/sync.mjs) |
| **Commands** | `sdlc jira check`, `sdlc jira sync`, `sdlc jira watch [--interval 90]` |

Jira Cloud only (REST API v3). Jira Data Center and Server are not supported.

## Setup

1. **An API token.** Signed in to your Atlassian account, open the account's security settings,
   find *API tokens*, create one, and copy it. It acts as you, with your permissions in Jira, so
   use an account whose access to the project you are comfortable with the sync having. Put it in
   the environment, never in `sdlc.config.json` or anything committed:

   ```sh
   export JIRA_EMAIL="you@example.com"        # the account the token belongs to
   export JIRA_API_TOKEN="…"                  # from your secret store, not a file in the repo
   ```

   (`jira.emailEnv` and `jira.tokenEnv` rename the variables.)

2. **The config.** In `sdlc.config.json`:

   ```json
   {
     "jira": {
       "enabled": true,
       "site": "https://your-site.atlassian.net",
       "project": "APP",
       "fields": { "storyPoints": "customfield_10016", "flagged": "customfield_10021" },
       "allowGates": false,
       "syncAroundRun": true
     }
   }
   ```

   Every other key has a default (below). Custom field ids differ between sites; `sdlc jira check`
   prints the name of each id you configure, so you can confirm it is the field you meant. To find
   an id, open a work item's field configuration in Jira, or read `GET /rest/api/3/field` as
   yourself.

3. **Check it.** `sdlc jira check` connects, then looks up everything the config names and prints
   what is missing: the project, the issue types, each mapped status in each issue type's workflow,
   the custom fields, the link type and the priorities. It also says which of the human's gates a
   status change can give and which only a label can (see below). It exits non-zero while anything
   is missing. It changes nothing in Jira.

4. **Sync.** `sdlc jira sync` runs one pass. `sdlc jira watch` runs a pass every 90 seconds (at
   least 15). `sync` exits 0, or 2 if a work item could not be read, created or moved (each is
   printed), or 1 if Jira could not be searched. With `syncAroundRun: true`, the loop script runs a pass before each loop run and one
   after it. A pass started by hand waits while a loop run holds the worktree.

The sync's own record, `.sdlc/jira-state.json`, is under `.sdlc/`, which the loop's `.gitignore`
already ignores.

### Defaults

```json
{
  "jira": {
    "enabled": false,
    "site": "",
    "project": "",
    "jql": "",
    "emailEnv": "JIRA_EMAIL",
    "tokenEnv": "JIRA_API_TOKEN",
    "issueTypes": { "feature": "Epic", "story": "Story" },
    "statuses": {
      "refinement": "To Do", "backlog": "To Do", "ready": "To Do",
      "in_progress": "In Progress",
      "review": "In Review", "testing": "In Review", "demo": "In Review",
      "accepted": "Done", "done": "Done"
    },
    "stateLabelPrefix": "sdlc:",
    "areas": "labels",
    "areaLabelPrefix": "area:",
    "linkType": "Blocks",
    "priorities": ["Highest", "High", "Medium", "Low", "Lowest"],
    "fields": { "storyPoints": "", "flagged": "", "epicName": "" },
    "points": { "S": 1, "M": 3, "L": 8 },
    "criteriaAs": "taskList",
    "allowGates": false,
    "syncAroundRun": false,
    "stateFile": ".sdlc/jira-state.json"
  }
}
```

The default `jql` is `project = "<project>" AND issuetype in ("Epic", "Story") ORDER BY key ASC`.
Narrow it to import less (a component, a label); cards already linked are read by key whatever it
says.

The status map fits a stock *To Do / In Progress / In Review / Done* workflow, and needs no change
to it. Several states may share a status; the label `sdlc:<state>` on the work item always says the
exact state. If your workflow has more statuses, map more states to their own: each state with its
own status is one more gate a person can give by moving the work item.

## The mapping

| Card | Jira |
|---|---|
| a feature | an Epic (`issueTypes.feature`) |
| a story | a Story (`issueTypes.story`), its `parent` the feature's Epic |
| `jira: APP-123` in the front matter | the link between them, written by the sync |
| `title` | summary |
| `## Why` and `## Acceptance criteria` | the description, in ADF: a *Why* heading and its text, an *Acceptance criteria* heading and a task list (checkboxes), one item per `AC-n`, ticked when the card ticks it. `criteriaAs: "bulletList"` writes `[ ] AC-n: …` bullets instead |
| `state` | the status `statuses[state]`, and the label `sdlc:<state>`. A feature with stories shows its least advanced story's state, as on the board |
| `priority` (1 is highest) | priority: the n-th name in `priorities`; past the end, the last |
| `size` S/M/L | story points (`points`), if `fields.storyPoints` is set |
| `areas` | labels `area:<path>` (spaces become `-`), or components with `areas: "components"` (they must exist) |
| `after: [F-001.1]` | an issue link of `linkType` ("Blocks"): F-001.1's work item blocks this one |
| each handoff `handoffs/NN-<role>.md` | one comment, posted once: a `[sdlc]` first line naming the card, file, role and verdict, then each section as a heading |
| waiting at a human gate on an agent step (`humanGates`, [`loop.md`](loop.md) §5) | the label `sdlc:needs-<the gate's label as a slug>` (e.g. `sdlc:needs-human-code-review`), the Flagged field, one `[sdlc]` comment naming the gate and summarising the agent's handoff, and the gate's own status if it has one (`jiraStatus`) |
| waiting on the human (flagged, blocked, sent back too often, challenged too often) or `waiting_on` someone | the Flagged field (`fields.flagged`, if set), and a `[sdlc]` comment with the question, posted once per question |

Labels the sync does not manage (anything not starting `sdlc:` or `area:`) are left alone.

**Work starts on either side.** A work item the JQL finds that no card names becomes a card in
Refinement: an Epic a feature, a Story whose Epic has a card a story of that feature, anything else
a feature. Its description becomes the card's Why and criteria: task items anywhere, and bullets
under an *Acceptance criteria* heading, are criteria (`AC-n` ids kept, the rest numbered on);
everything else is the Why. A card with no `jira:` key (one you wrote, or a follow-up story a review
made) becomes a work item. Each is committed on the loop branch as `jira-sync`, the card's folder
alone.

## Who owns what

Each field has one owner, so the two sides never fight over it. A pass compares each field by its
meaning (the description as its Why and criteria, not its ADF), against the value both sides last
agreed on, which the state file keeps.

| Field | Owner | A change on the other side |
|---|---|---|
| summary ↔ title | **Jira** | a title changed only in the repo is pushed; if both changed, Jira's wins |
| priority | **Jira** | as summary. A card with no priority does not take the default Jira gives a new item |
| rank | **Jira** | not synced |
| description, while the card is in Refinement | **Jira** | an edit in Jira rewrites the card's Why and criteria; other sections of the card are kept |
| description, after Refinement | **repo** | an edit in Jira is overwritten by the card's criteria |
| state (status and `sdlc:` label) | **repo** | a person's move in Jira is a *request* to the graph (below); if the card also moved in the repo since the last pass, the repo wins and a comment says so |
| labels `sdlc:*`, `area:*`, components, story points, parent, Flagged, links | **repo** | put back on the next pass |
| handoffs | **repo** | comments made in Jira are not brought back, except as a send-back's reason (below) |

A pass in which nothing changed on either side sends no write to Jira and leaves the state file as
it was. Handoff comments are recorded as each one is posted, so a pass that stops halfway does not
post them again.

## Moving work items in Jira

Moving a work item in Jira never sets a card's state. It asks the graph, through the same checks
`sdlc approve` and the served board use:

- The new status is read as the state it maps to from where the card is. If several states share
  that status, the one that is a human gate from the card's state is meant. Replacing the
  `sdlc:<state>` label with another asks for that exact state, which is how you give a gate whose
  states share a status (in the default map, Backlog → Ready and Accepted → Done).
- An agent's move (In progress → Review, say) is refused: `in_progress → review belongs to
  implementer, not a person in Jira`. So is a move that is not an edge, a plan approval the planner
  has not asked for, and anything else the graph refuses.
- A send-back needs a reason: the latest comment by the person who moved it, made since the last
  pass. Without one it is refused, with a comment asking for it.
- A gate given on an Epic whose feature has stories is refused: the gates are its stories'.
- A refused move is put back: the work item is transitioned to the status the card's state maps to,
  and a `[sdlc]` comment says what was refused and why.

### Gates from Jira, and what turning them on means

The human's gates (approve a plan to Ready, accept a demo, mark Done, send back) are refused from
Jira unless the config says:

```json
{ "jira": { "allowGates": true } }
```

With it on, **a transition in Jira counts as the owner's approval**. Anyone who can move the work
item in that project (by Jira's permissions, not this tool's) can approve a plan, accept a demo or
send a story back, and every agent whose Jira account can transition work items could too. The
handoff the gate writes says `from: <owner role>` and names the Jira user (`From Jira, by …`), and
the commit is the owner's, so it is on the record; but it is not stopped. The served board and
`approve` require an interactive terminal precisely so that no agent can give a gate; Jira has no
such check. Turn it on only for a project whose transition permissions you would trust with your
approval. The loop removes `JIRA_EMAIL` and `JIRA_API_TOKEN` (or the names you configured) from
every agent step's environment, but an agent with other Jira credentials, or a person with a Jira
account the loop's agents can use, can still transition work items.

**Keep the token out of your shell profile.** Removing the variables from a step's environment
does not help if the agent's shell puts them back: coding agents commonly start their shell from
your profile (`~/.zshrc`, `~/.bashrc`), so an `export JIRA_API_TOKEN=…` there reaches every agent.
With `allowGates` on, set the token only in the terminal or service that runs `sdlc jira watch`
(for example, read it from your OS keychain or secret manager in that one command), never in a
profile, and never in a file inside the repo the agents work in.

### Human gates on agent steps

A card waiting at a human gate on an agent step ([`loop.md`](loop.md) §5) is labelled
`sdlc:needs-<slug of the gate's label>`, flagged, and gets one `[sdlc]` comment naming the gate,
summarising the agent's latest handoff, and saying how to pass it. With `jira.allowGates` on, a
person gives that gate as they give the others:

- **pass it** by moving the work item to the status of the held move's state, or, where the two
  states share a status (Review and Testing are both *In Review* in the default map), by replacing
  the label `sdlc:review` with `sdlc:testing`;
- **send it back** by commenting why and moving it to the In progress status, as for any send-back.
  It counts toward the send-back limit.

A gate can have a status of its own, so a waiting card is visible on the Jira board and passing it
is a plain transition:

```json
"humanGates": { "review>testing": { "label": "Human code review", "jiraStatus": "Human Review" } }
```

The card is then moved to *Human Review* while it waits, and moving it to *In Review* passes the gate.
`sdlc jira check` reports whether each `jiraStatus` exists in the project's workflows, and lists
which human gates a status change can give and which only a label can. With `allowGates` off, the
move is refused and put back like any other gate.

Unsticking a story (retry, re-plan, park, send to the tester) is not offered from Jira; it needs `sdlc unstick` or the
served board.

When a gate from Jira gives the loop work (a plan approved, a story sent back, a story done), the
sync starts a run as the board does (unless `SDLC_NO_RUN=1`).

## Limits

- **Polling, not webhooks.** A change in Jira is seen at the next pass. Webhooks are not
  implemented.
- **Jira Cloud only.** Data Center and Server have different authentication and older endpoints.
- **Rate limits.** A 429 is retried after `Retry-After` (at least), backing off from 2 s, doubling to
  30 s, with jitter, at most four times; a 503 on a read the same way. A pass makes one search
  (paged with `nextPageToken`) and then requests only for what changed. A large first sync of an
  existing backlog posts every handoff as a comment; Jira may slow it down.
- **The workflow must allow the transition.** Transitions are looked up per work item. If the
  workflow cannot reach a status directly from where the item is, the pass reports it and moves on.
- **Company-managed projects** may require an *Epic Name* on epics: set `fields.epicName` to that
  field's id. Team-managed projects do not have it.
- **Who moved it** is read from the work item's changelog. If the API token's account is the same
  person who moves items in Jira, their moves still count (the sync compares against what it last
  saw, not against who made a change).

## The endpoints it uses

All under `https://<site>/rest/api/3`, basic auth (email and API token).

| | |
|---|---|
| `GET /myself` | `check`: the connection |
| `POST /search/jql` | every work item the JQL finds, paged with `nextPageToken` (the older `/search` is deprecated) |
| `GET /issue/{key}` | a linked item the JQL missed; `?expand=changelog` for who moved it |
| `POST /issue` | a card becomes a work item |
| `PUT /issue/{key}` | fields the repo owns, or a title or priority changed in the repo |
| `GET /issue/{key}/transitions`, `POST /issue/{key}/transitions` | a status change, by transition id looked up by target status name |
| `GET /issue/{key}/comment?orderBy=-created`, `POST /issue/{key}/comment` | a send-back's reason; handoffs and notes |
| `POST /issueLink` | `after` as Blocks |
| `GET /project/{key}/statuses`, `GET /field`, `GET /issueLinkType`, `GET /priority/search` | `check` |

The tests run every pass against a fake Jira Cloud in [`test/fake-jira.mjs`](../test/fake-jira.mjs)
that implements these endpoints and a four-status workflow.
