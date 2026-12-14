// Human gates on agent steps (config humanGates, docs/loop.md): the agent's move is recorded and the
// card waits in its state for the human, who passes it or sends it back through the usual doors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { GATEABLE, parseCard, project, serializeCard } from "../src/core.mjs";
import { runOnce } from "../src/run.mjs";
import { createClient } from "../src/jira/client.mjs";
import { adfToText, gateRoutes, managedLabels, needsLabel } from "../src/jira/map.mjs";
import { checkSetup, syncOnce } from "../src/jira/sync.mjs";
import { DEFAULTS } from "../src/config.mjs";
import { EDGES } from "../src/core.mjs";
import { fakeJira } from "./fake-jira.mjs";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(PKG, "bin", "sdlc.mjs");
const GATES = {
  "review>testing": { label: "Human code review", holdsSlot: true },
  "testing>demo": { label: "Human testing", holdsSlot: true },
};

function card(id, fields = {}) {
  const meta = { id, title: `Card ${id}`, type: "feature", parent: "", state: "refinement", priority: "", size: "M",
    areas: [], decisions: [], waiting_on: [], after: [], needs: "", attempts: 0, acceptance_tests: [], acceptance_commit: "",
    feature_context: "", approvals: [], ...fields };
  return serializeCard({ meta, body: "## Why\nBecause.\n\n## Acceptance criteria\n- [ ] AC-1: it works\n" });
}
const handoff = (from, verdict = "forward", summary = "Done.", evidence = "- ran the tests") =>
  `---\nfrom: ${from}\nverdict: ${verdict}\nat: 2026-12-01\n---\n## Summary\n${summary}\n\n## Evidence\n${evidence}\n`;

function repo(cards, config = { humanGates: GATES }) {
  const root = mkdtempSync(join(tmpdir(), "sdlc-hg-"));
  writeFileSync(join(root, "sdlc.config.json"), JSON.stringify(config, null, 2));
  writeFileSync(join(root, ".gitignore"), ".sdlc/\nbacklog/board.html\n");
  mkdirSync(join(root, "backlog"), { recursive: true });
  for (const [folder, text, handoffs = {}] of cards) {
    mkdirSync(join(root, "backlog", folder, "handoffs"), { recursive: true });
    writeFileSync(join(root, "backlog", folder, "card.md"), text);
    for (const [n, h] of Object.entries(handoffs)) writeFileSync(join(root, "backlog", folder, "handoffs", n), h);
  }
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "sdlc/loop");
  git("config", "user.email", "t@example.com"); git("config", "user.name", "t");
  git("add", "-A"); git("commit", "-q", "-m", "cards");
  const env = { ...process.env, SDLC_NO_RUN: "1" };
  delete env.SDLC_ROOT;
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: "utf8", env });
  const read = (folder) => parseCard(readFileSync(join(root, "backlog", folder, "card.md"), "utf8")).meta;
  return { root, git, run, read, p: () => project(root) };
}

async function served(cards, config) {
  const r = repo(cards, config);
  const token = "t".repeat(64);
  const started = [];
  const server = await r.p().boardServer({ token, onRun: (id) => { started.push(id); return `the loop has started on ${id}`; } });
  const base = `http://127.0.0.1:${server.address().port}`;
  const gate = (body) => fetch(`${base}/gate`, { method: "POST",
    headers: { "content-type": "application/json", "x-board-token": token, origin: base }, body: JSON.stringify(body) })
    .then(async (res) => ({ status: res.status, body: await res.json() }));
  return { ...r, server, base, gate, started };
}

const H = "backlog/F-001-a/handoffs";
const inReview = (fields = {}) => ["F-001-a", card("F-001", { state: "review", priority: 1, approvals: ["ready 2026-12-01"], ...fields }),
  { "01-reviewer.md": handoff("reviewer", "forward", "No story findings; one gap filed as F-001.2.") }];
const heldInReview = (fields = {}) => inReview({ needs: "human:review>testing", ...fields });

// ── Config ──

test("only the reviewer's and the tester's forward moves can be gated, and a bad humanGates fails at load", () => {
  assert.deepEqual(GATEABLE, ["review>testing", "testing>demo"]);
  const load = (humanGates) => () => repo([], { humanGates }).p();
  assert.throws(load({ "review>done": {} }), /humanGates: "review>done" is not an edge of the graph.*gateable: review>testing, testing>demo/);
  assert.throws(load({ "review>in_progress": {} }), /"review>in_progress" is a send-back; send-backs are never gated/);
  assert.throws(load({ "demo>accepted": {} }), /"demo>accepted" is already the human's gate/);
  assert.throws(load({ "in_progress>review": {} }), /belongs to implementer, but only an agent's forward move with a send-back beside it/);
  assert.throws(load({ "review>testing": { label: "x", holdSlot: false } }), /unknown setting holdSlot/);
  assert.throws(load({ "review>testing": { holdsSlot: "yes" } }), /holdsSlot must be true or false/);
  assert.throws(load({ "review>testing": { label: " " } }), /label must be a non-empty string/);
  assert.throws(load([]), /must be an object/);
  // The CLI says so too, without a stack trace.
  const r = repo([], { humanGates: { "review>in_progress": {} } });
  const out = r.run("list");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /^sdlc: humanGates: "review>in_progress" is a send-back/);
  assert.deepEqual(repo([], {}).p().config.humanGates, {}, "off by default");
  assert.deepEqual(repo([], { humanGates: { "testing>demo": {} } }).p().config.humanGates, { "testing>demo": { label: "Human testing", holdsSlot: true } });
});

test("the example project turns both gates on", () => {
  const c = project(join(PKG, "examples", "todo-app")).config;
  assert.deepEqual(c.humanGates, GATES);
});

// ── The agent's move ──

test("a gated reviewer forward leaves the card in Review waiting for the human, with the handoff recorded", () => {
  const r = repo([inReview()]);
  const out = r.run("move", "F-001", "testing", "--by", "reviewer", "--handoff", `${H}/01-reviewer.md`);
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /F-001: waits for Human code review before review → testing/);
  const m = r.read("F-001-a");
  assert.deepEqual([m.state, m.needs, m.attempts], ["review", "human:review>testing", 0]);
  assert.match(r.git("log", "-1", "--format=%B"), /F-001: review → testing waits for Human code review\n\nAgent-Role: reviewer/);
  const shown = JSON.parse(r.run("show", "F-001", "--json").stdout);
  assert.deepEqual(shown.gate, { edge: "review>testing", from: "review", to: "testing", label: "Human code review", holdsSlot: true });
  assert.equal(shown.handoffs.at(-1).from, "reviewer");
  assert.match(r.run("list").stdout, /F-001 .*\(waits for Human code review\)/);
});

test("an ungated config moves the reviewer's forward straight to Testing, as before", () => {
  const r = repo([inReview()], {});
  assert.equal(r.run("move", "F-001", "testing", "--by", "reviewer", "--handoff", `${H}/01-reviewer.md`).status, 0);
  assert.deepEqual([r.read("F-001-a").state, r.read("F-001-a").needs], ["testing", ""]);
  // Only the gated edge is held: with Testing → Demo gated alone, Review → Testing still moves.
  const r2 = repo([inReview()], { humanGates: { "testing>demo": { label: "Human testing" } } });
  assert.equal(r2.run("move", "F-001", "testing", "--by", "reviewer", "--handoff", `${H}/01-reviewer.md`).status, 0);
  assert.equal(r2.read("F-001-a").state, "testing");
});

test("send-backs are never gated: the reviewer's send-back moves to In progress", () => {
  const r = repo([["F-001-a", card("F-001", { state: "review" }), { "01-reviewer.md": handoff("reviewer", "send_back", "AC-1 fails.") }]]);
  assert.equal(r.run("move", "F-001", "in_progress", "--by", "reviewer", "--handoff", `${H}/01-reviewer.md`).status, 0);
  assert.deepEqual([r.read("F-001-a").state, r.read("F-001-a").attempts], ["in_progress", 1]);
});

test("no agent passes a human gate: approve needs a terminal, and every agent move on a held card is refused", () => {
  const r = repo([["F-001-a", card("F-001", { state: "review", needs: "human:review>testing" }), {
    "01-reviewer.md": handoff("reviewer"), "02-reviewer.md": handoff("reviewer", "send_back", "changed my mind"),
  }]]);
  assert.match(r.run("approve", "F-001").stderr, /interactive terminal/);
  assert.match(r.run("approve", "F-001", "--reject", "no").stderr, /interactive terminal/);
  assert.match(r.run("move", "F-001", "in_progress", "--by", "reviewer", "--handoff", `${H}/02-reviewer.md`).stderr,
    /F-001 waits for Human code review \(review → testing\); only the owner passes it/);
  assert.match(r.run("move", "F-001", "testing", "--by", "reviewer", "--handoff", `${H}/01-reviewer.md`).stderr, /waits for Human code review/);
  assert.match(r.run("move", "F-001", "testing", "--by", "owner", "--handoff", `${H}/01-reviewer.md`).stderr, /waits for Human code review/);
  assert.match(r.run("unstick", "F-001", "retry", "--reason", "x").stderr, /interactive terminal/);
  assert.throws(() => r.p().unstickTarget(r.p().loadCards()[0], "retry", "x"), /not waiting for you to unstick it/);
  assert.match(r.run("serve").stderr, /interactive terminal/);
  const m = r.read("F-001-a");
  assert.deepEqual([m.state, m.needs], ["review", "human:review>testing"]);
});

// ── The human's call ──

test("approving at the gate makes the held move with a human handoff, clears needs, and starts a run", async () => {
  const b = await served([heldInReview()]);
  try {
    const res = await b.gate({ id: "F-001", from: "review", action: "approve" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.message, /F-001: review → testing \(Human code review\); the loop has started on F-001/);
    const m = b.read("F-001-a");
    assert.deepEqual([m.state, m.needs], ["testing", ""]);
    assert.match(m.approvals.at(-1), /^testing \d{4}-\d{2}-\d{2}$/);
    const h = readFileSync(join(b.root, H, "02-owner.md"), "utf8");
    assert.match(h, /verdict: forward/);
    assert.match(h, /Approved: review → testing\. \(From the board, at Human code review\.\)/);
    assert.deepEqual(b.started, ["F-001"]);
    assert.match(b.git("log", "-1", "--format=%B"), /F-001: review → testing\n\nAgent-Role: owner/);
  } finally { b.server.close(); }
});

test("sending back at the gate needs a reason, goes to In progress, and counts toward the send-back limit", async () => {
  const b = await served([heldInReview({ attempts: 1 })]);
  try {
    assert.match((await b.gate({ id: "F-001", from: "review", action: "reject", reason: "  " })).body.error, /needs a reason/);
    assert.equal(b.read("F-001-a").state, "review");
    const res = await b.gate({ id: "F-001", from: "review", action: "reject", reason: "the retry loop never ends on a 500" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = b.read("F-001-a");
    assert.deepEqual([m.state, m.needs, m.attempts], ["in_progress", "", 2]);
    assert.match(readFileSync(join(b.root, H, "02-owner.md"), "utf8"), /verdict: send_back[\s\S]*Sent back: the retry loop never ends on a 500 \(From the board, at Human code review\.\)/);
    assert.deepEqual(b.started, ["F-001"]);
  } finally { b.server.close(); }
});

test("a send-back at the gate that reaches the limit flags the story for the human, as an agent's does", async () => {
  const b = await served([heldInReview({ attempts: 2 }), ["F-002-b", card("F-002", { state: "ready", priority: 2, size: "S", approvals: ["ready 2026-12-01"] })]]);
  try {
    const res = await b.gate({ id: "F-001", from: "review", action: "reject", reason: "same finding again" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.match(res.body.message, /F-001 has been sent back 2 times; flagged for the owner instead: unstick it/);
    const m = b.read("F-001-a");
    assert.deepEqual([m.state, m.needs, m.attempts], ["review", "owner", 2]);
    assert.deepEqual(b.started, [], "a flagged story starts no run");
    const n = b.p().next();
    assert.equal(n.build, null);
    assert.match(n.note, /F-001 waits for the owner: sent back too often/);
    // The usual way out works from here.
    assert.equal((await b.gate({ id: "F-001", from: "review", action: "unstick", choice: "retry", reason: "try option b" })).status, 200);
    assert.equal(b.read("F-001-a").state, "in_progress");
  } finally { b.server.close(); }
});

test("Testing → Demo is gated the same way: held after the tester's forward, then passed or sent back", async () => {
  const b = await served([
    ["F-001-a", card("F-001", { state: "testing", priority: 1, approvals: ["ready 2026-12-01"] }),
      { "01-tester.md": handoff("tester", "forward", "Every criterion met.", "- AC-1: met; test/x.test.js passes") }],
    ["F-003-c", card("F-003", { state: "testing", priority: 3, approvals: ["ready 2026-12-01"] }),
      { "01-tester.md": handoff("tester", "forward", "Every criterion met.") }],
  ]);
  try {
    for (const [id, folder] of [["F-001", "F-001-a"], ["F-003", "F-003-c"]]) {
      const out = b.run("move", id, "demo", "--by", "tester", "--handoff", `backlog/${folder}/handoffs/01-tester.md`);
      assert.equal(out.status, 0, out.stderr);
      assert.match(out.stdout, /waits for Human testing before testing → demo/);
      assert.deepEqual([b.read(folder).state, b.read(folder).needs], ["testing", "human:testing>demo"]);
    }
    // The board shows what to read: the tester's evidence.
    const data = await (await fetch(`${b.base}/data`)).json();
    const c = data.cards.find((k) => k.id === "F-001");
    assert.equal(c.gate.label, "Human testing");
    assert.equal(c.gate.handoff.from, "tester");
    assert.match(c.gate.handoff.evidence, /AC-1: met/);
    assert.equal((await b.gate({ id: "F-001", from: "testing", action: "approve" })).status, 200);
    assert.deepEqual([b.read("F-001-a").state, b.read("F-001-a").needs], ["demo", ""]);
    assert.equal((await b.gate({ id: "F-003", from: "testing", action: "reject", reason: "AC-1 only shown on an empty list" })).status, 200);
    assert.deepEqual([b.read("F-003-c").state, b.read("F-003-c").attempts], ["in_progress", 1]);
    assert.deepEqual(b.started, ["F-001", "F-003"]);
  } finally { b.server.close(); }
});

test("the board gives the review gate the story's commit range and the reviewer's summary", async () => {
  const r = repo([["F-001-a", card("F-001", { state: "ready", priority: 1, size: "S", approvals: ["ready 2026-12-01"] })]]);
  const p = r.p();
  p.start("F-001");
  const startSha = r.git("rev-parse", "--short", "HEAD");
  writeFileSync(join(r.root, "code.js"), "export const x = 1;\n");
  r.git("add", "-A"); r.git("commit", "-q", "-m", "F-001: build");
  // Straight to Review for the test (the implementer's move needs the gates).
  const c = p.loadCards()[0];
  c.meta.state = "review"; p.saveCard(c);
  writeFileSync(join(r.root, H, "02-reviewer.md"), handoff("reviewer", "forward", "Read every changed line; nothing for the story."));
  r.git("add", "-A"); r.git("commit", "-q", "-m", "F-001: review");
  assert.equal(r.run("move", "F-001", "testing", "--by", "reviewer", "--handoff", `${H}/02-reviewer.md`).status, 0);
  const g = r.p().boardData().cards[0].gate;
  assert.equal(g.label, "Human code review");
  assert.equal(g.range.story, `${startSha}..HEAD`);
  assert.equal(g.range.round, null);
  assert.equal(g.handoff.summary, "Read every changed line; nothing for the story.");
  // The served page carries the chip and the panel's code.
  const html = readFileSync(r.p().board(join(r.root, "b.html")), "utf8");
  assert.match(html, /"gate":\{"edge":"review>testing"/);
  assert.match(html, /function gatePanel/);
});

// ── The build slot ──

test("holdsSlot true: a card waiting at the gate holds the build slot, so no Ready story starts", () => {
  const r = repo([heldInReview(), ["F-002-b", card("F-002", { state: "ready", priority: 2, size: "S", approvals: ["ready 2026-12-01"] })]]);
  const n = JSON.parse(r.run("next").stdout);
  assert.equal(n.build, null);
  assert.match(n.note, /F-001 waits for Human code review: the owner passes it or sends it back/);
  assert.match(r.run("start", "F-002").stderr, /F-001 already being built/);
});

test("holdsSlot false: a card waiting at the gate does not hold the slot, like Demo", () => {
  const r = repo([heldInReview(), ["F-002-b", card("F-002", { state: "ready", priority: 2, size: "S", approvals: ["ready 2026-12-01"] })]],
    { humanGates: { "review>testing": { label: "Human code review", holdsSlot: false } } });
  const n = JSON.parse(r.run("next").stdout);
  assert.deepEqual(n.build, { id: "F-002", state: "ready" });
  assert.match(n.note, /F-001 waits for Human code review \(not holding the build slot\)/);
  assert.equal(r.run("start", "F-002").status, 0);
  assert.equal(r.read("F-002-b").state, "in_progress");
});

// ── The orchestrator ──

function fake(answer) {
  const calls = [];
  return { calls, runStep: async (step) => { calls.push(step); return answer(step, calls.length); } };
}

test("the orchestrator stops on a card held at a human gate with a note, and does not rerun the agent", async () => {
  const r = repo([["F-001-a", card("F-001", { state: "review", priority: 1, approvals: ["ready 2026-12-01"] })]]);
  const runner = fake(({ role }) => {
    if (role === "code-reviewer") return { value: { findings: [] } };
    if (role === "review-lead") {
      // The lead does what its prompt says: a handoff, then the move.
      const p = project(r.root);
      const path = p.newHandoff("F-001", "reviewer", "forward");
      writeFileSync(path, readFileSync(path, "utf8").replace("## Summary\n", "## Summary\nNo findings survived.\n"));
      return { value: { verdict: "forward", summary: p.move("F-001", "testing", { by: "reviewer", handoff: path }) } };
    }
    return { value: { verdict: "forward", summary: `${role} ran` } };
  });
  const report = await runOnce({ root: r.root, runner, log: () => {} });
  assert.deepEqual(runner.calls.map((c) => c.role), ["code-reviewer", "review-lead"], "the tester is not run, and the lead not run again");
  assert.ok(report.steps.some((s) => /^F-001 review: forward — F-001: waits for Human code review/.test(s)));
  assert.ok(report.steps.includes(`F-001 waits for Human code review (review → testing): npx sdlc approve F-001 [--reject "<why>"], or the board`));
  assert.deepEqual([r.read("F-001-a").state, r.read("F-001-a").needs], ["review", "human:review>testing"]);
  // The next run does nothing for it and says why.
  const again = fake(() => ({ value: { verdict: "forward", summary: "x" } }));
  const r2 = await runOnce({ root: r.root, runner: again, log: () => {} });
  assert.deepEqual(again.calls, []);
  assert.ok(r2.steps.some((s) => /F-001 waits for Human code review: the owner passes it or sends it back/.test(s)));
});

// ── Jira ──

const jiraConfig = (fake, over = {}, gates = GATES) => ({ humanGates: gates, jira: {
  enabled: true, site: fake.url, project: "DEMO", fields: { flagged: "customfield_10021" }, ...over } });
const clientFor = (fake) => createClient({ site: fake.url, email: "sync@example.com", token: "not-a-real-token", sleep: async () => {} });
const pass = (r, fake) => syncOnce({ project: r.p(), client: clientFor(fake) });
const comments = (fake, key) => fake.issues.get(key).comments.map((c) => adfToText(c.body));

test("Jira: the needs label is a slug of the gate's label, and gate routes name the human gates", () => {
  assert.equal(needsLabel("Human code review"), "sdlc:needs-human-code-review");
  assert.deepEqual(managedLabels({ state: "review", areas: [] }, DEFAULTS.jira, { label: "Human code review" }), ["sdlc:needs-human-code-review", "sdlc:review"]);
  const routes = gateRoutes(EDGES, DEFAULTS.jira, { ...GATES, "testing>demo": { label: "Human testing", jiraStatus: "Human Testing" } });
  assert.ok(routes.byLabel.includes("review → testing (Human code review)"));
  assert.ok(routes.byStatus.includes("testing → demo (Human testing)"));
});

test("Jira: a card waiting at a human gate gets the label, the flag and one comment; with allowGates off, passing it there is refused", async () => {
  const fake = await fakeJira();
  try {
    const r = repo([heldInReview()], jiraConfig(fake));
    await pass(r, fake);
    await pass(r, fake);
    const key = r.p().loadCards()[0].meta.jira;
    const issue = fake.issues.get(key);
    assert.deepEqual(issue.fields.labels, ["sdlc:needs-human-code-review", "sdlc:review"]);
    assert.deepEqual(issue.fields.customfield_10021, [{ value: "Impediment" }]);
    const asks = comments(fake, key).filter((t) => /waits for Human code review/.test(t));
    assert.equal(asks.length, 1);
    assert.match(asks[0], /F-001 waits for Human code review \(sdlc:needs-human-code-review\)/);
    assert.match(asks[0], /01-reviewer\.md \(reviewer, forward\): No story findings/);
    // Passing it from Jira, with gates from Jira off: refused and put back.
    fake.personEdit(key, { labels: ["sdlc:testing"] });
    const report = await pass(r, fake);
    assert.match(report.refused[0], /review → testing is the owner's gate, and gates from Jira are off/);
    assert.deepEqual([r.read("F-001-a").state, r.read("F-001-a").needs], ["review", "human:review>testing"]);
    assert.deepEqual(fake.issues.get(key).fields.labels, ["sdlc:needs-human-code-review", "sdlc:review"]);
  } finally { await fake.close(); }
});

test("Jira: with allowGates on, the label passes the gate, and the flag and needs label clear", async () => {
  const fake = await fakeJira();
  try {
    const r = repo([heldInReview()], jiraConfig(fake, { allowGates: true }));
    await pass(r, fake);
    const key = r.p().loadCards()[0].meta.jira;
    fake.personEdit(key, { labels: ["sdlc:testing"] });
    const report = await pass(r, fake);
    assert.equal(report.gates.length, 1, JSON.stringify(report));
    const m = r.read("F-001-a");
    assert.deepEqual([m.state, m.needs], ["testing", ""]);
    assert.match(readFileSync(join(r.root, H, "02-owner.md"), "utf8"), /Approved: review → testing\. \(From Jira, by Pat Example, at Human code review\.\)/);
    assert.deepEqual(fake.issues.get(key).fields.labels, ["sdlc:testing"]);
    assert.equal(fake.issues.get(key).fields.customfield_10021, null);
  } finally { await fake.close(); }
});

test("Jira: a gate mapped to its own status shows there; moving it on passes the gate, moving it back with a comment sends it back", async () => {
  const fake = await fakeJira({ extraStatuses: ["Human Review"] });
  try {
    const gates = { "review>testing": { label: "Human code review", jiraStatus: "Human Review" } };
    const r = repo([heldInReview(), ["F-002-b", card("F-002", { state: "review", priority: 2, needs: "human:review>testing", approvals: ["ready 2026-12-01"] }),
      { "01-reviewer.md": handoff("reviewer") }]], jiraConfig(fake, { allowGates: true }, gates));
    await pass(r, fake);
    const k1 = r.p().loadCards().find((c) => c.meta.id === "F-001").meta.jira;
    const k2 = r.p().loadCards().find((c) => c.meta.id === "F-002").meta.jira;
    assert.equal(fake.issues.get(k1).fields.status.name, "Human Review");
    fake.personTransition(k1, "In Review");
    fake.personComment(k2, "The parser drops the last row.");
    fake.personTransition(k2, "In Progress");
    const report = await pass(r, fake);
    assert.equal(report.gates.length, 2, JSON.stringify(report));
    assert.deepEqual([r.read("F-001-a").state, r.read("F-001-a").needs], ["testing", ""]);
    assert.deepEqual([r.read("F-002-b").state, r.read("F-002-b").attempts], ["in_progress", 1]);
    assert.equal(fake.issues.get(k1).fields.status.name, "In Review");
    // jira check finds the status, and names one that is missing.
    const ok = await checkSetup({ config: r.p().config, client: clientFor(fake) });
    assert.ok(ok.lines.some((l) => /human gate review>testing \(Human code review\): status "Human Review" is in the Story workflow/.test(l)));
    const bad = repo([], jiraConfig(fake, {}, { "testing>demo": { label: "Human testing", jiraStatus: "QA Sign-off" } }));
    const out = await checkSetup({ config: bad.p().config, client: clientFor(fake) });
    assert.ok(out.missing.some((m) => /status "QA Sign-off" \(for the human gate testing>demo, Human testing\) is not in the Story workflow/.test(m)));
  } finally { await fake.close(); }
});
