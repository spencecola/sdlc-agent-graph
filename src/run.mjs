/**
 * One run of the build loop (docs/loop.md §4): move the next card through the graph, each step done
 * by one agent and checked by another.
 *
 * The graph lives in core.mjs: every state change is a call to it, and it refuses moves that are not
 * edges, made by the wrong role, or missing that role's handoff. This module only sequences the
 * agents. It reads card state by calling core directly, never through an agent, so a step whose
 * answer is cut off or malformed is a step that did not finish, not a crash. Steps run one at a time
 * because they share one worktree; only the read-only reviewers run in parallel.
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { PKG_ROOT, findRoot, withoutJira } from "./config.mjs";
import { SdlcError, project } from "./core.mjs";

export const STEP = {
  type: "object",
  properties: {
    handoff: { type: "string" },
    verdict: { type: "string", enum: ["forward", "send_back", "blocked"] },
    summary: { type: "string" },
  },
  required: ["verdict", "summary"],
};

export const FINDINGS = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          severity: { type: "string", enum: ["high", "medium", "low"] },
          file: { type: "string" },
          line: { type: "number" },
          title: { type: "string" },
          failing_input: { type: "string" },
          rule: { type: "string" },
        },
        required: ["severity", "file", "title", "failing_input"],
      },
    },
  },
  required: ["findings"],
};

// A real finding is not always this story's to fix. `kind` decides whether it can send the story
// back: story = breaks an acceptance criterion or the approved plan; gap = real, but the plan never
// promised it (a follow-up card); pre_existing = there before this story's diff (the backlog).
export const VERDICT = {
  type: "object",
  properties: {
    refuted: { type: "boolean" },
    reasoning: { type: "string" },
    kind: { type: "string", enum: ["story", "gap", "pre_existing"] },
    criterion: { type: "string" },
    from_last_fix: { type: "boolean" },
  },
  required: ["refuted", "reasoning", "kind", "from_last_fix"],
};

export const CHECK = {
  type: "object",
  properties: { ok: { type: "boolean" }, problems: { type: "array", items: { type: "string" } } },
  required: ["ok", "problems"],
};

/** Which review lenses a story gets is decided by the paths it touches, not by an agent. */
export function lensesFor(reviewers, areas = []) {
  return reviewers.filter((r) => !r.paths?.length || areas.some((a) => r.paths.some((p) => new RegExp(p).test(a))));
}

/** A `sdlc` command on the steps' PATH, so agent prompts can say `sdlc <cmd>` whatever the install. */
function shim(stateDir) {
  const dir = join(stateDir, "bin");
  mkdirSync(dir, { recursive: true });
  const f = join(dir, "sdlc");
  writeFileSync(f, `#!/bin/sh\nexec "${process.execPath}" "${join(PKG_ROOT, "bin", "sdlc.mjs")}" "$@"\n`);
  chmodSync(f, 0o755);
  return dir;
}

async function loadRunner(name, p) {
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`runner name ${name} is not a module name`);
  const mod = await import(`./runners/${name}.mjs`);
  return mod.createRunner({ config: p.config, root: p.root });
}

export async function runOnce({ today = new Date().toISOString().slice(0, 10), dir, root = findRoot(), runner, log = (s) => console.error(s) } = {}) {
  const p = project(root, dir ? { home: dir } : {});
  const c = p.config;
  const human = c.human.name;
  runner ??= await loadRunner(c.runner.name, p);
  const cwd = p.home;
  // The loop's own environment (loop.env) wins over the shell's, so no step falls back to a
  // developer's database. No agent gets the Jira credentials, whatever either says: with
  // jira.allowGates on, a transition made with them would count as the human's approval (docs/jira.md).
  const base = { ...process.env, ...p.loopEnv };
  const env = withoutJira(c, { ...base, PATH: `${shim(p.stateDir)}${delimiter}${base.PATH ?? ""}`, SDLC_ROOT: cwd });
  const ctx = [
    `You are one step of the build loop (docs/loop.md of the sdlc-agent-graph tool). Work only in ${cwd}, on the branch ${c.loop.branch}.`,
    "Change card state only with the `sdlc` command (it is on your PATH): it refuses moves that are not yours.",
    `Today is ${today}. The human whose gates the loop waits on is ${human} (handoffs from them say \`from: ${c.human.role}\`).`,
    `Project files: backlog in ${c.backlogDir}/, feature context in ${c.contextDir}/, questions in ${c.questionsFile}, recurring review findings in ${c.findingsFile}.`,
    "Never push, deploy, merge, or contact anyone.",
  ].join("\n");

  const report = { today, steps: [], board: null };
  const note = (s) => { report.steps.push(s); log(s); };
  const done = (r, fallback = "did not finish") => (r ? r : fallback);

  /** One agent step. Returns its parsed answer, or null when it did not finish or its answer did not fit. */
  async function step(role, task, { id, schema = STEP, label = role } = {}) {
    const key = `${label}:${Math.random().toString(36).slice(2, 8)}`;
    const activity = (a) => { try { if (id) p.recordActivity(id, key, { role: label, text: a.text, at: new Date().toISOString(), waiting: a.waiting }); } catch { /* best effort */ } };
    activity({ text: task.split("\n")[0].slice(0, 110), waiting: true });
    let r;
    try {
      r = await runner.runStep({ role, task: `${ctx}\n\n${task}`, cwd, schema, env, onActivity: activity });
    } catch (err) {
      r = { value: null, problem: err.message };
    } finally {
      try { if (id) p.recordActivity(id, key, null); } catch { /* best effort */ }
    }
    if (!r?.value) log(`${label}${id ? ` on ${id}` : ""}: no usable answer (${r?.problem || "nothing returned"})`);
    return r?.value ?? null;
  }

  /** Read the graph directly. A refusal or a broken card is a note, never a crash. */
  const safely = (what, fn) => {
    try { return fn(); } catch (err) { note(`${what}: ${err instanceof SdlcError ? err.message : `failed: ${err.message}`}`); return null; }
  };

  // ── Dispatch ──
  const plan = safely("next", () => p.next());
  if (!plan) return finish();
  if (plan.note) note(plan.note);

  // ── Context ──
  if (plan.context) {
    const { id, feature } = plan.context;
    const w = await step("context-writer", `Write the feature context for accepted story ${id} (feature ${feature}).`, { id });
    note(`${id} context-writer: ${done(w?.summary)}`);
    const chk = await step(null, `Check the feature context file for story ${id} (its card's feature_context; \`sdlc show ${id}\`). Default to failing it. Does each cited file and test say what the file claims? Does it restate project docs where it should link them? What would an agent changing this feature need that is missing? Do not edit anything.`,
      { id, schema: CHECK, label: "context check" });
    if (chk && !chk.ok && chk.problems.length) {
      const fix = await step("context-writer", `Fix these problems in the feature context for ${id}, then validate and commit:\n- ${chk.problems.join("\n- ")}`, { id });
      note(`${id} context corrected: ${done(fix?.summary)}`);
    }
  }

  // ── Build ──
  if (plan.build) {
    const id = plan.build.id;
    let started = true;
    if (plan.build.state === "ready") {
      started = !!safely(`${id}: could not start`, () => p.start(id));
      if (started) note(`${id}: started`);
    }
    let prev = null;
    for (let i = 0; started && i < 10; i++) {
      const card = safely(`${id}: could not read the card`, () => p.cardData(id));
      if (!card) break;
      // A human gate on an agent's step: the agent moved, and the card waits for the human in its state.
      if (card.gate) { note(`${id} waits for ${card.gate.label} (${card.gate.from} → ${card.gate.to}): ${c.cli} approve ${id} [--reject "<why>"], or the board`); break; }
      if (card.needs === c.human.role) { note(`${id}: flagged for ${human} (${card.blocked ? "blocked on a decision" : "sent back too often"})`); break; }
      const key = `${card.state}:${card.handoffs.length}`;
      if (key === prev) { note(`${id}: the last step did not move the card; stopping`); break; }
      prev = key;

      if (card.state === "in_progress") {
        // The implementer disputed an acceptance test it may not edit: the tester settles it (fixes
        // the test, or says why it stands), and the implementer runs next.
        if (card.tester_settles) {
          const t = await step("tester", `Job 3: settle the acceptance test the implementer disputes on story ${id}.`, { id });
          note(`${id} tester (disputed test): ${t ? `${t.verdict} — ${t.summary}` : "did not finish"}`);
          if (!t) break;
          continue;
        }
        if (!card.acceptance_tests.length) {
          const t = await step("tester", `Job 1: write the acceptance tests for story ${id}.`, { id });
          note(`${id} tester: ${done(t?.summary)}`);
        }
        const im = await step("implementer", `Build story ${id}. Read its handoffs first; if the latest is a send-back, its findings come first.`, { id });
        note(`${id} implementer: ${im ? `${im.verdict} — ${im.summary}` : "did not finish"}`);
        if (!im || im.verdict === "blocked") break;
      } else if (card.state === "review") {
        const lenses = lensesFor(c.reviewers, card.areas);
        const found = await Promise.all(lenses.map(async (l) => {
          const r = await step(l.agent, `Review story ${id} (\`sdlc show ${id}\`). The diff is everything on this branch since the commit that moved it to in_progress (\`git log --oneline\`). Report findings only; do not edit anything.`,
            { id, schema: FINDINGS, label: `review: ${l.agent}` });
          const findings = Array.isArray(r?.findings) ? r.findings : [];
          return Promise.all(findings.map(async (f) => {
            const v = await step(null, `Try to refute this review finding on story ${id}. Read the code. Default to refuted=true unless you can trace the failing input through the code.

If it is real, say whose it is to fix, from the card's acceptance criteria and the approved plan (the latest planner handoff after ${human}'s last "Approved: backlog → ready"):
- kind=story: the failing input breaks an acceptance criterion or something the plan says the story does. Name it in criterion (AC-n, or the plan's ruling).
- kind=gap: real, but no criterion or ruling promises it; a case the plan never covered. It becomes a follow-up card, not a send-back.
- kind=pre_existing: the code at fault was there before this story's diff (git blame against the commit that moved the card to in_progress).
Be strict: "the plan should have covered this" is a gap, not story.
Set from_last_fix=true when the code at fault was written to fix the previous review's send-back (the commits since the last "review → in_progress").

${JSON.stringify(f)}`, { id, schema: VERDICT, label: `verify: ${String(f.title).slice(0, 40)}` });
            return v && !v.refuted ? { ...f, lens: l.agent, verified: v.reasoning, kind: v.kind, criterion: v.criterion, from_last_fix: v.from_last_fix } : null;
          }));
        }));
        const confirmed = found.flat().filter(Boolean);
        const kinds = ["story", "gap", "pre_existing"].map((k) => `${confirmed.filter((f) => f.kind === k).length} ${k}`).join(", ");
        log(`${id}: ${confirmed.length} finding(s) survived verification (${kinds}) from ${lenses.map((l) => l.agent).join(", ")}`);
        const lead = await step("review-lead", `Story ${id}: these findings survived verification, each sorted by kind (story, gap, pre_existing) and marked from_last_fix. Decide and move the card by your rules.\n\n${JSON.stringify(confirmed, null, 2)}`, { id });
        note(`${id} review: ${lead ? `${lead.verdict} — ${lead.summary}` : "did not finish"}`);
        if (!lead) break;
      } else if (card.state === "testing") {
        const t = await step("tester", `Job 2: verify story ${id} against every acceptance criterion.`, { id });
        note(`${id} testing: ${t ? `${t.verdict} — ${t.summary}` : "did not finish"}`);
        if (!t) break;
      } else if (card.state === "demo") {
        if (!card.needs) {
          const d = await step("demo", `Build the demo package for story ${id}.`, { id });
          note(`${id} demo: ${done(d?.summary)}`);
        }
        note(`${id} waits for ${human}: ${c.cli} approve ${id}`);
        break;
      } else break;
    }
  }

  // ── Refine ──
  for (const r of plan.refine) {
    const who = r.action === "refine" ? "refiner" : "planner";
    const task = { refine: `Refine card ${r.id}.`, challenge: `Job 1: challenge refined card ${r.id}.`, plan: `Job 2: write the plan for card ${r.id}.` }[r.action];
    const out = await step(who, task, { id: r.id });
    note(`${r.id} ${who} (${r.action}): ${out ? `${out.verdict} — ${out.summary}` : "did not finish"}`);
  }

  return finish();

  function finish() {
    report.board = safely("board", () => p.board());
    try {
      mkdirSync(p.stateDir, { recursive: true });
      writeFileSync(join(p.stateDir, "last-run.json"), JSON.stringify(report, null, 2));
    } catch { /* the report is also returned */ }
    return report;
  }
}
