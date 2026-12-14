// The Jira Cloud sync, against a fake Jira (test/fake-jira.mjs) and a throwaway git repo of cards.
// Each pass is the real syncOnce; every state change it makes goes through the graph in core.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EDGES, parseCard, project, serializeCard } from "../src/core.mjs";
import { DEFAULTS } from "../src/config.mjs";
import { JiraError, createClient } from "../src/jira/client.mjs";
import {
  adfToText, cardDescription, descriptionAdf, descriptionKey, doc, gateRoutes, handoffAdf, heading, bulletList, labelState, managedLabels,
  mergeLabels, paragraph, priorityName, priorityNumber, readDescription, statesFor, taskList, withDescription,
} from "../src/jira/map.mjs";
import { checkSetup, syncOnce } from "../src/jira/sync.mjs";
import { fakeJira } from "./fake-jira.mjs";

process.env.SDLC_NO_RUN = "1";

const BODY = "## Why\nBecause.\n\n## Acceptance criteria\n- [ ] AC-1: it works\n";
function card(id, fields = {}, body = BODY) {
  const meta = { id, title: `Card ${id}`, type: "feature", parent: "", state: "refinement", priority: "", size: "M",
    areas: [], waiting_on: [], after: [], needs: "", attempts: 0, acceptance_tests: [], acceptance_commit: "", feature_context: "", approvals: [], ...fields };
  return serializeCard({ meta, body });
}
const handoff = (from, verdict = "forward", summary = "Done.") =>
  `---\nfrom: ${from}\nverdict: ${verdict}\nat: 2026-11-18\n---\n## Summary\n${summary}\n\n## Evidence\n- ran the tests\n`;

const jiraConfig = (fake, over = {}) => ({ jira: {
  enabled: true, site: fake.url, project: "DEMO", fields: { storyPoints: "customfield_10016", flagged: "customfield_10021" }, ...over } });

function repo(cards, config) {
  const root = mkdtempSync(join(tmpdir(), "sdlc-jira-"));
  writeFileSync(join(root, "sdlc.config.json"), JSON.stringify(config, null, 2));
  writeFileSync(join(root, ".gitignore"), ".sdlc/\n");
  mkdirSync(join(root, "backlog"), { recursive: true });
  for (const [folder, text, handoffs = {}] of cards) {
    mkdirSync(join(root, "backlog", folder, "handoffs"), { recursive: true });
    writeFileSync(join(root, "backlog", folder, "card.md"), text);
    for (const [n, h] of Object.entries(handoffs)) writeFileSync(join(root, "backlog", folder, "handoffs", n), h);
  }
  const git = (...a) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "sdlc/loop");
  git("config", "user.email", "t@example.com"); git("config", "user.name", "t");
  git("add", "-A"); git("commit", "-q", "--allow-empty", "-m", "cards");
  const p = () => project(root);
  const byId = (id) => p().loadCards().find((c) => c.meta.id === id);
  return { root, git, p, byId };
}

const clientFor = (fake, opts = {}) => createClient({ site: fake.url, email: "sync@example.com", token: "not-a-real-token", sleep: async () => {}, ...opts });
const pass = (r, fake, opts = {}) => syncOnce({ project: r.p(), client: clientFor(fake), startRun: opts.startRun ?? (() => "") });
const comments = (fake, key) => fake.issues.get(key).comments.map((c) => adfToText(c.body));

async function withFake(opts, fn) {
  const fake = await fakeJira(opts);
  try { await fn(fake); } finally { await fake.close(); }
}

// ── Pure mapping ──

test("a card's Why and criteria survive the trip to an ADF description and back", () => {
  const body = "## Why\nSupport gets ten requests a week.\n\n- one\n- two\n\n## Acceptance criteria\n- [ ] AC-1: a link is emailed\n- [x] AC-2: no email for strangers\n\n## Out of scope\nSMS.\n";
  const d = cardDescription(body);
  const adf = descriptionAdf(d);
  assert.equal(adf.type, "doc");
  assert.equal(adf.version, 1);
  const list = adf.content.find((b) => b.type === "taskList");
  assert.deepEqual(list.content.map((i) => [i.type, i.attrs.state, i.content[0].text]),
    [["taskItem", "TODO", "AC-1: a link is emailed"], ["taskItem", "DONE", "AC-2: no email for strangers"]]);
  assert.deepEqual(descriptionKey(readDescription(adf)), descriptionKey(d));
  // As a bullet list for a site that refuses task lists, the checkboxes survive in the text.
  assert.deepEqual(descriptionKey(readDescription(descriptionAdf(d, { criteriaAs: "bulletList" }))), descriptionKey(d));
  // Pulled back into the body, only Why and the criteria change.
  const next = withDescription(body, { why: "New reason.", criteria: [{ text: "AC-1: changed", done: false }] });
  assert.match(next, /## Why\nNew reason\.\n\n## Acceptance criteria\n- \[ \] AC-1: changed\n\n## Out of scope\nSMS\./);
});

test("a description typed freely in Jira is the Why, and unnumbered checklist items get the next AC ids", () => {
  const d = readDescription(doc([paragraph("People want it."), heading(3, "Acceptance criteria"),
    bulletList(["AC-3: kept its id", "no id yet"]), taskList([{ text: "also new", done: true }])]));
  assert.equal(d.why, "People want it.");
  assert.deepEqual(d.criteria, [{ text: "AC-3: kept its id", done: false }, { text: "AC-4: no id yet", done: false }, { text: "AC-5: also new", done: true }]);
  assert.deepEqual(readDescription(null), { why: "", criteria: [] });
});

test("a handoff becomes a marked comment with a heading per section", () => {
  const adf = handoffAdf("F-001", { file: "02-reviewer.md", from: "reviewer", verdict: "send_back", at: "2026-11-18" }, handoff("reviewer", "send_back", "One finding."));
  const t = adfToText(adf);
  assert.match(t, /^\[sdlc\] F-001 handoff 02-reviewer\.md: reviewer, send_back/);
  assert.deepEqual(adf.content.filter((b) => b.type === "heading").map((h) => h.content[0].text), ["Summary", "Evidence"]);
  assert.ok(adf.content.some((b) => b.type === "bulletList"));
});

test("labels, statuses, priorities and gate routes map by the config", () => {
  const J = DEFAULTS.jira;
  assert.deepEqual(managedLabels({ state: "testing", areas: ["src/auth", "src/my dir"] }, J), ["area:src/auth", "area:src/my-dir", "sdlc:testing"]);
  assert.deepEqual(mergeLabels(["team-x", "sdlc:review", "area:old"], ["sdlc:testing"], J), ["sdlc:testing", "team-x"]);
  assert.equal(labelState(["team-x", "sdlc:demo"], J), "demo");
  assert.equal(labelState(["sdlc:demo", "sdlc:review"], J), null);
  assert.deepEqual(statesFor("in review", J), ["review", "testing", "demo"]);
  assert.equal(priorityName(2, J), "High");
  assert.equal(priorityName(9, J), "Lowest");
  assert.equal(priorityName("", J), null);
  assert.equal(priorityNumber("Low", J), 4);
  const routes = gateRoutes(EDGES, J);
  assert.ok(routes.byStatus.includes("demo → accepted"));
  assert.ok(routes.byLabel.includes("backlog → ready") && routes.byLabel.includes("accepted → done"));
});

// ── The client ──

test("a 429 is retried after Retry-After, and gives up after four retries", async () => withFake({}, async (fake) => {
  const waits = [];
  const client = clientFor(fake, { sleep: async (ms) => { waits.push(ms); }, random: () => 0 });
  fake.failNext(2, { retryAfter: 5 });
  const me = await client.myself();
  assert.equal(me.displayName, "Sync Bot");
  assert.deepEqual(waits, [5000, 5000]);
  assert.equal(client.stats.retries, 2);
  // Without Retry-After it backs off by itself, doubling.
  waits.length = 0;
  fake.failNext(2);
  await client.myself();
  assert.deepEqual(waits, [1400, 2800]);
  fake.failNext(5, { retryAfter: 1 });
  await assert.rejects(client.myself(), (err) => err instanceof JiraError && err.status === 429);
}));

test("search follows nextPageToken to the last page, and every item found becomes a card", async () => withFake({ pageSize: 2 }, async (fake) => {
  for (let i = 1; i <= 5; i++) fake.personCreate({ type: "Epic", summary: `Feature ${i}` });
  const r = repo([], jiraConfig(fake));
  const report = await pass(r, fake);
  assert.equal(report.imported.length, 5);
  assert.equal(fake.log.filter((q) => q.path === "/rest/api/3/search/jql").length, 3);
  assert.deepEqual(r.p().loadCards().map((c) => c.meta.jira).sort(), ["DEMO-1", "DEMO-2", "DEMO-3", "DEMO-4", "DEMO-5"]);
}));

// ── The sync ──

test("a work item created in Jira becomes a card in Refinement, a story under its epic's feature", async () => withFake({}, async (fake) => {
  const epic = fake.personCreate({ type: "Epic", summary: "Export to CSV", priority: "High",
    description: doc([paragraph("Users ask for it weekly."), taskList([{ text: "every row is exported", done: false }])]) });
  fake.personCreate({ type: "Story", summary: "An export button", parent: epic });
  const r = repo([], jiraConfig(fake));
  await pass(r, fake);
  const f = r.byId("F-001");
  assert.deepEqual([f.meta.title, f.meta.type, f.meta.state, f.meta.jira, f.meta.priority], ["Export to CSV", "feature", "refinement", "DEMO-1", 2]);
  assert.match(f.body, /## Why\nUsers ask for it weekly\.\n\n## Acceptance criteria\n- \[ \] AC-1: every row is exported/);
  const s = r.byId("F-001.1");
  assert.deepEqual([s.meta.type, s.meta.parent, s.meta.jira, s.meta.state], ["story", "F-001", "DEMO-2", "refinement"]);
  assert.deepEqual(r.p().validate(), []);
  assert.match(r.git("log", "--format=%B"), /F-001: imported from Jira DEMO-1[\s\S]*Agent-Role: jira-sync/);
  // The work item now shows the card's exact state.
  assert.ok(fake.issues.get(epic).fields.labels.includes("sdlc:refinement"));
}));

test("a card made in the repo becomes an epic or a story, with its parent, points, priority and a Blocks link", async () => withFake({}, async (fake) => {
  const r = repo([
    ["F-001-export", card("F-001", { state: "backlog", priority: 1, areas: ["src/export"] })],
    ["F-001.1-button", card("F-001.1", { type: "story", parent: "F-001", state: "backlog", size: "S" })],
    ["F-001.2-columns", card("F-001.2", { type: "story", parent: "F-001", state: "backlog", after: ["F-001.1"] })],
  ], jiraConfig(fake));
  const report = await pass(r, fake);
  assert.equal(report.created.length, 3);
  const key = (id) => r.byId(id).meta.jira;
  const epic = fake.issues.get(key("F-001"));
  assert.equal(epic.fields.issuetype.name, "Epic");
  assert.equal(epic.fields.priority.name, "Highest");
  assert.equal(epic.fields.customfield_10016, 3);
  assert.deepEqual(epic.fields.labels, ["area:src/export", "sdlc:backlog"]);
  const s1 = fake.issues.get(key("F-001.1"));
  const s2 = fake.issues.get(key("F-001.2"));
  assert.equal(s1.fields.issuetype.name, "Story");
  assert.equal(s1.fields.parent.key, epic.key);
  assert.equal(s1.fields.customfield_10016, 1);
  assert.equal(s2.fields.parent.key, epic.key);
  const link = fake.log.find((q) => q.path === "/rest/api/3/issueLink");
  assert.deepEqual([link.body.type.name, link.body.inwardIssue.key, link.body.outwardIssue.key], ["Blocks", s1.key, s2.key]);
  assert.ok(s2.fields.issuelinks.some((l) => l.inwardIssue?.key === s1.key));
  assert.equal(readDescription(epic.fields.description).criteria[0].text, "AC-1: it works");
  assert.match(r.git("log", "--format=%s"), /F-001\.2: linked to Jira/);
}));

test("a card's state change in the repo transitions its work item and relabels it; a pass with nothing new writes nothing", async () => withFake({}, async (fake) => {
  const r = repo([["F-001-a", card("F-001", { state: "ready", size: "S", approvals: ["ready 2026-11-18"] })]], jiraConfig(fake));
  await pass(r, fake);
  const key = r.byId("F-001").meta.jira;
  assert.equal(fake.issues.get(key).fields.status.name, "To Do");

  r.p().start("F-001");
  const before = fake.log.length;
  const report = await pass(r, fake);
  const issue = fake.issues.get(key);
  assert.equal(issue.fields.status.name, "In Progress");
  assert.ok(issue.fields.labels.includes("sdlc:in_progress") && !issue.fields.labels.includes("sdlc:ready"));
  assert.equal(report.transitions.length, 1);
  assert.ok(fake.log.slice(before).some((q) => q.method === "POST" && q.path.endsWith("/transitions") && q.body.transition.id === "21"));
  // The dispatcher's handoff was posted.
  assert.ok(comments(fake, key).some((t) => /01-dispatcher\.md: dispatcher, forward/.test(t)));

  // Again, with nothing changed on either side: no write to Jira, and the state file untouched.
  const statePath = join(r.root, ".sdlc/jira-state.json");
  const state = readFileSync(statePath, "utf8");
  const writes = fake.writes().length;
  const again = await pass(r, fake);
  assert.equal(fake.writes().length, writes);
  assert.equal(readFileSync(statePath, "utf8"), state);
  assert.deepEqual([again.transitions, again.pushed, again.comments], [[], [], 0]);
}));

test("each handoff is posted once, never again on later passes", async () => withFake({}, async (fake) => {
  const r = repo([["F-001-a", card("F-001", { state: "refinement" }), { "01-refiner.md": handoff("refiner"), "02-planner.md": handoff("planner", "send_back", "Too big.") }]], jiraConfig(fake));
  await pass(r, fake);
  await pass(r, fake);
  const key = r.byId("F-001").meta.jira;
  const posted = () => comments(fake, key).filter((t) => / handoff /.test(t));
  assert.equal(posted().length, 2);
  writeFileSync(join(r.root, "backlog/F-001-a/handoffs/03-refiner.md"), handoff("refiner", "forward", "Split it."));
  await pass(r, fake);
  await pass(r, fake);
  assert.deepEqual(posted().map((t) => /handoff (\S+):/.exec(t)[1]), ["01-refiner.md", "02-planner.md", "03-refiner.md"]);
}));

test("a summary edited in Jira becomes the card's title; the repo's other fields stay the repo's", async () => withFake({}, async (fake) => {
  const r = repo([["F-001-a", card("F-001", { state: "in_progress", priority: 3 })]], jiraConfig(fake));
  await pass(r, fake);
  const key = r.byId("F-001").meta.jira;
  fake.personEdit(key, { summary: "Export to CSV and TSV", priority: { name: "High" }, labels: ["sdlc:in_progress", "team-x", "sdlc:done"] });
  const report = await pass(r, fake);
  const c = r.byId("F-001");
  assert.equal(c.meta.title, "Export to CSV and TSV");
  assert.equal(c.meta.priority, 2);
  assert.equal(c.meta.state, "in_progress");
  assert.deepEqual(report.pulled, [`${key} → F-001: summary, priority`]);
  assert.match(r.git("log", "-1", "--format=%s"), /F-001: from Jira .*: summary, priority/);
  // Someone else's label is kept; the state labels are the repo's again.
  assert.deepEqual(fake.issues.get(key).fields.labels, ["sdlc:in_progress", "team-x"]);
  // After refinement the criteria are the repo's: an edit in Jira is put back.
  fake.personEdit(key, { description: doc([paragraph("Rewritten in Jira.")]) });
  await pass(r, fake);
  assert.match(r.byId("F-001").body, /## Why\nBecause\./);
  assert.equal(readDescription(fake.issues.get(key).fields.description).why, "Because.");
}));

test("in Refinement the description is Jira's: an edit there rewrites the card's Why and criteria", async () => withFake({}, async (fake) => {
  const r = repo([["F-001-a", card("F-001", { state: "refinement" }, `${BODY}\n## Out of scope\nSMS.\n`)]], jiraConfig(fake));
  await pass(r, fake);
  const key = r.byId("F-001").meta.jira;
  fake.personEdit(key, { description: doc([paragraph("A clearer reason."), taskList([{ text: "AC-1: it works", done: false }, { text: "it is fast", done: false }])]) });
  await pass(r, fake);
  const body = r.byId("F-001").body;
  assert.match(body, /## Why\nA clearer reason\.\n\n## Acceptance criteria\n- \[ \] AC-1: it works\n- \[ \] AC-2: it is fast\n\n## Out of scope\nSMS\./);
}));

test("a person's transition to a human gate's status is applied through the graph, with their name in the handoff", async () => withFake({}, async (fake) => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "demo", needs: "accept", size: "S", approvals: ["ready 2026-11-18"] }), { "01-demo.md": handoff("demo") }],
    ["F-002-b", card("F-002", { state: "backlog", needs: "approve-plan", size: "S", priority: 1 }), { "01-planner.md": handoff("planner") }],
  ], jiraConfig(fake, { allowGates: true }));
  await pass(r, fake);
  const k1 = r.byId("F-001").meta.jira;
  const k2 = r.byId("F-002").meta.jira;
  assert.equal(fake.issues.get(k1).fields.status.name, "In Review");

  fake.personTransition(k1, "Done");
  // Backlog and Ready share "To Do": the label is how a person approves a plan in Jira.
  fake.personEdit(k2, { labels: ["sdlc:ready"] });
  const started = [];
  const report = await pass(r, fake, { startRun: (id) => { started.push(id); return ""; } });
  assert.equal(report.gates.length, 2);
  const c1 = r.byId("F-001");
  assert.equal(c1.meta.state, "accepted");
  assert.match(c1.meta.approvals.join(" "), /accepted/);
  const h = c1.handoffs.at(-1);
  assert.equal(h.from, "owner");
  assert.match(readFileSync(h.path, "utf8"), /Approved: demo → accepted\. \(From Jira, by Pat Example\.\)/);
  assert.equal(r.byId("F-002").meta.state, "ready");
  assert.deepEqual(started, ["F-002"]);
  assert.deepEqual(fake.issues.get(k1).fields.labels, ["sdlc:accepted"]);
  assert.equal(fake.issues.get(k1).fields.status.name, "Done");
  assert.match(r.git("log", "--format=%B"), /F-001: demo → accepted\n\nAgent-Role: owner/);
}));

test("a send-back from Jira needs that person's comment as the reason", async () => withFake({}, async (fake) => {
  const r = repo([["F-001-a", card("F-001", { state: "demo", needs: "accept", size: "S", approvals: ["ready 2026-11-18"] }), { "01-demo.md": handoff("demo") }]],
    jiraConfig(fake, { allowGates: true }));
  await pass(r, fake);
  const key = r.byId("F-001").meta.jira;
  fake.personTransition(key, "In Progress");
  const refused = await pass(r, fake);
  assert.match(refused.refused[0], /a send-back needs a reason/);
  assert.equal(r.byId("F-001").meta.state, "demo");
  assert.equal(fake.issues.get(key).fields.status.name, "In Review");
  assert.match(comments(fake, key).at(-1), /Comment why on this work item, then move it again/);

  fake.personComment(key, "The export drops the header row.");
  fake.personTransition(key, "In Progress");
  await pass(r, fake);
  const c = r.byId("F-001");
  assert.equal(c.meta.state, "in_progress");
  assert.match(readFileSync(c.handoffs.at(-1).path, "utf8"), /Sent back: The export drops the header row\. \(From Jira, by Pat Example\.\)/);
}));

test("a person's move to an agent's state is refused, moved back, and explained in a comment", async () => withFake({}, async (fake) => {
  const r = repo([["F-001-a", card("F-001", { state: "in_progress", size: "S", approvals: ["ready 2026-11-18"] })]], jiraConfig(fake, { allowGates: true }));
  await pass(r, fake);
  const key = r.byId("F-001").meta.jira;
  fake.personTransition(key, "In Review");
  const report = await pass(r, fake);
  assert.equal(r.byId("F-001").meta.state, "in_progress");
  assert.equal(fake.issues.get(key).fields.status.name, "In Progress");
  assert.match(report.refused[0], /in_progress → review belongs to implementer/);
  assert.match(comments(fake, key).at(-1), /^\[sdlc\] The move to "In Review" was refused: in_progress → review belongs to implementer, not a person in Jira/);
  // The refusal settled it: the next pass does nothing.
  const writes = fake.writes().length;
  await pass(r, fake);
  assert.equal(fake.writes().length, writes);
}));

test("with jira.allowGates off, a human gate given in Jira is refused and moved back", async () => withFake({}, async (fake) => {
  const r = repo([["F-001-a", card("F-001", { state: "demo", needs: "accept", size: "S", approvals: ["ready 2026-11-18"] })]], jiraConfig(fake));
  await pass(r, fake);
  const key = r.byId("F-001").meta.jira;
  fake.personTransition(key, "Done");
  const report = await pass(r, fake);
  assert.equal(r.byId("F-001").meta.state, "demo");
  assert.equal(fake.issues.get(key).fields.status.name, "In Review");
  assert.match(report.refused[0], /demo → accepted is the owner's gate, and gates from Jira are off \(jira\.allowGates\)/);
  assert.match(comments(fake, key).at(-1), /gates from Jira are off/);
  assert.equal(r.byId("F-001").handoffs.length, 0);
}));

test("when the card moved in the repo and the work item moved in Jira, the repo's state wins", async () => withFake({}, async (fake) => {
  const r = repo([["F-001-a", card("F-001", { state: "ready", size: "S", approvals: ["ready 2026-11-18"] })]], jiraConfig(fake, { allowGates: true }));
  await pass(r, fake);
  const key = r.byId("F-001").meta.jira;
  r.p().start("F-001");
  fake.personTransition(key, "Done");
  const report = await pass(r, fake);
  assert.equal(r.byId("F-001").meta.state, "in_progress");
  assert.equal(fake.issues.get(key).fields.status.name, "In Progress");
  assert.equal(report.conflicts.length, 1);
  assert.equal(report.gates.length, 0);
  assert.ok(comments(fake, key).some((t) => /moved from ready to in_progress in the repo since the last sync.*the repo's state wins/.test(t)));
}));

test("a card waiting on the human is flagged in Jira with the question, once", async () => withFake({}, async (fake) => {
  const r = repo([["F-001-a", card("F-001", { state: "review", needs: "owner", attempts: 2, size: "S", approvals: ["ready 2026-11-18"] }),
    { "01-reviewer.md": handoff("reviewer", "send_back", "Same finding a third time.") }]], jiraConfig(fake));
  await pass(r, fake);
  await pass(r, fake);
  const issue = fake.issues.get(r.byId("F-001").meta.jira);
  assert.deepEqual(issue.fields.customfield_10021, [{ value: "Impediment" }]);
  const flags = comments(fake, issue.key).filter((t) => /waits on the owner/.test(t));
  assert.equal(flags.length, 1);
  assert.match(flags[0], /Same finding a third time/);
}));

test("jira check names what the site lacks", async () => withFake({}, async (fake) => {
  const r = repo([], jiraConfig(fake, { statuses: { review: "Code Review" }, linkType: "Depends", priorities: ["P1", "High"] }));
  const out = await checkSetup({ config: r.p().config, client: clientFor(fake) });
  assert.equal(out.ok, false);
  assert.ok(out.lines[0].startsWith("connected to"));
  assert.ok(out.missing.some((m) => /status "Code Review" \(for review\)/.test(m)));
  assert.ok(out.missing.some((m) => /link type "Depends"/.test(m)));
  assert.ok(out.missing.some((m) => /priority "P1"/.test(m)));
  const ok = await checkSetup({ config: repo([], jiraConfig(fake)).p().config, client: clientFor(fake) });
  assert.deepEqual(ok.missing, []);
}));

test("the CLI refuses to sync while the sync is disabled, and never reads a token from the config", () => {
  const r = repo([], { jira: { site: "https://your-site.atlassian.net", project: "DEMO" } });
  const env = { ...process.env, SDLC_NO_RUN: "1", JIRA_EMAIL: "", JIRA_API_TOKEN: "" };
  delete env.SDLC_ROOT;
  const run = (...a) => execFileSync(process.execPath, [join(import.meta.dirname, "..", "bin", "sdlc.mjs"), ...a], { cwd: r.root, encoding: "utf8", env, stdio: "pipe" });
  assert.throws(() => run("jira", "sync"), (e) => /the Jira sync is off/.test(e.stderr));
  assert.throws(() => run("jira", "check"), (e) => /set JIRA_EMAIL and JIRA_API_TOKEN in the environment/.test(e.stderr));
  assert.ok(!existsSync(join(r.root, ".sdlc/jira-state.json")));
  assert.deepEqual(readdirSync(join(r.root, "backlog")), []);
});

test("parseCard keeps the jira key as text", () => {
  assert.equal(parseCard(card("F-001", { jira: "DEMO-12" })).meta.jira, "DEMO-12");
});

test("an epic shows its least advanced story's state, and a gate given on the epic is refused", async () => withFake({}, async (fake) => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "backlog", priority: 1 })],
    ["F-001.1-b", card("F-001.1", { type: "story", parent: "F-001", state: "demo", needs: "accept", size: "S", approvals: ["ready 2026-11-18"] })],
    ["F-001.2-c", card("F-001.2", { type: "story", parent: "F-001", state: "in_progress", size: "S", approvals: ["ready 2026-11-18"] })],
  ], jiraConfig(fake, { allowGates: true }));
  await pass(r, fake);
  const epic = fake.issues.get(r.byId("F-001").meta.jira);
  assert.equal(epic.fields.status.name, "In Progress");
  assert.ok(epic.fields.labels.includes("sdlc:in_progress"));
  fake.personTransition(epic.key, "Done");
  const report = await pass(r, fake);
  assert.match(report.refused[0], /F-001 has stories, and the gates are theirs/);
  assert.equal(fake.issues.get(epic.key).fields.status.name, "In Progress");
  assert.equal(r.byId("F-001.1").meta.state, "demo");
}));

test("a card with no priority does not take the default priority Jira gives a new work item", async () => withFake({}, async (fake) => {
  const r = repo([["F-001-a", card("F-001", { state: "refinement" })]], jiraConfig(fake));
  await pass(r, fake);
  await pass(r, fake);
  assert.equal(r.byId("F-001").meta.priority, "");
  fake.personEdit(r.byId("F-001").meta.jira, { priority: { name: "Low" } });
  await pass(r, fake);
  assert.equal(r.byId("F-001").meta.priority, 4);
}));

test("the client refuses to send credentials over plain http to another host", () => {
  assert.throws(() => createClient({ site: "http://your-site.atlassian.net", email: "a@example.com", token: "x" }), /must be https/);
  assert.ok(createClient({ site: "https://your-site.atlassian.net", email: "a@example.com", token: "x" }));
});

test("an epic follows its stories: a story moving in the repo moves the epic's status on the next pass", async () => withFake({}, async (fake) => {
  const r = repo([
    ["F-001-a", card("F-001", { state: "backlog", priority: 1 })],
    ["F-001.1-b", card("F-001.1", { type: "story", parent: "F-001", state: "ready", size: "S", approvals: ["ready 2026-11-18"] })],
  ], jiraConfig(fake));
  await pass(r, fake);
  const epic = r.byId("F-001").meta.jira;
  assert.equal(fake.issues.get(epic).fields.status.name, "To Do");
  r.p().start("F-001.1");
  await pass(r, fake);
  assert.equal(fake.issues.get(epic).fields.status.name, "In Progress");
  assert.ok(fake.issues.get(epic).fields.labels.includes("sdlc:in_progress"));
}));
