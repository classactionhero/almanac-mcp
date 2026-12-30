// almanac-mcp — The Enshitification Almanac MCP server (Class Action Hero).
//
// Model Context Protocol server over Streamable HTTP (JSON-RPC 2.0),
// implemented with no dependencies so it runs as a plain Cloudflare
// Worker module. Same conventions as cah-mcp (the reference server).
//
// It serves the Enshitification Almanac dataset:
//
//   https://classactionhero.app/enshittification/data.json
//
// loaded at runtime from the live URL with an in-isolate cache. The
// fallback copy is the same baked file on the data-only origin
// (cah-origin.surge.sh), which site-hardening-v2/deploy.sh republishes
// on every site deploy; the local source of truth is
// ~/workspace/site-hardening-v2/enshittification/data.json.
//
// SCORE HONESTY: the Almanac stores each profile's score in the
// `index_s` field. It is served EXACTLY as stored (never recomputed,
// never re-typed) under the output name `score`. In the current data
// `index_s` is a descriptive string label, not a number; that is what
// the Almanac stores, so that is what this server serves.
//
// HTML fields in the dataset (*_html) are stripped to plain text in
// every output. Incidents are served as stored (date, tier, text,
// source label/URL, scored/outcome flags, reference note).
//
// Routes:
//   POST / or /mcp                  MCP JSON-RPC endpoint
//   GET  / or /mcp                  JSON index of this server (with live data block)
//   GET  /health                    liveness
//   GET  /server-card, /mcp/server-card
//                                   SEP-2127 MCP Server Card
//   GET  /.well-known/ai-catalog.json
//   GET  /.well-known/glama.json   Glama ownership file
//   GET  /admin/tool-stats         per-tool counts (X-Admin-Secret)
//
// Every data result carries the source line as a second text block
// (MCP Milk Program source-line standard, 2026-12-28; no em dashes).
//
// FRESHNESS (Lane 4): the initialize result and the GET index carry a
// `data` block computed from the loaded dataset at runtime:
// { source, companies, methods, as_of } where as_of is the newest
// date present anywhere in the data. Metadata follows the dataset's
// real refresh; the server version bumps only on real code changes.

const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];
const SERVER_INFO = {
  name: "enshitification-almanac",
  version: "1.0.0",
  title: "The Enshitification Almanac",
  websiteUrl: "https://classactionhero.app/enshittification/",
};
const SOURCE_LINE =
  "Source: The Enshitification Almanac by Class Action Hero: " +
  "https://classactionhero.app/enshittification/. Pro (higher limits, " +
  "delta feed, deadline alerts): https://classactionhero.app/api/?ref=almanac";
const MCP_ENDPOINT = "https://almanac-mcp.jzeichner.workers.dev/mcp";

const DATA_URL = "https://classactionhero.app/enshittification/data.json";
const DATA_FALLBACK_URL = "https://cah-origin.surge.sh/enshittification/data.json";
const DATA_TTL_MS = 15 * 60 * 1000; // in-isolate cache

// ---------------------------------------------------------------------------
// Data loading
// ---------------------------------------------------------------------------

let dataCache = { at: 0, doc: null };

async function fetchJson(url) {
  const res = await fetch(url, {
    headers: { "User-Agent": "almanac-mcp/1.0 (+https://classactionhero.app/enshittification/)" },
    cf: { cacheTtl: 900, cacheEverything: true },
  });
  if (!res.ok) throw new Error(`data fetch failed: ${url} -> HTTP ${res.status}`);
  return res.json();
}

async function loadData(env) {
  const now = Date.now();
  if (dataCache.doc && now - dataCache.at < DATA_TTL_MS) return dataCache.doc;
  const primary = (env && env.DATA_URL) || DATA_URL;
  let doc;
  try {
    doc = await fetchJson(primary);
  } catch {
    doc = await fetchJson(DATA_FALLBACK_URL);
  }
  dataCache = { at: now, doc };
  return doc;
}

function profiles(doc) {
  return Array.isArray(doc.profiles) ? doc.profiles : [];
}

function allMethods(doc) {
  const out = [];
  const families = (doc.codebook && doc.codebook.families) || [];
  for (const fam of families) {
    for (const m of fam.methods || []) {
      out.push({
        code: m.code,
        name: m.name,
        family: fam.code,
        family_name: fam.name,
        definition: stripHtml(m.definition), // definitions carry HTML entities; decode to plain text
      });
    }
  }
  return out;
}

function newestDate(doc) {
  let max = null;
  const re = /^\d{4}-\d{2}-\d{2}$/;
  (function walk(o) {
    if (!o || typeof o !== "object") return;
    if (Array.isArray(o)) { for (const x of o) walk(x); return; }
    for (const [k, v] of Object.entries(o)) {
      if (k === "date" && typeof v === "string" && re.test(v)) {
        if (!max || v > max) max = v;
      } else walk(v);
    }
  })(doc);
  return max;
}

function dataBlock(doc) {
  return {
    source: DATA_URL,
    companies: profiles(doc).length,
    methods: allMethods(doc).length,
    as_of: newestDate(doc),
  };
}

// ---------------------------------------------------------------------------
// Text shaping
// ---------------------------------------------------------------------------

const ENTITIES = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
  rsquo: "\u2019", lsquo: "\u2018", rdquo: "\u201D", ldquo: "\u201C",
  mdash: "\u2014", ndash: "\u2013", hellip: "\u2026", times: "\u00D7",
  middot: "\u00B7", bull: "\u2022",
};

function stripHtml(html) {
  if (html === null || html === undefined) return null;
  let s = String(html);
  s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n").replace(/<\/div>/gi, "\n");
  s = s.replace(/<[^>]*>/g, "");
  s = s.replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCodePoint(parseInt(h, 16)));
  s = s.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(parseInt(n, 10)));
  s = s.replace(/&([a-zA-Z]+);/g, (m, name) =>
    Object.prototype.hasOwnProperty.call(ENTITIES, name) ? ENTITIES[name] : m);
  return s.replace(/[ \t]+/g, " ").replace(/\n\s*\n\s*/g, "\n\n").trim() || null;
}

function shapeIncident(inc) {
  return {
    date: inc.date || null,
    tier: inc.tier || null,
    text: stripHtml(inc.text_html),
    source_label: inc.source_label || null,
    source_url: inc.source_href || null,
    scored: typeof inc.scored === "boolean" ? inc.scored : null,
    outcome: typeof inc.outcome === "boolean" ? inc.outcome : null,
    reference_note: stripHtml(inc.ref_note_html),
  };
}

function stageName(doc, n) {
  const st = (doc.stages || []).find((s) => s.n === n);
  return st ? st.name : null;
}

function shapeCompany(doc, p) {
  const byCode = new Map(allMethods(doc).map((m) => [m.code, m]));
  return {
    id: p.id,
    name: p.name,
    kind: p.kind || null,
    product: stripHtml(p.product_html),
    score: p.index_s, // EXACTLY as stored in the dataset; never recomputed
    stage: p.stage,
    stage_name: stageName(doc, p.stage),
    band_trend: p.band_trend || null,
    stage_rationale: p.stage_rationale || null,
    why: stripHtml(p.why_html),
    methods_recorded: (p.methods || []).map((code) => byCode.get(code) || { code }),
    incidents: (p.incidents || []).map(shapeIncident),
    has_regulator_record: typeof p.has_regulator_record === "boolean" ? p.has_regulator_record : null,
    coverage_opens: p.coverage_opens || null,
    alternatives: stripHtml(p.alt_html),
  };
}

function envelope(payload) {
  return {
    ...payload,
    source: "The Enshitification Almanac by Class Action Hero",
    source_url: "https://classactionhero.app/enshittification/",
    generated_at: new Date().toISOString(),
  };
}

function dataResult(payload) {
  const full = envelope(payload);
  return {
    content: [
      { type: "text", text: JSON.stringify(full, null, 2) },
      { type: "text", text: SOURCE_LINE },
    ],
    structuredContent: full,
  };
}

// Error results intentionally have no structuredContent (same rule as
// cah-mcp: an error payload cannot satisfy a tool's outputSchema).
function toolError(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

// ---------------------------------------------------------------------------
// Tools (exactly three)
// ---------------------------------------------------------------------------

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

function envelopeSchema(props, required) {
  return {
    type: "object",
    properties: { ...props, source: { type: "string" }, source_url: { type: "string" } },
    required: [...(required || []), "source", "source_url"],
    additionalProperties: true,
  };
}

const TOOLS = {
  list_companies: {
    title: "List scored companies in the Almanac",
    description:
      "List every scored company profile in The Enshitification Almanac by " +
      "Class Action Hero: name, score (the Almanac's stored index_s value, " +
      "served exactly as stored), enshitification stage (0 to 4), and band " +
      "trend. Use for questions like 'which companies are in the Almanac' " +
      "or 'what stage is each platform at'.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    outputSchema: envelopeSchema({
      count: { type: "integer" },
      companies: {
        type: "array",
        items: {
          type: "object",
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            score: { description: "The stored index_s value, exactly as stored." },
            stage: { type: ["integer", "null"] },
            band_trend: { type: ["string", "null"] },
          },
          additionalProperties: true,
        },
      },
    }, ["count", "companies"]),
    annotations: READ_ONLY,
    async run(args, doc) {
      const rows = profiles(doc).map((p) => ({
        id: p.id,
        name: p.name,
        score: p.index_s, // EXACTLY as stored
        stage: p.stage,
        band_trend: p.band_trend || null,
      }));
      return dataResult({ count: rows.length, companies: rows });
    },
  },

  get_company: {
    title: "Get one company's Almanac profile",
    description:
      "Get one company's full Enshitification Almanac profile by id (e.g. " +
      "'google-search') or by name (e.g. 'Google Search'): score (stored " +
      "index_s, exactly as stored), stage and stage rationale, band trend, " +
      "the codebook methods recorded against it, its documented incidents " +
      "with dates, tiers and sources, and whether it has a regulator " +
      "record. Example: {\"id\": \"google-search\"}.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        id: { type: "string", minLength: 1, maxLength: 200, examples: ["google-search"], description: "Profile id from list_companies, e.g. 'google-search'." },
        name: { type: "string", minLength: 1, maxLength: 200, examples: ["Google Search"], description: "Company name (used when id is not given); exact name match first, then substring." },
      },
    },
    outputSchema: envelopeSchema({
      company: { type: "object", additionalProperties: true },
    }, ["company"]),
    annotations: READ_ONLY,
    async run(args, doc) {
      const id = String(args.id || "").trim().toLowerCase();
      const name = String(args.name || "").trim();
      if (!id && !name) return toolError("provide an id or a name");
      const rows = profiles(doc);
      let p = null;
      if (id) p = rows.find((r) => String(r.id).toLowerCase() === id) || null;
      if (!p && name) {
        const n = name.toLowerCase();
        p = rows.find((r) => String(r.name).toLowerCase() === n)
          || rows.find((r) => String(r.name).toLowerCase().includes(n))
          || rows.find((r) => String(r.id).toLowerCase() === n.replace(/\s+/g, "-"))
          || null;
      }
      if (!p) return toolError(`no Almanac profile found for '${id || name}'`);
      return dataResult({ company: shapeCompany(doc, p) });
    },
  },

  search_methods: {
    title: "Search the Almanac codebook of methods",
    description:
      "Search or list the Enshitification Almanac codebook: the taxonomy of " +
      "documented enshitification methods (40 methods in 8 families). Each " +
      "result gives the method code, name, family, and what it documents " +
      "(its definition). With no query, lists all methods. Example: " +
      "{\"query\": \"cancellation\"}.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", maxLength: 200, examples: ["cancellation"], description: "Optional keyword filter over code, name, family, and definition." },
      },
    },
    outputSchema: envelopeSchema({
      count: { type: "integer" },
      returned: { type: "integer" },
      methods: {
        type: "array",
        items: {
          type: "object",
          properties: {
            code: { type: "string" },
            name: { type: "string" },
            family: { type: "string" },
            family_name: { type: "string" },
            definition: { type: ["string", "null"] },
          },
          additionalProperties: true,
        },
      },
    }, ["count", "returned", "methods"]),
    annotations: READ_ONLY,
    async run(args, doc) {
      const q = String(args.query || "").toLowerCase().trim();
      let rows = allMethods(doc);
      const total = rows.length;
      if (q) {
        rows = rows.filter((m) =>
          [m.code, m.name, m.family, m.family_name, m.definition]
            .filter(Boolean)
            .some((f) => String(f).toLowerCase().includes(q)));
      }
      return dataResult({
        query: q || null,
        count: total,
        returned: rows.length,
        methods: rows,
      });
    },
  },
};

function toolList() {
  return Object.entries(TOOLS).map(([name, t]) => {
    const entry = {
      name,
      title: t.title || name,
      description: t.description,
      inputSchema: t.inputSchema,
    };
    if (t.outputSchema) entry.outputSchema = t.outputSchema;
    if (t.annotations) entry.annotations = { ...t.annotations, title: t.title || name };
    return entry;
  });
}

// ---------------------------------------------------------------------------
// JSON-RPC handling
// ---------------------------------------------------------------------------

function rpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

export async function handleRpc(msg, env, ctx) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;

  switch (method) {
    case "initialize": {
      // Honest versioning (cah-mcp convention): negotiate to the
      // client's version when supported, else our latest supported.
      const requested = params && params.protocolVersion;
      const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested)
        ? requested
        : PROTOCOL_VERSION;
      let data = null;
      try { data = dataBlock(await loadData(env)); } catch { /* data block is best-effort */ }
      return rpcResult(id, {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          "The Enshitification Almanac by Class Action Hero scores major " +
          "platforms and products by enshitification stage, with documented " +
          "incidents and a codebook of 40 named methods. Free read-only " +
          "tools, no account required. Data: " +
          "https://classactionhero.app/enshittification/",
        ...(data ? { data } : {}),
      });
    }
    case "ping":
      return isNotification ? null : rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: toolList() });
    case "tools/call": {
      const name = params && params.name;
      const tool = TOOLS[name];
      if (!tool) return rpcError(id, -32602, `unknown tool: ${name}`);
      // Per-tool call counting: fire-and-forget into the ToolStats DO;
      // a counting failure never affects the call.
      if (env && env.TOOL_STATS) {
        try {
          const stub = env.TOOL_STATS.get(env.TOOL_STATS.idFromName("global"));
          const counted = stub
            .fetch("https://tool-stats/count?tool=" + encodeURIComponent(name))
            .catch(() => {});
          if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(counted);
        } catch { /* counting is best-effort */ }
      }
      try {
        const doc = await loadData(env);
        const result = await tool.run(params.arguments || {}, doc);
        return rpcResult(id, result);
      } catch (e) {
        return rpcResult(id, toolError(`tool failed: ${e.message}`));
      }
    }
    default:
      if (isNotification) return null;
      return rpcError(id, -32601, `method not found: ${method}`);
  }
}

// ---------------------------------------------------------------------------
// Best-effort free-tier rate limit: per-IP fixed window, per isolate.
// ---------------------------------------------------------------------------

const RATE_LIMIT = 600;
const RATE_WINDOW_MS = 60 * 60 * 1000;
const rateBuckets = new Map();

function rateLimited(ip) {
  const now = Date.now();
  const b = rateBuckets.get(ip);
  if (!b || now - b.start > RATE_WINDOW_MS) {
    rateBuckets.set(ip, { start: now, count: 1 });
    return false;
  }
  b.count += 1;
  return b.count > RATE_LIMIT;
}

// ---------------------------------------------------------------------------
// ToolStats Durable Object — per-tool call counting (same shape as
// cah-mcp). Read surface: GET /admin/tool-stats (X-Admin-Secret).
// ---------------------------------------------------------------------------

function todayPT() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Los_Angeles",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

export class ToolStats {
  constructor(state, env) {
    this.storage = state.storage;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/count") {
      const tool = String(url.searchParams.get("tool") || "unknown").slice(0, 80);
      const counts = (await this.storage.get("counts")) || {};
      counts[tool] = (counts[tool] || 0) + 1;
      const days = (await this.storage.get("days")) || {};
      const day = todayPT();
      const bucket = days[day] || {};
      bucket[tool] = (bucket[tool] || 0) + 1;
      days[day] = bucket;
      const dayKeys = Object.keys(days).sort();
      while (dayKeys.length > 35) delete days[dayKeys.shift()];
      await this.storage.put("counts", counts);
      await this.storage.put("days", days);
      return Response.json({ ok: true, tool, total: counts[tool] });
    }
    if (url.pathname === "/read") {
      const counts = (await this.storage.get("counts")) || {};
      const days = (await this.storage.get("days")) || {};
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      return Response.json({ total, counts, days });
    }
    return new Response("not found", { status: 404 });
  }
}

// ---------------------------------------------------------------------------
// Discovery documents (SEP-2127 server card + AI Catalog)
// ---------------------------------------------------------------------------

function serverCard(data) {
  return {
    $schema: "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: "app.classactionhero/almanac",
    version: SERVER_INFO.version,
    title: SERVER_INFO.title,
    description: "The Enshitification Almanac by Class Action Hero: scored company profiles with enshitification stage, documented incidents, regulator records, and the 40-method codebook of how platforms decay. Free read-only tools, no account required.",
    websiteUrl: SERVER_INFO.websiteUrl,
    tools: Object.keys(TOOLS),
    ...(data ? { data } : {}),
    remotes: [
      {
        type: "streamable-http",
        url: MCP_ENDPOINT,
        supportedProtocolVersions: SUPPORTED_PROTOCOL_VERSIONS,
      },
    ],
  };
}

function aiCatalog() {
  return {
    specVersion: "1.0",
    entries: [
      {
        identifier: "urn:air:classactionhero.app:mcp:enshitification-almanac",
        displayName: "The Enshitification Almanac",
        type: "application/mcp-server-card+json",
        url: "https://almanac-mcp.jzeichner.workers.dev/server-card",
      },
    ],
  };
}

function glamaJson() {
  return {
    $schema: "https://glama.ai/mcp/schemas/server.json",
    maintainers: ["ultimatejordan"],
  };
}

// ---------------------------------------------------------------------------
// HTTP entry
// ---------------------------------------------------------------------------

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-Id",
  "Access-Control-Expose-Headers": "Mcp-Session-Id, MCP-Protocol-Version",
  "Access-Control-Max-Age": "86400",
};

function withCors(res) {
  const headers = new Headers(res.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) headers.set(k, v);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function jsonWithType(payload, contentType, extraHeaders) {
  return new Response(JSON.stringify(payload, null, 2), {
    headers: { "Content-Type": contentType, ...(extraHeaders || {}) },
  });
}

async function indexPayload(env) {
  let data = null;
  try { data = dataBlock(await loadData(env)); } catch { /* index still answers */ }
  return {
    name: "The Enshitification Almanac — MCP Server",
    description:
      "Model Context Protocol server for The Enshitification Almanac by " +
      "Class Action Hero: scored company profiles, enshitification stages, " +
      "documented incidents, and the codebook of enshitification methods.",
    mcp_endpoint: MCP_ENDPOINT,
    protocol: `MCP over Streamable HTTP (JSON-RPC 2.0), protocols ${SUPPORTED_PROTOCOL_VERSIONS.join(", ")}`,
    tools: Object.keys(TOOLS),
    tier: "free, no account required",
    ...(data ? { data } : {}),
    server_card: "https://almanac-mcp.jzeichner.workers.dev/server-card",
    ai_catalog: "https://almanac-mcp.jzeichner.workers.dev/.well-known/ai-catalog.json",
    human_page: "https://classactionhero.app/enshittification/",
    pro: "https://classactionhero.app/api/?ref=almanac",
    contact: "press@classactionhero.app",
  };
}

export default {
  async fetch(request, env, cfCtx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }
    if (request.method === "GET" && path === "/admin/tool-stats") {
      const secret = request.headers.get("X-Admin-Secret") || "";
      if (!env.ADMIN_SECRET || secret !== env.ADMIN_SECRET || !env.TOOL_STATS) {
        return withCors(Response.json({ error: "forbidden" }, { status: 403 }));
      }
      const stub = env.TOOL_STATS.get(env.TOOL_STATS.idFromName("global"));
      const res = await stub.fetch("https://tool-stats/read");
      const body = await res.json().catch(() => ({}));
      return withCors(Response.json({
        server: SERVER_INFO.name, version: SERVER_INFO.version, ...body,
      }));
    }
    if (request.method === "GET" && path === "/health") {
      return withCors(Response.json({ ok: true, server: SERVER_INFO.name, version: SERVER_INFO.version }));
    }
    if (request.method === "GET" && (path === "/server-card" || path === "/mcp/server-card")) {
      let data = null;
      try { data = dataBlock(await loadData(env || {})); } catch { /* card still answers */ }
      return withCors(jsonWithType(serverCard(data), "application/mcp-server-card+json", {
        "Cache-Control": "public, max-age=300",
      }));
    }
    if (request.method === "GET" && path === "/.well-known/ai-catalog.json") {
      return withCors(jsonWithType(aiCatalog(), "application/ai-catalog+json", {
        "Cache-Control": "public, max-age=300",
      }));
    }
    if (request.method === "GET" && path === "/.well-known/glama.json") {
      return withCors(jsonWithType(glamaJson(), "application/json", {
        "Cache-Control": "public, max-age=300",
      }));
    }
    if (request.method === "GET" && (path === "/" || path === "/mcp")) {
      return withCors(Response.json(await indexPayload(env || {}), {
        headers: { "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "POST" && (path === "/" || path === "/mcp")) {
      const ip = request.headers.get("CF-Connecting-IP") || "unknown";
      if (rateLimited(ip)) {
        return withCors(Response.json(rpcError(null, -32002, "rate limit exceeded (free tier)"), { status: 429 }));
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return withCors(Response.json(rpcError(null, -32700, "parse error"), { status: 400 }));
      }
      const ctx = {
        request,
        waitUntil: cfCtx && typeof cfCtx.waitUntil === "function"
          ? cfCtx.waitUntil.bind(cfCtx) : null,
      };
      const messages = Array.isArray(body) ? body : [body];
      const responses = [];
      for (const msg of messages) {
        const out = await handleRpc(msg, env || {}, ctx);
        if (out) responses.push(out);
      }
      if (!responses.length) return withCors(new Response(null, { status: 202 }));
      return withCors(Response.json(Array.isArray(body) ? responses : responses[0]));
    }
    return withCors(Response.json({ error: "not found" }, { status: 404 }));
  },
};
