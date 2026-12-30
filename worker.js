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
const LLMS_TXT = "# app.classactionhero/almanac\n\nThe Enshitification Almanac: scored company profiles, stages, incidents, and the method codebook.\n\nMCP endpoint: https://almanac-mcp.jzeichner.workers.dev/mcp\nTools: get_company, list_companies, search_methods\nPrivacy: https://almanac-mcp.jzeichner.workers.dev/privacy\nSource: Fleet directory https://classactionhero.app/api/\n";
const PRIVACY_MD = "# Privacy \u2014 The Enshitification Almanac MCP\n\nLast updated December 28, 2026.\n\nOperated by Class Action Hero. Contact: classactionherohq@proton.me\nMCP endpoint: https://almanac-mcp.jzeichner.workers.dev/mcp\nRegistry name: app.classactionhero/almanac\n\n## Cookies\n\n**This server sets no cookies.** Cloudflare, which hosts the\nserver, may set cookies under its own policy.\n\n## What the server receives when you call it\n\n- **Tool-call arguments**: company ids or names, and method search\n  terms.\n- **Tool-call metadata**: per-tool call counts in the server's\n  ToolStats store, readable only by the operator with an admin\n  secret. A per-IP soft cap (600 requests/hour per isolate) applies\n  to MCP traffic.\n- **No account and no API key are required.** All tools are free\n  and read-only.\n\n## What the server does not do\n\nNo sale of data. No accounts, no advertising, no third-party\ntrackers. Company names you look up are processed in the request;\nthe server keeps aggregate per-tool counts, not a per-caller lookup\nhistory.\n\n## Retention\n\nAggregate per-tool call counts only. To report an error or ask a\ndeletion question, email classactionherohq@proton.me.\n\n## What this server's tools access\n\n- `list_companies`: every scored company profile in the Almanac\n  (name, score, stage, band trend). Scores are served exactly as\n  stored in the dataset and never recomputed by the server.\n- `get_company`: one profile by id or name, including documented\n  incidents and the regulator-record flag.\n- `search_methods`: the Almanac codebook taxonomy (40 methods in\n  8 families).\n\nThe dataset is loaded at runtime from\nhttps://classactionhero.app/enshittification/data.json (15-minute\nin-isolate cache), falling back to the same published file on the\ndata-only origin cah-origin.surge.sh. The server sends no caller\ndata to those hosts beyond fetching the public data file.\n\n## Data sources\n\nThe Enshitification Almanac dataset by Class Action Hero: scored\ncompany profiles, stages, documented incidents with sources, and\nthe method codebook, published at\nhttps://classactionhero.app/enshittification/ .\n";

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
      "Which companies are in the Enshitification Almanac, and how bad is each one? Returns every scored company profile: name, score (the Almanac's stored index_s value, served exactly as stored), enshitification stage (0 to 4), and band trend. Use for 'which companies are in the Almanac' or 'what stage is each platform at'.",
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
      "How has this company gotten worse, and what is the evidence? Pass a company id ('google-search') or name ('Google Search') and get its full Enshitification Almanac profile: score (stored index_s, exactly as stored), stage and stage rationale, band trend, the codebook methods recorded against it, its documented incidents with dates, tiers and sources, and whether it has a regulator record. If you do not have an id yet, browse with list_companies or find companies by a named method with search_methods; get_company is the full profile for one company already picked. Example: {\"id\": \"google-search\"}.",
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
      "What are the documented ways platforms get worse? Searches the Enshitification Almanac codebook, the taxonomy of documented enshitification methods (40 methods in 8 families). Each result gives the method code, name, family, and what it documents (its definition). With no query, lists all methods. Example: {\"query\": \"cancellation\"}.",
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

// Lite tool set for the ?profile=lite surface (surface-pruning
// pass, 2026-12-30; same mechanism as fleet chassis v1.2.6):
// hero/verdict tools plus discovery. No profile requested = the
// full surface, byte-identical to before. tools/call for a tool
// outside the lite set answers -32602, the same shape as an
// unknown tool.
const LITE_TOOLS = ["list_companies", "get_company"];

function requestProfile(ctx) {
  if (!Array.isArray(LITE_TOOLS) || !LITE_TOOLS.length) return null;
  const req = ctx && ctx.request;
  if (!req) return null;
  try {
    if (new URL(req.url).searchParams.get("profile") === "lite") return "lite";
  } catch { /* fall through to the header check */ }
  const h = req.headers && req.headers.get("X-MCP-Profile");
  if (h && h.trim().toLowerCase() === "lite") return "lite";
  return null;
}

function liteAllows(ctx, name) {
  if (requestProfile(ctx) !== "lite") return true;
  return LITE_TOOLS.includes(name);
}

function toolList(profile) {
  return Object.entries(TOOLS)
    .filter(([name]) => profile !== "lite" || !Array.isArray(LITE_TOOLS) || LITE_TOOLS.includes(name))
    .map(([name, t]) => {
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


// ---------------------------------------------------------------------------
// Skills serving (SEP-2640) + Agent Skills discovery index (v0.2.0).
// Single skill, published 2026-12-29 for the skills.sh well-known index;
// content is the publish-ready SKILL.md from the horizon-2027 skill spec,
// served verbatim. The discovery index is generated from SKILLS so it
// can never drift from the served skill; digest = SHA-256 of the exact
// SKILL.md bytes served at the entry's url.
// ---------------------------------------------------------------------------

const SKILLS = [
 {
  "name": "almanac-company-check",
  "description": "Use when a user asks how a company treats its users, whether a platform has gotten worse, what stage of enshittification a service is in, or what a specific dark-pattern or platform-decay method means. Teaches The Enshitification Almanac MCP server's canonical flow: list or find the company profile, read the full record (score, stage, rationale, documented incidents, regulator flag), and explain any method through the codebook, always presenting the stored score as stored and the dataset's as-of date.",
  "content": "---\nname: almanac-company-check\ndescription: Use when a user asks how a company treats its users, whether a platform has gotten worse, what stage of enshittification a service is in, or what a specific dark-pattern or platform-decay method means. Teaches The Enshitification Almanac MCP server's canonical flow: list or find the company profile, read the full record (score, stage, rationale, documented incidents, regulator flag), and explain any method through the codebook, always presenting the stored score as stored and the dataset's as-of date.\n---\n\n# Checking a company in The Enshitification Almanac\n\nYou have The Enshitification Almanac MCP server connected. It serves\nscored company profiles and a 40-method codebook (8 families)\ndocumenting how platforms decay. Work in this order.\n\n## Canonical call sequence\n\n1. **Find the profile.** Call `list_companies` to see every scored\n   profile (name, score, stage, band trend), or go straight to\n   `get_company` when the user names a company.\n2. **Read the full record** with `get_company` before characterizing a\n   company: score, stage, stage rationale, band trend, methods\n   recorded, documented incidents (each with date, tier, text, and\n   source), and the regulator-record flag.\n3. **Explain methods through the codebook.** When a method code or\n   name comes up, call `search_methods` and explain it from the\n   codebook entry (code, name, family, what it documents), not from\n   your own paraphrase of the term.\n\n## How to present the verdict\n\n- Lead with the stored score and stage, then the rationale and the\n  strongest documented incidents with their dates and sources.\n- The score is the dataset's stored value, served exactly as stored.\n  Never recompute it, round it into a different claim, or blend it\n  with your own opinion of the company. If you add your own view,\n  label it as yours, after the record.\n- Incidents are documented events, not vibes: cite the incident's\n  date and source as returned. If a company has no profile, say the\n  Almanac has not scored it; do not improvise one.\n- State the dataset's as-of date (in the server's data block) when\n  the user is relying on currency.\n- Every answer carries the server's source line exactly as returned.\n"
 }
];

async function skillSha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function skillManifest() {
  const out = [];
  for (const sk of SKILLS) {
    out.push({
      name: sk.name,
      description: sk.description,
      files: [{
        path: "SKILL.md",
        digest: await skillSha256Hex(sk.content),
        size: new TextEncoder().encode(sk.content).length,
      }],
    });
  }
  return out;
}

async function skillsWellKnownIndex(origin) {
  const out = [];
  for (const sk of SKILLS) {
    out.push({
      name: sk.name,
      description: sk.description,
      type: "skill-md",
      url: `${origin}/.well-known/skills/${sk.name}/SKILL.md`,
      digest: "sha256:" + (await skillSha256Hex(sk.content)),
    });
  }
  return {
    $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    skills: out,
  };
}

export async function handleRpc(msg, env, ctx) {
  const { id, method, params } = msg || {};
  const isNotification = id === undefined || id === null;

  switch (method) {
    case "initialize": {
      await agentObserveInitialize(env, ctx, params);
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
      await agentObserveList(env, ctx);
      return rpcResult(id, { tools: toolList(requestProfile(ctx)) });
    // Fleet chassis v1.2.2 parity (2026-12-29): skills/list,
    // skills/get, resources/list, resources/templates/list,
    // resources/read and prompts/* are intentionally NOT handled
    // here. They fall through to the default method-not-found
    // (-32601), the shape Anthropic's Connectors Directory reader
    // approved on the tools-only servers; advertising the resources
    // capability + SEP-2640 skills extension over MCP got all 10
    // fleet servers rejected with "couldn't read everything that
    // your server lists" (see mcp-fleet/claude-submissions-2026-12-29/
    // NEEDS-CHANGES-DIAGNOSIS.md). Skills remain available over
    // HTTP at /.well-known/skills/ only.
    case "tools/call": {
      const name = params && params.name;
      const tool = TOOLS[name];
      if (!tool) { await agentObserveCall(env, ctx, false); return rpcError(id, -32602, `unknown tool: ${name}`); }
      if (!liteAllows(ctx, name)) { await agentObserveCall(env, ctx, false); return rpcError(id, -32602, `tool ${name} is not served on the lite profile of this server; connect to the same endpoint without ?profile=lite for the full tool surface`); }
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
        await agentObserveCall(env, ctx, !result.isError);
        return rpcResult(id, result);
      } catch (e) {
        await agentObserveCall(env, ctx, false);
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


// ---------------------------------------------------------------------------
// Agent measurement (CTR program W1, 2026-12-30; spec in
// mcp-fleet/agent-ctr-2026-12-30/MEASUREMENT.md). Standalone-server
// splice of the fleet chassis v1.2.3 extension: initialize events
// carry a privacy-preserving agent fingerprint (SHA-256 over
// clientInfo name+version + protocolVersion + key-id-or-IP-/24; no
// raw IPs stored, ever), tools/list and tools/call events join to
// sessions (Mcp-Session-Id when the client sends one, else a hash
// of IP /24 + presented-key hash + user-agent), and
// GET /admin/tool-stats gains an `agents` block. Known
// crawler/inspector clients (fleet-health, ctr-program-probe,
// glama, registry, validator patterns) are bucketed `crawler` and
// excluded from the agent metrics. Recording is awaited (so a
// session's events land in order) but fail-silent: a measurement
// failure never changes a response.
// ---------------------------------------------------------------------------

const AGENT_CRAWLER_PATTERNS = [
  "fleet-health", "ctr-program-probe", "glama", "registry", "validator",
];

function agentIsCrawler(clientName, ua) {
  const n = String(clientName || "").toLowerCase();
  const u = String(ua || "").toLowerCase();
  return AGENT_CRAWLER_PATTERNS.some((p) => n.includes(p) || u.includes(p));
}

function ipPrefix(ip) {
  const s = String(ip || "");
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    return s.split(".").slice(0, 3).join(".") + ".0/24";
  }
  if (s.includes(":")) return s.split(":").slice(0, 3).join(":") + "::/48";
  return "unknown";
}

async function agentSha256Hex(text) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function agentEvent(env, payload) {
  if (!env || !env.TOOL_STATS) return;
  try {
    const stub = env.TOOL_STATS.get(env.TOOL_STATS.idFromName("global"));
    await stub.fetch("https://tool-stats/agent-event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch { /* measurement is best-effort; never affects the call */ }
}

async function agentJoinKey(request) {
  if (!request) return "f:unknown";
  const sid = request.headers.get("Mcp-Session-Id");
  if (sid) return "s:" + (await agentSha256Hex(sid)).slice(0, 32);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const ua = request.headers.get("User-Agent") || "";
  const input = ipPrefix(ip) + "|anon|" + ua.slice(0, 120);
  return "f:" + (await agentSha256Hex(input)).slice(0, 32);
}

async function agentObserveInitialize(env, ctx, params) {
  try {
    const request = ctx && ctx.request;
    if (!request) return;
    const ci = (params && params.clientInfo) || {};
    const name = typeof ci.name === "string" ? ci.name.slice(0, 80) : "";
    const version = typeof ci.version === "string" ? ci.version.slice(0, 40) : "";
    const proto = params && typeof params.protocolVersion === "string"
      ? params.protocolVersion : "";
    // This server has no key funnel: every caller is anonymous and
    // the fingerprint identity is the caller IP /24.
    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    const fp = (await agentSha256Hex(
      [name, version, proto, "ip:" + ipPrefix(ip)].join("\n"))).slice(0, 32);
    await agentEvent(env, {
      type: "init", fp, family: name || "unknown", keyed: false,
      crawler: agentIsCrawler(name, request.headers.get("User-Agent")),
      join: await agentJoinKey(request),
    });
  } catch { /* best-effort */ }
}

async function agentObserveList(env, ctx) {
  try {
    const request = ctx && ctx.request;
    if (!request) return;
    await agentEvent(env, { type: "list", join: await agentJoinKey(request) });
  } catch { /* best-effort */ }
}

async function agentObserveCall(env, ctx, ok) {
  try {
    const request = ctx && ctx.request;
    if (!request) return;
    await agentEvent(env, {
      type: "call", ok: !!ok, join: await agentJoinKey(request),
    });
  } catch { /* best-effort */ }
}

// Agent-measurement day record (CTR program W1). fpSet holds the
// day's distinct agent fingerprints (capped at 500; beyond the cap
// the day reports fingerprint_cap: true and unique counts stop
// growing while event counts keep counting). families[fam] tracks
// initialize events, unique fingerprints, tools/list events and
// tools/call events attributed through the session join.
function emptyAgentDay() {
  return {
    init: 0, list: 0, firstCall: 0, repeatCall: 0, payoff: 0,
    keyedSessions: 0, crawlerInit: 0, fpSet: [], fpOverflow: false,
    families: {},
  };
}

function agentDayView(d, authBucket) {
  const fams = {};
  for (const [fam, fe] of Object.entries(d.families || {})) {
    fams[fam] = {
      initialize_events: fe.init || 0,
      unique_fingerprints: fe.uniq || 0,
      tools_list_events: fe.list || 0,
      tools_call_events: fe.calls || 0,
    };
  }
  const keyed = (authBucket && authBucket.tools_call_keyed) || 0;
  const anon = (authBucket && authBucket.tools_call_anonymous) || 0;
  return {
    initialize_events: d.init || 0,
    unique_fingerprints: (d.fpSet || []).length,
    fingerprint_cap: d.fpOverflow ? "500+" : null,
    tools_list_events: d.list || 0,
    first_call_sessions: d.firstCall || 0,
    repeat_call_sessions: d.repeatCall || 0,
    payoff_sessions: d.payoff || 0,
    keyed_sessions: d.keyedSessions || 0,
    keyed_share_calls: keyed + anon > 0
      ? Math.round((keyed / (keyed + anon)) * 1000) / 1000 : null,
    crawler_initialize_events: d.crawlerInit || 0,
    by_client_family: fams,
  };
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

    if (url.pathname === "/agent-event") {
      // Agent measurement (CTR program W1): initialize / tools/list
      // / tools/call session funnel. Sessions live for 2 hours in
      // `agentSessions` (the join window is 30 minutes; the extra
      // slack absorbs clock skew and slow clients) and are pruned
      // on every event. Crawler sessions are tracked so their
      // list/call events can be excluded, but they bump only
      // crawlerInit. A session record created by a list/call event
      // with no prior initialize is a stub (the client connected
      // before this code shipped, or never initialized); stubs
      // still count toward first/repeat/payoff when they qualify.
      let f;
      try { f = await request.json(); } catch { return Response.json({ ok: false }, { status: 400 }); }
      if (!f || !["init", "list", "call"].includes(f.type)) {
        return Response.json({ ok: false }, { status: 400 });
      }
      const day = todayPT();
      const now = Date.now();
      const agentDays = (await this.storage.get("agentDays")) || {};
      const d = agentDays[day] || emptyAgentDay();
      if (!Array.isArray(d.fpSet)) d.fpSet = [];
      if (!d.families || typeof d.families !== "object") d.families = {};
      const sessions = (await this.storage.get("agentSessions")) || {};
      for (const k of Object.keys(sessions)) {
        if (now - (sessions[k].t || 0) > 2 * 3600 * 1000) delete sessions[k];
      }
      const join = String(f.join || "").slice(0, 80);
      const getSess = () => {
        if (!join) return null;
        if (!sessions[join]) {
          sessions[join] = {
            t: now, listed: false, calls: 0, fc: false, rc: false,
            payoff: false, crawler: false, fam: null, stub: true,
          };
        }
        return sessions[join];
      };
      if (f.type === "init") {
        const s = getSess();
        if (s) {
          s.t = now; s.stub = false; s.crawler = !!f.crawler;
          s.fam = String(f.family || "unknown").slice(0, 80) || "unknown";
        }
        if (f.crawler) {
          d.crawlerInit += 1;
        } else {
          d.init += 1;
          const fam = String(f.family || "unknown").slice(0, 80) || "unknown";
          const fe = d.families[fam] ||
            (d.families[fam] = { init: 0, uniq: 0, list: 0, calls: 0 });
          fe.init += 1;
          const fp = String(f.fp || "");
          if (fp && !d.fpSet.includes(fp)) {
            if (d.fpSet.length < 500) { d.fpSet.push(fp); fe.uniq += 1; }
            else d.fpOverflow = true;
          }
          if (f.keyed) d.keyedSessions += 1;
        }
      } else if (f.type === "list") {
        const s = getSess();
        if (s) {
          s.t = now; s.listed = true;
          if (!s.crawler) {
            d.list += 1;
            if (s.fam) {
              const fe = d.families[s.fam] ||
                (d.families[s.fam] = { init: 0, uniq: 0, list: 0, calls: 0 });
              fe.list += 1;
            }
          }
        }
      } else if (f.type === "call") {
        const s = getSess();
        if (s) {
          s.t = now;
          if (!s.crawler) {
            if (s.fam) {
              const fe = d.families[s.fam] ||
                (d.families[s.fam] = { init: 0, uniq: 0, list: 0, calls: 0 });
              fe.calls += 1;
            }
            if (s.calls === 0) {
              if (s.listed && !s.fc) { d.firstCall += 1; s.fc = true; }
              if (f.ok && !s.payoff) { d.payoff += 1; s.payoff = true; }
            } else if (s.calls === 1) {
              if (!s.rc) { d.repeatCall += 1; s.rc = true; }
              if (!s.payoff) { d.payoff += 1; s.payoff = true; }
            }
            s.calls += 1;
          }
        }
      }
      agentDays[day] = d;
      const akeys = Object.keys(agentDays).sort();
      while (akeys.length > 35) delete agentDays[akeys.shift()];
      await this.storage.put("agentDays", agentDays);
      await this.storage.put("agentSessions", sessions);
      return Response.json({ ok: true, type: f.type });
    }
    if (url.pathname === "/read") {
      const counts = (await this.storage.get("counts")) || {};
      const days = (await this.storage.get("days")) || {};
      const total = Object.values(counts).reduce((a, b) => a + b, 0);
      const agentDaysRaw = (await this.storage.get("agentDays")) || {};
      const agents = agentDayView(agentDaysRaw[todayPT()] || emptyAgentDay(), {});
      const agentsDays = {};
      for (const [day, rec] of Object.entries(agentDaysRaw)) {
        agentsDays[day] = agentDayView(rec, {});
      }
      return Response.json({ total, counts, days, agents, agentsDays });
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
    // SEP-2127 (Final): <=100-char registry description; cards carry
    // no tool lists (superseded SEP-1649 shape removed 2026-12-30).
    description: "The Enshitification Almanac: scored company profiles, stages, incidents, and the method codebook.",
    websiteUrl: SERVER_INFO.websiteUrl,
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


// ---------------------------------------------------------------------------
// Trust page (GET /trust), added 2026-12-29 (MCP trust pack): generated
// at request time from the live data block plus one live golden-query
// run shown with its source line. No baked figures.
// ---------------------------------------------------------------------------


// Search/answer-engine head layer (SEO pass 2026-12-30): task-
// language title + meta description + canonical + JSON-LD on the
// /trust page; worker-owned /robots.txt (Cloudflare content-
// signals preamble preserved verbatim + allow-all + sitemap),
// /sitemap.xml, and the /.well-known/mcp/server-card.json alias
// for this server's existing SEP-2127 card. Head layer only: no
// tool, price, cap or data behavior changed.
const SEO_TITLE = "Which companies are in the Enshitification Almanac, and how bad is each one?";
const SEO_DESCRIPTION = "How has this company gotten worse, and what is the evidence? The Enshitification Almanac scores companies by documented decline: stage, score, methods and dated incidents with sources for each profile.";
const ROBOTS_PREAMBLE = `# As a condition of accessing this website, you agree to abide by the following
# content signals:

# (a)  If a content-signal = yes, you may collect content for the corresponding
#      use.
# (b)  If a content-signal = no, you may not collect content for the
#      corresponding use.
# (c)  If the website operator does not include a content signal for a
#      corresponding use, the website operator neither grants nor restricts
#      permission via content signal with respect to the corresponding use.

# The content signals and their meanings are:

# search:   building a search index and providing search results (e.g., returning
#           hyperlinks and short excerpts from your website's contents). Search does not
#           include providing AI-generated search summaries.
# ai-input: inputting content into one or more AI models (e.g., retrieval
#           augmented generation, grounding, or other real-time taking of content for
#           generative AI search answers).
# ai-train: training or fine-tuning AI models.

# ANY RESTRICTIONS EXPRESSED VIA CONTENT SIGNALS ARE EXPRESS RESERVATIONS OF
# RIGHTS UNDER ARTICLE 4 OF THE EUROPEAN UNION DIRECTIVE 2019/790 ON COPYRIGHT
# AND RELATED RIGHTS IN THE DIGITAL SINGLE MARKET.`;
function robotsTxt() {
  return ROBOTS_PREAMBLE +
    "\n\nUser-agent: *\nAllow: /\n\nSitemap: https://almanac-mcp.jzeichner.workers.dev/sitemap.xml\n";
}
function sitemapXml() {
  const paths = ["/", "/trust", "/llms.txt", "/server-card", "/privacy"];
  const rows = paths.map((x) =>
    `  <url><loc>https://almanac-mcp.jzeichner.workers.dev${x}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${rows}\n</urlset>\n`;
}
function trustJsonLd() {
  return JSON.stringify({
    "@context": "https://schema.org",
    "@type": "SoftwareApplication",
    name: SERVER_INFO.title,
    description: SEO_DESCRIPTION,
    url: "https://almanac-mcp.jzeichner.workers.dev/",
    applicationCategory: "BusinessApplication",
    operatingSystem: "Any (MCP client)",
    publisher: {
      "@type": "Organization",
      name: "Class Action Hero",
      url: "https://classactionhero.app",
    },
  });
}
function escHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[c]));
}

async function trustPage(env) {
  let data = null;
  try { data = await loadData(env); } catch { data = null; }
  let block = null;
  try { block = data ? dataBlock(data) : null; } catch { block = null; }
  const toolRows = Object.entries(TOOLS).map(([name, t]) => {
    const ex = t.example
      ? `<br>Example call: <code>${escHtml(name)} ${escHtml(t.example)}</code>`
      : "";
    return `<li><strong>${escHtml(name)}</strong>: ${escHtml(t.title || name)}.${ex}</li>`;
  }).join("\n");
  let goldenHtml;
  try {
    const result = await TOOLS.get_company.run({ id: "google-search" }, data);
    const blocks = (result && result.content) || [];
    const main = blocks[0] && blocks[0].text ? blocks[0].text : "";
    const src = blocks[1] && blocks[1].text ? blocks[1].text : SOURCE_LINE;
    goldenHtml =
      `<p>Tool <code>${escHtml("get_company")}</code> called with ` +
      `<code>${escHtml(JSON.stringify({ id: "google-search" }))}</code> when this page was generated:</p>\n` +
      `<pre>${escHtml(main.slice(0, 4000))}</pre>\n<p>${escHtml(src)}</p>`;
  } catch (e) {
    goldenHtml = `<p>The sample call failed when this page was generated: ${escHtml(e.message)}</p>`;
  }
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escHtml(SEO_TITLE)}</title>
<meta name="description" content="${escHtml(SEO_DESCRIPTION)}">
<meta name="robots" content="index, follow">
<link rel="canonical" href="https://almanac-mcp.jzeichner.workers.dev/trust">
<script type="application/ld+json">${trustJsonLd()}</script>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
body { font-family: system-ui, sans-serif; margin: 2rem auto; max-width: 52rem; padding: 0 1rem; line-height: 1.5; }
pre { background: #f4f4f4; padding: 1rem; overflow-x: auto; font-size: 0.85em; }
</style>
</head>
<body>
<h1>${escHtml(SERVER_INFO.title)}</h1>
<p>Trust page. Everything on this page is read from the live server or run live when the page is generated. Page generated at ${escHtml(new Date().toISOString())}.</p>
<h2>Server</h2>
<ul>
<li>Registry name: <code>${escHtml("app.classactionhero/almanac")}</code></li>
<li>Server version: ${escHtml(SERVER_INFO.version)}.</li>
<li>MCP endpoint: <code>${escHtml(MCP_ENDPOINT)}</code></li>
<li>Health: <a href="/health">/health</a> (this page rendering means the server is up).</li>
<li>Server card: <a href="/server-card">/server-card</a>. Agent summary: <a href="/llms.txt">/llms.txt</a>.</li>
</ul>
<h2>Data</h2>
<p>${escHtml(SOURCE_LINE)}</p>
<pre>${escHtml(JSON.stringify(block, null, 2))}</pre>
<h2>Tools and worked examples</h2>
<ul>
${toolRows}
</ul>
<h2>Live sample result</h2>
${goldenHtml}
<h2>Privacy</h2>
<p><a href="/privacy">/privacy</a></p>
<h2>Receipts</h2>
<p>Receipts are not enabled on this server.</p>
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "public, max-age=120" },
  });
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
      return withCors(Response.json({ ok: true, server: SERVER_INFO.name, version: SERVER_INFO.version, chassis: "own-" + SERVER_INFO.version }));
    }
    if (request.method === "GET" && (path === "/server-card" || path === "/mcp/server-card")) {
      let data = null;
      try { data = dataBlock(await loadData(env || {})); } catch { /* card still answers */ }
      return withCors(jsonWithType(serverCard(data), "application/mcp-server-card+json", {
        "Cache-Control": "public, max-age=3600",
      }));
    }
    if (request.method === "GET" && path === "/.well-known/ai-catalog.json") {
      return withCors(jsonWithType(aiCatalog(), "application/ai-catalog+json", {
        "Cache-Control": "public, max-age=300",
      }));
    }
    if (request.method === "GET" && (path === "/.well-known/skills/index.json" || path === "/.well-known/agent-skills/index.json")) {
      return withCors(Response.json(await skillsWellKnownIndex(url.origin), {
        headers: { "Cache-Control": "public, max-age=300" },
      }));
    }
    const skillMdMatch = /^\/.well-known\/(?:skills|agent-skills)\/([a-z0-9][a-z0-9-]*)\/SKILL\.md$/.exec(path);
    if (request.method === "GET" && skillMdMatch) {
      const sk = SKILLS.find((x) => x.name === skillMdMatch[1]);
      if (!sk) return withCors(Response.json({ error: "unknown skill" }, { status: 404 }));
      return withCors(new Response(sk.content, {
        headers: { "Content-Type": "text/markdown; charset=utf-8", "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "GET" && path === "/.well-known/glama.json") {
      return withCors(jsonWithType(glamaJson(), "application/json", {
        "Cache-Control": "public, max-age=300",
      }));
    }
    if (request.method === "GET" && path === "/robots.txt") {
      return withCors(new Response(robotsTxt(), {
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "GET" && path === "/sitemap.xml") {
      return withCors(new Response(sitemapXml(), {
        headers: { "Content-Type": "application/xml; charset=utf-8", "Cache-Control": "public, max-age=300" },
      }));
    }
    if (request.method === "GET" && path === "/.well-known/mcp/server-card.json") {
      // Same document as /server-card (SEP-2127 pass 2026-12-30:
      // the well-known alias serves identical content, data block
      // included, so the two paths can never drift apart).
      let data = null;
      try { data = dataBlock(await loadData(env || {})); } catch { /* card still answers */ }
      return withCors(jsonWithType(serverCard(data), "application/mcp-server-card+json", {
        "Cache-Control": "public, max-age=3600",
      }));
    }
    if (request.method === "GET" && path === "/llms.txt") {
      return withCors(new Response(LLMS_TXT, { headers: { "Content-Type": "text/plain; charset=utf-8" } }));
    }
    if (request.method === "GET" && (path === "/privacy" || path === "/privacy/")) {
      return withCors(new Response(PRIVACY_MD, { headers: { "Content-Type": "text/markdown; charset=utf-8" } }));
    }
    if (request.method === "GET" && path === "/trust") {
      return withCors(await trustPage(env || {}));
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
