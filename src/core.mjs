/**
 * The build loop's graph (docs/loop.md).
 *
 * Cards live in <backlog>/<id>-<slug>/card.md. This module is the only thing that changes a card's
 * state, so the checks and balances are code rather than an agent's discretion: a move must be an
 * edge of the graph, made by the role that owns it, carrying that role's handoff. The human's gates
 * need an interactive terminal, or the board that terminal serves. One story is built at a time.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { AGENT_ROLES, PKG_ROOT, findRoot, loadConfig, loopEnv, withoutJira } from "./config.mjs";

export const STATES = ["refinement", "backlog", "ready", "in_progress", "review", "testing", "demo", "accepted", "done"];
// One story is built at a time. A story in Demo or Accepted waits on the human, not on the loop, so
// it does not hold the next one back; the loop branch then carries every story not merged yet, in
// the order they were built.
export const BUILDING = ["in_progress", "review", "testing"];
const KEYS = ["id", "title", "type", "parent", "state", "priority", "size", "milestone", "areas", "decisions",
  "waiting_on", "after", "needs", "attempts", "acceptance_tests", "acceptance_commit", "feature_context", "approvals", "jira", "updated"];
const LISTS = new Set(["areas", "decisions", "waiting_on", "after", "acceptance_tests", "approvals"]);

/** `human: true` edges are the human's gates; every other edge belongs to one agent role. */
export const EDGES = {
  "refinement>backlog": { by: "planner" },
  "backlog>refinement": { by: "planner" },
  "backlog>ready": { human: true },
  "ready>in_progress": { by: "dispatcher" },
  "ready>backlog": { human: true },
  "in_progress>ready": { human: true },
  "in_progress>review": { by: "implementer", gates: true },
  "review>testing": { by: "reviewer" },
  "review>in_progress": { by: "reviewer", sendBack: true },
  "testing>demo": { by: "tester" },
  "testing>in_progress": { by: "tester", sendBack: true },
  "demo>accepted": { human: true },
  "demo>in_progress": { human: true, sendBack: true },
  "accepted>done": { human: true },
};

/**
 * Three ways out for a story that waits on the human in the build states, each with their words
 * for the next agent:
 *  - retry: another round in In progress, with their guidance; the send-back count starts again.
 *  - replan: back to Backlog for the planner, whose new plan they approve again. Its earlier code
 *    stays on the loop branch; the new plan says what to keep, rework or remove.
 *  - park: back to Backlog, waiting on plan approval, so the next Ready story builds meanwhile.
 *    Approving the plan resumes it; sending the plan back re-plans it.
 *  - tester: a blocked story in In progress with acceptance tests goes to the tester, who settles the
 *    acceptance test in question (fixes it, or says why it stands); then the implementer resumes. It
 *    stays in In progress, keeps its send-back count, and is not the plan's one extra round.
 */
export const UNSTICK = {
  retry: { to: "in_progress", verb: "Another round", said: "another round in In progress with your guidance; send-backs count from zero" },
  replan: { to: "backlog", verb: "Re-plan it", said: "back to the planner; you approve the new plan" },
  park: { to: "backlog", verb: "Park it", said: "parked in Backlog; approve its plan to resume it, and the next Ready story builds meanwhile" },
  tester: { to: "in_progress", verb: "Send to the tester", said: "the tester settles the acceptance test in question, then the implementer resumes" },
};
const UNSTICK_CHOICES = "retry|replan|park|tester";

// The human's moves that give the loop work: a send-back to In progress, a plan approved to Ready, a
// story done (which frees the one build slot), and a human gate on an agent's step passed (Testing or
// Demo, where the next agent takes it on).
const STARTS_RUN = ["in_progress", "ready", "done", "testing", "demo"];

/**
 * Human gates on agent steps (config `humanGates`, docs/loop.md "Human gates on agent steps"). Only
 * an agent's forward move out of a state the agent can also send back from can be gated: the human's
 * send-back then follows the agent's own send-back edge, and counts like it. In the stock graph that
 * is the reviewer's Review → Testing and the tester's Testing → Demo.
 */
export const GATEABLE = Object.keys(EDGES).filter((k) => {
  const [from, to] = k.split(">");
  const e = EDGES[k];
  return e.by && !e.human && !e.sendBack && STATES.indexOf(to) > STATES.indexOf(from)
    && Object.entries(EDGES).some(([k2, e2]) => k2.startsWith(`${from}>`) && e2.sendBack && !e2.human && e2.by === e.by);
});
const GATE_LABELS = { "review>testing": "Human code review", "testing>demo": "Human testing" };
/** The `needs` value of a card waiting on the human gate of `edge`. */
export const GATE_NEEDS = "human:";

/** The config's `humanGates`, checked and filled in; a key or value it cannot use is refused at load. */
export function humanGatesOf(raw) {
  if (raw === undefined || raw === null) return {};
  const bad = (msg) => { throw new SdlcError(`humanGates: ${msg}`); };
  if (typeof raw !== "object" || Array.isArray(raw)) bad("must be an object of edge → { label, holdsSlot, jiraStatus }");
  const allowed = GATEABLE.join(", ");
  const out = {};
  for (const [key, v] of Object.entries(raw)) {
    const e = EDGES[key];
    if (!e) bad(`"${key}" is not an edge of the graph (an edge is from>to, e.g. review>testing); gateable: ${allowed}`);
    if (e.human) bad(`"${key}" is already the human's gate`);
    if (e.sendBack) bad(`"${key}" is a send-back; send-backs are never gated`);
    if (!GATEABLE.includes(key)) bad(`"${key}" belongs to ${e.by}, but only an agent's forward move with a send-back beside it can be gated: ${allowed}`);
    if (v === true) { out[key] = { label: GATE_LABELS[key] ?? `Human gate ${key}`, holdsSlot: true }; continue; }
    if (!v || typeof v !== "object" || Array.isArray(v)) bad(`"${key}" must be { label, holdsSlot, jiraStatus }`);
    for (const k of Object.keys(v)) if (!["label", "holdsSlot", "jiraStatus"].includes(k)) bad(`"${key}" has an unknown setting ${k} (label, holdsSlot, jiraStatus)`);
    if (v.label !== undefined && !(typeof v.label === "string" && v.label.trim())) bad(`"${key}".label must be a non-empty string`);
    if (v.holdsSlot !== undefined && typeof v.holdsSlot !== "boolean") bad(`"${key}".holdsSlot must be true or false`);
    if (v.jiraStatus !== undefined && !(typeof v.jiraStatus === "string" && v.jiraStatus.trim())) bad(`"${key}".jiraStatus must be a status name`);
    out[key] = { label: (v.label ?? GATE_LABELS[key] ?? `Human gate ${key}`).trim(), holdsSlot: v.holdsSlot ?? true,
      ...(v.jiraStatus ? { jiraStatus: v.jiraStatus.trim() } : {}) };
  }
  return out;
}

const today = () => new Date().toISOString().slice(0, 10);

/** The role a tracker sync commits as. Like the human's gates, it commits the card's folder alone. */
export const SYNC_ROLE = "jira-sync";

// A refusal is thrown, not exited on, so the board's server can answer it instead of dying; the CLI
// turns it back into `sdlc: <msg>` and the exit code.
export class SdlcError extends Error { constructor(message, code = 1) { super(message); this.code = code; } }
const fail = (msg, code = 1) => { throw new SdlcError(msg, code); };

// ── Front matter: one `key: value` per line, lists as [a, b]. Nothing else is parsed. ──

export function parseCard(text) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) throw new Error("no frontmatter");
  const meta = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-z_]+):\s*(.*)$/.exec(line.replace(/\s+#\s.*$/, ""));
    if (!kv) continue;
    let v = kv[2].trim();
    if (/^\[.*\]$/.test(v)) v = v.slice(1, -1).split(",").map((s) => s.trim()).filter(Boolean);
    else if (/^-?\d+$/.test(v)) v = Number(v);
    else v = v.replace(/^(["'])(.*)\1$/, "$2");
    meta[kv[1]] = v;
  }
  for (const k of LISTS) if (!Array.isArray(meta[k])) meta[k] = meta[k] ? [String(meta[k])] : [];
  return { meta, body: m[2] };
}

export function serializeCard({ meta, body }) {
  const keys = [...KEYS.filter((k) => k in meta), ...Object.keys(meta).filter((k) => !KEYS.includes(k))];
  const line = (k) => {
    const v = meta[k];
    if (Array.isArray(v)) return `${k}: [${v.join(", ")}]`;
    return v === "" || v === null || v === undefined ? `${k}:` : `${k}: ${v}`;
  };
  return `---\n${keys.map(line).join("\n")}\n---\n${body.startsWith("\n") ? body.slice(1) : body}`;
}

export const section = (body, title) => {
  const m = new RegExp(`^## ${title}\\s*\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "m").exec(body);
  return m ? m[1].trim() : "";
};
export const criteria = (body) => [...body.matchAll(/^- \[( |x)\] (AC-\d+):?\s*(.*)$/gm)]
  .map(([, done, id, text]) => ({ id, text, done: done === "x" }));

const possessive = (name) => (/s$/i.test(name) ? `${name}'` : `${name}'s`);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A project: the graph bound to one checkout and its config. Run from the main checkout, it works on
 * the loop worktree's copy of the backlog once that exists. `home` forces the checkout it works on.
 */
export function project(root = findRoot(), { home, config: overrides } = {}) {
  root = resolve(root);
  const config = loadConfig(root, overrides);
  config.humanGates = humanGatesOf(config.humanGates);
  let LOOP_ENV;
  try { LOOP_ENV = loopEnv(config); } catch (err) { fail(err.message); }
  const HUMAN_GATES = config.humanGates;
  const HUMAN = config.human.role;
  const NAME = config.human.name;
  const HUMANS = possessive(NAME);
  const CLI = config.cli;
  const ROLES = [...AGENT_ROLES, HUMAN];
  const LOOP_BRANCH = config.loop.branch;
  const LOOP_DIR = resolve(root, config.loop.worktree);
  const HOME = home ? resolve(home) : existsSync(join(LOOP_DIR, config.backlogDir)) ? LOOP_DIR : root;
  const BACKLOG = join(HOME, config.backlogDir);
  const STATE_DIR = resolve(root, config.loop.stateDir);
  const ID = new RegExp(`^${config.idPrefix}-\\d+(?:\\.\\d+)?`);
  const MAX_SEND_BACKS = Number(config.maxSendBacks);
  const MAX_CHALLENGES = Number(config.maxChallenges);
  const contextDir = config.contextDir.replace(/\/+$/, "");

  // ── Loading ──

  function loadCards() {
    if (!existsSync(BACKLOG)) return [];
    return readdirSync(BACKLOG, { withFileTypes: true })
      .filter((d) => d.isDirectory() && ID.test(d.name) && existsSync(join(BACKLOG, d.name, "card.md")))
      .map((d) => {
        const dir = join(BACKLOG, d.name);
        const card = parseCard(readFileSync(join(dir, "card.md"), "utf8"));
        return { ...card, dir, folder: d.name, handoffs: loadHandoffs(dir) };
      });
  }

  function loadHandoffs(dir) {
    const hd = join(dir, "handoffs");
    if (!existsSync(hd)) return [];
    return readdirSync(hd).filter((f) => /^\d{2}-[a-z-]+\.md$/.test(f)).sort().map((file) => {
      const { meta, body } = parseCard(readFileSync(join(hd, file), "utf8"));
      return { file, path: join(hd, file), ...meta, summary: section(body, "Summary").split("\n")[0] ?? "" };
    });
  }

  const byId = (cards, id) => cards.find((c) => c.meta.id === id) ?? fail(`no card ${id}`);
  const children = (cards, id) => cards.filter((c) => c.meta.parent === id);
  const isLeaf = (cards, c) => c.meta.type === "story" || children(cards, c.meta.id).length === 0;
  const rank = (s) => STATES.indexOf(s);

  /** A feature with stories shows in the column of its least advanced story. */
  function displayState(cards, c) {
    const kids = children(cards, c.meta.id);
    if (!kids.length || c.meta.state === "refinement") return c.meta.state;
    return kids.map((k) => k.meta.state).sort((a, b) => rank(a) - rank(b))[0];
  }

  /**
   * A new card in Refinement, written by something other than an agent step (a tracker sync importing
   * a work item). It gets the next free id: <prefix>-NNN for a feature, <parent>.k for a story.
   */
  function addCard({ type = "feature", parent = "", title, priority = "", body = "", extra = {} }) {
    if (!String(title ?? "").trim()) fail("a card needs a title");
    const cards = loadCards();
    let id;
    if (type === "story") {
      byId(cards, parent);
      const ks = cards.filter((c) => c.meta.parent === parent).map((c) => Number(c.meta.id.split(".")[1]) || 0);
      id = `${parent}.${Math.max(0, ...ks) + 1}`;
    } else {
      const ns = cards.map((c) => Number(/^[A-Z0-9]+-(\d+)/.exec(c.meta.id)?.[1]) || 0);
      id = `${config.idPrefix}-${String(Math.max(0, ...ns) + 1).padStart(3, "0")}`;
    }
    const slug = String(title).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "card";
    const dir = join(BACKLOG, `${id}-${slug}`);
    mkdirSync(join(dir, "handoffs"), { recursive: true });
    const meta = { id, title: String(title).trim(), type, parent: type === "story" ? parent : "", state: "refinement", priority, size: "",
      areas: [], decisions: [], waiting_on: [], after: [], needs: "", attempts: 0, ...extra };
    save({ meta, body, dir });
    return id;
  }

  function save(card) {
    card.meta.updated = today();
    writeFileSync(join(card.dir, "card.md"), serializeCard(card));
  }

  // ── Git ──

  const git = (...args) => execFileSync("git", ["-C", HOME, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const onLoop = () => { try { return git("rev-parse", "--abbrev-ref", "HEAD") === LOOP_BRANCH; } catch { return false; } };

  function commit(id, role, message) {
    if (!onLoop()) { console.error(`sdlc: not on ${LOOP_BRANCH}, so nothing is committed`); return; }
    // Of the backlog, only this card, its stories and the board: a card another agent is writing at
    // the same time is not this step's to commit. The human's gates commit the card alone, never the
    // code an agent has in progress in the worktree. Only the roles that write code commit the
    // worktree's code; the others commit their own files, so a planner working beside a build does
    // not sweep the implementer's work into its commit.
    if (config.codeRoles.includes(role)) git("add", "-A", "--", ".", `:(exclude)${config.backlogDir}/${config.idPrefix}-*`);
    for (const f of config.ownFiles[role] ?? []) if (existsSync(join(HOME, f))) git("add", "-A", "--", f);
    const base = id.split(".")[0];
    const mine = existsSync(BACKLOG) ? readdirSync(BACKLOG).filter((d) => d.startsWith(`${base}-`) || d.startsWith(`${base}.`)) : [];
    const paths = mine.map((d) => `${config.backlogDir}/${d}`);
    if (paths.length) git("add", "-A", "--", ...paths);
    const human = role === HUMAN || role === SYNC_ROLE;
    if (!(human ? paths.length && git("diff", "--cached", "--name-only", "--", ...paths) : git("diff", "--cached", "--name-only"))) return;
    const trailer = role !== HUMAN && config.commitTrailer ? `${config.commitTrailer}\n` : "";
    const msg = `${id}: ${message}\n\nAgent-Role: ${role}\n${trailer}`;
    // A gate commits only the card's paths, even if an agent has something else staged.
    execFileSync("git", ["-C", HOME, "commit", "-q", "-F", "-", ...(human ? ["--", ...paths] : [])], { input: msg });
  }

  // ── Reading ──

  function list() {
    const cards = loadCards();
    const lines = [];
    for (const s of STATES) {
      const here = cards.filter((c) => displayState(cards, c) === s);
      if (!here.length) continue;
      lines.push(`\n${s.toUpperCase().replace("_", " ")}`);
      for (const c of here.sort((a, b) => (a.meta.priority || 99) - (b.meta.priority || 99))) {
        const g = heldAt(c);
        const flags = [g ? `waits for ${g.label}` : c.meta.needs && `needs ${c.meta.needs}`, c.meta.waiting_on.length && `waits on ${c.meta.waiting_on.join(", ")}`]
          .filter(Boolean).join(" · ");
        lines.push(`  ${c.meta.id.padEnd(8)} ${c.meta.priority ? `P${c.meta.priority}` : "  "}  ${c.meta.title}${flags ? `  (${flags})` : ""}`);
      }
    }
    return lines.join("\n");
  }

  /** A card as data: what the orchestrator reads, directly, never through an agent. */
  function cardData(id) {
    const cards = loadCards();
    const c = byId(cards, id);
    return { ...c.meta, needs: c.meta.needs || (blocked(c) ? HUMAN : ""), blocked: blocked(c), tester_settles: testerSettles(c), gate: heldAt(c),
      display_state: displayState(cards, c), leaf: isLeaf(cards, c),
      folder: relative(HOME, c.dir), criteria: criteria(c.body), stories: children(cards, id).map((k) => k.meta.id),
      handoffs: c.handoffs.map(({ file, from, verdict, at, summary }) => ({ file, from, verdict, at, summary })) };
  }
  const show = (id) => serializeCard(byId(loadCards(), id));

  function validate(cards = loadCards()) {
    const problems = [];
    const p = (c, msg) => problems.push(`${c.meta?.id ?? c.folder}: ${msg}`);
    for (const c of cards) {
      const m = c.meta;
      for (const k of ["id", "title", "type", "state"]) if (!m[k]) p(c, `missing ${k}`);
      if (m.id && !c.folder.startsWith(`${m.id}-`)) p(c, `folder ${c.folder} does not start with ${m.id}-`);
      if (!STATES.includes(m.state)) p(c, `unknown state ${m.state}`);
      if (!["feature", "story"].includes(m.type)) p(c, `unknown type ${m.type}`);
      if (m.type === "story" && !cards.some((k) => k.meta.id === m.parent)) p(c, `parent ${m.parent || "(none)"} does not exist`);
      for (const a of m.after) if (!cards.some((k) => k.meta.id === a)) p(c, `after ${a}, which does not exist`);
      if (m.size && !["S", "M", "L"].includes(m.size)) p(c, `size ${m.size} is not S, M or L`);
      if (m.priority !== "" && m.priority !== undefined && typeof m.priority !== "number") p(c, "priority must be a number");
      for (const h of c.handoffs) if (!ROLES.includes(h.from)) p(c, `${h.file} is from unknown role ${h.from}`);
      if (!isLeaf(cards, c)) continue;
      const r = rank(m.state);
      if (r >= rank("backlog") && !criteria(c.body).length) p(c, "no acceptance criteria (- [ ] AC-n: ...)");
      if (r >= rank("ready")) {
        if (!["S", "M"].includes(m.size)) p(c, "a card reaching Ready must be size S or M");
        if (m.waiting_on.length) p(c, `reached ${m.state} while waiting on ${m.waiting_on.join(", ")}`);
        if (!m.approvals.some((a) => a.startsWith("ready"))) p(c, `past Backlog without ${HUMANS} approval`);
      }
      if (m.state === "done" && !(m.feature_context && existsSync(join(HOME, m.feature_context)))) p(c, "done without a feature context file");
    }
    problems.push(...validateFeatures());
    return problems;
  }

  /** Feature context files: every path they cite exists, and the index lists each one. */
  function validateFeatures() {
    const dir = join(HOME, contextDir);
    if (!existsSync(dir)) return [];
    const problems = [];
    const index = existsSync(join(dir, "README.md")) ? readFileSync(join(dir, "README.md"), "utf8") : "";
    const prefixes = config.contextCitePrefixes.map(escapeRe).join("|");
    const cite = prefixes ? new RegExp(`\`((?:${prefixes})\\/[^\`\\s:]+?)(?::\\d+)?\``, "g") : null;
    for (const f of readdirSync(dir).filter((f) => f.endsWith(".md") && f !== "README.md")) {
      if (!index.includes(`(${f})`)) problems.push(`${contextDir}/${f}: not listed in ${contextDir}/README.md`);
      if (!cite) continue;
      const text = readFileSync(join(dir, f), "utf8");
      for (const [, cited] of text.matchAll(cite)) {
        if (!existsSync(join(HOME, cited))) problems.push(`${contextDir}/${f}: cites ${cited}, which does not exist`);
      }
    }
    return problems;
  }

  /** The planner's send-backs since the human last weighed in: refinement stops at maxChallenges. */
  const challenges = (c) => {
    const since = c.handoffs.map((h) => h.from).lastIndexOf(HUMAN);
    return c.handoffs.slice(since + 1).filter((h) => h.from === "planner" && h.verdict === "send_back").length;
  };
  const stuck = (c) => c.meta.state === "refinement" && challenges(c) >= MAX_CHALLENGES;
  // A story whose implementer, reviewer or tester handed back `blocked` needs a decision only the
  // human can make (the reviewer blocks when the fixes keep feeding the findings). Run again, the
  // same agent would block again, so it waits on them like a story sent back too often.
  const blocked = (c) => BUILDING.includes(c.meta.state) && !testerSettles(c)
    && ["implementer", "reviewer", "tester"].includes(c.handoffs.at(-1)?.from) && c.handoffs.at(-1)?.verdict === "blocked";
  // The implementer may not edit the acceptance tests (the gates check them against acceptance_commit),
  // so when it says one is wrong only the tester can settle it: fix the test, or say why it stands.
  // The first dispute per approved plan goes to the tester on its own; one after the tester has
  // settled a dispute on the same plan waits on the human. The human can also send a blocked story
  // to the tester ("Send to the tester"). Without this, a wrong test was a dead end: the implementer
  // blocked, another round ran the implementer again, and it blocked again.
  const sinceApproval = (c) => c.handoffs.slice(c.handoffs.findLastIndex((h) => h.from === HUMAN && /^Approved: backlog → ready/.test(h.summary ?? "")) + 1);
  const settled = (c) => sinceApproval(c).filter((h) => h.from === "tester" && /^Settled the disputed test/.test(h.summary ?? "")).length;
  function testerSettles(c) {
    const h = c.handoffs.at(-1);
    if (c.meta.state !== "in_progress" || !h) return false;
    if (h.from === HUMAN && /^Send to the tester \(unstuck/.test(h.summary ?? "")) return true;
    return h.from === "implementer" && h.verdict === "blocked" && h.disputes === "tests" && settled(c) === 0;
  }
  const waitsOnHuman = (c) => c.meta.needs === HUMAN || blocked(c);

  /**
   * The human gate on an agent's step a card waits at, if any: the agent made its move, and the card
   * stays in its state with `needs: human:<from>><to>` until the human passes it or sends it back.
   */
  function heldAt(c) {
    const m = /^human:([a-z_]+)>([a-z_]+)$/.exec(String(c.meta.needs ?? ""));
    if (!m || m[1] !== c.meta.state) return null;
    const edge = `${m[1]}>${m[2]}`;
    const g = HUMAN_GATES[edge] ?? { label: GATE_LABELS[edge] ?? `Human gate ${edge}`, holdsSlot: true };
    return { edge, from: m[1], to: m[2], ...g };
  }
  // A card waiting at a human gate that does not hold the slot is out of the build, like one in Demo.
  const holdsSlot = (c) => { const g = heldAt(c); return !g || g.holdsSlot; };

  // The stories a card builds on (`after`) that the human has not accepted yet: until they have,
  // that code may still change, so the card is planned but not built.
  const unmet = (cards, c) => c.meta.after.filter((a) => !["accepted", "done"].includes(cards.find((k) => k.meta.id === a)?.meta.state));

  /** Plain code decides what a run does; no agent routes. */
  function next(cards = loadCards()) {
    const leaves = cards.filter((c) => isLeaf(cards, c));
    // A story is ranked with its feature unless the human ranks it on its own.
    const prio = (c) => c.meta.priority || cards.find((f) => f.meta.id === c.meta.parent)?.meta.priority || 0;
    const byPriority = (a, b) => (prio(a) || 99) - (prio(b) || 99) || a.meta.id.localeCompare(b.meta.id);
    const last = (c) => c.handoffs.at(-1);
    const out = { context: null, build: null, refine: [], stuck: cards.filter(stuck).map((c) => c.meta.id), note: "" };

    const accepted = leaves.find((c) => c.meta.state === "accepted" && !c.meta.feature_context);
    if (accepted) out.context = { id: accepted.meta.id, feature: accepted.meta.parent || accepted.meta.id };

    // Furthest along first: a story the human sent back while another was building finishes after it.
    const flight = leaves.filter((c) => BUILDING.includes(c.meta.state) && holdsSlot(c)).sort((a, b) => rank(b.meta.state) - rank(a.meta.state) || byPriority(a, b));
    const building = flight.find((c) => !waitsOnHuman(c) && !heldAt(c) && !unmet(cards, c).length);
    const early = flight.filter((c) => unmet(cards, c).length);
    const gated = flight.filter(heldAt);
    const stuckHere = flight.filter((c) => !heldAt(c));
    if (building) out.build = { id: building.meta.id, state: building.meta.state };
    else if (early.length) out.note = early.map((c) => `${c.meta.id} started before ${unmet(cards, c).join(", ")} was accepted`).join("; ")
      + `: ${NAME} sends it back to Ready (the board, or ${CLI} approve <id> --reject); no new story starts until then`;
    else if (flight.length) out.note = [
      gated.length && `${gated.map((c) => `${c.meta.id} waits for ${heldAt(c).label}`).join(", ")}: ${NAME} passes it or sends it back (${CLI} approve <id> [--reject "<why>"], or the board); no new story starts until then`,
      stuckHere.length && `${stuckHere.map((c) => c.meta.id).join(", ")} waits for ${NAME}: sent back too often, or blocked on a decision; no new story starts until it is unstuck (${CLI} unstick <id> ${UNSTICK_CHOICES} --reason "...", or the board)`,
    ].filter(Boolean).join("; ");
    else {
      // A Ready story whose stories it builds on are not accepted yet waits; the next one starts.
      const ready = leaves.filter((c) => c.meta.state === "ready" && !unmet(cards, c).length).sort(byPriority)[0];
      if (ready) out.build = { id: ready.meta.id, state: "ready" };
    }
    // Waits at a human gate that does not hold the slot: said, so a run's report shows it.
    const aside = leaves.filter((c) => BUILDING.includes(c.meta.state) && !holdsSlot(c));
    if (aside.length) out.note = [out.note, `${aside.map((c) => `${c.meta.id} waits for ${heldAt(c).label}`).join(", ")} (not holding the build slot)`].filter(Boolean).join("; ");

    const challenge = cards.filter((c) => c.meta.state === "refinement" && !stuck(c) && last(c)?.from === "refiner" && last(c)?.verdict === "forward");
    const plan = leaves.filter((c) => c.meta.state === "backlog" && prio(c) && !c.meta.waiting_on.length && !c.meta.needs);
    const refine = cards.filter((c) => c.meta.type === "feature" && c.meta.state === "refinement" && !stuck(c) && !challenge.includes(c)
      && !(last(c)?.from === "refiner" && last(c)?.verdict === "blocked" && c.meta.waiting_on.length));
    // A story the human sent back for a new plan is planned first: they are waiting on it, and it
    // was already ranked and started; challenging new features can wait a run.
    const replan = plan.filter((c) => last(c)?.from === HUMAN && last(c)?.verdict === "send_back");
    out.refine = [
      ...replan.sort(byPriority).map((c) => ({ action: "plan", id: c.meta.id })),
      ...challenge.sort(byPriority).map((c) => ({ action: "challenge", id: c.meta.id })),
      ...plan.filter((c) => !replan.includes(c)).sort(byPriority).map((c) => ({ action: "plan", id: c.meta.id })),
      // A card that waits on someone can only gather questions, so free cards are refined first.
      ...refine.sort((a, b) => Math.sign(a.meta.waiting_on.length) - Math.sign(b.meta.waiting_on.length) || byPriority(a, b))
        .map((c) => ({ action: "refine", id: c.meta.id })),
    ].slice(0, 2);
    return out;
  }

  // ── Moving ──

  function newHandoff(id, from, verdict = "forward", disputes) {
    if (!ROLES.includes(from)) fail(`unknown role ${from}`);
    if (!["forward", "send_back", "blocked"].includes(verdict)) fail(`unknown verdict ${verdict}`);
    // Only the implementer, blocked, can dispute, and only the acceptance tests: the tester settles it.
    if (disputes !== undefined && !(disputes === "tests" && from === "implementer" && verdict === "blocked"))
      fail("only an implementer's blocked handoff can dispute, and only the acceptance tests (--disputes tests)");
    const c = byId(loadCards(), id);
    const hd = join(c.dir, "handoffs");
    mkdirSync(hd, { recursive: true });
    const n = String(c.handoffs.length + 1).padStart(2, "0");
    const path = join(hd, `${n}-${from}.md`);
    writeFileSync(path, `---\nfrom: ${from}\nverdict: ${verdict}\n${disputes ? `disputes: ${disputes}\n` : ""}at: ${today()}\nstate: ${c.meta.state}\n---\n` +
      "## Summary\n\n## Acceptance criteria\n\n## Evidence\n\n## For the next step\n");
    return path;
  }

  function checkHandoff(c, role, file, sendBack) {
    if (!file) fail("--handoff <file> is required");
    const h = c.handoffs.find((h) => h.path === resolve(HOME, file) || h.file === file || relative(HOME, h.path) === file);
    if (!h) fail(`handoff ${file} is not in ${relative(HOME, c.dir)}/handoffs`);
    if (h.from !== role) fail(`handoff ${h.file} is from ${h.from}, not ${role}`);
    if (h !== c.handoffs.at(-1)) fail(`handoff ${h.file} is not the latest one`);
    const want = sendBack ? "send_back" : "forward";
    if (h.verdict !== want) fail(`handoff ${h.file} says ${h.verdict}; this move needs ${want}`);
    if (!section(readFileSync(h.path, "utf8"), "Summary")) fail(`handoff ${h.file} has no summary`);
    return h;
  }

  function move(id, to, { by, handoff, countSendBack = false } = {}, human = false) {
    const cards = loadCards();
    const c = byId(cards, id);
    const from = c.meta.state;
    const edge = EDGES[`${from}>${to}`];
    if (!edge) fail(`${from} → ${to} is not an edge of the graph`);
    if (edge.human && !human) fail(`${from} → ${to} is ${HUMANS} gate: ${CLI} approve ${id}`);
    const held = heldAt(c);
    if (held && !human) fail(`${id} waits for ${held.label} (${held.from} → ${held.to}); only ${NAME} passes it or sends it back: ${CLI} approve ${id} [--reject "<why>"]`);
    if (!human) {
      if (by !== edge.by) fail(`${from} → ${to} belongs to ${edge.by}, not ${by}`);
      checkHandoff(c, by, handoff, edge.sendBack);
    }
    if (edge.gates) {
      const g = join(c.dir, ".gates.json");
      const rec = existsSync(g) ? JSON.parse(readFileSync(g, "utf8")) : null;
      if (!rec?.passed) fail(`gates have not passed: ${CLI} gates ${id}`);
      // Commits since the gates ran that touch only the backlog (the step's own handoff) change no
      // code, so they do not send the implementer through the gates again.
      let since = [];
      if (onLoop() && rec.sha !== git("rev-parse", "HEAD")) {
        // A commit git cannot find counts as code changed.
        try { since = git("diff", "--name-only", rec.sha, "HEAD").split("\n").filter(Boolean); } catch { since = ["?"]; }
      }
      if (since.some((f) => !f.startsWith(`${config.backlogDir}/`))) fail("gates passed on an older commit; run them again");
    }
    // A human gate on this agent's step: the agent's handoff is recorded, and the card waits for the
    // human in its state. The step succeeded; the next move is the human's.
    const gate = !human && HUMAN_GATES[`${from}>${to}`];
    if (gate) {
      c.meta.needs = `${GATE_NEEDS}${from}>${to}`;
      save(c);
      commit(id, by, `${from} → ${to} waits for ${gate.label}`);
      return `${id}: waits for ${gate.label} before ${from} → ${to}; ${NAME} passes it or sends it back (${CLI} approve ${id} [--reject "<why>"], or the board)`;
    }
    if (edge.sendBack) {
      c.meta.attempts = (Number(c.meta.attempts) || 0) + 1;
      if ((!human || countSendBack) && c.meta.attempts > MAX_SEND_BACKS) {
        c.meta.attempts -= 1;
        c.meta.needs = HUMAN;
        save(c);
        commit(id, by ?? HUMAN, `sent back ${MAX_SEND_BACKS} times already; waits for ${NAME}`);
        const msg = `${id} has been sent back ${MAX_SEND_BACKS} times; flagged for ${NAME} instead`;
        // The human's own send-back at a gate is not refused: it is recorded, and the card waits on
        // them to unstick it, as an agent's third send-back does.
        if (countSendBack) return `${msg}: unstick it (${CLI} unstick ${id} ${UNSTICK_CHOICES} --reason "...", or the board)`;
        fail(msg, 3);
      }
    }
    if (to === "done" && !(c.meta.feature_context && existsSync(join(HOME, c.meta.feature_context)))) fail("done needs the feature context file");
    if (to === "ready" && (c.meta.waiting_on.length || !["S", "M"].includes(c.meta.size))) fail("Ready needs size S or M and nothing waited on");
    c.meta.state = to;
    c.meta.needs = "";
    save(c);
    // A feature leaving refinement takes its refined stories with it: the planner challenged them together.
    if (`${from}>${to}` === "refinement>backlog") for (const k of children(cards, id).filter((k) => k.meta.state === "refinement")) {
      k.meta.state = "backlog"; save(k);
    }
    commit(id, by ?? HUMAN, `${from} → ${to}`);
    return `${id}: ${from} → ${to}`;
  }

  function start(id) {
    const cards = loadCards();
    const c = byId(cards, id);
    const busy = cards.filter((k) => k !== c && isLeaf(cards, k) && BUILDING.includes(k.meta.state) && holdsSlot(k));
    if (busy.length) fail(`${busy.map((k) => k.meta.id).join(", ")} already being built`);
    if (!isLeaf(cards, c)) fail(`${id} has stories; start one of them`);
    if (unmet(cards, c).length) fail(`${id} builds on ${unmet(cards, c).join(", ")}, not accepted yet`);
    const path = newHandoff(id, "dispatcher");
    writeFileSync(path, readFileSync(path, "utf8").replace("## Summary\n", "## Summary\nStarted: the highest-priority Ready story, with nothing else in flight.\n"));
    return move(id, "in_progress", { by: "dispatcher", handoff: path });
  }

  /** A card's demo images, in name order: the first is the one the board shows. */
  const IMAGE = /\.(png|jpe?g)$/i;
  const screenshots = (c) => existsSync(join(c.dir, "demo")) ? readdirSync(join(c.dir, "demo")).filter((f) => IMAGE.test(f)).sort() : [];

  function request(id, what, { by, handoff } = {}) {
    const c = byId(loadCards(), id);
    const allowed = { "approve-plan": ["backlog", "planner"], accept: ["demo", "demo"] }[what] ?? fail(`unknown request ${what}`);
    if (c.meta.state !== allowed[0] || by !== allowed[1]) fail(`${what} is requested by ${allowed[1]} in ${allowed[0]}`);
    checkHandoff(c, by, handoff, false);
    // The human accepts from what they see: a demo comes with a picture of the change.
    if (what === "accept" && config.demo.requireScreenshot && !screenshots(c).length) {
      fail(`a demo needs a screenshot of the change: put a .png or .jpg in ${relative(HOME, join(c.dir, "demo"))}/`);
    }
    c.meta.needs = what;
    save(c);
    commit(id, by, `asks ${NAME} to ${what === "accept" ? "accept the demo" : "approve the plan"}`);
    return `${id}: needs ${what}`;
  }

  function workspaceOf(area) {
    for (let d = join(HOME, area); d.startsWith(HOME) && d !== HOME; d = dirname(d)) {
      if (existsSync(join(d, "package.json"))) return relative(HOME, d);
    }
    return null;
  }

  /** The deterministic checks, recorded for `move … review`. Never an agent. */
  function gates(id) {
    const c = byId(loadCards(), id);
    // The loop's own environment (loop.env) over the shell's, so the gates never fall back to a
    // developer's database; never the Jira credentials.
    const env = withoutJira(config, { ...process.env, ...LOOP_ENV });
    const run = (cmd, args) => {
      const r = args ? spawnSync(cmd, args, { cwd: HOME, env, encoding: "utf8", maxBuffer: 1 << 28 })
        : spawnSync(cmd, { cwd: HOME, env, encoding: "utf8", maxBuffer: 1 << 28, shell: true });
      const tail = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? r.error.message : ""}`.trim().split("\n").slice(-15).join("\n");
      return { cmd: args ? [cmd, ...args].join(" ") : cmd, code: r.status ?? 1, tail };
    };
    const results = [];
    if (onLoop() && git("status", "--porcelain")) results.push({ cmd: "git status", code: 1, tail: "uncommitted changes: commit before the gates, so they test what moves" });
    const tests = c.meta.acceptance_tests;
    if (!tests.length) results.push({ cmd: "acceptance tests", code: 1, tail: "the tester has not written acceptance tests (or declared [none] with a reason)" });
    else if (tests[0] !== "none") {
      if (!c.meta.acceptance_commit) results.push({ cmd: "acceptance tests", code: 1, tail: "acceptance_commit is not set" });
      else results.push({ ...run("git", ["diff", "--quiet", String(c.meta.acceptance_commit), "--", ...tests]), cmd: "acceptance tests untouched since the tester's commit" });
    }
    for (const cmd of config.gates.commands) results.push(run(cmd));
    const problems = validate();
    results.push({ cmd: "sdlc validate", code: problems.length ? 1 : 0, tail: problems.join("\n") });
    if (config.gates.workspaceTest) {
      for (const ws of [...new Set(c.meta.areas.map(workspaceOf).filter(Boolean))]) results.push(run(config.gates.workspaceTest.replaceAll("{ws}", ws)));
    }
    const rec = { sha: onLoop() ? git("rev-parse", "HEAD") : null, at: new Date().toISOString(), passed: results.every((r) => r.code === 0), results };
    writeFileSync(join(c.dir, ".gates.json"), JSON.stringify(rec, null, 2));
    return rec;
  }

  // ── The human's gates ──

  /** Where the human's approval or send-back takes a card from its state, or a refusal saying why not. */
  function gateTarget(c, reject) {
    if (reject !== undefined && !String(reject).trim()) fail("a send-back needs a reason");
    const held = heldAt(c);
    if (held) return reject ? "in_progress" : held.to;
    const s = c.meta.state;
    const to = reject
      ? { refinement: "refinement", backlog: "backlog", ready: "backlog", in_progress: "ready", demo: "in_progress" }[s]
      : { backlog: "ready", demo: "accepted", accepted: "done" }[s];
    if (!to) fail(`nothing for ${NAME} to ${reject ? "reject" : "approve"} in ${s}`);
    if (!reject && s === "backlog" && c.meta.needs !== "approve-plan") fail("the planner has not asked for approval yet");
    return to;
  }

  const confirm = async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    const answer = await rl.question(question);
    rl.close();
    if (!/^y(es)?$/i.test(answer.trim())) fail("not changed", 0);
  };

  async function approve(id, reject) {
    if (!process.stdin.isTTY) fail(`approve is ${HUMANS}: it runs only from an interactive terminal`);
    const c = byId(loadCards(), id);
    const to = gateTarget(c, reject);
    await confirm(`${reject ? "Send back" : "Move"} ${id} "${c.meta.title}" ${c.meta.state} → ${to}? [y/N] `);
    const lines = [applyGate(id, reject, "the terminal")];
    if (STARTS_RUN.includes(byId(loadCards(), id).meta.state)) lines.push(startRun(id));
    return lines.join("\n");
  }

  /** The human's decision, once confirmed: in the terminal, or on the board that terminal serves. */
  function applyGate(id, reject, via) {
    const c = byId(loadCards(), id);
    const s = c.meta.state;
    const to = gateTarget(c, reject);
    const held = heldAt(c);
    const path = newHandoff(id, HUMAN, reject ? "send_back" : "forward");
    writeFileSync(path, readFileSync(path, "utf8").replace("## Summary\n",
      `## Summary\n${reject ? `Sent back: ${reject}` : `Approved: ${s} → ${to}.`} (From ${via}${held ? `, at ${held.label}` : ""}.)\n`));
    // A human gate on an agent's step: the held move, or a send-back that counts like the agent's.
    if (held) {
      if (!reject) {
        const fresh = byId(loadCards(), id);
        fresh.meta.approvals = [...fresh.meta.approvals, `${to} ${today()}`];
        save(fresh);
      }
      const out = move(id, to, { by: HUMAN, handoff: path, countSendBack: !!reject }, true);
      return /flagged/.test(out) ? out : `${id}: ${s} → ${to} (${held.label})`;
    }
    if (reject && s === "refinement") {
      commit(id, HUMAN, `guidance for the refiner: ${reject}`);
      return `${id}: back to the refiner with your guidance; the challenge count starts again`;
    }
    if (reject && s === "backlog") {
      const fresh = byId(loadCards(), id);
      fresh.meta.needs = "";
      save(fresh);
      commit(id, HUMAN, `plan sent back: ${reject}`);
      return `${id}: plan sent back to the planner`;
    }
    if (!reject) {
      const fresh = byId(loadCards(), id);
      fresh.meta.approvals = [...fresh.meta.approvals, `${to} ${today()}`];
      // Acceptance tests are written once a story starts, so any it has on reaching Ready again were
      // written for an earlier plan: the tester rewrites them first. (A re-planned story was once
      // refused by its own implementer over tests asserting the plan it replaced.)
      if (s === "backlog" && fresh.meta.acceptance_commit) {
        fresh.meta.acceptance_tests = [];
        fresh.meta.acceptance_commit = "";
      }
      save(fresh);
    }
    move(id, to, { by: HUMAN, handoff: path }, true);
    return `${id}: ${s} → ${to}`;
  }

  /**
   * A gate given in an issue tracker (docs/jira.md): someone moved the card's work item to the status
   * or label of state `to`. This is a separate door from `approve` and the served board, and it is
   * shut unless the project's config says `jira.allowGates: true`, because opening it makes anyone
   * who can transition the work item able to give the human's approval. Every check is the graph's
   * own: an edge that does not exist, an agent's edge, a plan not asked for, a send-back without a
   * reason are refused with the same words as anywhere else.
   */
  function trackerGate(id, to, { by, reason, source = "Jira" } = {}) {
    const c = byId(loadCards(), id);
    const from = c.meta.state;
    if (from === to) fail(`${id} is in ${to} already`);
    const edge = EDGES[`${from}>${to}`];
    if (!edge) fail(`${from} → ${to} is not an edge of the graph`);
    const held = heldAt(c);
    // A card waiting at a human gate on an agent's step: passing it, or sending it back, is the human's.
    const atGate = held && (to === held.to || to === "in_progress");
    if (!edge.human && !atGate) fail(`${from} → ${to} belongs to ${edge.by}, not a person in ${source}`);
    if (config.jira?.allowGates !== true) fail(`${from} → ${to} is ${HUMANS} gate, and gates from ${source} are off (jira.allowGates)`);
    const reject = rank(to) < rank(from) ? String(reason ?? "") : undefined;
    if (gateTarget(c, reject) !== to) fail(`${from} → ${to} is not ${HUMANS} gate from ${from}`);
    return applyGate(id, reject, `${source}, by ${String(by || "someone").trim()}`);
  }

  /** Whether a card waits on the human: flagged, blocked, or challenged too often. */
  const needsHuman = (c) => waitsOnHuman(c) || stuck(c) || !!heldAt(c);

  // Another round is allowed once per approved plan: a story stuck again after one is a plan problem.
  const retried = (c) => {
    const since = c.handoffs.findLastIndex((h) => h.from === HUMAN && /^Approved: backlog → ready/.test(h.summary ?? ""));
    return c.handoffs.slice(since + 1).filter((h) => h.from === HUMAN && /^Another round \(unstuck/.test(h.summary ?? "")).length;
  };

  function unstickTarget(c, choice, reason) {
    if (!(BUILDING.includes(c.meta.state) && waitsOnHuman(c))) fail(`${c.meta.id} is not waiting for you to unstick it`);
    const u = UNSTICK[choice] ?? fail("unstick takes retry, replan, park or tester");
    if (choice === "retry" && retried(c)) fail(`${c.meta.id} has had another round on this plan already; re-plan or park it`);
    if (choice === "tester" && !(c.meta.state === "in_progress" && blocked(c) && c.meta.acceptance_tests.length && c.meta.acceptance_tests[0] !== "none"))
      fail(`${c.meta.id} is not blocked in In progress with acceptance tests for the tester to settle`);
    if (!String(reason ?? "").trim()) fail("unsticking needs your guidance for the next agent");
    return u;
  }

  async function unstick(id, choice, reason) {
    if (!process.stdin.isTTY) fail(`unstick is ${HUMANS}: it runs only from an interactive terminal`);
    const c = byId(loadCards(), id);
    const u = unstickTarget(c, choice, reason);
    await confirm(`${u.verb}: ${id} "${c.meta.title}" ${c.meta.state} → ${u.to}? [y/N] `);
    return [applyUnstick(id, choice, reason, "the terminal"), startRun(id)].join("\n");
  }

  function applyUnstick(id, choice, reason, via) {
    const c = byId(loadCards(), id);
    const u = unstickTarget(c, choice, reason);
    const s = c.meta.state;
    const path = newHandoff(id, HUMAN, "send_back");
    const code = ["retry", "tester"].includes(choice) ? "" : `\nThe earlier attempt's code is on ${LOOP_BRANCH}: the plan says what to keep, rework or remove.`;
    writeFileSync(path, readFileSync(path, "utf8").replace("## Summary\n",
      `## Summary\n${u.verb} (unstuck from ${s}, from ${via}): ${String(reason).trim()}${code}\n`));
    const fresh = byId(loadCards(), id);
    fresh.meta.state = u.to;
    // Sending a story to the tester keeps its send-back count: it is not another round.
    if (choice !== "tester") fresh.meta.attempts = 0;
    fresh.meta.needs = choice === "park" ? "approve-plan" : "";
    save(fresh);
    commit(id, HUMAN, `unstuck from ${s}: ${choice}`);
    return `${id}: ${s} → ${u.to}, ${u.said}`;
  }

  // ── The board ──

  function boardData() {
    const cards = loadCards();
    return {
      generated: new Date().toISOString(), states: STATES, next: next(cards), problems: validate(cards),
      config: { human: { role: HUMAN, name: NAME }, cli: CLI, title: config.title, loopBranch: LOOP_BRANCH, backlogDir: config.backlogDir },
      cards: cards.map((c) => ({
        ...c.meta, needs: c.meta.needs || (stuck(c) || blocked(c) ? HUMAN : ""), blocked: blocked(c), tester_settles: testerSettles(c), gate: gateView(c), display_state: displayState(cards, c), leaf: isLeaf(cards, c),
        why: section(c.body, "Why").split("\n\n")[0], criteria: criteria(c.body),
        stories: children(cards, c.meta.id).map((k) => k.meta.id), demo: existsSync(join(c.dir, "demo.md")),
        folder: relative(BACKLOG, c.dir), screenshots: screenshots(c), retried: retried(c) > 0, unmet: unmet(cards, c),
        handoffs: c.handoffs.map(({ file, from, verdict, at, summary }) => ({ file, from, verdict, at, summary })),
      })),
    };
  }

  /**
   * What the human reads at a gate on an agent's step: the agent's latest handoff (its summary, and
   * its evidence, which for the tester is the evidence per criterion), and the commits to read: the
   * story's since the commit that moved it to In progress, and the last round's since the latest one.
   */
  function gateView(c) {
    const g = heldAt(c);
    if (!g) return null;
    const h = [...c.handoffs].reverse().find((x) => x.from !== HUMAN);
    const text = h ? readFileSync(h.path, "utf8") : "";
    let range = null;
    try {
      const id = escapeRe(c.meta.id);
      const shas = git("log", "--format=%h", "-E", `--grep=^${id}: ([a-z_]+ → in_progress|unstuck from [a-z_]+: retry)$`).split("\n").filter(Boolean);
      if (shas.length) range = { story: `${shas.at(-1)}..HEAD`, round: shas.length > 1 ? `${shas[0]}..HEAD` : null, head: git("rev-parse", "--short", "HEAD") };
    } catch { /* not a git checkout: no range */ }
    return { ...g, handoff: h ? { file: h.file, from: h.from, verdict: h.verdict, summary: section(text, "Summary"), evidence: section(text, "Evidence") } : null, range };
  }

  const boardHtml = (data) => readFileSync(join(PKG_ROOT, "src", "board.html"), "utf8")
    .replace("/*BOARD_DATA*/null", JSON.stringify(data).replace(/</g, "\\u003c"));

  function board(out) {
    const path = resolve(out ?? join(BACKLOG, "board.html"));
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, boardHtml(boardData()));
    return path;
  }

  /**
   * The board, served to this machine only, where dragging a card applies the human's gate. Only the
   * human's moves are offered (Ready, Accepted, Done, sending a card back, unsticking); every agent
   * edge refuses as it does from the CLI. A request must carry the token printed in the terminal that
   * started the server, come from the board's own page (Host and Origin), and say which state it saw
   * the card in, so a stale board cannot move a card that has moved since.
   */
  function boardServer({ token, port = 0, onRun = () => "" } = {}) {
    if (!token || token.length < 32) fail("the board needs a token of at least 32 characters");
    const want = Buffer.from(token);
    const server = createServer((req, res) => {
      const addr = `127.0.0.1:${server.address().port}`;
      const send = (status, body, type = "application/json") => {
        res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-frame-options": "DENY",
          "content-security-policy": "frame-ancestors 'none'" });
        res.end(type === "application/json" ? JSON.stringify(body) : body);
      };
      // Another site's page in the same browser reaches 127.0.0.1 too; a rebinding hostname would
      // arrive with its own Host. Only the board's own address is answered.
      if (req.headers.host !== addr) return send(403, { error: "wrong host" });
      const url = new URL(req.url, `http://${addr}`);
      try {
        const live = () => ({ ...boardData(), serve: true, run: runStatus(), activity: activity() });
        if (req.method === "GET" && url.pathname === "/") return send(200, boardHtml(live()), "text/html; charset=utf-8");
        if (req.method === "GET" && url.pathname === "/data") return send(200, live());
        // A demo's screenshots, and nothing else of the backlog: /shots/<card folder>/<image>.
        const shot = req.method === "GET" && /^\/shots\/([^/]+)\/([^/]+)$/.exec(url.pathname);
        if (shot) {
          const [folder, file] = [decodeURIComponent(shot[1]), decodeURIComponent(shot[2])];
          const c = loadCards().find((k) => relative(BACKLOG, k.dir) === folder);
          if (!c || !screenshots(c).includes(file)) return send(404, { error: "not found" });
          res.writeHead(200, { "content-type": /png$/i.test(file) ? "image/png" : "image/jpeg", "cache-control": "no-store" });
          return res.end(readFileSync(join(c.dir, "demo", file)));
        }
        if (req.method !== "POST" || url.pathname !== "/gate") return send(404, { error: "not found" });
        const got = Buffer.from(String(req.headers["x-board-token"] ?? ""));
        if (req.headers.origin !== `http://${addr}` || got.length !== want.length || !timingSafeEqual(got, want)) {
          return send(403, { error: "this board's page, with the token from the terminal that serves it, is the only way in" });
        }
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return send(415, { error: "json only" });
        let raw = "";
        req.on("data", (d) => { raw += d; if (raw.length > 10_000) req.destroy(); });
        req.on("end", () => {
          try {
            const { id, action, reason, from, choice } = JSON.parse(raw || "{}");
            if (!["approve", "reject", "unstick"].includes(action)) fail("action is approve, reject or unstick");
            const c = byId(loadCards(), String(id));
            if (c.meta.state !== from) return send(409, { error: `${c.meta.id} is in ${c.meta.state} now, not ${from}; the board has refreshed` });
            // Every way out of a stuck card gives the loop work: the story again, its plan, or the next one.
            if (action === "unstick") {
              const message = applyUnstick(c.meta.id, String(choice ?? ""), String(reason ?? ""), "the board");
              const run = onRun(c.meta.id);
              return send(200, { message: run ? `${message}; ${run}` : message });
            }
            const message = applyGate(c.meta.id, action === "reject" ? String(reason ?? "") : undefined, "the board");
            const run = STARTS_RUN.includes(byId(loadCards(), c.meta.id).meta.state) ? onRun(c.meta.id) : "";
            send(200, { message: run ? `${message}; ${run}` : message });
          } catch (err) {
            send(err instanceof SdlcError ? 400 : 500, { error: err instanceof SdlcError ? err.message : `failed: ${err.message}` });
          }
        });
      } catch (err) {
        send(err instanceof SdlcError ? 400 : 500, { error: err.message });
      }
    });
    return new Promise((ok) => server.listen(port, "127.0.0.1", () => ok(server)));
  }

  // ── The running loop ──

  /** Whether a loop run holds the lock the loop script takes, and since when: the board animates its work. */
  function runStatus() {
    const lock = join(STATE_DIR, "run.lock");
    try {
      const pid = Number(readFileSync(join(lock, "pid"), "utf8").trim());
      process.kill(pid, 0);
      return { active: true, since: statSync(lock).mtime.toISOString() };
    } catch { return { active: false }; }
  }

  /**
   * What each agent of the running loop did last, by card: a line per agent, from the activity file
   * the orchestrator writes as its steps report. Only agents heard from in the last fifteen minutes;
   * one waiting on a command it started (the gates, a long suite) stays for an hour, then counts as
   * gone. Best effort: a missing or broken file yields nothing.
   */
  const QUIET_MS = 15 * 60_000;
  const ACTIVITY = join(STATE_DIR, "activity.json");
  function activity(now = Date.now(), file = ACTIVITY) {
    const out = {};
    try {
      const all = JSON.parse(readFileSync(file, "utf8"));
      for (const [id, lines] of Object.entries(all)) {
        for (const a of Array.isArray(lines) ? lines : []) {
          const age = now - new Date(a.at).getTime();
          if (Number.isNaN(age) || !a.role || !a.text) continue;
          if (age > QUIET_MS * 4 || (!a.waiting && age > QUIET_MS)) continue;
          (out[id] ??= []).push({ role: a.role, text: a.text, at: a.at, ...(a.waiting ? { waiting: true } : {}) });
        }
      }
    } catch { /* best effort */ }
    return out;
  }

  /** The orchestrator's side of the activity file: one line per (card, step), replaced as it reports. */
  function recordActivity(id, key, entry) {
    mkdirSync(STATE_DIR, { recursive: true });
    let all = {};
    try { all = JSON.parse(readFileSync(ACTIVITY, "utf8")); } catch { /* starts empty */ }
    const lines = (all[id] ?? []).filter((a) => a.key !== key);
    if (entry) lines.push({ key, ...entry });
    all[id] = lines;
    const tmp = `${ACTIVITY}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(all));
    renameSync(tmp, ACTIVITY);
  }

  /**
   * The human sending a card to In progress or Ready starts the loop, so they do not have to ask: the
   * same headless run the schedule makes (scripts/sdlc-loop.sh), in the background. The script holds
   * a lock; the rerun file makes a run already going run again when it finishes. SDLC_NO_RUN=1 skips it.
   */
  function startRun(id) {
    const script = join(PKG_ROOT, "scripts", "sdlc-loop.sh");
    if (process.env.SDLC_NO_RUN === "1" || !existsSync(script)) return `${id} waits for the next loop run`;
    mkdirSync(STATE_DIR, { recursive: true });
    writeFileSync(join(STATE_DIR, "rerun"), `${id} ${new Date().toISOString()}\n`);
    spawn(script, [], { detached: true, stdio: "ignore", cwd: root, env: { ...process.env, SDLC_ROOT: root } }).unref();
    return `the loop has started (log: ${relative(root, join(STATE_DIR, `${today()}.log`))}); it builds what is in flight, else the top Ready story`;
  }

  async function serve(port) {
    // As with approve: the loop's agents run without a terminal, so none of them can start this.
    if (!process.stdin.isTTY) fail(`serve is ${HUMANS}: it runs only from an interactive terminal`);
    const token = randomBytes(32).toString("hex");
    const server = await boardServer({ token, port: Number(port) || 0, onRun: (id) => { const l = startRun(id); console.log(l); return l; } });
    // The token rides in the fragment, which the browser never sends, so it is in no log.
    const url = `http://127.0.0.1:${server.address().port}/#${token}`;
    console.log(`The board, with your gates: ${url}\nDrag a card to approve or send it back. Ctrl-C stops it.`);
    // Work already waiting when the board opens (a story in flight or Ready) gets a run too.
    const n = next();
    if (n.build && !runStatus().active) console.log(startRun(n.build.id));
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? null : "xdg-open";
    if (opener) spawnSync(opener, [url], { stdio: "ignore" });
    return server;
  }

  function initLoop(base, install) {
    if (existsSync(LOOP_DIR)) fail(`${relative(root, LOOP_DIR)} already exists`);
    if (!base) fail("--base <ref> is required: the commit the loop starts from");
    execFileSync("git", ["-C", root, "worktree", "add", "-b", LOOP_BRANCH, LOOP_DIR, base], { stdio: "inherit" });
    if (install && config.loop.install) execFileSync(config.loop.install, { cwd: LOOP_DIR, stdio: "inherit", shell: true });
    return `${LOOP_DIR} on ${LOOP_BRANCH}${install || !config.loop.install ? "" : ` — run ${config.loop.install} there before the first run`}`;
  }

  return {
    root, home: HOME, backlog: BACKLOG, stateDir: STATE_DIR, loopDir: LOOP_DIR, config, loopEnv: LOOP_ENV,
    loadCards, list, show, cardData, validate, next, newHandoff, move, start, request, gates, commit,
    addCard, saveCard: save, trackerGate, needsHuman, heldAt,
    gateTarget, applyGate, approve, unstickTarget, applyUnstick, unstick, retried, challenges, blocked, testerSettles, settled, unmet,
    boardData, board, boardServer, serve, runStatus, activity, recordActivity, startRun, initLoop,
  };
}
