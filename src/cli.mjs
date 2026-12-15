/**
 * sdlc — the build loop's graph, from the command line.
 *
 *   list | show <id> [--json] | validate | next | config [<key>] | loop-env
 *   handoff <id> --from <role> [--verdict forward|send_back|blocked] [--disputes tests]
 *   move <id> <state> --by <role> --handoff <file>
 *   start <id>                        Ready → In progress, if nothing else is in flight
 *   request <id> approve-plan|accept --by <role> --handoff <file>
 *   gates <id>                        the deterministic checks, recorded for `move`
 *   commit <id> --by <role> --message <msg>   on the loop branch only
 *   approve <id> [--reject <why>]     the human's gates (interactive terminal only)
 *   unstick <id> retry|replan|park|tester --reason <words>   the human: a story that waits on them
 *   serve [--port <n>]                the board on 127.0.0.1, where dragging a card is the human's gate
 *   board [--out <file>]              the board as a read-only HTML file
 *   init-loop --base <ref> [--install]   create the loop worktree once
 *   run [--today YYYY-MM-DD] [--dir <worktree>]   one run of the loop (what the loop script calls)
 *   jira check | sync | watch [--interval <seconds>]   the Jira Cloud sync (docs/jira.md)
 */
import { relative } from "node:path";
import { configValue } from "./config.mjs";
import { SdlcError, project } from "./core.mjs";

const USAGE = `  list | show <id> [--json] | validate | next | config [<key>] | loop-env
  handoff <id> --from <role> [--verdict forward|send_back|blocked] [--disputes tests]
  move <id> <state> --by <role> --handoff <file>
  start <id>
  request <id> approve-plan|accept --by <role> --handoff <file>
  gates <id>
  commit <id> --by <role> --message <msg>
  approve <id> [--reject <why>]
  unstick <id> retry|replan|park|tester --reason <words>
  serve [--port <n>]
  board [--out <file>]
  init-loop --base <ref> [--install]
  run [--today YYYY-MM-DD] [--dir <worktree>]
  jira check | sync | watch [--interval <seconds>]`;

export async function main(argv = process.argv.slice(2)) {
  const flag = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
  const need = (name) => flag(name) ?? (() => { throw new SdlcError(`--${name} is required`); })();
  const [cmd, a1, a2] = argv;
  try {
    if (cmd === "run") {
      const { runOnce } = await import("./run.mjs");
      const report = await runOnce({ today: flag("today"), dir: flag("dir") });
      console.log(JSON.stringify(report, null, 2));
      return 0;
    }
    if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") { console.log(`Usage: sdlc <command>\n\n${USAGE}`); return 0; }
    const p = project();
    switch (cmd) {
      case "list": console.log(p.list() || "no cards"); break;
      case "show": console.log(argv.includes("--json") ? JSON.stringify(p.cardData(a1), null, 2) : p.show(a1)); break;
      case "validate": {
        const problems = p.validate();
        if (problems.length) { console.error(problems.join("\n")); return 1; }
        console.log("backlog and feature context are valid");
        break;
      }
      case "next": console.log(JSON.stringify(p.next(), null, 2)); break;
      case "config": {
        const v = a1 ? configValue(p.config, a1) : p.config;
        console.log(Array.isArray(v) ? v.join("\n") : typeof v === "object" ? JSON.stringify(v, null, 2) : String(v ?? ""));
        break;
      }
      case "loop-env": {
        // For the loop script: the loop's environment as shell exports, before its prepare commands.
        const q = (v) => `'${String(v).replaceAll("'", "'\\''")}'`;
        for (const [k, v] of Object.entries(p.loopEnv)) console.log(`export ${k}=${q(v)}`);
        break;
      }
      case "handoff": console.log(relative(p.home, p.newHandoff(a1, need("from"), flag("verdict"), flag("disputes")))); break;
      case "move": console.log(p.move(a1, a2, { by: flag("by"), handoff: flag("handoff") })); break;
      case "start": console.log(p.start(a1)); break;
      case "request": console.log(p.request(a1, a2, { by: flag("by"), handoff: flag("handoff") })); break;
      case "gates": {
        const rec = p.gates(a1);
        console.log(JSON.stringify(rec, null, 2));
        if (!rec.passed) return 1;
        break;
      }
      case "commit": {
        const id = p.cardData(a1).id;
        p.commit(id, need("by"), need("message"));
        break;
      }
      case "approve": console.log(await p.approve(a1, flag("reject"))); break;
      case "unstick": console.log(await p.unstick(a1, a2, flag("reason"))); break;
      case "serve": await p.serve(flag("port")); return null;
      case "board": console.log(p.board(flag("out"))); break;
      case "init-loop": console.log(p.initLoop(flag("base"), argv.includes("--install"))); break;
      case "jira": return await jira(p, a1, flag);
      default: console.error(`sdlc: unknown command ${cmd}\n\nUsage: sdlc <command>\n\n${USAGE}`); return 1;
    }
    return 0;
  } catch (err) {
    if (!(err instanceof SdlcError)) throw err;
    console.error(`sdlc: ${err.message}`);
    return err.code;
  }
}

/**
 * The Jira Cloud sync (docs/jira.md). `check` needs only credentials; `sync` and `watch` also need
 * jira.enabled. A pass waits while a loop run holds the worktree, unless the loop script runs it.
 */
async function jira(p, sub, flag) {
  const J = p.config.jira;
  const { JiraError, clientFromConfig } = await import("./jira/client.mjs");
  const { checkSetup, syncOnce } = await import("./jira/sync.mjs");
  const log = (s) => console.error(s);
  if (!["check", "sync", "watch"].includes(sub)) throw new SdlcError("jira takes check, sync or watch [--interval <seconds>]");
  if (sub !== "check" && !J.enabled) throw new SdlcError("the Jira sync is off: set jira.enabled in sdlc.config.json");
  let client;
  try { client = clientFromConfig(J, process.env, { log }); } catch (err) { throw new SdlcError(err.message); }
  if (sub === "check") {
    const r = await checkSetup({ config: p.config, client });
    for (const l of r.lines) console.log(l);
    for (const m of r.missing) console.log(`missing: ${m}`);
    console.log(r.ok ? "the Jira setup has everything the config names" : `${r.missing.length} thing(s) missing`);
    return r.ok ? 0 : 1;
  }
  const pass = async () => {
    if (process.env.SDLC_JIRA_IN_RUN !== "1" && p.runStatus().active) { log("jira: a loop run is going; this pass waits for the next one"); return; }
    const r = await syncOnce({ project: p, client, log, startRun: (id) => p.startRun(id) });
    const counts = ["imported", "created", "pulled", "pushed", "transitions", "gates", "refused", "conflicts"]
      .filter((k) => r[k].length).map((k) => `${r[k].length} ${k}`);
    if (r.comments) counts.push(`${r.comments} comments`);
    if (r.links) counts.push(`${r.links} links`);
    console.log(`jira: ${counts.length ? counts.join(", ") : "nothing changed"}${r.problems.length ? `; ${r.problems.length} problem(s)` : ""}`);
    return r;
  };
  if (sub === "sync") {
    try { const r = await pass(); return r?.problems.length ? 2 : 0; }
    catch (err) { if (err instanceof JiraError) throw new SdlcError(err.message); throw err; }
  }
  const seconds = Math.max(15, Number(flag("interval")) || 90);
  log(`jira: a pass every ${seconds} s; Ctrl-C stops it`);
  for (;;) {
    try { await pass(); } catch (err) { log(`jira: ${err.message}`); }
    await new Promise((ok) => setTimeout(ok, seconds * 1000));
  }
}
