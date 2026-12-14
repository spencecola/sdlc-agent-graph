/**
 * One pass of the Jira Cloud sync (docs/jira.md).
 *
 * Work starts on either side: a work item the JQL finds that no card names becomes a card in
 * Refinement; a card with no `jira:` key becomes a work item. Then each linked pair is reconciled:
 *
 *  - state: the repo's. A person moving the work item in Jira is a request, applied only through the
 *    graph's own gate (core's trackerGate, shut unless jira.allowGates is on); a refused request is
 *    moved back with a comment saying why. If the card also moved in the repo since the last pass,
 *    the repo wins.
 *  - summary, priority, and the description while the card is in Refinement: Jira's. A change made in
 *    Jira since the last pass is pulled into the card; a change made only in the repo is pushed.
 *  - the description after Refinement, labels, story points, parent, flag, links, handoffs: the repo's.
 *
 * Every comparison is semantic, and the last agreed value of each field is kept in the sync state
 * file (gitignored), so a pass in which nothing changed on either side sends no write and writes no
 * file. Handoffs are posted once each, recorded as they are posted.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { EDGES, STATES, SYNC_ROLE, SdlcError } from "../core.mjs";
import { JiraError } from "./client.mjs";
import {
  cardDescription, descriptionAdf, descriptionKey, bodyFromDescription, gateRoutes, handoffAdf, hash, isOwnComment, labelState,
  managedLabels, mergeLabels, needsLabel, noteAdf, ownLabels, priorityName, priorityNumber, readDescription, sameName, sizePoints, statesFor,
  statusFor, withDescription, adfToText,
} from "./map.mjs";

// The human's moves that give the loop work (as in core): a send-back to In progress, a plan approved, a
// story done, a human gate on an agent's step passed.
const STARTS_RUN = ["in_progress", "ready", "done", "testing", "demo"];
const toMs = (s) => Date.parse(String(s ?? "").replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
const cardHash = (c) => { const { updated, ...meta } = c.meta; return hash({ meta, body: c.body }); };

export function defaultJql(jira) {
  return `project = "${jira.project}" AND issuetype in ("${jira.issueTypes.feature}", "${jira.issueTypes.story}") ORDER BY key ASC`;
}

export function issueFields(jira) {
  return ["summary", "status", "labels", "priority", "parent", "issuetype", "updated", "description", "issuelinks", "components",
    ...Object.values(jira.fields).filter(Boolean)];
}

/**
 * One pass. `startRun(id)` is called when a gate given in Jira gives the loop work (as the board does).
 * Returns what it did; it throws only when Jira cannot be searched at all.
 */
export async function syncOnce({ project: p, client, log = () => {}, startRun = () => "" }) {
  const J = p.config.jira;
  const HUMAN = p.config.human.role;
  const report = { imported: [], created: [], pulled: [], pushed: [], transitions: [], gates: [], refused: [], conflicts: [], comments: 0, links: 0, problems: [] };
  const say = (list, line) => { report[list].push(line); log(line); };

  // ── The sync state: per card, the work item, the last agreed field values, what was posted ──
  const statePath = resolve(p.root, J.stateFile);
  const before = existsSync(statePath) ? readFileSync(statePath, "utf8") : null;
  const S = before ? JSON.parse(before) : { version: 1, cards: {} };
  const saveState = () => {
    const text = `${JSON.stringify(S, null, 2)}\n`;
    if (existsSync(statePath) && readFileSync(statePath, "utf8") === text) return;
    mkdirSync(dirname(statePath), { recursive: true });
    const tmp = `${statePath}.${process.pid}.tmp`;
    writeFileSync(tmp, text);
    renameSync(tmp, statePath);
  };

  // ── Pull ──
  const fields = issueFields(J);
  const found = await client.search(J.jql || defaultJql(J), fields);
  const issues = new Map(found.map((i) => [i.key, i]));
  for (const c of p.loadCards()) {
    if (!c.meta.jira || issues.has(c.meta.jira)) continue;
    try { issues.set(c.meta.jira, await client.getIssue(c.meta.jira, { fields })); }
    catch (err) { if (!(err instanceof JiraError)) throw err; say("problems", `${c.meta.id}: ${c.meta.jira} could not be read (${err.message})`); }
  }

  // ── Work items no card names become cards in Refinement: epics first, so stories find their feature ──
  const linked = () => new Map(p.loadCards().filter((c) => c.meta.jira).map((c) => [c.meta.jira, c]));
  const isFeature = (i) => sameName(i.fields.issuetype?.name, J.issueTypes.feature);
  const fresh = [...found].filter((i) => !linked().has(i.key)).sort((a, b) => Number(isFeature(b)) - Number(isFeature(a)));
  for (const i of fresh) {
    const parentCard = !isFeature(i) && i.fields.parent?.key ? linked().get(i.fields.parent.key) : null;
    const type = parentCard && parentCard.meta.type === "feature" ? "story" : "feature";
    const d = readDescription(i.fields.description);
    const id = p.addCard({ type, parent: parentCard?.meta.id ?? "", title: i.fields.summary, priority: priorityNumber(i.fields.priority?.name, J),
      body: bodyFromDescription(d), extra: { jira: i.key } });
    S.cards[id] = { key: i.key };
    p.commit(id, SYNC_ROLE, `imported from Jira ${i.key}`);
    say("imported", `${i.key} → ${id} (refinement)`);
  }

  // ── Cards no work item has become work items: features first, so stories have their epic as parent ──
  const unlinked = p.loadCards().filter((c) => !c.meta.jira).sort((a, b) => Number(b.meta.type === "feature") - Number(a.meta.type === "feature"));
  for (const c0 of unlinked) {
    const cards = p.loadCards();
    const c = cards.find((k) => k.meta.id === c0.meta.id);
    const parentKey = c.meta.type === "story" ? cards.find((k) => k.meta.id === c.meta.parent)?.meta.jira : null;
    if (c.meta.type === "story" && !parentKey) { say("problems", `${c.meta.id}: its feature ${c.meta.parent} has no work item, so it is not created yet`); continue; }
    const desc = cardDescription(c.body);
    const f = {
      project: { key: J.project },
      issuetype: { name: c.meta.type === "story" ? J.issueTypes.story : J.issueTypes.feature },
      summary: c.meta.title,
      description: descriptionAdf(desc, J),
      labels: managedLabels(c.meta, J),
    };
    const prio = priorityName(c.meta.priority, J);
    if (prio) f.priority = { name: prio };
    if (parentKey) f.parent = { key: parentKey };
    if (J.areas === "components" && c.meta.areas.length) f.components = c.meta.areas.map((name) => ({ name }));
    const pts = sizePoints(c.meta.size, J);
    if (J.fields.storyPoints && pts !== null) f[J.fields.storyPoints] = pts;
    if (J.fields.epicName && c.meta.type !== "story") f[J.fields.epicName] = c.meta.title;
    let created;
    try { created = await client.createIssue(f); }
    catch (err) { if (!(err instanceof JiraError)) throw err; say("problems", `${c.meta.id}: not created in Jira (${err.message})`); continue; }
    // The key goes on the card before anything else, so a pass that stops here cannot create it twice.
    c.meta.jira = created.key;
    p.saveCard(c);
    S.cards[c.meta.id] = { key: created.key, base: {
      summary: hash(c.meta.title), priority: hash(prio), description: hash(descriptionKey(desc)) } };
    saveState();
    p.commit(c.meta.id, SYNC_ROLE, `linked to Jira ${created.key}`);
    say("created", `${c.meta.id} → ${created.key}`);
    try {
      const got = await client.getIssue(created.key, { fields });
      issues.set(created.key, got);
      // A card with no priority takes no side: the priority Jira gave the new item is the agreed one.
      if (!prio) S.cards[c.meta.id].base.priority = hash(got.fields.priority?.name ?? null);
    }
    catch (err) { if (!(err instanceof JiraError)) throw err; say("problems", `${created.key}: ${err.message}`); }
  }

  // ── Each linked pair ──
  for (const c0 of p.loadCards().filter((c) => c.meta.jira).sort((a, b) => Number(b.meta.type === "feature") - Number(a.meta.type === "feature"))) {
    const issue = issues.get(c0.meta.jira);
    if (!issue) continue;
    try { await reconcile(c0.meta.id, issue); }
    catch (err) {
      if (!(err instanceof JiraError)) throw err;
      say("problems", `${c0.meta.id} (${c0.meta.jira}): ${err.message}`);
    }
  }
  saveState();
  return report;

  async function reconcile(id, issue) {
    const key = issue.key;
    const card = () => p.loadCards().find((k) => k.meta.id === id);
    let c = card();
    // A feature with stories shows as its least advanced story, as on the board; its gates are its stories'.
    const shown = () => { const d = p.cardData(id); return { state: d.display_state, leaf: d.leaf }; };
    let view = shown();
    // A card waiting at a human gate on an agent's step may have a Jira status of its own.
    const statusOf = () => p.heldAt(c)?.jiraStatus || statusFor(view.state, J);
    let st = S.cards[id];
    if (!st || st.key !== key) st = S.cards[id] = { key };
    st.base ??= {};
    st.handoffs ??= [];
    st.links ??= [];
    let wrote = false;
    const commentsBefore = report.comments;

    // A feature's shown state changes when one of its stories moves, without its own card changing.
    const unchanged = st.updated === issue.fields.updated && st.cardHash === cardHash(c) && st.state === view.state;
    if (!unchanged) {
      // ── State: a person's move in Jira is a request to the graph ──
      const status = issue.fields.status?.name;
      const lstate = labelState(issue.fields.labels, J);
      const repoMoved = st.state !== undefined && st.state !== view.state;
      const statusMoved = st.status !== undefined && !sameName(status, st.status) && !sameName(status, statusOf());
      const labelMoved = st.label !== undefined && !!lstate && lstate !== st.label && lstate !== view.state;
      if (statusMoved || labelMoved) {
        const asked = statusMoved ? `"${status}"` : `the label ${J.stateLabelPrefix}${lstate}`;
        if (repoMoved) {
          await note(key, `${id} moved from ${st.state} to ${view.state} in the repo since the last sync, so the move to ${asked} in Jira was not applied: the repo's state wins.`);
          say("conflicts", `${id}: moved in both; the repo's ${view.state} wins over ${asked}`);
        } else {
          await request(c, view, issue, statusMoved ? { status } : { label: lstate }, asked, st.updated);
          c = card();
          view = shown();
        }
      }
      const want = statusOf();
      if (!sameName(issue.fields.status?.name, want)) {
        const t = (await client.transitions(key)).find((t) => sameName(t.to?.name, want));
        if (!t) say("problems", `${key}: the workflow has no transition from "${issue.fields.status?.name}" to "${want}" (${view.state})`);
        else { await client.transition(key, t.id); wrote = true; say("transitions", `${key}: ${issue.fields.status?.name} → ${want} (${view.state})`); }
      }

      // ── Fields ──
      const out = {};
      const pulled = [];
      const threeWay = (name, repoVal, jiraVal, { jiraOwns, pull, push }) => {
        const hr = hash(repoVal);
        const hj = hash(jiraVal);
        const base = st.base[name];
        if (hr === hj) { st.base[name] = hj; return; }
        const fromJira = jiraOwns && (base === undefined || hj !== base);
        if (fromJira) { pull(); pulled.push(name); st.base[name] = hj; return; }
        if (repoVal === null || repoVal === undefined) { st.base[name] = hj; return; }
        push(); st.base[name] = hr;
      };
      threeWay("summary", c.meta.title, issue.fields.summary ?? "", {
        jiraOwns: true, pull: () => { c.meta.title = issue.fields.summary; }, push: () => { out.summary = c.meta.title; } });
      threeWay("priority", priorityName(c.meta.priority, J), issue.fields.priority?.name ?? null, {
        jiraOwns: true,
        pull: () => { c.meta.priority = priorityNumber(issue.fields.priority?.name, J); },
        push: () => { out.priority = { name: priorityName(c.meta.priority, J) }; } });
      const jd = readDescription(issue.fields.description);
      threeWay("description", descriptionKey(cardDescription(c.body)), descriptionKey(jd), {
        jiraOwns: c.meta.state === "refinement",
        pull: () => { c.body = withDescription(c.body, jd); },
        push: () => { out.description = descriptionAdf(cardDescription(c.body), J); } });

      const labels = managedLabels({ ...c.meta, state: view.state }, J, p.heldAt(c));
      if (hash(ownLabels(issue.fields.labels, J)) !== hash(labels)) out.labels = mergeLabels(issue.fields.labels, labels, J);
      if (J.areas === "components") {
        const have = (issue.fields.components ?? []).map((x) => x.name).sort();
        if (hash(have) !== hash([...c.meta.areas].sort())) out.components = c.meta.areas.map((name) => ({ name }));
      }
      const pts = sizePoints(c.meta.size, J);
      if (J.fields.storyPoints && pts !== null && issue.fields[J.fields.storyPoints] !== pts) out[J.fields.storyPoints] = pts;
      if (c.meta.type === "story") {
        const pk = p.loadCards().find((k) => k.meta.id === c.meta.parent)?.meta.jira;
        if (pk && issue.fields.parent?.key !== pk) out.parent = { key: pk };
      }
      if (J.fields.flagged) {
        const want = flagged(c);
        const have = Array.isArray(issue.fields[J.fields.flagged]) && issue.fields[J.fields.flagged].length > 0;
        if (want !== have) out[J.fields.flagged] = want ? [{ value: "Impediment" }] : null;
      }
      if (pulled.length) {
        p.saveCard(c);
        p.commit(id, SYNC_ROLE, `from Jira ${key}: ${pulled.join(", ")}`);
        say("pulled", `${key} → ${id}: ${pulled.join(", ")}`);
      }
      if (Object.keys(out).length) {
        await client.editIssue(key, out);
        wrote = true;
        say("pushed", `${id} → ${key}: ${Object.keys(out).join(", ")}`);
      }
    }

    // ── Outside the fast path: they depend on other cards and on files the card hash does not cover ──
    c = card();
    for (const h of c.handoffs) {
      if (st.handoffs.includes(h.file)) continue;
      await client.addComment(key, handoffAdf(id, h, readFileSync(h.path, "utf8")));
      st.handoffs.push(h.file);
      wrote = true;
      report.comments++;
      saveState();
    }
    const flag = flagged(c) ? question(c) : null;
    if (flag && st.flag !== hash(flag)) {
      await note(key, flag.line ?? `${id} waits on ${flag.who}.`, flag.text);
      st.flag = hash(flag);
      wrote = true;
    } else if (!flag && st.flag) st.flag = null;

    const cards = p.loadCards();
    for (const a of c.meta.after) {
      const ak = cards.find((k) => k.meta.id === a)?.meta.jira;
      if (!ak) continue;
      const tag = `${ak}>${key}`;
      if (st.links.includes(tag)) continue;
      const exists = (issue.fields.issuelinks ?? []).some((l) => sameName(l.type?.name, J.linkType)
        && (l.inwardIssue?.key === ak || l.outwardIssue?.key === ak));
      if (!exists) {
        // The story it builds on blocks it.
        await client.link(J.linkType, ak, key);
        wrote = true;
        report.links++;
        log(`${ak} ${J.linkType.toLowerCase()} ${key}`);
      }
      st.links.push(tag);
    }

    // What both sides agree on now, so the next pass sees only what changes after this one.
    if (report.comments > commentsBefore) wrote = true;
    const now = wrote ? await client.getIssue(key, { fields: ["updated", "status", "labels"] }) : issue;
    st.updated = now.fields.updated;
    st.status = now.fields.status?.name;
    st.label = labelState(now.fields.labels, J);
    st.state = shown().state;
    st.cardHash = cardHash(c);
  }

  /** A person moved the work item: the graph decides, through the gate door the config opens. */
  async function request(c, view, issue, { status, label }, asked, since) {
    const id = c.meta.id;
    const from = view.state;
    try {
      if (!view.leaf) throw new SdlcError(`${id} has stories, and the gates are theirs: move one of its stories instead`);
      const to = label ?? target(from, status);
      const who = await actor(issue.key, label ? "labels" : "status");
      const reason = STATES.indexOf(to) < STATES.indexOf(from) ? await reasonFrom(issue.key, who, since) : undefined;
      const msg = p.trackerGate(id, to, { by: who.name, reason, source: "Jira" });
      say("gates", `${msg} (from Jira, by ${who.name})`);
      if (STARTS_RUN.includes(to)) { const r = startRun(id); if (r) log(r); }
    } catch (err) {
      if (!(err instanceof SdlcError)) throw err;
      const hint = /needs a reason/.test(err.message) ? " Comment why on this work item, then move it again." : "";
      await note(issue.key, `The move to ${asked} was refused: ${err.message}.${hint} It is back where ${id}'s state (${from}) puts it.`);
      say("refused", `${id}: ${asked} refused: ${err.message}`);
    }
  }

  /** The state a status names from `from`: the one human gate it can mean, else what core will refuse. */
  function target(from, status) {
    const states = statesFor(status, J);
    if (!states.length) throw new SdlcError(`the status "${status}" is not mapped to a state (jira.statuses)`);
    const edges = states.filter((s) => EDGES[`${from}>${s}`]);
    const human = edges.filter((s) => EDGES[`${from}>${s}`].human);
    if (human.length > 1) throw new SdlcError(`"${status}" could mean ${human.join(" or ")}: set the label ${J.stateLabelPrefix}<state> instead`);
    return human[0] ?? edges[0] ?? states[0];
  }

  /** Who made the latest change to a field, from the work item's changelog. */
  async function actor(key, field) {
    const i = await client.getIssue(key, { fields: ["status"], expand: "changelog" });
    const hist = (i.changelog?.histories ?? []).filter((h) => (h.items ?? []).some((it) => sameName(it.field, field)))
      .sort((a, b) => toMs(b.created) - toMs(a.created))[0];
    return { name: hist?.author?.displayName || "someone in Jira", accountId: hist?.author?.accountId, at: hist?.created };
  }

  /** A send-back's reason: that person's latest comment since the last pass, not one the sync wrote. */
  async function reasonFrom(key, who, since) {
    const after = toMs(since);
    const c = (await client.comments(key)).filter((x) => !isOwnComment(x.body)
      && (!who.accountId || x.author?.accountId === who.accountId)
      && (Number.isNaN(after) || toMs(x.created) > after))
      .sort((a, b) => toMs(b.created) - toMs(a.created))[0];
    return c ? adfToText(c.body).trim() : "";
  }

  async function note(key, line, more = "") {
    await client.addComment(key, noteAdf(line, more));
    report.comments++;
  }

  function flagged(c) {
    return p.needsHuman(c) || c.meta.waiting_on.length > 0;
  }

  function question(c) {
    const g = p.heldAt(c);
    if (g) {
      const h = [...c.handoffs].reverse().find((x) => x.from !== HUMAN);
      const how = J.allowGates
        ? `To pass it, move this work item to "${statusFor(g.to, J)}"${sameName(g.jiraStatus || statusFor(g.from, J), statusFor(g.to, J)) ? ` (or replace its label with ${J.stateLabelPrefix}${g.to})` : ""}; to send it back, comment why and move it to "${statusFor("in_progress", J)}".`
        : `Pass it or send it back with ${p.config.cli} approve ${c.meta.id} [--reject "<why>"], or the served board (gates from Jira are off).`;
      return { line: `${c.meta.id} waits for ${g.label} (${needsLabel(g.label, J.stateLabelPrefix)}): ${g.from} → ${g.to} is held for a person.`,
        text: `${h ? `${h.file} (${h.from}, ${h.verdict}): ${h.summary}` : ""}\n\n${how}`, who: g.label };
    }
    if (c.meta.waiting_on.length) return { who: c.meta.waiting_on.join(", "), text: c.handoffs.at(-1)?.summary ?? "" };
    const last = c.handoffs.at(-1);
    return { who: p.config.human.name, text: last ? `${last.file} (${last.from}, ${last.verdict}): ${last.summary}` : `needs: ${HUMAN}` };
  }
}

/** What `sdlc jira check` reports: the connection, and every name the config uses that Jira lacks. */
export async function checkSetup({ config, client }) {
  const J = config.jira;
  const lines = [];
  const missing = [];
  for (const k of ["site", "project"]) if (!J[k]) missing.push(`jira.${k} is not set`);
  if (missing.length) return { ok: false, lines, missing };
  try {
    const me = await client.myself();
    lines.push(`connected to ${J.site} as ${me.displayName ?? me.accountId}`);
  } catch (err) {
    missing.push(`cannot connect: ${err.message}`);
    return { ok: false, lines, missing };
  }
  const tryGet = async (what, fn) => { try { return await fn(); } catch (err) { missing.push(`${what}: ${err.message}`); return null; } };
  const types = await tryGet(`project ${J.project}`, () => client.projectStatuses(J.project));
  if (types) {
    for (const [kind, name] of Object.entries(J.issueTypes)) {
      const t = types.find((x) => sameName(x.name, name));
      if (!t) { missing.push(`issue type "${name}" (for ${kind}s) is not in ${J.project}`); continue; }
      const names = (t.statuses ?? []).map((s) => s.name);
      lines.push(`${name}: statuses ${names.join(", ")}`);
      for (const [state, status] of Object.entries(J.statuses)) {
        if (!names.some((n) => sameName(n, status))) missing.push(`status "${status}" (for ${state}) is not in the ${name} workflow`);
      }
    }
  }
  for (const s of STATES) if (!J.statuses[s]) missing.push(`jira.statuses.${s} is not set`);
  const fieldList = Object.values(J.fields).some(Boolean) ? await tryGet("fields", () => client.fields()) : [];
  for (const [what, id] of Object.entries(J.fields)) {
    if (!id || !fieldList) continue;
    const f = fieldList.find((x) => x.id === id);
    if (!f) missing.push(`field ${id} (jira.fields.${what}) does not exist`);
    else lines.push(`jira.fields.${what}: ${id} is "${f.name}"`);
  }
  const links = await tryGet("link types", () => client.linkTypes());
  if (links && !links.some((l) => sameName(l.name, J.linkType))) missing.push(`link type "${J.linkType}" does not exist (has: ${links.map((l) => l.name).join(", ")})`);
  const prios = await tryGet("priorities", () => client.priorities());
  if (prios) for (const n of J.priorities) if (!prios.some((x) => sameName(x.name, n))) missing.push(`priority "${n}" does not exist`);
  const gates = config.humanGates ?? {};
  for (const [edge, g] of Object.entries(gates)) {
    if (!g.jiraStatus || !types) continue;
    for (const t of types.filter((x) => Object.values(J.issueTypes).some((n) => sameName(n, x.name)))) {
      const has = (t.statuses ?? []).some((s) => sameName(s.name, g.jiraStatus));
      if (has) lines.push(`human gate ${edge} (${g.label}): status "${g.jiraStatus}" is in the ${t.name} workflow`);
      else missing.push(`status "${g.jiraStatus}" (for the human gate ${edge}, ${g.label}) is not in the ${t.name} workflow`);
    }
  }
  const routes = gateRoutes(EDGES, J, gates);
  lines.push(`gates from Jira are ${J.allowGates ? "ON: a person's transition counts as the human's approval" : "off (jira.allowGates)"}`);
  if (routes.byStatus.length) lines.push(`gates a status change can give: ${routes.byStatus.join(", ")}`);
  if (routes.byLabel.length) lines.push(`gates only the label ${J.stateLabelPrefix}<state> can give (their states share a status): ${routes.byLabel.join(", ")}`);
  lines.push("transitions are looked up per work item at sync time; a status the workflow cannot reach from where an item is is reported by the sync");
  return { ok: missing.length === 0, lines, missing };
}
