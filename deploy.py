#!/usr/bin/env python3
"""Deploy the almanac-mcp worker: uploads worker.js as the `almanac-mcp`
script on workers.dev (no custom domain), enables the workers.dev
subdomain, and sets the ADMIN_SECRET worker secret from
~/.config/almanac-mcp-admin-secret (the same secret cah-mcp and
cah-api-tiers use; the value is never printed). Adapted from
cah-mcp/deploy.py. Auth: registered custom.cloudflare surrogate
credential, sent exactly as returned.

Verify after deploy:
  curl https://almanac-mcp.jzeichner.workers.dev/health
"""
import io
import json
import os
import sys
import urllib.request
import uuid

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request

BASE = "https://api.cloudflare.com/client/v4"
ACCOUNT_ID = "e8ad89a2576096f90b76be3f8f562dbf"
SCRIPT_NAME = "almanac-mcp"
HERE = os.path.dirname(os.path.abspath(__file__))
ADMIN_SECRET_FILE = os.path.expanduser("~/.config/almanac-mcp-admin-secret")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise RuntimeError("redirect refused")


def api(method, path, data=None, content_type="application/json"):
    url = BASE + path
    if isinstance(data, (bytes, bytearray)):
        body = bytes(data)
    elif data is not None:
        body = json.dumps(data).encode()
    else:
        body = None
    req = urllib.request.Request(url, data=body, method=method)
    if body is not None and content_type:
        req.add_header("Content-Type", content_type)
    add_surrogate_to_request(req, "custom.cloudflare",
                             allowed_hosts=["api.cloudflare.com"])
    try:
        with urllib.request.build_opener(NoRedirect()).open(req, timeout=120) as r:
            return r.status, json.loads(r.read().decode())
    except urllib.error.HTTPError as e:
        payload = e.read()
        try:
            return e.code, json.loads(payload.decode())
        except Exception:
            return e.code, {"raw": payload[:500].decode("utf-8", "replace")}


def build_multipart(metadata, script_text):
    boundary = "----almanacmcp" + uuid.uuid4().hex
    buf = io.BytesIO()

    def part(name, filename, ctype, content):
        buf.write(f"--{boundary}\r\n".encode())
        disp = f'Content-Disposition: form-data; name="{name}"'
        if filename:
            disp += f'; filename="{filename}"'
        buf.write(disp.encode() + b"\r\n")
        buf.write(f"Content-Type: {ctype}\r\n\r\n".encode())
        buf.write(content)
        buf.write(b"\r\n")

    part("metadata", None, "application/json", json.dumps(metadata).encode())
    part("worker.js", "worker.js", "application/javascript+module",
         script_text.encode())
    buf.write(f"--{boundary}--\r\n".encode())
    return buf.getvalue(), f"multipart/form-data; boundary={boundary}"


def step(msg):
    print("==", msg, flush=True)


def main():
    # 1. Upload the worker script (with the ToolStats DO migration;
    #    migrations are accepted on every upload and are a no-op once
    #    the class exists).
    step("worker upload")
    with open(os.path.join(HERE, "worker.js")) as f:
        script_text = f.read()
    metadata = {
        "main_module": "worker.js",
        "compatibility_date": "2025-01-01",
        "bindings": [
            {"type": "plain_text", "name": "DATA_URL",
             "text": "https://classactionhero.app/enshittification/data.json"},
            {"type": "durable_object_namespace", "name": "TOOL_STATS",
             "class_name": "ToolStats"},
        ],
        # migrations omitted: script already exists; re-sending
        # new_sqlite_classes trips Cloudflare error 10074 (fixed 2026-12-28).
    }
    body, ctype = build_multipart(metadata, script_text)
    s, r = api("PUT", f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}",
               data=body, content_type=ctype)
    print("upload status", s, json.dumps(r)[:400])
    if not r.get("success"):
        sys.exit("worker upload failed")

    # 2. Enable the workers.dev subdomain for this script.
    step("workers.dev subdomain")
    s, r = api("POST", f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}/subdomain",
               data={"enabled": True, "previews_enabled": False})
    print("subdomain status", s, json.dumps(r)[:300])
    if not r.get("success"):
        sys.exit("subdomain enable failed")

    # 3. Set the ADMIN_SECRET worker secret (same value as cah-mcp /
    #    cah-api-tiers). The value is read from the local file and sent
    #    only to the Cloudflare Secrets API; it is never printed.
    step("ADMIN_SECRET secret")
    with open(ADMIN_SECRET_FILE) as f:
        secret_value = f.read().strip()
    if not secret_value:
        sys.exit("admin secret file is empty")
    s, r = api("PUT", f"/accounts/{ACCOUNT_ID}/workers/scripts/{SCRIPT_NAME}/secrets",
               data={"name": "ADMIN_SECRET", "text": secret_value,
                     "type": "secret_text"})
    print("secret status", s, "success:", r.get("success"))
    if not r.get("success"):
        sys.exit("secret set failed")
    print("done — verify: curl https://almanac-mcp.jzeichner.workers.dev/health")


if __name__ == "__main__":
    main()
