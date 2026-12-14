/**
 * Card ↔ Jira work item, as pure functions (docs/jira.md). No I/O: the sync decides what to send,
 * these say what it looks like. Descriptions and comments are Atlassian Document Format (ADF).
 *
 * Comparisons are semantic, not textual: a description is compared as its Why text and its criteria,
 * so Jira's own reshaping of the ADF (ids, marks, spacing) never counts as an edit.
 */
import { createHash } from "node:crypto";
import { STATES, criteria as cardCriteria, section } from "../core.mjs";

// ── ADF ──

const text = (t) => ({ type: "text", text: String(t) });
export const paragraph = (t) => (String(t).length ? { type: "paragraph", content: [text(t)] } : { type: "paragraph" });
export const heading = (level, t) => ({ type: "heading", attrs: { level }, content: [text(t)] });
export const doc = (content) => ({ type: "doc", version: 1, content });
export const bulletList = (items) => ({ type: "bulletList", content: items.map((t) => ({ type: "listItem", content: [paragraph(t)] })) });
export function taskList(items, prefix = "ac") {
  return {
    type: "taskList", attrs: { localId: `${prefix}-list` },
    content: items.map((it, i) => ({ type: "taskItem", attrs: { localId: `${prefix}-${i + 1}`, state: it.done ? "DONE" : "TODO" }, content: [text(it.text)] })),
  };
}

/** Markdown-ish text (paragraphs, `- ` bullets) as ADF blocks. Inline markup is kept as literal text. */
export function markdownBlocks(md) {
  const blocks = [];
  for (const chunk of String(md ?? "").trim().split(/\n\s*\n/)) {
    const lines = chunk.split("\n").filter((l) => l.trim());
    if (!lines.length) continue;
    const h = /^#{1,6}\s+(.*)$/.exec(lines[0]);
    if (h && lines.length === 1) { blocks.push(heading(4, h[1].trim())); continue; }
    if (lines.every((l) => /^\s*[-*] /.test(l))) { blocks.push(bulletList(lines.map((l) => l.replace(/^\s*[-*] /, "").trim()))); continue; }
    blocks.push(paragraph(lines.map((l) => l.trim()).join(" ")));
  }
  return blocks;
}

/** Plain text of an ADF node: blocks separated by blank lines, list items as `- ` lines. */
export function adfToText(node) {
  if (!node) return "";
  if (Array.isArray(node)) return node.map(adfToText).filter((s) => s.length).join("\n\n");
  switch (node.type) {
    case "text": return node.text ?? "";
    case "hardBreak": return "\n";
    case "mention": return node.attrs?.text ?? "";
    case "emoji": return node.attrs?.text ?? node.attrs?.shortName ?? "";
    case "inlineCard": return node.attrs?.url ?? "";
    case "paragraph": case "heading": return (node.content ?? []).map(adfToText).join("");
    case "bulletList": case "orderedList": case "taskList":
      return (node.content ?? []).map((li) => `- ${inline(li)}`).join("\n");
    default: return adfToText(node.content ?? []);
  }
}
const inline = (n) => (n.content ?? []).map((c) => (["paragraph", "text", "hardBreak", "mention", "emoji", "inlineCard"].includes(c.type) ? adfToText(c) : "")).join(" ").trim();

const norm = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const AC = /^(AC-\d+):?\s*(.*)$/;

/** The card's part of a description: Why and the acceptance criteria. */
export function cardDescription(body) {
  return {
    why: section(body, "Why"),
    criteria: cardCriteria(body).map((c) => ({ text: `${c.id}: ${c.text}`, done: c.done })),
  };
}

/** A card's Why and criteria as an ADF description. */
export function descriptionAdf({ why, criteria }, { criteriaAs = "taskList" } = {}) {
  const content = [];
  if (norm(why)) content.push(heading(3, "Why"), ...markdownBlocks(why));
  if (criteria.length) {
    content.push(heading(3, "Acceptance criteria"));
    content.push(criteriaAs === "bulletList"
      ? bulletList(criteria.map((c) => `[${c.done ? "x" : " "}] ${c.text}`))
      : taskList(criteria));
  }
  return doc(content.length ? content : [paragraph("")]);
}

/**
 * An ADF description read back as Why and criteria. Task items anywhere are criteria; so are bullet
 * items under an "Acceptance criteria" heading. Everything else is Why, so a description someone
 * typed freely in Jira becomes the card's Why.
 */
export function readDescription(adf) {
  const why = [];
  const criteria = [];
  let inCriteria = false;
  for (const block of adf?.content ?? []) {
    if (block.type === "heading") {
      const t = norm(adfToText(block));
      inCriteria = /^acceptance criteria$/i.test(t);
      if (!inCriteria && !/^why$/i.test(t)) why.push(`### ${t}`);
      continue;
    }
    if (block.type === "taskList" || (inCriteria && ["bulletList", "orderedList"].includes(block.type))) {
      for (const item of flatItems(block)) {
        const m = /^\[( |x)\]\s*(.*)$/i.exec(item.text);
        criteria.push(m ? { text: m[2], done: m[1].toLowerCase() === "x" } : item);
      }
      continue;
    }
    const t = adfToText(block);
    if (t.trim()) why.push(t);
  }
  return { why: why.join("\n\n").trim(), criteria: numbered(criteria) };
}

function flatItems(list) {
  const out = [];
  for (const item of list.content ?? []) {
    if (item.type === "taskList") { out.push(...flatItems(item)); continue; }
    const t = norm(inline(item));
    if (t) out.push({ text: t, done: item.attrs?.state === "DONE" });
  }
  return out;
}

/** Criteria keep their AC-n ids; ones typed without an id get the next free one. */
function numbered(items) {
  let n = Math.max(0, ...items.map((c) => Number(AC.exec(c.text)?.[1].slice(3)) || 0));
  return items.map((c) => (AC.test(c.text) ? { ...c, text: c.text.replace(AC, (_, id, rest) => `${id}: ${rest}`) } : { ...c, text: `AC-${++n}: ${c.text}` }));
}

/** Semantic form of a description, for comparing card and Jira. */
export const descriptionKey = (d) => ({ why: norm(d.why), criteria: d.criteria.map((c) => `${c.done ? "x" : " "} ${norm(c.text)}`) });

/** A card body with its Why and criteria replaced by a description read from Jira; other sections kept. */
export function withDescription(body, { why, criteria }) {
  const lines = criteria.map((c) => `- [${c.done ? "x" : " "}] ${c.text}`).join("\n");
  let out = replaceSection(body, "Why", why);
  out = replaceSection(out, "Acceptance criteria", lines);
  return out.replace(/\n+$/, "\n");
}

function replaceSection(body, title, content) {
  const re = new RegExp(`(^## ${title}[ \\t]*\\n)([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "m");
  const block = `${content.trim()}\n${content.trim() ? "\n" : ""}`;
  if (re.test(body)) return body.replace(re, (_, h) => `${h}${block}`);
  return `${body.replace(/\s*$/, body.trim() ? "\n\n" : "")}## ${title}\n${block}`;
}

/** A new card's body from a work item's description. */
export const bodyFromDescription = (d) => withDescription("## Why\n\n## Acceptance criteria\n", d);

// ── Handoffs and notes as comments ──

export const MARK = "[sdlc]";

/** A handoff as a comment: a marked first line, then each section as a heading and its text. */
export function handoffAdf(cardId, handoff, markdown) {
  const body = /^---\n[\s\S]*?\n---\n?([\s\S]*)$/.exec(markdown)?.[1] ?? markdown;
  const content = [paragraph(`${MARK} ${cardId} handoff ${handoff.file}: ${handoff.from}, ${handoff.verdict ?? "forward"}${handoff.at ? `, ${handoff.at}` : ""}`)];
  for (const part of body.split(/^## /m).filter((s) => s.trim())) {
    const [title, ...rest] = part.split("\n");
    const text = rest.join("\n").trim();
    if (!text) continue;
    content.push(heading(4, title.trim()), ...markdownBlocks(text));
  }
  return doc(content);
}

export const noteAdf = (line, more = "") => doc([paragraph(`${MARK} ${line}`), ...markdownBlocks(more)]);

/** Whether a comment is one the sync wrote (so it is never read as a person's reason). */
export const isOwnComment = (body) => adfToText(body).trim().startsWith(MARK);

// ── Fields ──

export const stateLabel = (state, prefix = "sdlc:") => `${prefix}${state}`;
export const labelSafe = (s) => String(s).trim().replace(/\s+/g, "-");

/** The label of a card waiting at a human gate on an agent's step: `sdlc:needs-human-code-review`. */
export const needsLabel = (gateLabel, prefix = "sdlc:") =>
  `${prefix}needs-${String(gateLabel).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;

/**
 * The labels the sync owns on a work item: the state label, a waiting human gate's label (`gate`, from
 * core's heldAt), and area labels when areas are labels.
 */
export function managedLabels(meta, jira, gate = null) {
  const out = [stateLabel(meta.state, jira.stateLabelPrefix)];
  if (gate) out.push(needsLabel(gate.label, jira.stateLabelPrefix));
  if (jira.areas !== "components") out.push(...(meta.areas ?? []).map((a) => labelSafe(`${jira.areaLabelPrefix}${a}`)));
  return [...new Set(out)].sort();
}
export const isManagedLabel = (l, jira) => l.startsWith(jira.stateLabelPrefix) || (jira.areas !== "components" && l.startsWith(jira.areaLabelPrefix));
export const ownLabels = (labels, jira) => (labels ?? []).filter((l) => isManagedLabel(l, jira)).sort();
/** A work item's labels with the managed ones replaced, and everyone else's kept. */
export const mergeLabels = (current, managed, jira) => [...new Set([...(current ?? []).filter((l) => !isManagedLabel(l, jira)), ...managed])].sort();

/** The state a work item's labels name, if exactly one. */
export function labelState(labels, jira) {
  const states = (labels ?? []).filter((l) => l.startsWith(jira.stateLabelPrefix)).map((l) => l.slice(jira.stateLabelPrefix.length)).filter((s) => STATES.includes(s));
  return states.length === 1 ? states[0] : null;
}

export const sameName = (a, b) => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
export const statusFor = (state, jira) => jira.statuses[state];
/** The states mapped to a Jira status name. */
export const statesFor = (status, jira) => STATES.filter((s) => sameName(jira.statuses[s], status));

export function priorityName(priority, jira) {
  const n = Number(priority);
  if (!n || !jira.priorities.length) return null;
  return jira.priorities[Math.min(n, jira.priorities.length) - 1];
}
export function priorityNumber(name, jira) {
  const i = jira.priorities.findIndex((p) => sameName(p, name));
  return i >= 0 ? i + 1 : "";
}

export const sizePoints = (size, jira) => (size && jira.points[size] !== undefined ? jira.points[size] : null);

/**
 * The human's gates that a person can give in Jira by status, and the ones only a label can give. A
 * human gate on an agent's step (`humanGates`) can be given by status when its waiting card has a
 * status of its own (`jiraStatus`) or its two states have different ones.
 */
export function gateRoutes(edges, jira, humanGates = {}) {
  const out = { byStatus: [], byLabel: [] };
  for (const [k, g] of Object.entries(humanGates)) {
    const [from, to] = k.split(">");
    const waiting = g.jiraStatus || jira.statuses[from];
    (sameName(waiting, jira.statuses[to]) ? out.byLabel : out.byStatus).push(`${from} → ${to} (${g.label})`);
  }
  for (const [k, e] of Object.entries(edges)) {
    if (!e.human) continue;
    const [from, to] = k.split(">");
    (sameName(jira.statuses[from], jira.statuses[to]) ? out.byLabel : out.byStatus).push(`${from} → ${to}`);
  }
  return out;
}

/** A stable hash of any JSON value, keys sorted. */
export function hash(v) {
  const canon = (x) => (Array.isArray(x) ? x.map(canon) : x && typeof x === "object"
    ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x);
  return createHash("sha256").update(JSON.stringify(canon(v ?? null))).digest("hex").slice(0, 16);
}
