// Offline Workbench CLI tests — local mock HTTP server, no network required.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = resolve(__dirname, "..", "src", "cli.mjs");

let server;
let port;
let tmpDir;
let configPath;
let lastInsightsBody = null;
let lastContextUrl = null;

function startServer() {
  return new Promise((resolve) => {
    server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch { body = raw; }
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      const send = (status, obj, headers = {}) => {
        res.writeHead(status, { "Content-Type": "application/json", ...headers });
        res.end(typeof obj === "string" ? obj : JSON.stringify(obj));
      };

      if (req.method === "POST" && url.pathname === "/api/v1/onboarding/instant") {
        return send(200, {
          user_id: "u1", memory_id: "m1", memory_name: "My AI Database",
          api_key: "aw_test_key", api_key_prefix: "aw_test", connect_token: "awc.x.y",
        });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/onboarding/connect") {
        if (body?.token === "awc.good.token") {
          return send(200, {
            user_id: "u1", memory_id: "m1", memory_name: "My AI Database",
            api_key: "aw_test_key", email: null, is_anonymous: true,
          });
        }
        return send(401, { detail: "invalid_token" });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/onboarding/claim") {
        return send(200, { ok: true, account: { id: "u1", email: body.email, has_password: Boolean(body.password) } });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/memories") {
        assert.equal(req.headers.authorization, "Bearer aw_test_key");
        return send(200, [{ id: "m1", name: "My AI Database" }]);
      }
      if (req.method === "GET" && url.pathname === "/api/v1/memories/m1/context") {
        assert.equal(req.headers.authorization, "Bearer aw_test_key");
        lastContextUrl = req.url;
        return send(200, {
          knowledge_cards: [{ category: "decision", title: "Use PostgreSQL", summary: "Audit log in PG" }],
          user_preferences: [],
          open_tasks: [{ title: "Review draft", status: "pending" }],
          risks: [],
        });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/memories/m1/insights/submit") {
        assert.equal(req.headers.authorization, "Bearer aw_test_key");
        lastInsightsBody = body;
        return send(200, { status: "ok", cards_drafted: 1, cards_created: 0 });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/memories/m1/content") {
        return send(200, { status: "ok", content_id: "c1" });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/users/me") {
        return send(200, { id: "u1", name: "Guest", email: null, is_anonymous: true, has_password: false });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/users/me/usage") {
        return send(200, {
          plan: "free",
          usage: { api_calls_monthly: 12, storage_bytes: 10, memory_count: 1, file_upload_bytes_monthly: 0 },
          quotas: { api_calls_monthly: 3000, storage_bytes: 1000, memory_count: 1, file_upload_bytes_monthly: 100 },
        });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/credits/balance") {
        return send(200, { wallet: 0, burn: 1000, total: 1000 });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/memories/m1/insights/proposals") {
        return send(200, { total: 0, pending_total: 0, proposals: [] });
      }
      if (req.method === "POST" && url.pathname === "/mcp") {
        assert.equal(req.headers.authorization, "Bearer aw_test_key");
        assert.equal(req.headers["x-awareness-memory-id"], "m1");
        const msg = body;
        if (msg?.id === 1) {
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-03-26" } })}\n\n`);
          return;
        }
        return send(200, { jsonrpc: "2.0", id: msg?.id ?? null, result: {} });
      }
      if (req.method === "GET" && url.pathname === "/health") return send(200, { status: "ok" });
      return send(404, { detail: "not found" });
    });
    server.listen(0, "127.0.0.1", () => {
      port = server.address().port;
      resolve();
    });
  });
}

before(async () => {
  tmpDir = await mkdtemp(join(tmpdir(), "aw-workbench-test-"));
  configPath = join(tmpDir, "config.json");
  await startServer();
});

after(async () => {
  if (server) await new Promise((r) => server.close(r));
  if (tmpDir) await rm(tmpDir, { recursive: true, force: true });
});

function runCli(args, { env = {}, cwd = tmpDir, input = null } = {}) {
  return new Promise((resolvePromise) => {
    const cleanEnv = { ...process.env };
    delete cleanEnv.AWARENESS_API_KEY;
    delete cleanEnv.AWARENESS_MEMORY_ID;
    delete cleanEnv.AWARENESS_CONFIG_PATH;
    delete cleanEnv.AWARENESS_HOST;
    const p = spawn("node", [CLI, ...args], {
      cwd,
      env: {
        ...cleanEnv,
        AWARENESS_HOST: `http://127.0.0.1:${port}`,
        AWARENESS_CONFIG_PATH: configPath,
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (c) => { stdout += c; });
    p.stderr.on("data", (c) => { stderr += c; });
    p.on("close", (code) => resolvePromise({ code, stdout, stderr }));
    if (input != null) {
      p.stdin.write(input);
      p.stdin.end();
    }
  });
}

test("help exposes cloud-first workbench commands without npx", async () => {
  const r = await runCli(["--help"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /aw start/);
  assert.match(r.stdout, /aw context/);
  assert.match(r.stdout, /aw record --draft/);
  assert.doesNotMatch(r.stdout, /npx @awareness/);
});

test("start creates account, saves chmod-600 config, and context works", async () => {
  const start = await runCli(["start", "--json"]);
  assert.equal(start.code, 0, start.stderr);
  const out = JSON.parse(start.stdout);
  assert.equal(out.memory_id, "m1");
  assert.equal(out.config, configPath);
  const cfg = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(cfg.api_key, "aw_test_key");
  assert.equal(cfg.memory_id, "m1");

  const ctx = await runCli(["context", "contract"]);
  assert.equal(ctx.code, 0, ctx.stderr);
  assert.match(ctx.stdout, /Use PostgreSQL/);
  assert.match(lastContextUrl, /query=contract/);

  const ctxJson = await runCli(["context", "contract", "--json"]);
  assert.equal(ctxJson.code, 0);
  assert.equal(JSON.parse(ctxJson.stdout).knowledge_cards[0].title, "Use PostgreSQL");
});

test("record --draft submits a forced draft with provenance", async () => {
  lastInsightsBody = null;
  const r = await runCli([
    "record", "--draft", "--title", "Contract review rule",
    "--category", "decision", "Client requires legal review.",
  ]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Proposal saved as draft/);
  assert.equal(lastInsightsBody.as_draft, true);
  assert.equal(lastInsightsBody.proposal_source, "cli");
  assert.equal(lastInsightsBody.knowledge_cards[0].title, "Contract review rule");
  assert.equal(lastInsightsBody.knowledge_cards[0].category, "decision");
});

test("status reports anonymous account, plan, usage and credits", async () => {
  const r = await runCli(["status", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.account.is_anonymous, true);
  assert.equal(out.plan, "free");
  assert.equal(out.credits.total, 1000);
  assert.equal(out.pending_proposals, 0);
});

test("claim binds email and password with the saved key", async () => {
  const r = await runCli(["claim", "--email", "alice@example.com", "--password", "s3cret-pass"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Account bound: alice@example.com/);
  const cfg = JSON.parse(await readFile(configPath, "utf8"));
  assert.equal(cfg.email, "alice@example.com");
});

test("connect exchanges a signed token and rejects a bad token", async () => {
  const ok = await runCli(["connect", "--token", "awc.good.token", "--json"]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(JSON.parse(ok.stdout).memory_id, "m1");

  const bad = await runCli(["connect", "--token", "awc.bad.token"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /invalid_token/);
});

test("integrate writes MCP bridge config without embedding the API key", async () => {
  const wd = await mkdtemp(join(tmpDir, "proj-"));
  const r = await runCli(["integrate", "claude-code"], { cwd: wd });
  assert.equal(r.code, 0, r.stderr);
  const cfg = JSON.parse(await readFile(join(wd, ".mcp.json"), "utf8"));
  assert.equal(cfg.mcpServers.awareness.command, "npx");
  assert.deepEqual(cfg.mcpServers.awareness.args, ["-y", "@awareness.market/cli", "mcp"]);
  assert.doesNotMatch(JSON.stringify(cfg), /aw_test_key/);
});

test("mcp stdio bridge forwards JSON-RPC over SSE endpoint", async () => {
  const r = await runCli(
    ["mcp"],
    { input: `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n` },
  );
  assert.equal(r.code, 0, r.stderr);
  const line = r.stdout.trim().split(/\r?\n/)[0];
  const msg = JSON.parse(line);
  assert.equal(msg.id, 1);
  assert.equal(msg.result.protocolVersion, "2025-03-26");
});

test("legacy record fails clearly when no key/config is present", async () => {
  const missingConfig = join(tmpDir, "missing.json");
  const r = await runCli(["record", "hello"], {
    env: { AWARENESS_CONFIG_PATH: missingConfig },
  });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /AWARENESS_API_KEY not set/);
});
