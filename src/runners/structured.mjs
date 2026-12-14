/**
 * Reading a step's JSON answer without trusting it. An agent's output can be cut off, wrapped in a
 * code fence, or preceded by prose; a step whose answer cannot be read is a step that did not
 * finish (null), never a crash of the whole run.
 */

/** Every balanced top-level {...} in a string, in order. */
function objects(text) {
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === "{") { if (depth++ === 0) start = i; }
    else if (ch === "}" && depth > 0 && --depth === 0) out.push(text.slice(start, i + 1));
  }
  return out;
}

/** The first JSON object in `value` (an object already, or text holding one), or null. */
export function parseJsonLoose(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string" || !value.trim()) return null;
  try { const v = JSON.parse(value); return v && typeof v === "object" ? v : null; } catch { /* look inside */ }
  for (const candidate of objects(value)) {
    try { const v = JSON.parse(candidate); if (v && typeof v === "object") return v; } catch { /* next */ }
  }
  return null;
}

/** Problems with `value` against the small subset of JSON Schema the loop's schemas use. */
export function checkSchema(value, schema, path = "$") {
  if (!schema) return [];
  const problems = [];
  const type = schema.type;
  const actual = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (type === "number" || type === "integer") {
    if (actual !== "number") problems.push(`${path} is ${actual}, not ${type}`);
  } else if (type && actual !== type) problems.push(`${path} is ${actual}, not ${type}`);
  if (problems.length) return problems;
  if (schema.enum && !schema.enum.includes(value)) problems.push(`${path} is ${JSON.stringify(value)}, not one of ${schema.enum.join(", ")}`);
  if (type === "object") {
    for (const k of schema.required ?? []) if (!(k in value)) problems.push(`${path}.${k} is missing`);
    for (const [k, sub] of Object.entries(schema.properties ?? {})) if (k in value) problems.push(...checkSchema(value[k], sub, `${path}.${k}`));
  }
  if (type === "array" && schema.items) value.forEach((v, i) => problems.push(...checkSchema(v, schema.items, `${path}[${i}]`)));
  return problems;
}

/** A step's answer as an object that fits the schema, or null with the reason. */
export function readAnswer(raw, schema) {
  const value = parseJsonLoose(raw);
  if (!value) return { value: null, problem: "no JSON object in the step's answer" };
  const problems = checkSchema(value, schema);
  return problems.length ? { value: null, problem: problems.join("; ") } : { value, problem: "" };
}
