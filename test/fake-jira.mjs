// A fake Jira Cloud, just the REST API v3 endpoints the sync uses, on node:http. One project, epics
// and stories, a four-status workflow where any status can reach any other, a changelog, comments,
// issue links, and injectable 429s; `extraStatuses` adds statuses (a dedicated "Human Review", say).
// `person*` helpers act as someone using Jira's UI would.
import { createServer } from "node:http";

const STATUSES = ["To Do", "In Progress", "In Review", "Done"].map((name, i) => ({ id: String(i + 1), name }));
const BOT = { accountId: "acct-sync", displayName: "Sync Bot" };
export const PERSON = { accountId: "acct-person", displayName: "Pat Example" };

export async function fakeJira({ project = "DEMO", pageSize = 50, extraStatuses = [] } = {}) {
  const ALL = [...STATUSES, ...extraStatuses.map((name, i) => ({ id: String(STATUSES.length + i + 1), name }))];
  let clock = Date.parse("2026-12-01T00:00:00Z");
  const tick = () => new Date((clock += 1000)).toISOString().replace("Z", "+0000");
  const issues = new Map();
  const log = [];
  const failures = [];
  let n = 0;

  const status = (name) => ALL.find((s) => s.name === name);
  function newIssue(fields) {
    const key = `${project}-${++n}`;
    const issue = { id: String(10000 + n), key, changelog: [], comments: [], fields: {
      summary: "", description: null, labels: [], priority: { name: "Medium" }, issuelinks: [], components: [],
      ...fields, issuetype: { name: fields.issuetype.name }, status: status("To Do"), updated: tick() } };
    issues.set(key, issue);
    return issue;
  }
  const history = (issue, author, items) => issue.changelog.push({ id: String(issue.changelog.length + 1), author, created: tick(), items });
  const touch = (issue) => { issue.fields.updated = tick(); };
  const view = (issue, fields, expand) => {
    const all = !fields || fields.includes("*all");
    const f = all ? issue.fields : Object.fromEntries(fields.filter((k) => k in issue.fields).map((k) => [k, issue.fields[k]]));
    return { id: issue.id, key: issue.key, fields: structuredClone(f),
      ...(String(expand ?? "").includes("changelog") ? { changelog: { startAt: 0, total: issue.changelog.length, histories: structuredClone(issue.changelog) } } : {}) };
  };
  function applyFields(issue, fields, author) {
    for (const [k, v] of Object.entries(fields)) {
      if (k === "parent") { if (v && !issues.has(v.key)) throw Object.assign(new Error("parent not found"), { status: 400 }); issue.fields.parent = v ? { key: v.key } : null; continue; }
      if (k === "priority") { issue.fields.priority = { name: v.name }; continue; }
      if (k === "labels") history(issue, author, [{ field: "labels", fromString: issue.fields.labels.join(" "), toString: v.join(" ") }]);
      if (k === "project" || k === "issuetype") continue;
      issue.fields[k] = structuredClone(v);
    }
    touch(issue);
  }

  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => {
      const url = new URL(req.url, "http://x");
      const body = raw ? JSON.parse(raw) : null;
      log.push({ method: req.method, path: url.pathname, body });
      const send = (code, data, headers = {}) => { res.writeHead(code, { "content-type": "application/json", ...headers }); res.end(data === undefined ? "" : JSON.stringify(data)); };
      if (!String(req.headers.authorization ?? "").startsWith("Basic ")) return send(401, { errorMessages: ["unauthorized"] });
      if (failures.length) { const f = failures.shift(); return send(f.status, { errorMessages: ["rate limited"] }, f.retryAfter !== undefined ? { "retry-after": String(f.retryAfter) } : {}); }
      const p = url.pathname;
      let m;
      try {
        if (req.method === "GET" && p === "/rest/api/3/myself") return send(200, BOT);
        if (req.method === "POST" && p === "/rest/api/3/search/jql") {
          const all = [...issues.values()].sort((a, b) => Number(a.id) - Number(b.id));
          const start = Number(body.nextPageToken ?? 0);
          const size = Math.min(body.maxResults ?? 50, pageSize);
          const page = all.slice(start, start + size);
          const more = start + size < all.length;
          return send(200, { issues: page.map((i) => view(i, body.fields)), ...(more ? { nextPageToken: String(start + size) } : {}), isLast: !more });
        }
        if (req.method === "POST" && p === "/rest/api/3/issue") {
          const f = body.fields;
          if (f.project?.key !== project) return send(400, { errors: { project: "valid project is required" } });
          if (!["Epic", "Story"].includes(f.issuetype?.name)) return send(400, { errors: { issuetype: "valid issue type is required" } });
          const { project: _, ...rest } = f;
          const issue = newIssue({ issuetype: f.issuetype });
          applyFields(issue, rest, BOT);
          return send(201, { id: issue.id, key: issue.key, self: `/rest/api/3/issue/${issue.id}` });
        }
        if ((m = /^\/rest\/api\/3\/issue\/([^/]+)$/.exec(p))) {
          const issue = issues.get(decodeURIComponent(m[1]));
          if (!issue) return send(404, { errorMessages: ["Issue does not exist"] });
          if (req.method === "GET") return send(200, view(issue, url.searchParams.get("fields")?.split(","), url.searchParams.get("expand")));
          if (req.method === "PUT") { applyFields(issue, body.fields, BOT); return send(204); }
        }
        if ((m = /^\/rest\/api\/3\/issue\/([^/]+)\/transitions$/.exec(p))) {
          const issue = issues.get(decodeURIComponent(m[1]));
          if (!issue) return send(404, { errorMessages: ["Issue does not exist"] });
          const ts = ALL.filter((s) => s.name !== issue.fields.status.name).map((s) => ({ id: String(Number(s.id) * 10 + 1), name: s.name, to: s }));
          if (req.method === "GET") return send(200, { transitions: ts });
          const t = ts.find((x) => x.id === body.transition?.id);
          if (!t) return send(400, { errorMessages: ["Transition id is not valid"] });
          history(issue, BOT, [{ field: "status", fromString: issue.fields.status.name, toString: t.to.name }]);
          issue.fields.status = t.to;
          touch(issue);
          return send(204);
        }
        if ((m = /^\/rest\/api\/3\/issue\/([^/]+)\/comment$/.exec(p))) {
          const issue = issues.get(decodeURIComponent(m[1]));
          if (!issue) return send(404, { errorMessages: ["Issue does not exist"] });
          if (req.method === "GET") {
            const cs = [...issue.comments];
            if (url.searchParams.get("orderBy") === "-created") cs.reverse();
            return send(200, { startAt: 0, maxResults: 50, total: cs.length, comments: cs.slice(0, Number(url.searchParams.get("maxResults") ?? 50)) });
          }
          const c = { id: String(issue.comments.length + 1), author: BOT, body: body.body, created: tick() };
          issue.comments.push(c);
          touch(issue);
          return send(201, c);
        }
        if (req.method === "POST" && p === "/rest/api/3/issueLink") {
          const a = issues.get(body.inwardIssue.key);
          const b = issues.get(body.outwardIssue.key);
          if (!a || !b) return send(404, { errorMessages: ["Issue does not exist"] });
          const type = { name: body.type.name, inward: "is blocked by", outward: "blocks" };
          a.fields.issuelinks.push({ type, outwardIssue: { key: b.key } });
          b.fields.issuelinks.push({ type, inwardIssue: { key: a.key } });
          touch(a); touch(b);
          return send(201);
        }
        if (req.method === "GET" && (m = /^\/rest\/api\/3\/project\/([^/]+)\/statuses$/.exec(p))) {
          if (m[1] !== project) return send(404, { errorMessages: ["No project could be found"] });
          return send(200, ["Epic", "Story"].map((name, i) => ({ id: String(i + 1), name, subtask: false, statuses: ALL })));
        }
        if (req.method === "GET" && p === "/rest/api/3/field") return send(200, [{ id: "customfield_10016", name: "Story point estimate" }, { id: "customfield_10021", name: "Flagged" }]);
        if (req.method === "GET" && p === "/rest/api/3/issueLinkType") return send(200, { issueLinkTypes: [{ id: "1", name: "Blocks", inward: "is blocked by", outward: "blocks" }] });
        if (req.method === "GET" && p === "/rest/api/3/priority/search") {
          return send(200, { startAt: 0, maxResults: 50, total: 5, isLast: true, values: ["Highest", "High", "Medium", "Low", "Lowest"].map((name, i) => ({ id: String(i + 1), name })) });
        }
        return send(404, { errorMessages: [`fake has no ${req.method} ${p}`] });
      } catch (err) {
        return send(err.status ?? 500, { errorMessages: [err.message] });
      }
    });
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    issues,
    log,
    close: () => new Promise((ok) => server.close(ok)),
    /** Requests that change something in Jira (search is a POST that reads). */
    writes: () => log.filter((r) => r.method !== "GET" && r.path !== "/rest/api/3/search/jql"),
    failNext: (count, { status: code = 429, retryAfter } = {}) => { for (let i = 0; i < count; i++) failures.push({ status: code, retryAfter }); },
    personCreate: ({ type = "Story", summary, description = null, parent, priority = "Medium" }) =>
      newIssue({ issuetype: { name: type }, summary, description, priority: { name: priority }, ...(parent ? { parent: { key: parent } } : {}) }).key,
    personTransition(key, to, who = PERSON) {
      const issue = issues.get(key);
      history(issue, who, [{ field: "status", fromString: issue.fields.status.name, toString: to }]);
      issue.fields.status = status(to);
      touch(issue);
    },
    personEdit(key, fields, who = PERSON) { applyFields(issues.get(key), fields, who); },
    personComment(key, text, who = PERSON) {
      const issue = issues.get(key);
      issue.comments.push({ id: String(issue.comments.length + 1), author: who, created: tick(),
        body: { type: "doc", version: 1, content: [{ type: "paragraph", content: [{ type: "text", text }] }] } });
      touch(issue);
    },
  };
}
