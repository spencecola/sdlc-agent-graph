// The build loop's graph is only a check if it refuses. Each test runs the real CLI against a
// throwaway git repo holding a handful of cards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCard, project, serializeCard } from "../src/core.mjs";

const PKG = join(dirname(fileURLToPath(import.meta.url)), "..");
const BIN = join(PKG, "bin", "sdlc.mjs");
const OWNER = "owner";

function card(id, fields = {}, body = "## Why\nBecause.\n\n## Acceptance criteria\n- [ ] AC-1: it works\n") {
  const meta = { id, title: `Card ${id}`, type: "feature", parent: "", state: "refinement", priority: "", size: "M",
    milestone: "", areas: [], decisions: [], waiting_on: [], after: [], needs: "", attempts: 0, acceptance_tests: [],
    acceptance_commit: "", feature_context: "", approvals: [], updated: "2026-11-18", ...fields };
  return serializeCard({ meta, body });
}

function repo(cards, { branch = "sdlc/loop", config } = {}) {
  const root = mkdtempSync(join(tmpdir(), "sdlc-"));
  if (config) writeFileSync(join(root, "sdlc.config.json"), JSON.stringify(config, null, 2));
  for (const [folder, text, handoffs = {}] of cards) {
    mkdirSync(join(root, "backlog", folder, "handoffs"), { recursive: true });
    writeFileSync(join(root, "backlog", folder, "card.md"), text);
    for (const [name, h] of Object.entries(handoffs)) writeFileSync(join(root, "backlog", folder, "handoffs", name), h);
  }
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", branch);
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "base");
  git("config", "user.email", "t@t"); git("config", "user.name", "t");
  git("add", "-A"); git("commit", "-q", "-m", "cards");
  const env = { ...process.env, SDLC_NO_RUN: "1" };
  delete env.SDLC_ROOT;
  const run = (...a) => spawnSync(process.execPath, [BIN, ...a], { cwd: root, encoding: "utf8", env });
  const read = (folder) => parseCard(readFileSync(join(root, "backlog", folder, "card.md"), "utf8")).meta;
  return { root, run, read, git };
}

const handoff = (from, verdict = "forward", summary = "Done.") =>
  `---\nfrom: ${from}\nverdict: ${verdict}\nat: 2026-11-18\n---\n## Summary\n${summary}\n`;

test("a card's frontmatter survives a round trip", () => {
  const text = card("F-001", { areas: ["src/db", "src/api"], priority: 2 });
  const parsed = parseCard(text);
  assert.deepEqual(parsed.meta.areas, ["src/db", "src/api"]);
  assert.equal(parsed.meta.priority, 2);
  assert.equal(serializeCard(parsed), text);
});

test("refuses a move that is not an edge of the graph", () => {
  const r = repo([["F-001-a", card("F-001"), { "01-planner.md": handoff("planner") }]]);
  const out = r.run("move", "F-001", "in_progress", "--by", "planner", "--handoff", "backlog/F-001-a/handoffs/01-planner.md");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /not an edge/);
  assert.equal(r.read("F-001-a").state, "refinement");
});

test("refuses a move by a role that does not own it, and a handoff from another role", () => {
  const r = repo([["F-001-a", card("F-001"), { "01-refiner.md": handoff("refiner") }]]);
  const h = "backlog/F-001-a/handoffs/01-refiner.md";
  assert.match(r.run("move", "F-001", "backlog", "--by", "refiner", "--handoff", h).stderr, /belongs to planner/);
  assert.match(r.run("move", "F-001", "backlog", "--by", "planner", "--handoff", h).stderr, /from refiner, not planner/);
  assert.match(r.run("move", "F-001", "backlog", "--by", "planner").stderr, /--handoff/);
  assert.equal(r.read("F-001-a").state, "refinement");
});

test("refuses a forward move on a send-back handoff, and a handoff with no summary", () => {
  const r = repo([["F-001-a", card("F-001", { state: "review" }), { "01-reviewer.md": handoff("reviewer", "send_back"), "02-reviewer.md": handoff("reviewer", "forward", "") }]]);
  assert.match(r.run("move", "F-001", "testing", "--by", "reviewer", "--handoff", "backlog/F-001-a/handoffs/01-reviewer.md").stderr, /not the latest/);
  assert.match(r.run("move", "F-001", "testing", "--by", "reviewer", "--handoff", "backlog/F-001-a/handoffs/02-reviewer.md").stderr, /no summary/);
});

test("the human's gates cannot be moved through by an agent, nor approved without a terminal", () => {
  const r = repo([["F-001-a", card("F-001", { state: "demo", needs: "accept" }), { "01-demo.md": handoff("demo") }]]);
  assert.match(r.run("move", "F-001", "accepted", "--by", "demo", "--handoff", "backlog/F-001-a/handoffs/01-demo.md").stderr, /the owner's gate/);
  assert.match(r.run("approve", "F-001").stderr, /interactive terminal/);
  assert.equal(r.read("F-001-a").state, "demo");
});

test("a third send-back is refused and the card is flagged for the human", () => {
  const r = repo([["F-001-a", card("F-001", { state: "review", attempts: 2 }), { "01-reviewer.md": handoff("reviewer", "send_back") }]]);
  const out = r.run("move", "F-001", "in_progress", "--by", "reviewer", "--handoff", "backlog/F-001-a/handoffs/01-reviewer.md");
  assert.equal(out.status, 3);
  const m = r.read("F-001-a");
  assert.equal(m.state, "review");
  assert.equal(m.needs, OWNER);
  assert.equal(m.attempts, 2);
});

test("a send-back within the limit moves the card and counts it", () => {
  const r = repo([["F-001-a", card("F-001", { state: "testing", attempts: 1 }), { "01-tester.md": handoff("tester", "send_back") }]]);
  assert.equal(r.run("move", "F-001", "in_progress", "--by", "tester", "--handoff", "backlog/F-001-a/handoffs/01-tester.md").status, 0);
  assert.deepEqual([r.read("F-001-a").state, r.read("F-001-a").attempts], ["in_progress", 2]);
});

test("review is refused until the gates have passed on the commit being moved", () => {
  const r = repo([["F-001-a", card("F-001", { state: "in_progress" }), { "01-implementer.md": handoff("implementer") }]]);
  const h = "backlog/F-001-a/handoffs/01-implementer.md";
  assert.match(r.run("move", "F-001", "review", "--by", "implementer", "--handoff", h).stderr, /gates have not passed/);
  writeFileSync(join(r.root, "backlog/F-001-a/.gates.json"), JSON.stringify({ passed: true, sha: "0000000" }));
  assert.match(r.run("move", "F-001", "review", "--by", "implementer", "--handoff", h).stderr, /older commit/);
  writeFileSync(join(r.root, "backlog/F-001-a/.gates.json"), JSON.stringify({ passed: true, sha: r.git("rev-parse", "HEAD") }));
  // A handoff committed after the gates changes no code; code committed after them does.
  writeFileSync(join(r.root, "backlog/F-001-a/notes.md"), "handoff\n");
  r.git("add", "-A"); r.git("commit", "-q", "-m", "handoff");
  assert.equal(r.run("move", "F-001", "review", "--by", "implementer", "--handoff", h).status, 0);
});

test("one story is built at a time: start refuses while another is in In progress, Review or Testing", () => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "review" })],
    ["F-002-b", card("F-002", { state: "ready", approvals: ["ready 2026-11-18"] })],
  ]);
  assert.match(r.run("start", "F-002").stderr, /F-001 already being built/);
  assert.equal(r.read("F-002-b").state, "ready");
});

test("a story waiting on the human in Demo or Accepted does not hold the next one back", () => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "demo", needs: "accept" })],
    ["F-003-c", card("F-003", { state: "accepted", feature_context: "features/x.md" })],
    ["F-002-b", card("F-002", { state: "ready", priority: 1, approvals: ["ready 2026-11-18"] })],
  ]);
  assert.deepEqual(JSON.parse(r.run("next").stdout).build, { id: "F-002", state: "ready" });
  assert.equal(r.run("start", "F-002").status, 0);
  assert.equal(r.read("F-002-b").state, "in_progress");
});

test("start moves the top Ready story and commits the move on the loop branch", () => {
  const r = repo([["F-002-b", card("F-002", { state: "ready", approvals: ["ready 2026-11-18"] })]]);
  assert.equal(r.run("start", "F-002").status, 0);
  assert.equal(r.read("F-002-b").state, "in_progress");
  assert.match(r.git("log", "-1", "--format=%B"), /F-002: ready → in_progress[\s\S]*Agent-Role: dispatcher/);
  assert.ok(existsSync(join(r.root, "backlog/F-002-b/handoffs/01-dispatcher.md")));
});

test("nothing is committed off the loop branch", () => {
  const r = repo([["F-002-b", card("F-002", { state: "ready", approvals: ["ready 2026-11-18"] })]], { branch: "main" });
  const before = r.git("rev-parse", "HEAD");
  assert.equal(r.run("start", "F-002").status, 0);
  assert.equal(r.git("rev-parse", "HEAD"), before);
});

test("next: feature context first, then the story being built, the furthest along first", () => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "accepted" })],
    ["F-002-b", card("F-002", { state: "ready", priority: 1, approvals: ["ready 2026-11-18"] })],
    ["F-004-d", card("F-004", { state: "in_progress", priority: 1 })],
    ["F-005-e", card("F-005", { state: "testing", priority: 2 })],
  ]);
  const n = JSON.parse(r.run("next").stdout);
  assert.deepEqual(n.context, { id: "F-001", feature: "F-001" });
  assert.deepEqual(n.build, { id: "F-005", state: "testing" });
});

test("next: starts the highest-priority Ready story; refines free cards before ones waiting on someone", () => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "ready", priority: 2, approvals: ["ready x"] })],
    ["F-002-b", card("F-002", { state: "ready", priority: 1, approvals: ["ready x"] })],
    ["F-003-c", card("F-003", { waiting_on: [OWNER] })],
    ["F-004-d", card("F-004")],
    ["F-005-e", card("F-005"), { "01-refiner.md": handoff("refiner") }],
  ]);
  const n = JSON.parse(r.run("next").stdout);
  assert.deepEqual(n.build, { id: "F-002", state: "ready" });
  assert.deepEqual(n.refine, [{ action: "challenge", id: "F-005" }, { action: "refine", id: "F-004" }]);
});

test("next: a card the refiner marked blocked is skipped only while it still waits on someone", () => {
  const blocked = { "01-refiner.md": handoff("refiner", "blocked") };
  const waiting = repo([["F-001-a", card("F-001", { waiting_on: ["Q-7"] }), blocked]]);
  assert.deepEqual(JSON.parse(waiting.run("next").stdout).refine, []);
  const answered = repo([["F-001-a", card("F-001"), blocked]]);
  assert.deepEqual(JSON.parse(answered.run("next").stdout).refine, [{ action: "refine", id: "F-001" }]);
});

test("validate: past Backlog without approval, Ready while waiting, Done without context, and features that cite what does not exist", () => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "in_progress" })],
    ["F-002-b", card("F-002", { state: "ready", waiting_on: ["Q-1"], approvals: ["ready x"] })],
    ["F-003-c", card("F-003", { state: "done", approvals: ["ready x"] })],
  ]);
  mkdirSync(join(r.root, "features"));
  writeFileSync(join(r.root, "features/README.md"), "| x | y | [F-009](F-009-x.md) |\n");
  writeFileSync(join(r.root, "features/F-009-x.md"), "Lives in `src/nope/gone.ts`.\n");
  writeFileSync(join(r.root, "features/F-010-y.md"), "Nothing cited.\n");
  const out = r.run("validate");
  assert.equal(out.status, 1);
  for (const want of [/F-001: past Backlog without the owner's approval/, /F-002: reached ready while waiting on Q-1/,
    /F-003: done without a feature context file/, /F-009-x.md: cites src\/nope\/gone.ts/, /F-010-y.md: not listed/]) {
    assert.match(out.stderr, want);
  }
});

test("next: a story in Backlog is planned at its feature's priority", () => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "backlog", priority: 1 })],
    ["F-001.1-a", card("F-001.1", { type: "story", parent: "F-001", state: "backlog" })],
    ["F-002-b", card("F-002", { state: "backlog" })],
  ]);
  assert.deepEqual(JSON.parse(r.run("next").stdout).refine, [{ action: "plan", id: "F-001.1" }]);
});

test("refinement stops after three challenges and waits for the human's guidance", () => {
  const rounds = {};
  for (let i = 0; i < 3; i++) {
    rounds[`0${2 * i + 1}-refiner.md`] = handoff("refiner");
    rounds[`0${2 * i + 2}-planner.md`] = handoff("planner", "send_back");
  }
  const r = repo([["F-001-a", card("F-001"), rounds]]);
  const n = JSON.parse(r.run("next").stdout);
  assert.deepEqual([n.refine, n.stuck], [[], ["F-001"]]);
  writeFileSync(join(r.root, "backlog/F-001-a/handoffs/07-owner.md"), handoff(OWNER, "send_back", "Use the code, not the docs."));
  assert.deepEqual(JSON.parse(r.run("next").stdout).refine, [{ action: "refine", id: "F-001" }]);
});

test("two challenges still leave the card with the refiner", () => {
  const r = repo([["F-001-a", card("F-001"), { "01-refiner.md": handoff("refiner"), "02-planner.md": handoff("planner", "send_back"),
    "03-refiner.md": handoff("refiner"), "04-planner.md": handoff("planner", "send_back") }]]);
  assert.deepEqual(JSON.parse(r.run("next").stdout).refine, [{ action: "refine", id: "F-001" }]);
});

test("the board embeds every card, the next run's plan, and the human's name", () => {
  const r = repo([["F-001-a", card("F-001", { priority: 1 })]]);
  const out = r.run("board", "--out", join(r.root, "board.html"));
  assert.equal(out.status, 0, out.stderr);
  const html = readFileSync(join(r.root, "board.html"), "utf8");
  const data = JSON.parse(/let DATA = (.*);\n/.exec(html)[1]);
  assert.equal(data.cards[0].id, "F-001");
  assert.deepEqual(data.next.refine, [{ action: "refine", id: "F-001" }]);
  assert.deepEqual(data.config.human, { role: OWNER, name: "the owner" });
});

// ── The served board: dragging a card is the human's gate, and nothing else gets through ──

async function served(cards, opts) {
  const r = repo(cards, opts);
  const token = "t".repeat(64);
  const started = [];
  const server = await project(r.root).boardServer({ token, onRun: (id) => { started.push(id); return `the loop has started on ${id}`; } });
  const base = `http://127.0.0.1:${server.address().port}`;
  const gate = (body, { tok = token, origin = base } = {}) => fetch(`${base}/gate`, { method: "POST",
    headers: { "content-type": "application/json", "x-board-token": tok, ...(origin ? { origin } : {}) }, body: JSON.stringify(body) })
    .then(async (res) => ({ status: res.status, body: await res.json() }));
  return { ...r, server, base, gate, started };
}

test("serve refuses to start without a terminal, so no agent can open the gates", () => {
  const r = repo([["F-001-a", card("F-001")]]);
  const out = r.run("serve");
  assert.equal(out.status, 1);
  assert.match(out.stderr, /interactive terminal/);
});

test("the served board refuses a gate without the token or from another page, and changes nothing", async () => {
  const b = await served([["F-001-a", card("F-001", { state: "demo", needs: "accept" }), { "01-demo.md": handoff("demo") }]]);
  try {
    assert.equal((await b.gate({ id: "F-001", from: "demo", action: "approve" }, { tok: "x".repeat(64) })).status, 403);
    assert.equal((await b.gate({ id: "F-001", from: "demo", action: "approve" }, { origin: "https://evil.example" })).status, 403);
    assert.equal((await b.gate({ id: "F-001", from: "demo", action: "approve" }, { origin: null })).status, 403);
    assert.equal(b.read("F-001-a").state, "demo");
  } finally { b.server.close(); }
});

test("the served board offers only the human's moves, needs a reason to send back, and refuses a stale board", async () => {
  const b = await served([
    ["F-001-a", card("F-001", { state: "demo", needs: "accept" }), { "01-demo.md": handoff("demo") }],
    ["F-002-a", card("F-002", { state: "review" }), { "01-reviewer.md": handoff("reviewer") }],
    ["F-003-a", card("F-003", { state: "backlog" })],
  ]);
  try {
    assert.equal((await b.gate({ id: "F-002", from: "review", action: "approve" })).status, 400);
    assert.match((await b.gate({ id: "F-003", from: "backlog", action: "approve" })).body.error, /not asked/);
    assert.match((await b.gate({ id: "F-001", from: "demo", action: "reject", reason: "  " })).body.error, /reason/);
    assert.equal((await b.gate({ id: "F-001", from: "testing", action: "approve" })).status, 409);
    assert.deepEqual([b.read("F-001-a").state, b.read("F-002-a").state, b.read("F-003-a").state], ["demo", "review", "backlog"]);
    assert.deepEqual(b.started, [], "a refused move starts nothing");
  } finally { b.server.close(); }
});

test("a drop on the served board applies the gate as approve does, and commits the card alone", async () => {
  const b = await served([["F-001-a", card("F-001", { state: "demo", needs: "accept" }), { "01-demo.md": handoff("demo") }]]);
  try {
    writeFileSync(join(b.root, "work-in-progress.ts"), "// an agent's uncommitted code\n");
    b.git("add", "work-in-progress.ts");
    const res = await b.gate({ id: "F-001", from: "demo", action: "reject", reason: "the clock can step back" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = b.read("F-001-a");
    assert.deepEqual([m.state, m.attempts], ["in_progress", 1]);
    assert.deepEqual(b.started, ["F-001"], "sending a card back to In progress starts the loop");
    assert.match(res.body.message, /loop has started on F-001/);
    const h = readFileSync(join(b.root, "backlog/F-001-a/handoffs/02-owner.md"), "utf8");
    assert.match(h, /verdict: send_back/);
    assert.match(h, /Sent back: the clock can step back \(From the board\.\)/);
    assert.deepEqual(b.git("show", "--name-only", "--format=", "HEAD").split("\n").sort(),
      ["backlog/F-001-a/card.md", "backlog/F-001-a/handoffs/02-owner.md"]);
    assert.match(b.git("status", "--porcelain"), /^A  work-in-progress\.ts$/m, "the agent's staged work is left as it was");
  } finally { b.server.close(); }
});

test("an approval from the served board records it, as approve does", async () => {
  const b = await served([["F-001-a", card("F-001", { state: "backlog", needs: "approve-plan", type: "story", parent: "" }), { "01-planner.md": handoff("planner") }]]);
  try {
    assert.equal((await b.gate({ id: "F-001", from: "backlog", action: "approve" })).status, 200);
    const m = b.read("F-001-a");
    assert.equal(m.state, "ready");
    assert.equal(m.approvals.length, 1);
    assert.match(m.approvals[0], /^ready \d{4}-\d{2}-\d{2}$/);
    assert.deepEqual(b.started, ["F-001"], "a plan approved to Ready starts a run too");
  } finally { b.server.close(); }
});

test("the served board answers only at its own address", async () => {
  const b = await served([["F-001-a", card("F-001")]]);
  try {
    const { request } = await import("node:http");
    const status = await new Promise((ok) => request({ host: "127.0.0.1", port: b.server.address().port, path: "/data", headers: { host: "rebound.example:80" } },
      (res) => { res.resume(); ok(res.statusCode); }).end());
    assert.equal(status, 403);
    assert.equal((await fetch(`${b.base}/data`)).status, 200);
  } finally { b.server.close(); }
});

test("accepting a demo starts no run: what follows is the human's merge", async () => {
  const b = await served([["F-001-a", card("F-001", { state: "demo", needs: "accept" }), { "01-demo.md": handoff("demo") }]]);
  try {
    assert.equal((await b.gate({ id: "F-001", from: "demo", action: "approve" })).status, 200);
    assert.equal(b.read("F-001-a").state, "accepted");
    assert.deepEqual(b.started, []);
  } finally { b.server.close(); }
});

test("a demo cannot ask for acceptance without a screenshot, and the board serves only demo images", async () => {
  const b = await served([["F-001-a", card("F-001", { state: "demo" }), { "01-demo.md": handoff("demo") }]]);
  try {
    const h = "backlog/F-001-a/handoffs/01-demo.md";
    assert.match(b.run("request", "F-001", "accept", "--by", "demo", "--handoff", h).stderr, /needs a screenshot/);
    assert.equal(b.read("F-001-a").needs, "");
    mkdirSync(join(b.root, "backlog/F-001-a/demo"));
    writeFileSync(join(b.root, "backlog/F-001-a/demo/01-after.png"), "png");
    writeFileSync(join(b.root, "backlog/F-001-a/demo/notes.txt"), "secret");
    assert.equal(b.run("request", "F-001", "accept", "--by", "demo", "--handoff", h).status, 0);
    assert.equal(b.read("F-001-a").needs, "accept");
    const data = await (await fetch(`${b.base}/data`)).json();
    assert.deepEqual(data.cards[0].screenshots, ["01-after.png"]);
    const ok = await fetch(`${b.base}/shots/F-001-a/01-after.png`);
    assert.deepEqual([ok.status, ok.headers.get("content-type"), await ok.text()], [200, "image/png", "png"]);
    assert.equal((await fetch(`${b.base}/shots/F-001-a/notes.txt`)).status, 404);
    assert.equal((await fetch(`${b.base}/shots/F-001-a/..%2Fcard.md`)).status, 404);
    assert.equal((await fetch(`${b.base}/shots/..%2F..%2Fsrc/core.mjs`)).status, 404);
  } finally { b.server.close(); }
});

test("the board reads each working agent's last step from the activity file, and drops quiet ones", () => {
  const r = repo([["F-001-a", card("F-001")]]);
  const p = project(r.root);
  const now = Date.now();
  const at = (ms) => new Date(now - ms).toISOString();
  p.recordActivity("F-001.1", "a", { role: "implementer", text: "Run the db suite", at: at(60_000), waiting: true });
  p.recordActivity("F-002.1", "b", { role: "code-reviewer", text: "editing board.tsx", at: at(120_000), waiting: false });
  p.recordActivity("F-002.1", "c", { role: "verify: x", text: "reading a.ts", at: at(20 * 60_000), waiting: false });
  assert.deepEqual(p.activity(now), {
    "F-001.1": [{ role: "implementer", text: "Run the db suite", at: at(60_000), waiting: true }],
    "F-002.1": [{ role: "code-reviewer", text: "editing board.tsx", at: at(120_000) }],
  }, "a quiet agent is dropped after fifteen minutes");
  assert.deepEqual(Object.keys(p.activity(now + 16 * 60_000)), ["F-001.1"], "fifteen quiet minutes drop an agent, unless it waits on a command");
  assert.deepEqual(p.activity(now + 61 * 60_000), {}, "an hour drops even a waiting one");
  p.recordActivity("F-001.1", "a", null);
  assert.deepEqual(Object.keys(p.activity(now)), ["F-002.1"], "a finished step is removed");
  writeFileSync(join(p.stateDir, "activity.json"), "{ not json");
  assert.deepEqual(p.activity(now), {});
});

test("a story sent back twice is unstuck only by the human: another round, a new plan, or parked while the next one builds", async () => {
  const stuckCard = (id) => card(id, { state: "review", needs: OWNER, attempts: 2, priority: 1, size: "M" });
  const b = await served([
    ["F-001-a", stuckCard("F-001"), { "01-reviewer.md": handoff("reviewer", "send_back") }],
    ["F-002-a", stuckCard("F-002"), { "01-reviewer.md": handoff("reviewer", "send_back") }],
    ["F-003-a", stuckCard("F-003"), { "01-reviewer.md": handoff("reviewer", "send_back") }],
    ["F-004-a", card("F-004", { state: "review", attempts: 1 }), { "01-reviewer.md": handoff("reviewer") }],
    ["F-005-a", card("F-005", { state: "ready", priority: 2, size: "S", approvals: ["ready 2026-12-01"] })],
  ]);
  try {
    assert.match((await b.gate({ id: "F-004", from: "review", action: "unstick", choice: "retry", reason: "go" })).body.error, /not waiting for you/);
    assert.match((await b.gate({ id: "F-001", from: "review", action: "unstick", choice: "retry", reason: " " })).body.error, /guidance/);
    assert.match((await b.gate({ id: "F-001", from: "review", action: "unstick", choice: "delete", reason: "go" })).body.error, /retry, replan, park or tester/);
    assert.equal((await b.gate({ id: "F-001", from: "testing", action: "unstick", choice: "retry", reason: "go" })).status, 409);
    assert.deepEqual(b.started, [], "a refused unstick starts nothing");

    const retry = await b.gate({ id: "F-001", from: "review", action: "unstick", choice: "retry", reason: "keep only values the client changed" });
    assert.equal(retry.status, 200, JSON.stringify(retry.body));
    let m = b.read("F-001-a");
    assert.deepEqual([m.state, m.attempts, m.needs], ["in_progress", 0, ""]);
    assert.match(readFileSync(join(b.root, "backlog/F-001-a/handoffs/02-owner.md"), "utf8"), /verdict: send_back[\s\S]*Another round \(unstuck from review, from the board\): keep only values/);
    assert.deepEqual(b.git("show", "--name-only", "--format=", "HEAD").split("\n").sort(),
      ["backlog/F-001-a/card.md", "backlog/F-001-a/handoffs/02-owner.md"]);

    assert.equal((await b.gate({ id: "F-002", from: "review", action: "unstick", choice: "replan", reason: "the approach is wrong" })).status, 200);
    m = b.read("F-002-a");
    assert.deepEqual([m.state, m.needs], ["backlog", ""]);
    assert.match(readFileSync(join(b.root, "backlog/F-002-a/handoffs/02-owner.md"), "utf8"), /earlier attempt's code is on sdlc\/loop/);

    assert.equal((await b.gate({ id: "F-003", from: "review", action: "unstick", choice: "park", reason: "later" })).status, 200);
    m = b.read("F-003-a");
    assert.deepEqual([m.state, m.needs], ["backlog", "approve-plan"]);
    assert.deepEqual(b.started, ["F-001", "F-002", "F-003"], "every way out gives the loop work");
  } finally { b.server.close(); }
});

test("a re-planned story goes to the planner, a parked one waits on the human, and the next Ready story builds", async () => {
  const b = await served([
    ["F-001-a", card("F-001", { state: "review", needs: OWNER, attempts: 2, priority: 1, size: "M" }), { "01-reviewer.md": handoff("reviewer", "send_back") }],
    ["F-002-a", card("F-002", { state: "review", needs: OWNER, attempts: 2, priority: 1, size: "M" }), { "01-reviewer.md": handoff("reviewer", "send_back") }],
    ["F-005-a", card("F-005", { state: "ready", priority: 2, size: "S", approvals: ["ready 2026-12-01"] })],
  ]);
  try {
    assert.equal((await b.gate({ id: "F-001", from: "review", action: "unstick", choice: "replan", reason: "rethink" })).status, 200);
    assert.equal((await b.gate({ id: "F-002", from: "review", action: "unstick", choice: "park", reason: "later" })).status, 200);
    const n = JSON.parse(b.run("next").stdout);
    const cli = b.run("unstick", "F-001", "retry", "--reason", "go");
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /only from an interactive terminal/);
    assert.deepEqual(n.build, { id: "F-005", state: "ready" });
    assert.deepEqual(n.refine.map((r) => r.id), ["F-001"], "the re-planned story is planned; the parked one is not");
  } finally { b.server.close(); }
});

test("another round is allowed once per approved plan; stuck again, only re-plan or park are offered", async () => {
  const owner = (summary) => handoff(OWNER, "send_back", summary);
  const b = await served([
    ["F-001-a", card("F-001", { state: "review", needs: OWNER, attempts: 2, priority: 1, size: "M" }), {
      "01-owner.md": handoff(OWNER, "forward", "Approved: backlog → ready. (From the board.)"),
      "02-owner.md": owner("Another round (unstuck from review, from the board): try again"),
      "03-reviewer.md": handoff("reviewer", "send_back") }],
    ["F-002-a", card("F-002", { state: "review", needs: OWNER, attempts: 2, priority: 1, size: "M" }), {
      "01-owner.md": owner("Another round (unstuck from review, from the board): on the old plan"),
      "02-owner.md": handoff(OWNER, "forward", "Approved: backlog → ready. (From the board.)"),
      "03-reviewer.md": handoff("reviewer", "send_back") }],
  ]);
  try {
    assert.match((await b.gate({ id: "F-001", from: "review", action: "unstick", choice: "retry", reason: "again" })).body.error, /re-plan or park/);
    assert.equal(b.read("F-001-a").state, "review");
    const data = await (await fetch(`${b.base}/data`)).json();
    assert.equal(data.cards.find((c) => c.id === "F-001").retried, true, "the board hides Another round");
    assert.equal((await b.gate({ id: "F-002", from: "review", action: "unstick", choice: "retry", reason: "new plan, first retry" })).status, 200,
      "a round before the plan was approved again does not count");
    assert.equal((await b.gate({ id: "F-001", from: "review", action: "unstick", choice: "replan", reason: "the approach" })).status, 200);
  } finally { b.server.close(); }
});

test("a story is not built until the stories it builds on are accepted; it is still planned", () => {
  const ready = { state: "ready", size: "M", approvals: ["ready 2026-12-01"] };
  const r = repo([
    ["F-001-a", card("F-001", { state: "demo" })],
    ["F-002-a", card("F-002", { ...ready, priority: 1, after: ["F-001"] })],
    ["F-003-a", card("F-003", { ...ready, priority: 2 })],
    ["F-004-a", card("F-004", { state: "backlog", priority: 1, after: ["F-001"] })],
  ]);
  const n = JSON.parse(r.run("next").stdout);
  assert.deepEqual(n.build, { id: "F-003", state: "ready" }, "the higher-priority story waits for F-001");
  assert.deepEqual(n.refine.map((x) => x.id), ["F-004"], "a story that builds on another is still planned");
  const s = r.run("start", "F-002");
  assert.equal(s.status, 1);
  assert.match(s.stderr, /builds on F-001, not accepted yet/);
  const v = repo([["F-001-a", card("F-001", { state: "backlog", after: ["F-009"] })]]).run("validate");
  assert.match(v.stderr, /after F-009, which does not exist/);
});

test("a story started before what it builds on is accepted holds the slot until the human sends it back to Ready", async () => {
  const b = await served([
    ["F-001-a", card("F-001", { state: "backlog", priority: 1 })],
    ["F-002-a", card("F-002", { state: "in_progress", size: "M", priority: 1, after: ["F-001"], approvals: ["ready 2026-12-01"] }), { "01-dispatcher.md": handoff("dispatcher") }],
    ["F-003-a", card("F-003", { state: "ready", size: "S", priority: 2, approvals: ["ready 2026-12-01"] })],
  ]);
  try {
    let n = JSON.parse(b.run("next").stdout);
    assert.equal(n.build, null);
    assert.match(n.note, /F-002 started before F-001 was accepted/);
    const res = await b.gate({ id: "F-002", from: "in_progress", action: "reject", reason: "F-001 is being re-planned" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = b.read("F-002-a");
    assert.deepEqual([m.state, m.attempts ?? 0], ["ready", 0], "not yet is not a send-back");
    assert.deepEqual(b.started, ["F-002"]);
    n = JSON.parse(b.run("next").stdout);
    assert.deepEqual(n.build, { id: "F-003", state: "ready" });
  } finally { b.server.close(); }
});

test("a planner's commit takes its card, never the code a build beside it has in progress", () => {
  const r = repo([["F-001-a", card("F-001", { state: "backlog", priority: 1 })]]);
  writeFileSync(join(r.root, "app.ts"), "// the implementer's work in progress\n");
  writeFileSync(join(r.root, "backlog/F-001-a/handoffs/01-planner.md"), handoff("planner"));
  const c = r.run("commit", "F-001", "--by", "planner", "--message", "the plan");
  assert.equal(c.status, 0, c.stderr);
  assert.deepEqual(r.git("show", "--name-only", "--format=", "HEAD").split("\n"), ["backlog/F-001-a/handoffs/01-planner.md"]);
  assert.match(r.git("status", "--porcelain"), /^\?\? app\.ts$/m);
  const i = r.run("commit", "F-001", "--by", "implementer", "--message", "the code");
  assert.equal(i.status, 0, i.stderr);
  assert.deepEqual(r.git("show", "--name-only", "--format=", "HEAD").split("\n"), ["app.ts"]);
});

test("the human can send a Ready story back to the planner when what it builds on was re-planned", async () => {
  const b = await served([["F-002-a", card("F-002", { state: "ready", size: "M", priority: 1, approvals: ["ready 2026-12-01"] })]]);
  try {
    const res = await b.gate({ id: "F-002", from: "ready", action: "reject", reason: "F-001 was re-planned" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = b.read("F-002-a");
    assert.deepEqual([m.state, m.needs, m.attempts ?? 0], ["backlog", "", 0]);
    assert.deepEqual(JSON.parse(b.run("next").stdout).refine, [{ action: "plan", id: "F-002" }]);
  } finally { b.server.close(); }
});

test("approving a new plan clears the acceptance tests written for the old one, so the tester writes them first", async () => {
  const b = await served([["F-001-a", card("F-001", { type: "story", parent: "F-000", state: "backlog", needs: "approve-plan", size: "M",
    acceptance_tests: ["src/x/a.test.ts"], acceptance_commit: "e63f5e4" }), { "01-planner.md": handoff("planner") }],
    ["F-000-a", card("F-000")]]);
  try {
    const res = await b.gate({ id: "F-001", from: "backlog", action: "approve" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const m = b.read("F-001-a");
    assert.deepEqual([m.state, m.acceptance_tests, m.acceptance_commit], ["ready", [], ""]);
  } finally { b.server.close(); }
});

test("a story whose implementer is blocked on a decision waits for the human, holds the slot, and can be unstuck", async () => {
  const b = await served([
    ["F-001-a", card("F-001", { state: "in_progress", attempts: 2, priority: 1, size: "M" }), {
      "01-implementer.md": handoff("implementer", "blocked", "Blocked: two decisions."),
    }],
    ["F-005-e", card("F-005", { state: "ready", priority: 2, size: "S" })],
  ]);
  try {
    const n = JSON.parse(b.run("next").stdout);
    assert.equal(n.build, null, "the blocked story is not run again, and no new story starts");
    assert.match(n.note, /F-001 waits for the owner/);
    const shown = JSON.parse(b.run("show", "F-001", "--json").stdout);
    assert.equal(shown.needs, OWNER, "the orchestrator stops on it");
    assert.equal(shown.blocked, true);
    assert.equal((await b.gate({ id: "F-001", from: "in_progress", action: "unstick", choice: "replan", reason: "option (a)" })).status, 200);
    assert.deepEqual(JSON.parse(b.run("next").stdout).build, { id: "F-005", state: "ready" });
  } finally { b.server.close(); }
});

test("a story the human sent back for a new plan is planned before new features are challenged", () => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "backlog", priority: 1, size: "M" }), {
      "01-owner.md": handoff(OWNER, "send_back", "Re-plan it (unstuck from in_progress, from the board): option (a)."),
    }],
    ["F-002-b", card("F-002", { state: "refinement", type: "feature", priority: 2 }), { "01-refiner.md": handoff("refiner") }],
    ["F-003-c", card("F-003", { state: "refinement", type: "feature", priority: 3 }), { "01-refiner.md": handoff("refiner") }],
    ["F-004-d", card("F-004", { state: "backlog", priority: 4, size: "S" })],
  ]);
  assert.deepEqual(JSON.parse(r.run("next").stdout).refine,
    [{ action: "plan", id: "F-001" }, { action: "challenge", id: "F-002" }]);
});

// ── Configuration ──

test("config overrides take effect: the human's name and role, the id prefix, the limits, and the gate commands", () => {
  const config = {
    human: { role: "lead", name: "Alex" }, cli: "./sdlc", idPrefix: "T", maxSendBacks: 1,
    gates: { commands: ["node -e \"process.exit(0)\"", "node -e \"console.log('lint failed'); process.exit(3)\""] },
  };
  const r = repo([
    ["T-001-a", card("T-001", { state: "demo", needs: "accept" }), { "01-demo.md": handoff("demo") }],
    ["T-002-b", card("T-002", { state: "review", attempts: 1 }), { "01-reviewer.md": handoff("reviewer", "send_back") }],
    ["T-003-c", card("T-003", { state: "in_progress", acceptance_tests: ["none"] })],
    ["F-009-x", card("F-009", { state: "ready" })],
  ], { config, branch: "main" });

  // The human's name in refusals, and the configured CLI in what they are told to run.
  assert.match(r.run("move", "T-001", "accepted", "--by", "demo", "--handoff", "backlog/T-001-a/handoffs/01-demo.md").stderr, /Alex's gate: \.\/sdlc approve T-001/);
  // One send-back allowed: the second flags the card for the configured role.
  const sb = r.run("move", "T-002", "in_progress", "--by", "reviewer", "--handoff", "backlog/T-002-b/handoffs/01-reviewer.md");
  assert.equal(sb.status, 3);
  assert.match(sb.stderr, /sent back 1 times; flagged for Alex/);
  assert.equal(r.read("T-002-b").needs, "lead");
  // Handoffs from the configured role are valid; ones from the default role are not.
  writeFileSync(join(r.root, "backlog/T-003-c/handoffs/01-lead.md"), handoff("lead"));
  writeFileSync(join(r.root, "backlog/T-003-c/handoffs/02-owner.md"), handoff("owner"));
  assert.match(r.run("validate").stderr, /02-owner.md is from unknown role owner/);
  assert.doesNotMatch(r.run("validate").stderr, /01-lead.md/);
  // Cards that do not carry the prefix are not cards.
  assert.deepEqual(JSON.parse(r.run("next").stdout).build, { id: "T-003", state: "in_progress" }, "F-009 is not ready work: it is not a card");
  assert.equal(r.run("show", "F-009").status, 1);
  // The gate commands run, and the one that fails fails the gates.
  const g = r.run("gates", "T-003");
  assert.equal(g.status, 1);
  const rec = JSON.parse(readFileSync(join(r.root, "backlog/T-003-c/.gates.json"), "utf8"));
  assert.deepEqual(rec.results.map((x) => x.code), [0, 3, 1], "two commands, then validate (which sees the stray owner handoff)");
  assert.match(rec.results[1].tail, /lint failed/);
  // The board speaks of the configured human.
  const data = JSON.parse(/let DATA = (.*);\n/.exec(readFileSync(r.run("board", "--out", join(r.root, "b.html")).stdout.trim(), "utf8"))[1]);
  assert.deepEqual(data.config.human, { role: "lead", name: "Alex" });
});

test("gates pass when every configured command passes and the acceptance tests are untouched", () => {
  const r = repo([["F-001-a", card("F-001", { state: "in_progress", acceptance_tests: ["test/a.test.js"], approvals: ["ready 2026-12-01"] })]],
    { config: { gates: { commands: ["node -e \"process.exit(0)\""] } }, branch: "main" });
  mkdirSync(join(r.root, "test"));
  writeFileSync(join(r.root, "test/a.test.js"), "// AC-1\n");
  r.git("add", "-A"); r.git("commit", "-q", "-m", "acceptance tests");
  const sha = r.git("rev-parse", "HEAD");
  const text = readFileSync(join(r.root, "backlog/F-001-a/card.md"), "utf8").replace("acceptance_commit:", `acceptance_commit: ${sha}`);
  writeFileSync(join(r.root, "backlog/F-001-a/card.md"), text);
  assert.equal(r.run("gates", "F-001").status, 0);
  writeFileSync(join(r.root, "test/a.test.js"), "// AC-1, weakened by the implementer\n");
  const out = r.run("gates", "F-001");
  assert.equal(out.status, 1);
  assert.match(out.stdout, /acceptance tests untouched since the tester's commit/);
});

test("a config that names an agent's role for the human is refused", () => {
  const r = repo([["F-001-a", card("F-001")]], { config: { human: { role: "planner", name: "P" } } });
  assert.throws(() => project(r.root), /is an agent's role/);
});

// ── A disputed acceptance test goes to the tester ──

const disputed = "---\nfrom: implementer\nverdict: blocked\ndisputes: tests\nat: 2026-12-14\nstate: in_progress\n---\n## Summary\ntest/a.test.js:12 compares the rounded figure with the exact one.\n";

test("an acceptance test the implementer disputes goes to the tester, not the owner, and the build carries on", () => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "in_progress", priority: 1, size: "M", acceptance_tests: ["test/a.test.js"], acceptance_commit: "abc" }), {
      "01-owner.md": handoff(OWNER, "forward", "Approved: backlog → ready. (From the board.)"),
      "02-implementer.md": disputed,
    }],
    ["F-005-e", card("F-005", { state: "ready", priority: 2, size: "S" })],
  ]);
  const shown = JSON.parse(r.run("show", "F-001", "--json").stdout);
  assert.equal(shown.tester_settles, true, "the tester settles it");
  assert.equal(shown.blocked, false);
  assert.equal(shown.needs, "", "not the owner");
  assert.deepEqual(JSON.parse(r.run("next").stdout).build, { id: "F-001", state: "in_progress" }, "the run keeps building it");
  const data = JSON.parse(/let DATA = (.*);\n/.exec(readFileSync(r.run("board", "--out", join(r.root, "b.html")).stdout.trim(), "utf8"))[1]);
  assert.equal(data.cards.find((c) => c.id === "F-001").tester_settles, true);
});

test("a second dispute after the tester has settled one on the same plan waits on the owner and holds the slot", () => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "in_progress", priority: 1, size: "M", acceptance_tests: ["test/a.test.js"], acceptance_commit: "abc" }), {
      "01-owner.md": handoff(OWNER, "forward", "Approved: backlog → ready. (From the board.)"),
      "02-implementer.md": disputed,
      "03-tester.md": handoff("tester", "send_back", "Settled the disputed test: it stands. The criterion asks for the exact figure."),
      "04-implementer.md": disputed,
    }],
    ["F-005-e", card("F-005", { state: "ready", priority: 2, size: "S" })],
  ]);
  const shown = JSON.parse(r.run("show", "F-001", "--json").stdout);
  assert.equal(shown.tester_settles, false);
  assert.equal(shown.blocked, true);
  assert.equal(shown.needs, OWNER);
  const n = JSON.parse(r.run("next").stdout);
  assert.equal(n.build, null, "it holds the slot until the owner decides");
  assert.match(n.note, /retry\|replan\|park\|tester/);
});

test("only an implementer's blocked handoff can dispute, and only the tests", () => {
  const r = repo([["F-001-a", card("F-001", { state: "in_progress", acceptance_tests: ["test/a.test.js"] })]]);
  for (const args of [["--from", "reviewer", "--verdict", "blocked"], ["--from", "implementer", "--verdict", "send_back"],
    ["--from", "implementer", "--verdict", "forward"], ["--from", "implementer", "--verdict", "blocked", "--disputes", "plan"]]) {
    const which = args.includes("--disputes") ? [] : ["--disputes", "tests"];
    const out = r.run("handoff", "F-001", ...args, ...which);
    assert.equal(out.status, 1, args.join(" "));
    assert.match(out.stderr, /only an implementer's blocked handoff can dispute/);
  }
  assert.equal(existsSync(join(r.root, "backlog/F-001-a/handoffs/01-implementer.md")), false, "a refused dispute writes nothing");
  const ok = r.run("handoff", "F-001", "--from", "implementer", "--verdict", "blocked", "--disputes", "tests");
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(readFileSync(join(r.root, ok.stdout.trim()), "utf8"), /\nverdict: blocked\ndisputes: tests\n/);
});

test("the owner can send a blocked story to the tester from the board: it stays, keeps its attempts, and is not the one retry", async () => {
  const b = await served([
    ["F-001-a", card("F-001", { state: "in_progress", priority: 1, size: "M", attempts: 2, acceptance_tests: ["test/a.test.js"], acceptance_commit: "abc" }), {
      "01-owner.md": handoff(OWNER, "forward", "Approved: backlog → ready. (From the board.)"),
      "02-implementer.md": handoff("implementer", "blocked", "Blocked: line 9 of the test is wrong."),
    }],
    ["F-002-b", card("F-002", { state: "in_progress", priority: 2, size: "M", acceptance_tests: ["none"] }), {
      "01-implementer.md": handoff("implementer", "blocked", "Blocked: a decision."),
    }],
  ]);
  try {
    assert.match((await b.gate({ id: "F-002", from: "in_progress", action: "unstick", choice: "tester", reason: "x" })).body.error, /not blocked in In progress with acceptance tests/);
    assert.match((await b.gate({ id: "F-001", from: "in_progress", action: "unstick", choice: "nope", reason: "x" })).body.error, /retry, replan, park or tester/);
    assert.equal((await b.gate({ id: "F-001", from: "in_progress", action: "unstick", choice: "tester", reason: "check line 9" })).status, 200);
    const shown = JSON.parse(b.run("show", "F-001", "--json").stdout);
    assert.equal(shown.state, "in_progress");
    assert.equal(shown.attempts, 2, "the round's attempts are kept");
    assert.equal(shown.tester_settles, true);
    assert.equal(shown.needs, "");
    assert.match(shown.handoffs.at(-1).summary, /^Send to the tester \(unstuck from in_progress, from the board\): check line 9$/);
    assert.equal(project(b.root).retried(project(b.root).loadCards().find((c) => c.meta.id === "F-001")), 0, "not the plan's one extra round");
    assert.deepEqual(b.started, ["F-001"]);
  } finally { b.server.close(); }
});

test("loop.env reaches the gates over the shell's environment, but never the Jira credentials", () => {
  const config = { loop: { env: { LOOP_DB: "loop-db", JIRA_API_TOKEN: "from-config" } },
    gates: { commands: ["node -e \"process.exit(process.env.LOOP_DB === 'loop-db' && !process.env.JIRA_API_TOKEN ? 0 : 7)\""] } };
  const r = repo([["F-001-a", card("F-001", { state: "in_progress", acceptance_tests: ["none"], approvals: ["ready 2026-12-01"] })]], { config, branch: "main" });
  const env = { ...process.env, SDLC_NO_RUN: "1", LOOP_DB: "my-db", JIRA_API_TOKEN: "from-shell" };
  delete env.SDLC_ROOT;
  const out = spawnSync(process.execPath, [BIN, "gates", "F-001"], { cwd: r.root, encoding: "utf8", env });
  assert.equal(out.status, 0, out.stdout);
  const exports = spawnSync(process.execPath, [BIN, "loop-env"], { cwd: r.root, encoding: "utf8", env }).stdout;
  assert.equal(exports, "export LOOP_DB='loop-db'\n");
});
