# Runners

A runner is how the orchestrator (`src/run.mjs`) asks an agent to do one step. The graph does not
care which agent it is: every state change goes through the `sdlc` CLI, which refuses what is not
the agent's to do. Any agent that can run shell commands in a working directory can be a runner.

## The interface

A runner module exports `createRunner({ config, root })`, returning `{ name, runStep }`:

```js
runStep({ role, task, cwd, schema, env, onActivity }) → Promise<{ value, problem, raw? }>
```

| Argument | Meaning |
|---|---|
| `role` | The agent definition to use (`agents/<role>.md`, or the project's override), or `null` for a plain step (the finding verifiers, the context check) |
| `task` | The full prompt: the run's context lines, then the step's instruction |
| `cwd` | The loop worktree. The agent works only there |
| `schema` | A JSON Schema the answer must fit (`STEP`, `FINDINGS`, `VERDICT`, `CHECK` in `src/run.mjs`), or absent |
| `env` | The environment to run with. Its `PATH` starts with a folder holding an `sdlc` command, so prompts can say `sdlc move …` |
| `onActivity({ text, waiting })` | Optional: call it as the agent works (its latest tool call or message, `waiting: true` while a command runs). The board shows these lines |

Return `value`: the parsed answer when it fits the schema, else `null` with `problem` saying why.
Use `readAnswer(raw, schema)` from `./structured.mjs`: it finds a JSON object in prose or a code
fence, and refuses one that is cut off or does not fit. **Never throw for a bad answer**: a `null`
value is a step that did not finish, and the run notes it and moves on. (A thrown error is treated
the same way, but returning is cleaner.)

`runStep` may be called several times at once: the review lenses and their verifiers run in
parallel. They are read-only by instruction; the runner need not enforce it.

## Choosing a runner

`sdlc.config.json`:

```json
{ "runner": { "name": "claude", "permissionMode": "auto", "model": "", "timeoutMinutes": 0, "extraArgs": [] } }
```

`name` loads `src/runners/<name>.mjs`. The other keys are the runner's own.

## The Claude Code runner (`claude.mjs`)

Each step is one non-interactive session:

```
claude -p <task> --output-format stream-json --verbose --json-schema <schema>
       --agents '{"<role>": {description, prompt, tools, model}}' --agent <role>
       --permission-mode <mode> [--model <model>] [extraArgs...]
```

- The role's definition is read from the project's `agentsDirs` first, then this package's
  `agents/` and `agents/examples/`, and passed with `--agents`, so the project needs no copy in
  `.claude/agents/`.
- `stream-json` (which needs `--verbose` in print mode) gives the tool calls as they happen, for
  the board; the final `result` event carries `structured_output` when `--json-schema` is given.
- An unattended run needs a permission mode that lets the agent edit files and run commands
  without asking. `auto` is the default; choose what your setup allows. The steps are told never
  to push, deploy or merge, and the graph refuses every move that is not theirs, but a permission
  mode is still the boundary of what an agent *can* do: run the loop somewhere you would let it.

## Adding a runner (for example, another agent CLI)

1. Copy `claude.mjs` to `<name>.mjs`.
2. Build the command line for your CLI: a non-interactive prompt, the working directory, and a way
   to give it the role's prompt (`findAgent(role, …)` returns the front matter and the body; if
   your CLI has no agent definitions, prepend the body to the task).
3. If the CLI cannot enforce a JSON Schema, append an instruction to the task ("End with one JSON
   object matching this schema: …") and let `readAnswer` find and check it.
4. Translate its progress output into `onActivity` calls if it has any; otherwise skip it.
5. Set `"runner": { "name": "<name>" }` and run one step by hand (`sdlc run` on a project with one
   card in Refinement is the cheapest).

The tests in `test/run.test.mjs` drive the orchestrator with a fake runner; a new runner needs no
change there.
