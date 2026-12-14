/**
 * sdlc — the build loop's graph, from the command line.
 *
 *   list | show <id> [--json] | validate | next | config [<key>]
 *   handoff <id> --from <role> [--verdict forward|send_back|blocked]
 *   move <id> <state> --by <role> --handoff <file>
 *   start <id>                        Ready → In progress, if nothing else is in flight
 *   request <id> approve-plan|accept --by <role> --handoff <file>
 *   gates <id>                        the deterministic checks, recorded for `move`
 *   commit <id> --by <role> --message <msg>   on the loop branch only
 *   approve <id> [--reject <why>]     the human's gates (interactive terminal only)
 *   unstick <id> retry|replan|park --reason <words>   the human: a story that waits on them
 *   serve [--port <n>]                the board on 127.0.0.1, where dragging a card is the human's gate
 *   board [--out <file>]              the board as a read-only HTML file
 *   init-loop --base <ref> [--install]   create the loop worktree once
 *   run [--today YYYY-MM-DD] [--dir <worktree>]   one run of the loop (what the loop script calls)
 */
import { relative } from "node:path";
import { configValue } from "./config.mjs";
import { SdlcError, project } from "./core.mjs";

const USAGE = `  list | show <id> [--json] | validate | next | config [<key>]
  handoff <id> --from <role> [--verdict forward|send_back|blocked]
  move <id> <state> --by <role> --handoff <file>
  start <id>
  request <id> approve-plan|accept --by <role> --handoff <file>
  gates <id>
  commit <id> --by <role> --message <msg>
  approve <id> [--reject <why>]
  unstick <id> retry|replan|park --reason <words>
  serve [--port <n>]
  board [--out <file>]
  init-loop --base <ref> [--install]
  run [--today YYYY-MM-DD] [--dir <worktree>]`;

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
      case "handoff": console.log(relative(p.home, p.newHandoff(a1, need("from"), flag("verdict")))); break;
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
      default: console.error(`sdlc: unknown command ${cmd}\n\nUsage: sdlc <command>\n\n${USAGE}`); return 1;
    }
    return 0;
  } catch (err) {
    if (!(err instanceof SdlcError)) throw err;
    console.error(`sdlc: ${err.message}`);
    return err.code;
  }
}
