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
    // Shell commands the loop script runs before each run; a failure is logged, not fatal.
    prepare: [],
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

/** A dotted key's value, for the loop script: `sdlc config loop.worktree`. */
export function configValue(c, key) {
  let v = c;
  for (const part of key.split(".")) v = v?.[part];
  return v;
}
