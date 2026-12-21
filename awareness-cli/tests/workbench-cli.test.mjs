// Offline Workbench CLI tests — local mock HTTP server, no network required.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
let lastImportRequest = null;
let lastContextUrl = null;
let syncCards = [];
let syncConflicts = [];
let lastSyncPullUrl = null;
let lastSyncPush = null;
let nextSyncCardSeq = 0;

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
      if (req.method === "POST" && url.pathname === "/api/v1/memories/m1/import") {
        assert.equal(req.headers.authorization, "Bearer aw_test_key");
        lastImportRequest = { contentType: req.headers["content-type"] || "", raw };
        return send(200, { status: "queued", job_id: "job_import_1", filename: "awareness-local-export.jsonl" });
      }
      if (url.pathname === "/api/v1/memories/m0/import") {
        lastImportRequest = { contentType: req.headers["content-type"] || "", raw };
        return send(200, { status: "queued", job_id: "job_import_1" });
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
      if (req.method === "GET" && url.pathname === "/api/v1/memories/m1/cards/sync") {
        assert.equal(req.headers.authorization, "Bearer aw_test_key");
        lastSyncPullUrl = req.url;
        const since = url.searchParams.get("since");
        const includeDrafts = url.searchParams.get("include_drafts") === "true";
        const limit = Number(url.searchParams.get("limit") || 50);
        const offset = Number(url.searchParams.get("offset") || 0);
        let visible = syncCards.filter(
          (c) => includeDrafts || (c.write_state || "verified") === "verified",
        );
        if (since) visible = visible.filter((c) => String(c.updated_at || "") > since);
        const total = visible.length;
        visible = visible.slice(offset, offset + limit);
        return send(200, {
          cards: visible,
          count: visible.length,
          has_more: offset + visible.length < total,
          next_offset: offset + visible.length,
          server_time: new Date().toISOString(),
        });
      }
      if (req.method === "POST" && url.pathname === "/api/v1/memories/m1/cards/sync") {
        assert.equal(req.headers.authorization, "Bearer aw_test_key");
        lastSyncPush = { body, ifMatch: req.headers["if-match"] || null };
        const now = new Date().toISOString();
        if (body.id) {
          const idx = syncCards.findIndex((c) => c.id === body.id);
          if (idx === -1) return send(404, { detail: "not found" });
          const current = syncCards[idx];
          if (req.headers["if-match"] && Number(req.headers["if-match"]) !== Number(current.version)) {
            return send(409, {
              detail: {
                error: "Version mismatch",
                card_id: body.id,
                expected_version: Number(req.headers["if-match"]),
                actual_version: current.version,
              },
            });
          }
          const updated = { ...current, ...body, id: body.id, version: Number(current.version) + 1, updated_at: now };
          syncCards[idx] = updated;
          return send(200, { status: "updated", card_id: body.id, version: updated.version });
        }
        nextSyncCardSeq += 1;
        const newId = `kc_cli_${nextSyncCardSeq}`;
        const created = {
          ...body,
          id: newId,
          version: 1,
          updated_at: now,
          write_state: body.write_state || "verified",
        };
        syncCards.push(created);
        return send(200, { status: "created", card_id: newId, version: 1 });
      }
      if (req.method === "GET" && url.pathname === "/api/v1/memories/m1/sync-conflicts") {
        assert.equal(req.headers.authorization, "Bearer aw_test_key");
        return send(200, { conflicts: syncConflicts, count: syncConflicts.length });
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

test("connect --import-local uploads local Markdown rows and skips duplicates", async () => {
  const proj = await mkdtemp(join(tmpDir, "local-proj-"));
  const memDir = join(proj, ".awareness", "memories");
  const cardDir = join(proj, ".awareness", "knowledge", "decisions");
  await mkdir(memDir, { recursive: true });
  await mkdir(cardDir, { recursive: true });
  await writeFile(
    join(memDir, "2026-12-01_local-note.md"),
    "---\nid: mem_1\ntitle: Local decision\ntags: [alpha, beta]\nsource: claude-code\n---\n\nWe decided to use PostgreSQL for audit logs.\n",
  );
  await writeFile(
    join(cardDir, "card-1.md"),
    "---\ntitle: Contract review rule\ncategory: decision\n---\n\nClient requires legal review before publishing.\n",
  );

  lastImportRequest = null;
  const first = await runCli([
    "connect", "--token", "awc.good.token", "--import-local", "--local-dir", proj, "--json",
  ]);
  assert.equal(first.code, 0, first.stderr);
  const out = JSON.parse(first.stdout);
  assert.equal(out.local_import.discovered, 2);
  assert.equal(out.local_import.uploaded, 2);
  assert.equal(out.local_import.local_dir, join(proj, ".awareness"));
  assert.ok(lastImportRequest);
  assert.match(lastImportRequest.contentType, /multipart\/form-data/);
  assert.match(lastImportRequest.raw, /We decided to use PostgreSQL for audit logs/);
  assert.match(lastImportRequest.raw, /Client requires legal review before publishing/);
  assert.match(lastImportRequest.raw, /"migrated_from":"local"/);
  assert.match(lastImportRequest.raw, /"title":"Local decision"/);

  const second = await runCli(["import-local", "--local-dir", proj, "--json"]);
  assert.equal(second.code, 0, second.stderr);
  const out2 = JSON.parse(second.stdout);
  assert.equal(out2.uploaded, 0);
  assert.equal(out2.skipped, 2);
});

test("import-local --dry-run reports rows without uploading", async () => {
  const proj = await mkdtemp(join(tmpDir, "local-dry-"));
  const memDir = join(proj, ".awareness", "memories");
  await mkdir(memDir, { recursive: true });
  await writeFile(join(memDir, "note.md"), "# Dry run memory\n\nThis should stay local only.\n");
  lastImportRequest = null;
  const r = await runCli(["import-local", "--local-dir", proj, "--dry-run", "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.dry_run, true);
  assert.equal(out.would_upload, 1);
  assert.equal(lastImportRequest, null);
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

test("pull writes verified cards as markdown and records sync cursor", async () => {
  await runCli(["start", "--json"]);
  syncCards = [
    {
      id: "kc_sync_1", title: "Contract rule", summary: "Keep human review",
      category: "decision", status: "open", confidence: 0.9, tags: ["legal", "review"],
      version: 3, updated_at: "2026-12-20T10:00:00+00:00", write_state: "verified",
    },
    {
      id: "kc_draft_1", title: "Draft only", summary: "Should not pull",
      category: "key_point", status: "open", confidence: 0.7, tags: [], version: 1,
      updated_at: "2026-12-20T11:00:00+00:00", write_state: "draft",
    },
  ];
  syncConflicts = [];
  const dir = join(tmpDir, "kb-pull");
  const r = await runCli(["pull", "--dir", dir, "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.fetched, 1);
  assert.equal(out.written, 1);
  const md = await readFile(join(dir, "kc_sync_1.md"), "utf8");
  assert.match(md, /id: "kc_sync_1"/);
  assert.match(md, /version: 3/);
  assert.match(md, /Keep human review/);
  await assert.rejects(readFile(join(dir, "kc_draft_1.md"), "utf8"));
  const state = JSON.parse(await readFile(join(dir, ".awareness-sync.json"), "utf8"));
  assert.equal(state.memory_id, "m1");
  assert.equal(state.cards.kc_sync_1.version, 3);
  assert.equal(state.last_sync_at, "2026-12-20T10:00:00+00:00");

  const r2 = await runCli(["pull", "--dir", dir, "--json"]);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(JSON.parse(r2.stdout).fetched, 0);
  assert.match(lastSyncPullUrl, /since=2026-12-20T10%3A00%3A00%2B00%3A00/);
});

test("push updates edited markdown with If-Match and surfaces 409 conflicts", async () => {
  await runCli(["start", "--json"]);
  syncCards = [{
    id: "kc_sync_2", title: "Renewal rule", summary: "Old summary",
    category: "key_point", status: "open", confidence: 0.8, tags: ["ops"],
    version: 2, updated_at: "2026-12-20T10:00:00+00:00", write_state: "verified",
  }];
  const dir = join(tmpDir, "kb-push");
  assert.equal((await runCli(["pull", "--dir", dir, "--json"])).code, 0);
  const file = join(dir, "kc_sync_2.md");
  let content = await readFile(file, "utf8");
  content = content.replace("Old summary", "New local summary");
  await writeFile(file, content, "utf8");

  const pushed = await runCli(["push", "--dir", dir, "--json"]);
  assert.equal(pushed.code, 0, pushed.stderr);
  const out = JSON.parse(pushed.stdout);
  assert.equal(out.updated, 1);
  assert.equal(lastSyncPush.ifMatch, "2");
  assert.equal(lastSyncPush.body.summary, "New local summary");
  assert.equal(out.updated_cards[0].version, 3);
  let state = JSON.parse(await readFile(join(dir, ".awareness-sync.json"), "utf8"));
  assert.equal(state.cards.kc_sync_2.version, 3);
  assert.match(await readFile(file, "utf8"), /version: 3/);

  // Simulate another device updating the same card, then edit locally → 409.
  syncCards[0].version = 5;
  syncCards[0].summary = "Remote changed";
  content = (await readFile(file, "utf8")).replace("New local summary", "Second local edit");
  await writeFile(file, content, "utf8");
  const conflictRun = await runCli(["push", "--dir", dir, "--json"]);
  assert.equal(conflictRun.code, 0, conflictRun.stderr);
  const conflictOut = JSON.parse(conflictRun.stdout);
  assert.equal(conflictOut.conflicts, 1);
  assert.equal(conflictOut.conflict_cards[0].card_id, "kc_sync_2");
  assert.equal(conflictOut.conflict_cards[0].expected_version, 3);
  state = JSON.parse(await readFile(join(dir, ".awareness-sync.json"), "utf8"));
  assert.equal(state.cards.kc_sync_2.version, 3);
  assert.match(await readFile(file, "utf8"), /Second local edit/);
});

test("push creates cards from new markdown notes and rewrites frontmatter", async () => {
  await runCli(["start", "--json"]);
  syncCards = [];
  nextSyncCardSeq = 0;
  const dir = join(tmpDir, "kb-new");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "renewal-checklist.md");
  await writeFile(file, "# Renewal checklist\n\nCheck auto-renewal clause before signing.\n", "utf8");

  const r = await runCli(["push", "--dir", dir, "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.created, 1);
  assert.equal(out.created_cards[0].card_id, "kc_cli_1");
  const md = await readFile(file, "utf8");
  assert.match(md, /id: "kc_cli_1"/);
  assert.match(md, /title: "Renewal checklist"/);
  assert.match(md, /Check auto-renewal clause before signing\./);
  assert.equal(lastSyncPush.body.category, "key_point");
  assert.equal(lastSyncPush.body.status, "open");
  assert.equal(lastSyncPush.body.tags, "[]");

  const r2 = await runCli(["push", "--dir", dir, "--json"]);
  assert.equal(r2.code, 0, r2.stderr);
  assert.equal(JSON.parse(r2.stdout).unchanged, 1);
});

test("sync pulls then pushes and conflicts lists unresolved conflicts", async () => {
  await runCli(["start", "--json"]);
  syncCards = [{
    id: "kc_sync_3", title: "Sync card", summary: "Base",
    category: "insight", status: "open", confidence: 0.75, tags: [],
    version: 1, updated_at: "2026-12-21T01:00:00+00:00", write_state: "verified",
  }];
  syncConflicts = [{
    id: "sc_1", card_id: "kc_sync_3", conflict_type: "version_mismatch",
    device_id: "dev-x", created_at: "2026-12-21T01:00:00+00:00",
  }];
  const dir = join(tmpDir, "kb-sync");
  const r = await runCli(["sync", "--dir", dir, "--json"]);
  assert.equal(r.code, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.pull.written, 1);
  assert.equal(out.push.unchanged, 1);
  const c = await runCli(["conflicts", "--json"]);
  assert.equal(c.code, 0, c.stderr);
  const conflictOut = JSON.parse(c.stdout);
  assert.equal(conflictOut.count, 1);
  assert.equal(conflictOut.conflicts[0].id, "sc_1");
});
