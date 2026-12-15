// The orchestrator only sequences; these tests give it a fake runner and check what it asks for,
// and that an answer cut off mid-JSON ends a step, never the run.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCard, serializeCard } from "../src/core.mjs";
import { lensesFor, runOnce, STEP } from "../src/run.mjs";
import { parseJsonLoose, readAnswer } from "../src/runners/structured.mjs";
import { findAgent, parseAgent } from "../src/runners/claude.mjs";

function card(id, fields = {}) {
  const meta = { id, title: `Card ${id}`, type: "feature", parent: "", state: "refinement", priority: "", size: "M",
    areas: [], waiting_on: [], after: [], needs: "", attempts: 0, acceptance_tests: [], acceptance_commit: "", feature_context: "", approvals: [], ...fields };
  return serializeCard({ meta, body: "## Why\nBecause.\n\n## Acceptance criteria\n- [ ] AC-1: it works\n" });
}

function repo(cards, config) {
  const root = mkdtempSync(join(tmpdir(), "sdlc-run-"));
  if (config) writeFileSync(join(root, "sdlc.config.json"), JSON.stringify(config));
  writeFileSync(join(root, ".gitignore"), ".sdlc/\nbacklog/board.html\n");
  for (const [folder, text, handoffs = {}] of cards) {
    mkdirSync(join(root, "backlog", folder, "handoffs"), { recursive: true });
    writeFileSync(join(root, "backlog", folder, "card.md"), text);
    for (const [n, h] of Object.entries(handoffs)) writeFileSync(join(root, "backlog", folder, "handoffs", n), h);
  }
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "sdlc/loop");
  git("config", "user.email", "t@t"); git("config", "user.name", "t");
  git("add", "-A"); git("commit", "-q", "-m", "cards");
  const read = (folder) => parseCard(readFileSync(join(root, "backlog", folder, "card.md"), "utf8")).meta;
  return { root, read };
}

/** A runner that answers from a script, and records what it was asked. */
function fake(answer) {
  const calls = [];
  return { calls, runStep: async (step) => { calls.push(step); return answer(step, calls.length); } };
}

const quiet = () => {};

test("a step's answer is read loosely but checked strictly", () => {
  assert.deepEqual(parseJsonLoose('Done.\n```json\n{"verdict":"forward","summary":"ok"}\n```'), { verdict: "forward", summary: "ok" });
  assert.equal(parseJsonLoose('{"verdict":"forward","summary":"cut o'), null, "an answer cut off mid-string is not an answer");
  assert.equal(readAnswer('{"verdict":"maybe","summary":"x"}', STEP).value, null, "a verdict outside the enum is refused");
  assert.match(readAnswer('{"summary":"x"}', STEP).problem, /verdict is missing/);
  assert.deepEqual(readAnswer({ verdict: "blocked", summary: "y" }, STEP).value, { verdict: "blocked", summary: "y" });
});

test("review lenses are chosen by the paths a story touches", () => {
  const reviewers = [{ agent: "code-reviewer" }, { agent: "security-lens", paths: ["^src/auth"] }, { agent: "perf", paths: ["^src/db", "^src/query"] }];
  assert.deepEqual(lensesFor(reviewers, ["src/auth/login.ts"]).map((l) => l.agent), ["code-reviewer", "security-lens"]);
  assert.deepEqual(lensesFor(reviewers, ["docs/x.md"]).map((l) => l.agent), ["code-reviewer"]);
  assert.deepEqual(lensesFor(reviewers, []).map((l) => l.agent), ["code-reviewer"]);
});

test("the agent definitions ship with the package and parse", () => {
  for (const role of ["refiner", "planner", "tester", "implementer", "code-reviewer", "review-lead", "demo", "context-writer", "security-lens"]) {
    const a = findAgent(role, { root: tmpdir() });
    assert.ok(a, `no agent ${role}`);
    assert.equal(a.meta.name, role);
    assert.ok(a.meta.description && a.prompt.length > 200, `${role} has a description and a prompt`);
  }
  assert.deepEqual(parseAgent("---\nname: x\ntools: Read, Bash\n---\nBody").meta, { name: "x", tools: "Read, Bash" });
});

test("a Ready story is started; the tester goes first, and a blocked implementer ends the build", async () => {
  const r = repo([["F-001-a", card("F-001", { state: "ready", priority: 1, approvals: ["ready 2026-12-01"] })]]);
  const runner = fake(({ role }) => ({ value: { verdict: role === "implementer" ? "blocked" : "forward", summary: `${role} did its part` } }));
  const report = await runOnce({ root: r.root, runner, log: quiet, today: "2026-12-14" });
  assert.equal(r.read("F-001-a").state, "in_progress");
  assert.deepEqual(runner.calls.map((c) => c.role), ["tester", "implementer"]);
  assert.match(runner.calls[0].task, /Job 1: write the acceptance tests for story F-001/);
  assert.match(runner.calls[0].task, /Today is 2026-12-14/);
  assert.ok(report.steps.includes("F-001: started"));
  assert.ok(report.steps.some((s) => /implementer: blocked/.test(s)));
  assert.ok(existsSync(report.board), "the board is written at the end of every run");
});

test("an answer cut off mid-JSON is a step that did not finish: the run notes it and ends cleanly", async () => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "in_progress", priority: 1, acceptance_tests: ["none"], approvals: ["ready 2026-12-01"] })],
    ["F-002-b", card("F-002", { priority: 2 })],
  ]);
  const runner = fake(({ role }) => role === "implementer"
    ? readAnswer('{"verdict":"forward","summary":"built it and', STEP)
    : { value: { verdict: "forward", summary: "refined" } });
  const report = await runOnce({ root: r.root, runner, log: quiet });
  assert.deepEqual(runner.calls.map((c) => c.role), ["implementer", "refiner"], "the build stops; refinement still runs");
  assert.ok(report.steps.includes("F-001 implementer: did not finish"));
  assert.ok(report.steps.includes("F-002 refiner (refine): forward — refined"));
  assert.equal(r.read("F-001-a").state, "in_progress");
});

test("a runner that throws is a step that did not finish", async () => {
  const r = repo([["F-002-b", card("F-002", { priority: 2 })]]);
  const runner = { runStep: async () => { throw new Error("spawn claude ENOENT"); } };
  const report = await runOnce({ root: r.root, runner, log: quiet });
  assert.deepEqual(report.steps, ["F-002 refiner (refine): did not finish"]);
});

test("review: lenses by path in parallel, a refuting verifier per finding, and only surviving findings reach the lead", async () => {
  const r = repo([["F-001-a", card("F-001", { state: "review", priority: 1, areas: ["src/auth/session.js"], approvals: ["ready 2026-12-01"] })]], {
    reviewers: [{ agent: "code-reviewer" }, { agent: "security-lens", paths: ["^src/auth"] }, { agent: "perf-lens", paths: ["^src/db"] }],
  });
  const runner = fake(({ role, task }) => {
    if (role === "code-reviewer") return { value: { findings: [{ severity: "low", file: "a.js", title: "off by one", failing_input: "[]" }] } };
    if (role === "security-lens") return { value: { findings: [{ severity: "high", file: "src/auth/session.js", title: "session never expires", failing_input: "a token from last year" }] } };
    if (role === null && /off by one/.test(task)) return { value: { refuted: true, reasoning: "the loop guards it", kind: "story", from_last_fix: false } };
    if (role === null) return { value: { refuted: false, reasoning: "traced", kind: "story", criterion: "AC-1", from_last_fix: false } };
    return { value: { verdict: "send_back", summary: "one story finding" } };
  });
  const report = await runOnce({ root: r.root, runner, log: quiet });
  const roles = runner.calls.map((c) => c.role);
  assert.deepEqual(roles.filter((x) => x && x.endsWith("-lens") || x === "code-reviewer").sort(), ["code-reviewer", "security-lens"], "perf-lens is not called");
  assert.equal(roles.filter((x) => x === null).length, 2, "one verifier per finding");
  assert.equal(roles.at(-1), "review-lead");
  const lead = runner.calls.at(-1).task;
  assert.match(lead, /session never expires/);
  assert.match(lead, /"kind": "story"/);
  assert.doesNotMatch(lead, /off by one/, "a refuted finding does not reach the lead");
  assert.ok(report.steps.some((s) => /F-001 review: send_back/.test(s)));
  assert.ok(report.steps.some((s) => /did not move the card/.test(s)), "the lead moved nothing, so the run stops rather than loop");
});

test("a story waiting on the human is not run; a card in Demo that already asked is not demoed again", async () => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "demo", needs: "accept", priority: 1, approvals: ["ready 2026-12-01"] })],
  ]);
  const runner = fake(() => ({ value: { verdict: "forward", summary: "x" } }));
  const report = await runOnce({ root: r.root, runner, log: quiet });
  assert.deepEqual(runner.calls, []);
  assert.deepEqual(report.steps, []);
});

test("no agent step gets the Jira credentials, so no agent can transition a work item into a gate", async () => {
  const r = repo([["F-002-b", card("F-002", { priority: 2 })]], { jira: { tokenEnv: "MY_JIRA_TOKEN" } });
  const runner = fake(() => ({ value: { verdict: "forward", summary: "refined" } }));
  const saved = { JIRA_EMAIL: process.env.JIRA_EMAIL, MY_JIRA_TOKEN: process.env.MY_JIRA_TOKEN };
  process.env.JIRA_EMAIL = "sync@example.com";
  process.env.MY_JIRA_TOKEN = "not-a-real-token";
  try {
    await runOnce({ root: r.root, runner, log: quiet });
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  assert.equal(runner.calls.length, 1);
  assert.equal(runner.calls[0].env.JIRA_EMAIL, undefined);
  assert.equal(runner.calls[0].env.MY_JIRA_TOKEN, undefined);
  assert.ok(runner.calls[0].env.PATH);
});

test("a disputed acceptance test: the tester settles it (Job 3), then the implementer runs again", async () => {
  const disputed = "---\nfrom: implementer\nverdict: blocked\ndisputes: tests\nat: 2026-12-14\nstate: in_progress\n---\n## Summary\nThe assertion is wrong.\n";
  const r = repo([["F-001-a", card("F-001", { state: "in_progress", priority: 1, acceptance_tests: ["test/a.test.js"], acceptance_commit: "abc", approvals: ["ready 2026-12-01"] }), {
    "01-owner.md": "---\nfrom: owner\nverdict: forward\nat: 2026-12-14\n---\n## Summary\nApproved: backlog → ready. (From the board.)\n",
    "02-implementer.md": disputed,
  }]]);
  const dir = join(r.root, "backlog/F-001-a/handoffs");
  const runner = fake(({ role }) => {
    if (role === "tester") {
      writeFileSync(join(dir, "03-tester.md"), "---\nfrom: tester\nverdict: forward\nat: 2026-12-14\n---\n## Summary\nSettled the disputed test: fixed.\n");
      return { value: { verdict: "forward", summary: "Settled the disputed test: fixed." } };
    }
    return { value: { verdict: "blocked", summary: "blocked on a decision" } };
  });
  const report = await runOnce({ root: r.root, runner, log: quiet });
  assert.deepEqual(runner.calls.map((c) => c.role), ["tester", "implementer"]);
  assert.match(runner.calls[0].task, /Job 3: settle the acceptance test the implementer disputes on story F-001/);
  assert.ok(report.steps.some((s) => /F-001 tester \(disputed test\): forward/.test(s)));
  assert.equal(r.read("F-001-a").state, "in_progress");
});

test("a tester step that does not finish on a dispute stops the build", async () => {
  const r = repo([["F-001-a", card("F-001", { state: "in_progress", priority: 1, acceptance_tests: ["test/a.test.js"], acceptance_commit: "abc", approvals: ["ready 2026-12-01"] }), {
    "01-implementer.md": "---\nfrom: implementer\nverdict: blocked\ndisputes: tests\nat: 2026-12-14\n---\n## Summary\nWrong.\n",
  }]]);
  const runner = fake(() => ({ value: null, problem: "cut off" }));
  await runOnce({ root: r.root, runner, log: quiet });
  assert.deepEqual(runner.calls.map((c) => c.role), ["tester"]);
});

test("loop.env reaches every step over the shell's environment, but not the Jira credentials", async () => {
  const r = repo([["F-002-b", card("F-002", { priority: 2 })]], { loop: { env: { LOOP_DB: "loop-db", JIRA_EMAIL: "x@example.com", MY_TOKEN: "t" } }, jira: { tokenEnv: "MY_TOKEN" } });
  const runner = fake(() => ({ value: { verdict: "forward", summary: "refined" } }));
  const saved = process.env.LOOP_DB;
  process.env.LOOP_DB = "my-db";
  try { await runOnce({ root: r.root, runner, log: quiet }); }
  finally { if (saved === undefined) delete process.env.LOOP_DB; else process.env.LOOP_DB = saved; }
  assert.equal(runner.calls[0].env.LOOP_DB, "loop-db");
  assert.equal(runner.calls[0].env.JIRA_EMAIL, undefined);
  assert.equal(runner.calls[0].env.MY_TOKEN, undefined);
  assert.ok(runner.calls[0].env.PATH);
});
