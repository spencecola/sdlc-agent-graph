/**
 * sdlc.config.json at the project root, merged over these defaults. Everything project-specific
 * lives here: who the human is, the loop's branch and worktree, the gate commands, the reviewer
 * lenses and which paths call them, and the files each role may commit.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG_FILE = "sdlc.config.json";

export const DEFAULTS = {
  // The one person whose gates (Ready, Accepted, Done, unstick) the loop waits on. `role` is the id
  // their handoffs carry (`from: owner`); `name` is how messages and the board speak of them.
  human: { role: "owner", name: "the owner" },
  // How messages tell a person to run the CLI.
  cli: "npx sdlc",
  title: "Build board",
  // Card ids: <prefix>-<number>, stories <prefix>-<number>.<k>.
  idPrefix: "F",
  backlogDir: "backlog",
  // Feature context files, written when a story is accepted, and the folders their cited paths may name.
  contextDir: "features",
  contextCitePrefixes: ["src", "lib", "test", "tests", "packages", "apps", "scripts", "docs"],
  questionsFile: "QUESTIONS.md",
  findingsFile: "review-findings.jsonl",
  maxSendBacks: 2,
  // Refinement is cheaper than a build, so the planner gets one more round before the human is asked.
  maxChallenges: 3,
  loop: {
    branch: "sdlc/loop",
    worktree: ".sdlc/worktrees/loop",
    mainBranch: "main",
    // Run in a fresh worktree by `init-loop --install`.
    install: "npm ci",
    // Shell commands the loop script runs before each run; a failure is logged, not fatal. Where the
    // loop's own test stack (a database, a service) is started, e.g. `docker compose -f x.yml up -d --wait`.
    prepare: [],
    // Environment variables the loop runs in: the prepare commands, the gates and every agent step get
    // them, over the process's own, so a developer's shell cannot point the loop at their database.
    // The Jira credential variables are never taken from here.
    env: {},
    // Lock, rerun request, logs and the live activity file.
    stateDir: ".sdlc/run",
  },
  gates: {
    // Shell commands, run in the loop worktree; each must exit 0. `validate` always runs too.
    commands: ["npm test"],
    // If set, run once per npm workspace a card's `areas` fall in; {ws} is the workspace path.
    workspaceTest: "",
  },
  // Only these roles commit the worktree's code; every other role commits its card and own files.
  codeRoles: ["implementer", "tester"],
  // Extra paths each non-code role may commit besides its card. null = derived from the files above.
  ownFiles: null,
  demo: { requireScreenshot: true },
  // Human gates on agent steps (docs/loop.md): edge → { label, holdsSlot, jiraStatus }. When the agent
  // that owns the edge makes the move, the card stays and waits for the human to pass it or send it
  // back. Only review>testing and testing>demo can be gated. Off by default.
  humanGates: {},
  // Review lenses: an agent name, and the path patterns (regular expressions over a card's `areas`)
  // that call it. No `paths` means every story gets it.
  reviewers: [{ agent: "code-reviewer" }],
  // Where agent definitions are looked up, project first; the package's agents/ is always last.
  agentsDirs: [".sdlc/agents"],
  runner: {
    name: "claude",
    permissionMode: "auto",
    model: "",
    timeoutMinutes: 0,
    extraArgs: [],
  },
  // A trailer added to agents' commits (e.g. "Co-Authored-By: ..."); none by default.
  commitTrailer: "",
  // Jira Cloud sync (docs/jira.md). Off unless enabled. Credentials come from the environment only.
  jira: {
    enabled: false,
    site: "",                       // https://your-site.atlassian.net
    project: "",                    // the project key
    jql: "",                        // which work items become cards; default: the project's epics and stories
    emailEnv: "JIRA_EMAIL",
    tokenEnv: "JIRA_API_TOKEN",
    issueTypes: { feature: "Epic", story: "Story" },
    // Each state's Jira status. Several states may share one; the label shows the exact state.
    statuses: {
      refinement: "To Do", backlog: "To Do", ready: "To Do",
      in_progress: "In Progress",
      review: "In Review", testing: "In Review", demo: "In Review",
      accepted: "Done", done: "Done",
    },
    stateLabelPrefix: "sdlc:",
    // Card areas become labels with this prefix, or components (which must exist in the project).
    areas: "labels",
    areaLabelPrefix: "area:",
    linkType: "Blocks",
    // Card priority n is the n-th name; a lower card priority than the list's length takes the last.
    priorities: ["Highest", "High", "Medium", "Low", "Lowest"],
    // Custom field ids, e.g. customfield_10016. Empty: the field is not synced.
    fields: { storyPoints: "", flagged: "", epicName: "" },
    points: { S: 1, M: 3, L: 8 },
    // Acceptance criteria as an ADF task list (checkboxes), or a bullet list if a site refuses task lists.
    criteriaAs: "taskList",
    // Let a person's transition in Jira give the human's gates. See docs/jira.md before turning it on.
    allowGates: false,
    // The loop script runs a sync pass before and after each run.
    syncAroundRun: false,
    stateFile: ".sdlc/jira-state.json",
  },
};

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);

function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  return out;
}

/** The nearest folder at or above `start` that holds sdlc.config.json, else the nearest git root, else start. */
export function findRoot(start = process.env.SDLC_ROOT || process.cwd()) {
  const first = resolve(start);
  for (const marker of [CONFIG_FILE, ".git"]) {
    for (let d = first; ; d = dirname(d)) {
      if (existsSync(join(d, marker))) return d;
      if (dirname(d) === d) break;
    }
  }
  return first;
}

export function loadConfig(root, overrides = {}) {
  const file = join(root, CONFIG_FILE);
  let own = {};
  if (existsSync(file)) {
    try { own = JSON.parse(readFileSync(file, "utf8")); } catch (err) { throw new Error(`${file}: ${err.message}`); }
  }
  const c = merge(merge(DEFAULTS, own), overrides);
  c.ownFiles ??= { "context-writer": [c.contextDir], reviewer: [c.findingsFile], refiner: [c.questionsFile] };
  if (!/^[a-z][a-z-]*$/.test(c.human.role)) throw new Error(`human.role must be lower-case letters and dashes: ${c.human.role}`);
  if (AGENT_ROLES.includes(c.human.role)) throw new Error(`human.role ${c.human.role} is an agent's role`);
  if (!/^[A-Z][A-Z0-9]*$/.test(c.idPrefix)) throw new Error(`idPrefix must be capital letters or digits: ${c.idPrefix}`);
  return c;
}

/** The roles that write handoffs. The human's role is added from the config. */
export const AGENT_ROLES = ["refiner", "planner", "dispatcher", "tester", "implementer", "reviewer", "demo", "context-writer"];

/**
 * The config's `loop.env`, checked: names a shell can export, string values, and never the Jira
 * credential variables (no agent step may hold them; docs/jira.md).
 */
export function loopEnv(c) {
  const raw = c.loop?.env ?? {};
  if (!isObj(raw)) throw new Error("loop.env must be an object of NAME → value");
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`loop.env: ${k} is not a variable name`);
    if (!["string", "number", "boolean"].includes(typeof v)) throw new Error(`loop.env: ${k} must be a string`);
    out[k] = String(v);
  }
  return withoutJira(c, out);
}

/** An environment without the Jira credential variables the config names. */
export function withoutJira(c, env) {
  const out = { ...env };
  for (const k of [c.jira?.emailEnv, c.jira?.tokenEnv]) if (k) delete out[k];
  return out;
}

/** A dotted key's value, for the loop script: `sdlc config loop.worktree`. */
export function configValue(c, key) {
  let v = c;
  for (const part of key.split(".")) v = v?.[part];
  return v;
}
