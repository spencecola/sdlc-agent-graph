/**
 * A small Jira Cloud REST API v3 client on global fetch (docs/jira.md). Basic auth with an account
 * email and an API token, both from the environment, never from the config or the repo.
 *
 * 429 (and 503 on reads) is retried: Retry-After seconds as the floor, doubling from 2 s up to 30 s,
 * with jitter, at most four retries. Search uses /rest/api/3/search/jql with nextPageToken paging;
 * the older /rest/api/3/search is deprecated.
 */

export class JiraError extends Error {
  constructor(message, status, body) { super(message); this.status = status; this.body = body; }
}

const realSleep = (ms) => new Promise((ok) => setTimeout(ok, ms));

export function createClient({ site, email, token, fetch: doFetch = globalThis.fetch, sleep = realSleep, maxRetries = 4,
  baseDelayMs = 2000, maxDelayMs = 30000, random = Math.random, log = () => {} } = {}) {
  if (!site) throw new JiraError("jira.site is not set");
  if (!email || !token) throw new JiraError("Jira credentials are missing from the environment");
  const base = site.replace(/\/+$/, "");
  // The token is a password: never over plain http, except to this machine (a test server).
  const u = new URL(base);
  if (u.protocol !== "https:" && !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname)) throw new JiraError(`jira.site must be https: ${base}`);
  const auth = `Basic ${Buffer.from(`${email}:${token}`).toString("base64")}`;
  const stats = { requests: 0, writes: 0, retries: 0 };

  async function request(method, path, { query, body } = {}) {
    const url = new URL(`${base}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
    const write = method !== "GET" && !path.startsWith("/rest/api/3/search/");
    for (let attempt = 0; ; attempt++) {
      stats.requests++;
      if (write) stats.writes++;
      const res = await doFetch(url, {
        method,
        headers: { authorization: auth, accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const retryable = res.status === 429 || (res.status === 503 && method === "GET");
      if (retryable && attempt < maxRetries) {
        const after = Number(res.headers.get("retry-after"));
        const backoff = Math.min(maxDelayMs, baseDelayMs * 2 ** attempt);
        const wait = Math.round(Math.max(Number.isFinite(after) ? after * 1000 : 0, backoff * (0.7 + 0.6 * random())));
        stats.retries++;
        log(`jira: ${res.status} on ${method} ${path}; retrying in ${Math.round(wait / 1000)} s`);
        await res.arrayBuffer().catch(() => {});
        await sleep(wait);
        continue;
      }
      const raw = await res.text();
      let data = null;
      try { data = raw ? JSON.parse(raw) : null; } catch { data = raw; }
      if (!res.ok) {
        const why = data && typeof data === "object"
          ? [...(data.errorMessages ?? []), ...Object.entries(data.errors ?? {}).map(([k, v]) => `${k}: ${v}`)].join("; ")
          : String(raw).slice(0, 200);
        throw new JiraError(`${method} ${path}: ${res.status}${why ? ` ${why}` : ""}`, res.status, data);
      }
      return data;
    }
  }

  return {
    stats,
    request,
    myself: () => request("GET", "/rest/api/3/myself"),
    /** Every work item a JQL query finds, following nextPageToken to the last page. */
    async search(jql, fields, { pageSize = 100 } = {}) {
      const out = [];
      let nextPageToken;
      do {
        const page = await request("POST", "/rest/api/3/search/jql", { body: { jql, fields, maxResults: pageSize, ...(nextPageToken ? { nextPageToken } : {}) } });
        out.push(...(page?.issues ?? []));
        nextPageToken = page?.nextPageToken || undefined;
      } while (nextPageToken);
      return out;
    },
    getIssue: (key, { fields, expand } = {}) => request("GET", `/rest/api/3/issue/${encodeURIComponent(key)}`,
      { query: { fields: fields?.join(","), expand } }),
    createIssue: (fields) => request("POST", "/rest/api/3/issue", { body: { fields } }),
    editIssue: (key, fields) => request("PUT", `/rest/api/3/issue/${encodeURIComponent(key)}`, { body: { fields } }),
    transitions: async (key) => (await request("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`))?.transitions ?? [],
    transition: (key, id) => request("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { body: { transition: { id: String(id) } } }),
    comments: async (key, { max = 50 } = {}) => (await request("GET", `/rest/api/3/issue/${encodeURIComponent(key)}/comment`,
      { query: { orderBy: "-created", maxResults: max } }))?.comments ?? [],
    addComment: (key, body) => request("POST", `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: { body } }),
    link: (type, inwardKey, outwardKey) => request("POST", "/rest/api/3/issueLink",
      { body: { type: { name: type }, inwardIssue: { key: inwardKey }, outwardIssue: { key: outwardKey } } }),
    projectStatuses: (project) => request("GET", `/rest/api/3/project/${encodeURIComponent(project)}/statuses`),
    fields: () => request("GET", "/rest/api/3/field"),
    linkTypes: async () => (await request("GET", "/rest/api/3/issueLinkType"))?.issueLinkTypes ?? [],
    async priorities() {
      const out = [];
      for (let startAt = 0; ; ) {
        const page = await request("GET", "/rest/api/3/priority/search", { query: { startAt, maxResults: 50 } });
        out.push(...(page?.values ?? []));
        if (page?.isLast !== false || !page?.values?.length) return out;
        startAt += page.values.length;
      }
    },
  };
}

/** A client from the project's jira config and the environment. */
export function clientFromConfig(jira, env = process.env, opts = {}) {
  const email = env[jira.emailEnv];
  const token = env[jira.tokenEnv];
  if (!email || !token) throw new JiraError(`set ${jira.emailEnv} and ${jira.tokenEnv} in the environment (never in the config)`);
  return createClient({ site: jira.site, email, token, ...opts });
}
