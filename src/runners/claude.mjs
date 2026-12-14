/**
 * The Claude Code runner: each step is one non-interactive `claude` session in the loop worktree.
 *
 *   claude -p <task> --output-format stream-json --verbose [--json-schema <schema>]
 *          [--agents <{role: definition}> --agent <role>] --permission-mode <mode> [--model <m>]
 *
 * The agent definition (agents/<role>.md: front matter plus prompt) is passed with --agents, so the
 * project needs no copy in .claude/agents. The stream's tool calls feed the board's activity lines;
 * its final `result` event carries the structured answer.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PKG_ROOT } from "../config.mjs";
import { readAnswer } from "./structured.mjs";

/** Front matter (`key: value` lines) and body of an agent definition. */
export function parseAgent(text) {
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(text);
  if (!m) return { meta: {}, prompt: text.trim() };
  const meta = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-zA-Z_-]+):\s*(.*)$/.exec(line);
    if (kv) meta[kv[1]] = kv[2].trim();
  }
  return { meta, prompt: m[2].trim() };
}

/** The agent definition for a role: the project's dirs first, then the package's agents/ and agents/examples/. */
export function findAgent(role, { root, dirs = [] }) {
  const places = [...dirs.map((d) => resolve(root, d)), join(PKG_ROOT, "agents"), join(PKG_ROOT, "agents", "examples")];
  for (const d of places) {
    const f = join(d, `${role}.md`);
    if (existsSync(f)) return { file: f, ...parseAgent(readFileSync(f, "utf8")) };
  }
  return null;
}

function describeTool(name, input = {}) {
  const file = (p) => String(p ?? "").split("/").pop();
  switch (name) {
    case "Bash": return input.description || String(input.command ?? "").split("&&").pop().trim();
    case "Edit": case "MultiEdit": return `editing ${file(input.file_path)}`;
    case "Write": return `writing ${file(input.file_path)}`;
    case "Read": return `reading ${file(input.file_path)}`;
    case "Grep": return `searching for ${input.pattern}`;
    case "Glob": return `looking for ${input.pattern}`;
    case "StructuredOutput": return "reporting back";
    default: return name;
  }
}

export function createRunner({ config, root }) {
  const opts = config.runner ?? {};
  const bin = opts.command || "claude";

  /**
   * runStep({ role, task, cwd, schema, env, onActivity }) → { value, problem, raw }
   * `value` is the parsed answer (null if the step did not finish or its answer did not fit).
   */
  function runStep({ role, task, cwd, schema, env = process.env, onActivity = () => {} }) {
    const args = ["-p", task, "--output-format", "stream-json", "--verbose"];
    if (schema) args.push("--json-schema", JSON.stringify(schema));
    if (role) {
      const agent = findAgent(role, { root, dirs: config.agentsDirs ?? [] });
      if (!agent) return Promise.resolve({ value: null, problem: `no agent definition for ${role}`, raw: "" });
      const def = { description: agent.meta.description || role, prompt: agent.prompt };
      if (agent.meta.tools) def.tools = agent.meta.tools.split(",").map((t) => t.trim()).filter(Boolean);
      if (agent.meta.model) def.model = agent.meta.model;
      args.push("--agents", JSON.stringify({ [role]: def }), "--agent", role);
    }
    if (opts.permissionMode) args.push("--permission-mode", opts.permissionMode);
    if (opts.model) args.push("--model", opts.model);
    args.push(...(opts.extraArgs ?? []));

    return new Promise((done) => {
      const child = spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      let buf = "", err = "", final = null, lastText = "";
      const timer = opts.timeoutMinutes ? setTimeout(() => child.kill("SIGTERM"), opts.timeoutMinutes * 60_000) : null;
      const line = (l) => {
        let d; try { d = JSON.parse(l); } catch { return; }
        if (d.type === "result") { final = d; return; }
        const content = d.message?.content;
        if (!Array.isArray(content)) return;
        if (d.type === "user" && content.some((x) => x.type === "tool_result")) onActivity({ text: lastText, waiting: false });
        if (d.type !== "assistant") return;
        for (const x of content) {
          const text = x.type === "tool_use" ? describeTool(x.name, x.input) : x.type === "text" ? x.text : "";
          const clean = String(text ?? "").replace(/\s+/g, " ").trim();
          if (!clean) continue;
          lastText = clean.length > 110 ? `${clean.slice(0, 107)}…` : clean;
          onActivity({ text: lastText, waiting: x.type === "tool_use" });
        }
      };
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        let i;
        while ((i = buf.indexOf("\n")) >= 0) { line(buf.slice(0, i)); buf = buf.slice(i + 1); }
      });
      child.stderr.on("data", (chunk) => { err = (err + chunk).slice(-4000); });
      child.on("error", (e) => { if (timer) clearTimeout(timer); done({ value: null, problem: `${bin}: ${e.message}`, raw: "" }); });
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        if (buf.trim()) line(buf);
        if (!final) return done({ value: null, problem: `${bin} exited ${code} without a result${err ? `: ${err.trim().split("\n").pop()}` : ""}`, raw: "" });
        if (final.is_error) return done({ value: null, problem: `the step ended in error: ${final.subtype ?? ""} ${String(final.result ?? "").slice(0, 300)}`, raw: String(final.result ?? "") });
        if (!schema) return done({ value: { summary: String(final.result ?? "") }, problem: "", raw: String(final.result ?? "") });
        const { value, problem } = readAnswer(final.structured_output ?? final.result, schema);
        done({ value, problem, raw: String(final.result ?? "") });
      });
    });
  }

  return { name: "claude", runStep };
}
