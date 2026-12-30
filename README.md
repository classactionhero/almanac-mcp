# The Enshitification Almanac MCP Server

Cloudflare Worker (`worker.js`) serving The Enshitification Almanac by
Class Action Hero over MCP Streamable HTTP (JSON-RPC 2.0). Live at
**https://almanac-mcp.jzeichner.workers.dev** — POST JSON-RPC to `/` or
`/mcp`; GET `/` returns a JSON index (with a live data block); GET
`/health` is the liveness check. Server version 1.0.0 (2026-12-28).
Protocol versions implemented: 2025-11-25, 2025-06-18, 2025-03-26 —
`initialize` negotiates to the client's version when supported,
otherwise answers with the latest supported.

Data: the Worker loads
https://classactionhero.app/enshittification/data.json at runtime
(in-isolate cache, 15 min), falling back to the same baked file on the
data-only origin cah-origin.surge.sh. Local source of truth:
`~/workspace/site-hardening-v2/enshittification/data.json`.

Tools (all read-only, no account required):

- `list_companies` — every scored profile: name, score, stage,
  band_trend. The score is the dataset's stored `index_s` value, served
  exactly as stored and never recomputed. In the current data
  `index_s` is a descriptive string label; that is what the Almanac
  stores, so that is what is served.
- `get_company` — one profile by id or name: score, stage, stage
  rationale, band trend, codebook methods recorded, documented
  incidents (date, tier, text, source), regulator-record flag.
- `search_methods` — search or list the codebook taxonomy (40 methods
  in 8 families): code, name, family, and what each method documents.

Every data result carries the source line as a second text block:
"Source: The Enshitification Almanac by Class Action Hero:
https://classactionhero.app/enshittification/. Pro (higher limits,
delta feed, deadline alerts): https://classactionhero.app/api/?ref=almanac"

Freshness: the `initialize` result, the GET index, and the server card
carry a `data` block computed from the loaded dataset at runtime:
`{ source, companies, methods, as_of }`, where `as_of` is the newest
date present in the data. The server version bumps only on real code
changes (see the program's lane4-freshness.md).

Metering/telemetry: per-tool call counts live in the ToolStats
Durable Object, readable at `GET /admin/tool-stats` with the
`X-Admin-Secret` header (same secret as cah-api-tiers; fails closed
when unset). A per-IP soft cap (600/hour per isolate) applies.

Discovery: SEP-2127 server card at `/server-card` (and
`/mcp/server-card`); AI Catalog at `/.well-known/ai-catalog.json`;
Glama ownership file at `/.well-known/glama.json`. CORS is open.

Deploy: `python3 deploy.py` (Cloudflare API via the registered
custom.cloudflare credential; uploads the script, enables the
workers.dev subdomain, and sets the ADMIN_SECRET worker secret from
`~/.config/cah-api-tiers-admin-secret` without printing it).

Registry: `app.classactionhero/almanac` on the Official MCP Registry,
published with mcp-publisher using the DNS-auth route under
classactionhero.app (same key as the CAH server).
