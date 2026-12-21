#!/usr/bin/env node
/**
 * `aw` / `awareness` — Awareness Workbench CLI.
 *
 * Cloud-first quick start (no signup):
 *   aw start
 *   aw context "合同审核流程" --json
 *   aw record --draft "客户要求..." --title "合同审核要求"
 *   aw status
 *   aw integrate claude-code
 *
 * Existing account:
 *   aw connect --token awc_...        (one-time connect token)
 *   aw login                          (device-code browser login)
 *   aw claim --email you@example.com --password '...'  (bind an instant account)
 *
 * Advanced / developer:
 *   aw mcp                            (stdio MCP bridge; reads ~/.awareness/config.json)
 *   aw pack ... | aw agent ... | aw balance | aw recall ... | aw doctor
 *
 * Config is stored in ~/.awareness/config.json (chmod 600). API keys are never
 * required on the command line or committed into MCP config files.
 */

import process from 'node:process';
import { argv, env, exit } from 'node:process';
import { createHash, randomBytes } from 'node:crypto';
import { readFile, readdir, mkdir, writeFile, chmod, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';

const DEFAULT_HOST = 'https://awareness.market';
const CONFIG_PATH = env.AWARENESS_CONFIG_PATH || join(homedir(), '.awareness', 'config.json');
const MCP_BRIDGE_CMD = 'npx';
const MCP_BRIDGE_ARGS = ['-y', '@awareness.market/cli', 'mcp'];

let _config = null;

function die(msg, code = 1) {
  process.stderr.write(`aw: ${msg}\n`);
  exit(code);
}

function parseFlags(args) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (
      a === '--json' || a === '--draft' || a === '--print' || a === '--global' ||
      a === '--tenant' || a === '--import-local' || a === '--dry-run'
    ) {
      flags[a.slice(2)] = true;
    } else if (a.startsWith('--')) {
      const name = a.slice(2);
      const eq = name.indexOf('=');
      if (eq > 0) {
        flags[name.slice(0, eq)] = name.slice(eq + 1);
      } else {
        const next = args[i + 1];
        if (next === undefined || next.startsWith('--')) {
          flags[name] = true;
        } else {
          flags[name] = next;
          i += 1;
        }
      }
    } else {
      rest.push(a);
    }
  }
  return { flags, rest };
}

async function loadConfig() {
  if (_config !== null) return _config;
  try {
    const raw = await readFile(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    _config = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    _config = {};
  }
  return _config;
}

async function saveConfig(patch) {
  const current = await loadConfig();
  _config = { ...current, ...patch };
  await mkdir(dirname(CONFIG_PATH), { recursive: true });
  await writeFile(CONFIG_PATH, `${JSON.stringify(_config, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try { await chmod(CONFIG_PATH, 0o600); } catch { /* windows */ }
  return _config;
}

async function clearConfig() {
  try { await unlink(CONFIG_PATH); } catch { /* ignore */ }
  _config = {};
}

function normalizeHost(raw) {
  return String(raw || DEFAULT_HOST).trim().replace(/\/+$/, '');
}

function hostRoot(host) {
  return normalizeHost(host).replace(/\/api\/v1$/, '');
}

function apiBase(host) {
  const root = hostRoot(host);
  return `${root}/api/v1`;
}

async function runtime(flags = {}) {
  const config = await loadConfig();
  const host = normalizeHost(
    flags.url || flags.host || env.AWARENESS_HOST || config.host || DEFAULT_HOST,
  );
  // Explicitly-set empty AWARENESS_API_KEY means "force missing" (useful in CI).
  const apiKey = Object.prototype.hasOwnProperty.call(env, 'AWARENESS_API_KEY')
    ? (env.AWARENESS_API_KEY || '')
    : (config.api_key || '');
  const memoryId = env.AWARENESS_MEMORY_ID || config.memory_id || '';
  return { config, host, apiKey, memoryId };
}

function requireKey(rt) {
  if (!rt.apiKey) {
    die('AWARENESS_API_KEY not set — run "aw start", "aw login", "aw connect", or export it');
  }
}

function requireMemory(rt) {
  if (!rt.memoryId) {
    die('AWARENESS_MEMORY_ID not set — run "aw start"/"aw connect" or pass --memory');
  }
}

async function request(rt, method, path, { json, bearer, memoryHeader = false, base = null } = {}) {
  const token = bearer !== undefined ? bearer : rt.apiKey;
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (json !== undefined) headers['Content-Type'] = 'application/json';
  if (memoryHeader && rt.memoryId) headers['X-Awareness-Memory-Id'] = rt.memoryId;
  const res = await fetch(`${base || apiBase(rt.host)}${path}`, {
    method,
    headers,
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const detail = typeof body === 'string' ? body : JSON.stringify(body);
    die(`HTTP ${res.status} ${path} → ${detail}`, res.status >= 500 ? 2 : 1);
  }
  return body;
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2));
}

function warnEnvOverrides() {
  const overrides = [];
  if (env.AWARENESS_API_KEY) overrides.push('AWARENESS_API_KEY');
  if (env.AWARENESS_MEMORY_ID) overrides.push('AWARENESS_MEMORY_ID');
  if (env.AWARENESS_CONNECT_TOKEN) overrides.push('AWARENESS_CONNECT_TOKEN');
  if (overrides.length) {
    process.stderr.write(
      `aw: note: environment variable(s) ${overrides.join(', ')} are set and override ${CONFIG_PATH}\n`,
    );
  }
}

function printNextSteps() {
  console.log('');
  console.log('Next steps:');
  console.log('  aw context "your question" --json     # read verified knowledge');
  console.log('  aw record --draft "new finding"       # propose a draft for review');
  console.log('  aw integrate claude-code              # wire your IDE/agent (no key in repo)');
  console.log('  aw status                             # plan, usage and usage balance');
}

// ── Local → cloud migration ────────────────────────────────────────────────

function parseLocalMarkdown(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!match) return { frontmatter: {}, body: text.trim() };
  const fm = {};
  for (const line of match[1].split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (!key) continue;
    if (val.startsWith('[') && val.endsWith(']')) {
      val = val.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
    } else if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).replace(/\\"/g, '"');
    } else if (val === 'null') val = null;
    else if (val === 'true') val = true;
    else if (val === 'false') val = false;
    fm[key] = val;
  }
  return { frontmatter: fm, body: (match[2] || '').trim() };
}

async function listLocalMarkdownFiles(dir) {
  const out = [];
  async function walk(current) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile() && entry.name.endsWith('.md') && !/^(README|INDEX)\.md$/i.test(entry.name)) {
        out.push(full);
      }
    }
  }
  await walk(dir);
  return out.sort();
}

function resolveLocalAwarenessDir(flags) {
  const explicit = flags['local-dir'] || flags.dir;
  const candidates = [];
  if (explicit) {
    const p = resolve(String(explicit));
    candidates.push(join(p, '.awareness'), p);
  } else {
    candidates.push(join(process.cwd(), '.awareness'), join(homedir(), '.awareness'));
  }
  for (const dir of candidates) {
    if (!existsSync(dir)) continue;
    for (const sub of ['memories', 'knowledge', 'cards', 'journal']) {
      if (existsSync(join(dir, sub))) return dir;
    }
  }
  return null;
}

async function collectLocalRows(awarenessDir) {
  const rows = [];
  for (const sub of ['memories', 'knowledge', 'cards', 'journal']) {
    const dir = join(awarenessDir, sub);
    if (!existsSync(dir)) continue;
    for (const file of await listLocalMarkdownFiles(dir)) {
      let raw;
      try { raw = await readFile(file, 'utf8'); } catch { continue; }
      const { frontmatter: fm, body } = parseLocalMarkdown(raw);
      const content = body.trim();
      if (content.length < 5) continue;
      const rel = relative(awarenessDir, file).replace(/\\/g, '/');
      const heading = content.split(/\r?\n/).find((line) => /^#\s+/.test(line));
      const title = String(fm.title || (heading ? heading.replace(/^#+\s*/, '') : basename(file, '.md')));
      const metadata = {
        migrated_from: 'local',
        local_path: rel,
        title: title.slice(0, 200),
        category: fm.category || (sub === 'cards' ? 'knowledge' : sub === 'journal' ? 'journal' : 'memory'),
        source: fm.source || 'local_import',
      };
      if (Array.isArray(fm.tags)) metadata.tags = fm.tags.slice(0, 20).map(String);
      else if (typeof fm.tags === 'string' && fm.tags.trim()) {
        metadata.tags = fm.tags.split(',').map((s) => s.trim()).filter(Boolean);
      }
      for (const key of ['type', 'session_id', 'agent_role', 'created_at', 'updated_at']) {
        if (fm[key] != null && fm[key] !== '') metadata[key] = fm[key];
      }
      rows.push({
        content,
        metadata,
        _key: `${rel}:${createHash('sha256').update(content).digest('hex').slice(0, 16)}`,
      });
    }
  }
  return rows;
}

async function loadImportState() {
  try {
    return JSON.parse(await readFile(join(dirname(CONFIG_PATH), 'local-import-state.json'), 'utf8')) || {};
  } catch {
    return {};
  }
}

async function saveImportState(state) {
  try {
    await mkdir(dirname(CONFIG_PATH), { recursive: true });
    await writeFile(
      join(dirname(CONFIG_PATH), 'local-import-state.json'),
      `${JSON.stringify(state, null, 2)}\n`,
      'utf8',
    );
  } catch { /* best-effort */ }
}

async function runLocalImport(rt, flags) {
  const awarenessDir = resolveLocalAwarenessDir(flags);
  if (!awarenessDir) {
    die('No local .awareness directory found (pass --local-dir <project-dir>)');
  }
  const allRows = await collectLocalRows(awarenessDir);
  const state = await loadImportState();
  const scope = `${rt.memoryId}`;
  const seen = new Set(Array.isArray(state[scope]) ? state[scope] : []);
  const fresh = allRows.filter((row) => flags.force || !seen.has(row._key));
  const skipped = allRows.length - fresh.length;
  const summary = {
    local_dir: awarenessDir,
    discovered: allRows.length,
    skipped,
    uploaded: 0,
    dry_run: Boolean(flags['dry-run']),
  };
  if (!fresh.length) return summary;
  const lines = `${fresh.map(({ _key, ...row }) => JSON.stringify(row)).join('\n')}\n`;
  if (flags['dry-run']) {
    summary.would_upload = fresh.length;
    summary.bytes = Buffer.byteLength(lines);
    return summary;
  }
  const form = new FormData();
  form.append('file', new Blob([lines], { type: 'application/x-ndjson' }), 'awareness-local-export.jsonl');
  form.append('format_hint', 'jsonl');
  form.append('preserve_metadata', 'true');
  form.append('async_import', 'true');
  const res = await fetch(
    `${apiBase(rt.host)}/memories/${encodeURIComponent(rt.memoryId)}/import`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${rt.apiKey}` },
      body: form,
    },
  );
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  if (!res.ok) {
    const detail = typeof body === 'string' ? body : JSON.stringify(body);
    die(`HTTP ${res.status} /memories/${rt.memoryId}/import → ${detail}`, res.status >= 500 ? 2 : 1);
  }
  summary.uploaded = fresh.length;
  summary.remote = body;
  state[scope] = [...seen, ...fresh.map((row) => row._key)];
  await saveImportState(state);
  return summary;
}

async function cmdImportLocal(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  requireKey(rt);
  requireMemory(rt);
  const summary = await runLocalImport(rt, flags);
  if (flags.json) {
    printJson(summary);
    return;
  }
  console.log(`Local migration ${summary.dry_run ? '(dry run)' : 'complete'}: ${summary.local_dir}`);
  console.log(`  discovered: ${summary.discovered} · uploaded: ${summary.uploaded} · skipped: ${summary.skipped}`);
  if (summary.dry_run) console.log(`  would upload: ${summary.would_upload} rows (${summary.bytes} bytes)`);
  else printNextSteps();
}

async function httpJson(rt, method, path, { json, headers = {} } = {}) {
  const finalHeaders = { ...headers };
  if (rt.apiKey) finalHeaders.Authorization = `Bearer ${rt.apiKey}`;
  if (json !== undefined) finalHeaders['Content-Type'] = 'application/json';
  const res = await fetch(`${apiBase(rt.host)}${path}`, {
    method,
    headers: finalHeaders,
    body: json === undefined ? undefined : JSON.stringify(json),
  });
  const text = await res.text();
  let body;
  try { body = text ? JSON.parse(text) : null; } catch { body = text; }
  return { ok: res.ok, status: res.status, body };
}

// ── New workbench commands ────────────────────────────────────────────────

async function cmdStart(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  const out = await request(rt, 'POST', '/onboarding/instant?src=cli', {
    json: {},
    bearer: null,
  });
  await saveConfig({
    host: rt.host,
    api_key: out.api_key,
    memory_id: out.memory_id,
    memory_name: out.memory_name,
    user_id: out.user_id,
    email: out.email || null,
    connected_at: new Date().toISOString(),
  });
  if (flags.json) {
    printJson({
      user_id: out.user_id,
      memory_id: out.memory_id,
      memory_name: out.memory_name,
      api_key_prefix: out.api_key_prefix,
      host: rt.host,
      config: CONFIG_PATH,
    });
    return;
  }
  console.log('Awareness cloud workspace is ready (no signup needed).');
  console.log(`  memory     : ${out.memory_name} (${out.memory_id})`);
  console.log(`  api key    : ${out.api_key_prefix}… (saved to ${CONFIG_PATH}, chmod 600)`);
  console.log(`  plan       : free allowance, pay-as-you-go when you grow`);
  warnEnvOverrides();
  printNextSteps();
}

async function connectWithTenantToken(token, rt, flags) {
  const base = hostRoot(rt.host);
  const res = await fetch(`${base}/api/v1/tenant/whoami`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const text = await res.text();
  let info;
  try { info = text ? JSON.parse(text) : null; } catch { info = text; }
  if (!res.ok) die(`token rejected (HTTP ${res.status}): ${typeof info === 'string' ? info : JSON.stringify(info)}`, 1);
  const t = info.tenant || {};
  console.log(`database: ${t.id || '?'}  plan: ${t.plan || '?'}  status: ${t.status || '?'}`);
  console.log(`api:      ${info.api_url}`);
  console.log(`mcp:      ${info.mcp_url}`);
  if (info.ssh_command) console.log(`ssh:      ${info.ssh_command}`);
  if (flags.write) {
    const client = flags.client || 'claude-code';
    const writePath = flags.write === true ? defaultConfigPath(client) : flags.write;
    const mcpConfig = {
      mcpServers: {
        awareness: { type: 'http', url: info.mcp_url, headers: { Authorization: `Bearer ${token}` } },
      },
    };
    let existing = {};
    try { existing = JSON.parse(await readFile(writePath, 'utf8')); } catch { existing = {}; }
    existing.mcpServers = { ...(existing.mcpServers || {}), ...mcpConfig.mcpServers };
    await mkdir(dirname(writePath), { recursive: true });
    await writeFile(writePath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
    console.log(`wrote ${writePath}`);
  }
}

async function cmdConnect(rest) {
  const { flags, rest: pos } = parseFlags(rest);
  const rt = await runtime(flags);
  const token = String(flags.token || env.AWARENESS_CONNECT_TOKEN || '').trim();

  if (flags.tenant || (!token && env.AWARENESS_TENANT_TOKEN)) {
    const t = token || env.AWARENESS_TENANT_TOKEN;
    if (!t) die('usage: aw connect --tenant --token <tenant-token>');
    await connectWithTenantToken(t, rt, flags);
    return;
  }

  if (!token) die('usage: aw connect --token <connect-token | aw_...> [--url https://awareness.market]');
  if (token === '--help') die('usage: aw connect --token <awc_... | aw_...>');

  // Legacy tenant tokens look like opaque non-awc tokens; keep fallback.
  if (!token.startsWith('awc.') && !token.startsWith('aw_')) {
    await connectWithTenantToken(token, rt, flags);
    return;
  }

  if (token.startsWith('awc.')) {
    const out = await request(rt, 'POST', '/onboarding/connect', { json: { token }, bearer: null });
    await saveConfig({
      host: rt.host,
      api_key: out.api_key,
      memory_id: out.memory_id,
      memory_name: out.memory_name,
      user_id: out.user_id,
      email: out.email || null,
      connected_at: new Date().toISOString(),
    });
    const connectedRt = { ...rt, apiKey: out.api_key, memoryId: out.memory_id };
    let localImport = null;
    if (flags['import-local']) localImport = await runLocalImport(connectedRt, flags);
    if (flags.json) {
      printJson({
        connected: true, user_id: out.user_id, memory_id: out.memory_id,
        memory_name: out.memory_name, host: rt.host, config: CONFIG_PATH,
        ...(localImport ? { local_import: localImport } : {}),
      });
      return;
    }
    console.log('Connected to Awareness cloud.');
    console.log(`  memory : ${out.memory_name} (${out.memory_id})`);
    console.log(`  account: ${out.email || 'anonymous (bind email anytime with: aw claim --email ...)'}`);
    console.log(`  config : ${CONFIG_PATH}`);
    if (localImport) {
      console.log(`  local  : ${localImport.uploaded} migrated · ${localImport.skipped} skipped (${localImport.local_dir})`);
    }
    warnEnvOverrides();
    printNextSteps();
    return;
  }

  // Raw API key connect: discover the first memory (or --memory).
  const memories = await request(rt, 'GET', '/memories', { bearer: token });
  const wanted = flags.memory || env.AWARENESS_MEMORY_ID;
  const picked = wanted
    ? (memories || []).find((m) => m.id === wanted)
    : (memories || [])[0];
  if (!picked) die(wanted ? `memory not found for this key: ${wanted}` : 'no memory found for this API key');
  await saveConfig({
    host: rt.host,
    api_key: token,
    memory_id: picked.id,
    memory_name: picked.name,
    connected_at: new Date().toISOString(),
  });
  console.log(`Connected. memory=${picked.name} (${picked.id}) saved to ${CONFIG_PATH}`);
  if (flags['import-local']) {
    const localImport = await runLocalImport(
      { ...rt, apiKey: token, memoryId: picked.id },
      flags,
    );
    console.log(`  local  : ${localImport.uploaded} migrated · ${localImport.skipped} skipped (${localImport.local_dir})`);
  }
}

async function cmdLogin(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  const init = await request(rt, 'POST', '/auth/device/init', { json: {}, bearer: null });
  console.log('Open this page to approve the CLI:');
  console.log(`  ${init.verification_uri}`);
  console.log(`  code: ${init.user_code}`);
  console.log('Waiting for approval…');
  const deadline = Date.now() + (Number(init.expires_in || 900) * 1000);
  const interval = Math.max(1, Number(init.interval || 5)) * 1000;
  let approved = null;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, interval));
    const poll = await request(rt, 'POST', '/auth/device/poll', {
      json: { device_code: init.device_code }, bearer: null,
    });
    if (poll.status === 'approved' && poll.api_key) {
      approved = poll;
      break;
    }
    if (poll.status === 'expired') die('device code expired — run "aw login" again');
  }
  if (!approved) die('login timed out — run "aw login" again');
  let memories = [];
  try {
    memories = await request(rt, 'GET', '/memories', {
      bearer: approved.api_key, base: apiBase(rt.host),
    });
  } catch { /* keep empty */ }
  const wanted = flags.memory;
  const picked = wanted ? memories.find((m) => m.id === wanted) : memories[0];
  if (!picked) {
    die('no memory library found for this account — create one in the browser first');
  }
  await saveConfig({
    host: rt.host,
    api_key: approved.api_key,
    memory_id: picked.id,
    memory_name: picked.name,
    user_id: approved.user_id || null,
    connected_at: new Date().toISOString(),
  });
  console.log(`Logged in. memory=${picked.name} (${picked.id}) saved to ${CONFIG_PATH}`);
}

async function cmdLogout() {
  await clearConfig();
  console.log('Logged out (local config removed).');
}

async function cmdClaim(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  requireKey(rt);
  const email = flags.email || '';
  if (!email) die('usage: aw claim --email you@example.com [--password "at-least-8-chars"]');
  const body = { email };
  if (flags.password) body.password = flags.password;
  const out = await request(rt, 'POST', '/onboarding/claim', { json: body });
  const acct = out.account || {};
  await saveConfig({ email: acct.email || email });
  console.log(`Account bound: ${acct.email || email}`);
  console.log(acct.has_password
    ? 'You can now sign in in the browser with email + password (or keep using the CLI key).'
    : 'Email bound. Add --password to enable password login.');
}

async function cmdContext(rest) {
  const { flags, rest: pos } = parseFlags(rest);
  const rt = await runtime(flags);
  requireKey(rt);
  const memoryId = flags.memory || rt.memoryId;
  if (!memoryId) die('AWARENESS_MEMORY_ID not set — run "aw start"/"aw connect" or pass --memory');
  const q = new URLSearchParams();
  const query = pos.join(' ').trim() || flags.query || '';
  if (query) q.set('query', query);
  if (flags.days) q.set('days', String(flags.days));
  if (flags['max-cards']) q.set('max_cards', String(flags['max-cards']));
  if (flags['max-tasks']) q.set('max_tasks', String(flags['max-tasks']));
  if (flags.role) q.set('agent_role', String(flags.role));
  const out = await request(rt, 'GET', `/memories/${memoryId}/context${q.toString() ? `?${q}` : ''}`);
  if (flags.json) { printJson(out); return; }
  const cards = Array.isArray(out.knowledge_cards) ? out.knowledge_cards : [];
  const prefs = Array.isArray(out.user_preferences) ? out.user_preferences : [];
  const tasks = Array.isArray(out.open_tasks) ? out.open_tasks : [];
  const risks = Array.isArray(out.risks) ? out.risks : [];
  console.log(`memory: ${memoryId}`);
  if (prefs.length) {
    console.log(`preferences (${prefs.length}):`);
    for (const c of prefs.slice(0, 5)) console.log(`  - ${c.title || c.category}: ${(c.summary || '').slice(0, 140)}`);
  }
  if (cards.length) {
    console.log(`knowledge (${cards.length}):`);
    for (const c of cards.slice(0, 10)) {
      console.log(`  - [${c.category || 'card'}] ${c.title || ''}: ${(c.summary || '').slice(0, 160)}`);
    }
  } else if (!prefs.length) {
    console.log('no verified knowledge cards yet.');
  }
  if (tasks.length) {
    console.log(`open tasks (${tasks.length}):`);
    for (const t of tasks.slice(0, 5)) console.log(`  - [${t.status || 'pending'}] ${t.title || ''}`);
  }
  if (risks.length) {
    console.log(`risks (${risks.length}):`);
    for (const r of risks.slice(0, 5)) console.log(`  - [${r.level || 'low'}] ${r.title || ''}`);
  }
}

async function cmdSearch(rest, { asRecall = false } = {}) {
  const { flags, rest: pos } = parseFlags(rest);
  const rt = await runtime(flags);
  requireKey(rt);
  requireMemory(rt);
  const query = pos.join(' ').trim();
  if (!query) die('usage: aw search "<query>" [--limit 5] [--json]');
  const limit = Number(flags.limit || 5);
  const detail = flags.detail || 'summary';
  const out = await request(rt, 'POST', `/memories/${rt.memoryId}/retrieve`, {
    json: { query, custom_kwargs: { limit, detail } },
  });
  if (flags.json || asRecall) { printJson(out); return; }
  const results = out.results || out.hits || [];
  if (!results.length) {
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  for (const r of results) {
    const score = typeof r.score === 'number' ? ` (${r.score.toFixed(3)})` : '';
    const text = r.content || r.summary || r.text || JSON.stringify(r);
    console.log(`- ${String(text).replace(/\s+/g, ' ').slice(0, 220)}${score}`);
  }
}

async function cmdRecord(rest) {
  const { flags, rest: pos } = parseFlags(rest);
  const rt = await runtime(flags);
  requireKey(rt);
  const memoryId = flags.memory || rt.memoryId;
  if (!memoryId) die('AWARENESS_MEMORY_ID not set — run "aw start"/"aw connect" or pass --memory');
  const content = pos.join(' ').trim();
  if (!content) die('usage: aw record [--draft] "<content>" [--title "..."] [--category key_point]');

  if (flags.draft) {
    const title = String(flags.title || content.split('\n')[0].trim().slice(0, 90) || 'Untitled proposal');
    const category = String(flags.category || 'key_point');
    const tags = flags.tags ? String(flags.tags).split(',').map((t) => t.trim()).filter(Boolean) : [];
    const card = {
      category,
      title,
      summary: content,
      evidence: [content.slice(0, 2000)],
      methods: [],
      tags,
      confidence: flags.confidence != null ? Number(flags.confidence) : 0.7,
      action: 'new',
    };
    const body = {
      knowledge_cards: [card],
      session_id: flags.session || 'aw-cli',
      agent_role: flags.role || env.AWARENESS_AGENT_ROLE || 'cli',
      as_draft: true,
      proposal_source: 'cli',
    };
    if (flags.user) body.user_id = String(flags.user);
    const out = await request(rt, 'POST', `/memories/${memoryId}/insights/submit`, { json: body });
    if (flags.json) { printJson(out); return; }
    const drafted = Number(out.cards_drafted || 0);
    const created = Number(out.cards_created || 0);
    if (drafted > 0) {
      console.log(`Proposal saved as draft (${drafted}). Review it in the console → Review tab, or with an owner key.`);
    } else if (created > 0) {
      console.log(`Saved (${created} verified card).`);
    } else {
      console.log(JSON.stringify(out, null, 2));
    }
    return;
  }

  const out = await request(rt, 'POST', `/memories/${memoryId}/content`, { json: { content } });
  if (flags.json) { printJson(out); return; }
  console.log(JSON.stringify(out, null, 2));
}

async function cmdStatus(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  requireKey(rt);
  const [me, usage, credits] = await Promise.all([
    request(rt, 'GET', '/users/me').catch(() => null),
    request(rt, 'GET', '/users/me/usage').catch(() => null),
    request(rt, 'GET', '/credits/balance').catch(() => null),
  ]);
  let proposals = null;
  if (rt.memoryId) {
    proposals = await request(
      rt, 'GET',
      `/memories/${rt.memoryId}/insights/proposals?write_state=draft&limit=1`,
    ).catch(() => null);
  }
  const summary = {
    host: rt.host,
    memory_id: rt.memoryId || null,
    memory_name: (await loadConfig()).memory_name || null,
    account: me ? {
      id: me.id, name: me.name, email: me.email || null,
      is_anonymous: me.is_anonymous, has_password: me.has_password,
    } : null,
    plan: usage?.plan || 'free',
    usage: usage?.usage || null,
    quotas: usage?.quotas || null,
    credits: credits || null,
    pending_proposals: proposals?.pending_total ?? null,
  };
  if (flags.json) { printJson(summary); return; }
  console.log(`host        : ${summary.host}`);
  console.log(`memory      : ${summary.memory_name || '-'} (${summary.memory_id || '-'})`);
  if (summary.account) {
    console.log(`account     : ${summary.account.email || 'anonymous (guest)'}  password=${summary.account.has_password ? 'yes' : 'no'}`);
  }
  console.log(`plan        : ${summary.plan}`);
  if (summary.usage) {
    console.log(`api calls   : ${summary.usage.api_calls_monthly ?? 0}/${summary.quotas?.api_calls_monthly ?? '-'} this month`);
  }
  if (summary.credits) {
    console.log(`usage credit: ${summary.credits.total} credits (wallet=${summary.credits.wallet}, promo=${summary.credits.burn})`);
  }
  if (summary.pending_proposals != null) {
    console.log(`drafts      : ${summary.pending_proposals} waiting for review`);
  }
}

async function cmdDoctor(rest) {
  const { flags, rest: pos } = parseFlags(rest);
  const rt = await runtime(flags);
  const config = await loadConfig();
  const healthUrl = `${hostRoot(rt.host)}/health`;
  let health = 'unreachable';
  try {
    const r = await fetch(healthUrl);
    health = r.ok ? 'OK' : `FAIL ${r.status}`;
  } catch (e) {
    health = `UNREACHABLE ${e.message}`;
  }
  let auth = 'not checked';
  let memoryOk = 'not checked';
  if (rt.apiKey) {
    try {
      const me = await request(rt, 'GET', '/users/me');
      auth = `OK (${me.email || 'anonymous:' + me.id})`;
    } catch { auth = 'FAIL'; }
    if (rt.memoryId) {
      try {
        await request(rt, 'GET', `/memories/${rt.memoryId}/context?max_cards=1&max_tasks=1`);
        memoryOk = 'OK';
      } catch { memoryOk = 'FAIL'; }
    }
  }
  const report = {
    config_path: CONFIG_PATH,
    host: rt.host,
    api_key: rt.apiKey ? `${rt.apiKey.slice(0, 8)}…` : '(missing)',
    memory_id: rt.memoryId || '(missing)',
    memory_name: config.memory_name || null,
    health: healthUrl,
    health_status: health,
    auth,
    memory: memoryOk,
    has_config_file: existsSync(CONFIG_PATH),
  };
  if (flags.json) { printJson(report); return; }
  for (const [k, v] of Object.entries(report)) console.log(`${k.padEnd(16)}: ${v}`);
  if (!rt.apiKey || health.startsWith('FAIL') || health.startsWith('UNREACHABLE') || auth === 'FAIL') {
    exit(1);
  }
  // optional positional "search"/"recall" parity is not part of doctor
  void pos;
}

function mcpConfigForBridge() {
  return {
    command: MCP_BRIDGE_CMD,
    args: MCP_BRIDGE_ARGS,
    env: {},
  };
}

const INTEGRATE_PATHS = {
  'claude-code': '.mcp.json',
  cursor: '.cursor/mcp.json',
  windsurf: '.windsurf/mcp.json',
  trae: '.mcp.json',
  kiro: '.kiro/settings/mcp.json',
};

async function cmdIntegrate(rest) {
  const { flags, rest: pos } = parseFlags(rest);
  let target = String(pos[0] || '').trim().toLowerCase();
  if (!target) {
    if (existsSync(resolve(process.cwd(), '.cursor'))) target = 'cursor';
    else if (existsSync(resolve(process.cwd(), '.windsurf'))) target = 'windsurf';
    else if (existsSync(resolve(process.cwd(), 'opencode.json'))) target = 'opencode';
    else target = 'claude-code';
  }
  const bridge = mcpConfigForBridge();
  const serverEntry = {
    command: bridge.command,
    args: bridge.args,
  };
  if (flags.print) {
    console.log(JSON.stringify({ mcpServers: { awareness: serverEntry } }, null, 2));
    return;
  }
  if (target === 'opencode') {
    const writePath = resolve(process.cwd(), 'opencode.json');
    let existing = {};
    try { existing = JSON.parse(await readFile(writePath, 'utf8')); } catch { existing = {}; }
    existing.mcp = existing.mcp || {};
    existing.mcp.awareness = {
      type: 'local',
      command: [bridge.command, ...bridge.args],
      enabled: true,
    };
    await writeFile(writePath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
    console.log(`wrote ${writePath} (stdio bridge reads ${CONFIG_PATH})`);
    return;
  }
  const relPath = INTEGRATE_PATHS[target];
  if (!relPath) {
    console.log(`No built-in config path for "${target}". Use --print to copy the MCP config:
${JSON.stringify({ mcpServers: { awareness: serverEntry } }, null, 2)}

The bridge command reads your key from ${CONFIG_PATH}; no API key is written into the project.`);
    return;
  }
  const writePath = flags.global ? defaultConfigPath(target) : resolve(process.cwd(), relPath);
  let existing = {};
  try { existing = JSON.parse(await readFile(writePath, 'utf8')); } catch { existing = {}; }
  existing.mcpServers = existing.mcpServers || {};
  existing.mcpServers.awareness = serverEntry;
  await mkdir(dirname(writePath), { recursive: true });
  await writeFile(writePath, `${JSON.stringify(existing, null, 2)}\n`, 'utf8');
  console.log(`wrote ${writePath}`);
  console.log(`MCP bridge: ${MCP_BRIDGE_CMD} ${MCP_BRIDGE_ARGS.join(' ')}`);
  console.log(`Key stays in ${CONFIG_PATH} (chmod 600) — never committed to the project.`);
}

/** Minimal stdio ↔ Streamable-HTTP MCP bridge. Keeps API keys out of IDE config. */
async function cmdMcp(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  if (!rt.apiKey) {
    process.stderr.write('aw mcp: no API key — run "aw start" / "aw login" / "aw connect" first\n');
    exit(1);
  }
  if (!rt.memoryId) {
    process.stderr.write('aw mcp: no memory_id — run "aw connect" or set AWARENESS_MEMORY_ID\n');
    exit(1);
  }
  const endpoint = `${hostRoot(rt.host)}/mcp`;
  let sessionId = '';
  let chain = Promise.resolve();

  const writeMessage = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  async function forwardLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try { msg = JSON.parse(trimmed); } catch {
      writeMessage({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${rt.apiKey}`,
      'X-Awareness-Memory-Id': rt.memoryId,
      'MCP-Protocol-Version': '2025-03-26',
    };
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;
    let res;
    try {
      res = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify(msg) });
    } catch (e) {
      if (msg && msg.id !== undefined) {
        writeMessage({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: `bridge error: ${e.message}` } });
      }
      return;
    }
    const sid = res.headers.get('mcp-session-id');
    if (sid) sessionId = sid;
    const contentType = res.headers.get('content-type') || '';
    const text = await res.text();
    if (!res.ok) {
      if (msg && msg.id !== undefined) {
        writeMessage({
          jsonrpc: '2.0', id: msg.id,
          error: { code: -32000, message: `HTTP ${res.status}: ${text.slice(0, 300)}` },
        });
      } else {
        process.stderr.write(`aw mcp: HTTP ${res.status} ${text.slice(0, 200)}\n`);
      }
      return;
    }
    if (!text.trim()) return;
    if (contentType.includes('text/event-stream')) {
      for (const block of text.split(/\n\n+/)) {
        for (const l of block.split(/\r?\n/)) {
          if (!l.startsWith('data:')) continue;
          const payload = l.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try { writeMessage(JSON.parse(payload)); } catch { /* skip */ }
        }
      }
      return;
    }
    try { writeMessage(JSON.parse(text)); } catch {
      // Some servers may return multiple newline-delimited JSON objects.
      for (const l of text.split(/\r?\n/)) {
        if (!l.trim()) continue;
        try { writeMessage(JSON.parse(l)); } catch { /* skip */ }
      }
    }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => { chain = chain.then(() => forwardLine(line)).catch(() => {}); });
  rl.on('close', () => { chain.finally(() => process.exit(0)); });
}

// ── Legacy commands (kept compatible) ─────────────────────────────────────

async function cmdBalance(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  requireKey(rt);
  const b = await request(rt, 'GET', '/credits/balance');
  console.log(JSON.stringify(b, null, 2));
}

async function cmdPack(rest) {
  const rt = await runtime();
  const [sub, ...args] = rest;
  const { flags, rest: pos } = parseFlags(args);
  if (sub === 'install') {
    requireKey(rt);
    requireMemory(rt);
    const slug = pos[0];
    if (!slug) die('usage: aw pack install <slug>');
    const out = await request(rt, 'POST', `/packs/${slug}/install`, { json: {}, memoryHeader: true });
    console.log(JSON.stringify(out, null, 2));
  } else if (sub === 'list') {
    const q = new URLSearchParams();
    if (flags.locale) q.set('locale', flags.locale);
    if (flags.delivery) q.set('delivery_mode', flags.delivery);
    if (flags.category) q.set('category', flags.category);
    if (flags.limit) q.set('limit', flags.limit);
    const out = await request(rt, 'GET', `/market/packs?${q.toString()}`, { bearer: rt.apiKey || null });
    for (const item of out.items) {
      console.log(`${item.slug.padEnd(30)} ${item.title.padEnd(40)} · ${item.delivery_mode} · ${item.price_credits ?? 0}cr`);
    }
  } else if (sub === 'publish') {
    const path = pos[0];
    if (!path) die('usage: aw pack publish <manifest.json>');
    let manifest;
    try { manifest = JSON.parse(await readFile(path, 'utf8')); } catch (e) { die(`cannot read manifest: ${e.message}`); }
    const { slug, version, contents, changelog, pack } = manifest;
    if (!slug || !version || !contents) die('manifest needs: slug, version, contents (object). optional: changelog, pack{...} for first-time create');
    requireKey(rt);

    const existing = await fetch(`${apiBase(rt.host)}/packs/${slug}`, {
      headers: { Authorization: `Bearer ${rt.apiKey}` },
    });
    if (existing.status === 404) {
      if (!pack) die(`pack '${slug}' does not exist; manifest must include 'pack' object for first-time publish`);
      await request(rt, 'POST', '/packs', { json: { slug, ...pack } });
      console.log(`created draft pack: ${slug}`);
    } else if (!existing.ok) {
      die(`HTTP ${existing.status} checking pack existence`);
    }
    const out = await request(rt, 'POST', `/packs/${slug}/versions`, {
      json: { version, contents, changelog: changelog || null },
    });
    console.log(JSON.stringify(out, null, 2));
  } else {
    die('usage: aw pack {install|list|publish}');
  }
}

async function cmdAgent(rest) {
  const rt = await runtime();
  const [sub, ...args] = rest;
  const { flags, rest: pos } = parseFlags(args);
  if (sub === 'list') {
    const q = new URLSearchParams();
    if (flags.locale) q.set('locale', flags.locale);
    if (flags.runtime) q.set('runtime', flags.runtime);
    if (flags.category) q.set('category', flags.category);
    if (flags.limit) q.set('limit', flags.limit);
    const out = await request(rt, 'GET', `/market/agents?${q.toString()}`, { bearer: rt.apiKey || null });
    for (const item of out.items) {
      console.log(`${(item.emoji || '🤖')} ${item.slug.padEnd(35)} ${item.name} [${item.locale_used}]`);
    }
  } else if (sub === 'install') {
    const slug = pos[0];
    if (!slug) die('usage: aw agent install <slug> [--runtime claude-code]');
    const runtimeName = flags.runtime || 'claude-code';
    const detailRes = await fetch(`${apiBase(rt.host)}/marketplace/agents/${slug}`);
    if (detailRes.status === 404) die(`agent not found: ${slug}`);
    if (!detailRes.ok) die(`HTTP ${detailRes.status} fetching agent detail`);
    const detail = await detailRes.json();
    const ping = await fetch(`${apiBase(rt.host)}/marketplace/agents/${slug}/install-ping`, { method: 'POST' });
    const pingBody = ping.ok ? await ping.json() : null;
    console.log(`${detail.emoji || '🤖'} ${detail.name}  (${slug})`);
    if (detail.tagline) console.log(`   ${detail.tagline}`);
    if (pingBody) console.log(`   installs: ${pingBody.install_count}`);
    console.log('');
    const variants = detail.install_variants || detail.install || {};
    const hostPaths = detail.host_install_paths || {};
    const hint = variants[runtimeName] || variants.default || hostPaths[runtimeName] || detail.install_url;
    if (hint) {
      console.log(`install (${runtimeName}):`);
      console.log(typeof hint === 'string' ? `  ${hint}` : JSON.stringify(hint, null, 2));
    } else {
      console.log(`runtime '${runtimeName}' has no preset install hint — install-ping recorded.`);
      if (detail.tools?.length) console.log(`tools: ${detail.tools.join(', ')}`);
    }
  } else {
    die('usage: aw agent {list|install}');
  }
}

// ── Knowledge versioning: Markdown workspace pull / push / sync ───────────

const SYNC_STATE_FILE = '.awareness-sync.json';

function sha256(text) {
  return createHash('sha256').update(text).digest('hex');
}

async function loadSyncState(dir) {
  try {
    const raw = await readFile(join(dir, SYNC_STATE_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      return {
        version: parsed.version || 1,
        memory_id: parsed.memory_id || null,
        device_id: parsed.device_id || null,
        last_sync_at: parsed.last_sync_at || null,
        cards: parsed.cards && typeof parsed.cards === 'object' ? parsed.cards : {},
      };
    }
  } catch { /* new workspace */ }
  return { version: 1, memory_id: null, device_id: null, last_sync_at: null, cards: {} };
}

async function saveSyncState(dir, state) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, SYNC_STATE_FILE), `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function ensureStateBinding(state, memoryId) {
  if (state.memory_id && state.memory_id !== memoryId) {
    die(`sync workspace is bound to memory ${state.memory_id}; use another --dir or remove ${SYNC_STATE_FILE}`);
  }
  if (!state.memory_id) state.memory_id = memoryId;
  if (!state.device_id) {
    const hostPart = hostname().replace(/[^a-zA-Z0-9-]/g, '').slice(0, 20) || 'host';
    state.device_id = `aw-cli-${hostPart}-${randomBytes(4).toString('hex')}`;
  }
}

function normalizeTags(value) {
  if (Array.isArray(value)) {
    return value.map((v) => String(v).trim()).filter(Boolean);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) return parsed.map((v) => String(v).trim()).filter(Boolean);
      } catch { /* fall through to comma split */ }
    }
    return trimmed.split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  }
  return [];
}

function parseScalar(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (
    value.startsWith('"') || value.startsWith("'") || value.startsWith('[') ||
    value.startsWith('{') || /^-?\d/.test(value)
  ) {
    if (value.startsWith("'")) {
      return value.length >= 2 ? value.slice(1, -1).replace(/''/g, "'") : value;
    }
    try { return JSON.parse(value); } catch { /* plain string */ }
  }
  return value;
}

function serializeCard(card) {
  const tags = normalizeTags(card.tags);
  const fields = [
    ['id', card.id != null && card.id !== '' ? String(card.id) : null],
    ['title', String(card.title || 'Untitled')],
    ['category', String(card.category || 'key_point')],
    ['status', String(card.status || 'open')],
    ['confidence', Number.isFinite(Number(card.confidence)) ? Number(card.confidence) : 0.7],
    ['version', card.version != null ? Number(card.version) : 1],
    ['write_state', String(card.write_state || 'verified')],
    ['updated_at', card.updated_at ? String(card.updated_at) : null],
    ['tags', tags],
  ];
  const lines = ['---'];
  for (const [key, value] of fields) {
    if (value === null || value === undefined) continue;
    if (key === 'confidence' || key === 'version') lines.push(`${key}: ${value}`);
    else lines.push(`${key}: ${JSON.stringify(value)}`);
  }
  lines.push('---', '');
  const body = String(card.summary ?? '').replace(/\r\n/g, '\n').replace(/\s+$/, '');
  return `${lines.join('\n')}\n${body}\n`;
}

function parseCardFile(content, fallbackTitle) {
  const text = String(content).replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const meta = {};
  let body = text;
  let hadFrontmatter = false;
  if (text.startsWith('---\n')) {
    const end = text.indexOf('\n---', 4);
    if (end !== -1) {
      hadFrontmatter = true;
      const head = text.slice(4, end);
      let rest = text.slice(end + 4);
      if (rest.startsWith('\n')) rest = rest.slice(1);
      body = rest;
      let lastKey = null;
      for (const line of head.split('\n')) {
        if (!line.trim() || line.trim().startsWith('#')) continue;
        const match = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
        if (match) {
          lastKey = match[1];
          meta[lastKey] = parseScalar(match[2]);
        } else if (lastKey && /^\s+-\s+/.test(line)) {
          if (!Array.isArray(meta[lastKey])) meta[lastKey] = [];
          meta[lastKey].push(parseScalar(line.replace(/^\s+-\s+/, '')));
        } else if (lastKey && /^\s+/.test(line)) {
          meta[lastKey] = `${meta[lastKey] ?? ''}\n${line.trim()}`;
        }
      }
    }
  }
  let summary = body.trim();
  let title = typeof meta.title === 'string' && meta.title.trim()
    ? meta.title.trim()
    : '';
  if (!title) {
    const heading = summary.match(/^#\s+(.+?)(?:\n|$)/);
    if (heading) {
      title = heading[1].trim();
      if (!hadFrontmatter) summary = summary.slice(heading[0].length).trim();
    }
  }
  if (!title) title = fallbackTitle || 'Untitled';
  const confidence = Number(meta.confidence);
  const version = Number(meta.version);
  return {
    fields: {
      id: meta.id != null && String(meta.id).trim() ? String(meta.id).trim() : null,
      title,
      category: meta.category != null && String(meta.category).trim() ? String(meta.category).trim() : 'key_point',
      status: meta.status != null && String(meta.status).trim() ? String(meta.status).trim() : 'open',
      confidence: Number.isFinite(confidence) ? confidence : 0.7,
      tags: normalizeTags(meta.tags),
      version: Number.isFinite(version) ? version : null,
      write_state: meta.write_state != null && String(meta.write_state).trim()
        ? String(meta.write_state).trim()
        : 'verified',
      updated_at: meta.updated_at != null ? String(meta.updated_at) : null,
    },
    summary,
  };
}

function buildPushPayload(card, cardId) {
  const payload = {
    title: card.fields.title,
    summary: card.summary,
    category: card.fields.category,
    status: card.fields.status,
    confidence: card.fields.confidence,
    tags: JSON.stringify(card.fields.tags),
  };
  if (cardId) payload.id = cardId;
  return payload;
}

async function listMarkdownFiles(dir) {
  const out = [];
  async function walk(current) {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.name === 'node_modules') continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
        out.push(full);
      }
    }
  }
  await walk(dir);
  return out.sort();
}

function relativePath(dir, full) {
  return relative(dir, full).split(sep).join('/');
}

async function pullKnowledge(rt, dir, state, { force = false } = {}) {
  ensureStateBinding(state, rt.memoryId);
  const limit = 200;
  let offset = 0;
  const summary = {
    dir,
    fetched: 0,
    written: 0,
    unchanged: 0,
    skipped_dirty: 0,
    dirty_files: [],
    touched: [],
    last_sync_at: state.last_sync_at,
    server_time: null,
  };
  let nextCursor = state.last_sync_at;
  for (let guard = 0; guard < 500; guard += 1) {
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (state.last_sync_at) params.set('since', state.last_sync_at);
    const res = await httpJson(rt, 'GET', `/memories/${rt.memoryId}/cards/sync?${params.toString()}`);
    if (!res.ok) {
      die(`pull failed: HTTP ${res.status} ${typeof res.body === 'string' ? res.body : JSON.stringify(res.body)}`);
    }
    const data = res.body || {};
    const cards = Array.isArray(data.cards) ? data.cards : [];
    if (data.server_time) summary.server_time = data.server_time;
    summary.fetched += cards.length;
    for (const card of cards) {
      if (!card.id) continue;
      const existingEntry = state.cards[card.id];
      const rel = existingEntry?.path || `${card.id}.md`;
      const full = join(dir, rel);
      let existingContent = null;
      try { existingContent = await readFile(full, 'utf8'); } catch { /* new file */ }
      const updatedAt = card.updated_at || null;
      let dirty = false;
      if (existingContent !== null) {
        const localHash = sha256(existingContent);
        dirty = existingEntry ? localHash !== existingEntry.hash : true;
      }
      if (dirty && !force) {
        summary.skipped_dirty += 1;
        if (summary.dirty_files.length < 50) summary.dirty_files.push(rel);
        continue;
      }
      if (updatedAt && (!nextCursor || updatedAt > nextCursor)) nextCursor = updatedAt;
      const nextContent = serializeCard(card);
      const nextHash = sha256(nextContent);
      if (
        existingEntry &&
        Number(existingEntry.version) === Number(card.version) &&
        existingContent === nextContent
      ) {
        summary.unchanged += 1;
        state.cards[card.id] = {
          ...existingEntry,
          path: rel,
          version: Number(existingEntry.version),
          hash: nextHash,
          updated_at: updatedAt,
        };
        continue;
      }
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, nextContent, 'utf8');
      state.cards[card.id] = {
        path: rel,
        version: Number(card.version ?? 1),
        hash: nextHash,
        updated_at: updatedAt,
      };
      summary.written += 1;
      if (summary.touched.length < 100) summary.touched.push(rel);
    }
    if (!data.has_more || cards.length === 0) break;
    offset = Number(data.next_offset ?? offset + cards.length);
  }
  state.last_sync_at = nextCursor;
  await saveSyncState(dir, state);
  summary.last_sync_at = state.last_sync_at;
  return summary;
}

async function pushKnowledge(rt, dir, state) {
  ensureStateBinding(state, rt.memoryId);
  const files = await listMarkdownFiles(dir);
  const summary = {
    dir,
    scanned: files.length,
    created: 0,
    updated: 0,
    unchanged: 0,
    skipped: 0,
    conflicts: 0,
    errors: 0,
    created_cards: [],
    updated_cards: [],
    conflict_cards: [],
    skipped_files: [],
  };
  for (const full of files) {
    const rel = relativePath(dir, full);
    let content;
    try { content = await readFile(full, 'utf8'); } catch { continue; }
    const card = parseCardFile(content, basename(full, '.md'));
    const hash = sha256(content);
    const knownId = card.fields.id;
    try {
      if (knownId) {
        const entry = state.cards[knownId];
        if (!entry) {
          summary.skipped += 1;
          summary.skipped_files.push({ path: rel, reason: 'unknown_card_run_pull_first' });
          continue;
        }
        if (entry.hash === hash) {
          summary.unchanged += 1;
          continue;
        }
        const res = await httpJson(rt, 'POST', `/memories/${rt.memoryId}/cards/sync`, {
          json: { ...buildPushPayload(card, knownId), device_id: state.device_id },
          headers: { 'If-Match': String(entry.version) },
        });
        if (res.status === 409) {
          summary.conflicts += 1;
          summary.conflict_cards.push({
            card_id: knownId,
            path: rel,
            expected_version: entry.version,
            detail: res.body?.detail ?? res.body,
          });
          continue;
        }
        if (!res.ok) {
          summary.errors += 1;
          summary.skipped_files.push({ path: rel, reason: `http_${res.status}` });
          continue;
        }
        const version = Number(res.body?.version ?? Number(entry.version) + 1);
        const updatedAt = new Date().toISOString();
        const nextContent = serializeCard({
          ...card.fields,
          id: knownId,
          version,
          updated_at: updatedAt,
          write_state: card.fields.write_state || 'verified',
          summary: card.summary,
        });
        await writeFile(full, nextContent, 'utf8');
        state.cards[knownId] = {
          path: entry.path || rel,
          version,
          hash: sha256(nextContent),
          updated_at: updatedAt,
        };
        summary.updated += 1;
        summary.updated_cards.push({ card_id: knownId, version, path: rel });
      } else {
        const res = await httpJson(rt, 'POST', `/memories/${rt.memoryId}/cards/sync`, {
          json: { ...buildPushPayload(card, null), device_id: state.device_id },
        });
        if (!res.ok) {
          summary.errors += 1;
          summary.skipped_files.push({ path: rel, reason: `http_${res.status}` });
          continue;
        }
        const cardId = String(res.body?.card_id || '');
        if (!cardId) {
          summary.errors += 1;
          summary.skipped_files.push({ path: rel, reason: 'missing_card_id' });
          continue;
        }
        const version = Number(res.body?.version ?? 1);
        const updatedAt = new Date().toISOString();
        const nextContent = serializeCard({
          ...card.fields,
          id: cardId,
          version,
          updated_at: updatedAt,
          write_state: card.fields.write_state || 'verified',
          summary: card.summary,
        });
        await writeFile(full, nextContent, 'utf8');
        state.cards[cardId] = {
          path: rel,
          version,
          hash: sha256(nextContent),
          updated_at: updatedAt,
        };
        summary.created += 1;
        summary.created_cards.push({ card_id: cardId, version, path: rel });
      }
    } catch (err) {
      summary.errors += 1;
      summary.skipped_files.push({ path: rel, reason: String(err?.message || err) });
    }
  }
  await saveSyncState(dir, state);
  return summary;
}

async function syncOnce(rt, dir) {
  const state = await loadSyncState(dir);
  const pull = await pullKnowledge(rt, dir, state);
  const push = await pushKnowledge(rt, dir, state);
  return { ok: true, at: new Date().toISOString(), memory_id: rt.memoryId, pull, push };
}

function printPushSummary(push) {
  console.log(
    `Pushed: ${push.created} created, ${push.updated} updated, ${push.unchanged} unchanged, ` +
    `${push.conflicts} conflict(s)${push.skipped ? `, ${push.skipped} skipped` : ''}`,
  );
  for (const conflict of push.conflict_cards) {
    console.log(`  conflict: ${conflict.card_id} (local version ${conflict.expected_version}) — ` +
      'run "aw pull --force" or resolve it in the console');
  }
  for (const item of push.skipped_files.slice(0, 10)) {
    console.log(`  skipped: ${item.path} (${item.reason})`);
  }
}

async function cmdPull(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  requireKey(rt);
  requireMemory(rt);
  const dir = resolve(process.cwd(), String(flags.dir || 'knowledge'));
  const state = await loadSyncState(dir);
  const out = await pullKnowledge(rt, dir, state, { force: Boolean(flags.force) });
  if (flags.json) { printJson(out); return; }
  console.log(
    `Pulled ${out.fetched} card(s): ${out.written} written, ${out.unchanged} unchanged` +
    `${out.skipped_dirty ? `, ${out.skipped_dirty} skipped (local edits)` : ''}`,
  );
  if (out.skipped_dirty) {
    console.log(`Local edits kept in: ${out.dirty_files.join(', ')} — run "aw push" or "aw pull --force"`);
  }
  console.log(`Workspace: ${out.dir}  cursor: ${out.last_sync_at || '-'}`);
}

async function cmdPush(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  requireKey(rt);
  requireMemory(rt);
  const dir = resolve(process.cwd(), String(flags.dir || 'knowledge'));
  const state = await loadSyncState(dir);
  const out = await pushKnowledge(rt, dir, state);
  if (flags.json) { printJson(out); return; }
  printPushSummary(out);
  if (out.errors > 0) process.exitCode = 1;
}

async function cmdSync(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  requireKey(rt);
  requireMemory(rt);
  const dir = resolve(process.cwd(), String(flags.dir || 'knowledge'));
  if (flags.watch) {
    const interval = Math.max(5, Number(flags.interval || 30));
    let stopping = false;
    const stop = () => { stopping = true; };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    if (!flags.json) console.log(`Watching ${dir} every ${interval}s (Ctrl+C to stop)…`);
    while (!stopping) {
      try {
        const out = await syncOnce(rt, dir);
        if (flags.json) console.log(JSON.stringify(out));
        else {
          console.log(`[${new Date().toISOString()}] pulled=${out.pull.written} ` +
            `pushed=${out.push.created + out.push.updated} conflicts=${out.push.conflicts}`);
        }
      } catch (err) {
        process.stderr.write(`aw sync: ${err?.message || err}\n`);
      }
      await new Promise((r) => setTimeout(r, interval * 1000));
    }
    return;
  }
  const out = await syncOnce(rt, dir);
  if (flags.json) { printJson(out); return; }
  console.log(
    `Sync complete: pulled ${out.pull.written} file(s), ` +
    `pushed ${out.push.created + out.push.updated} card(s), conflicts ${out.push.conflicts}`,
  );
  printPushSummary(out.push);
  if (out.push.errors > 0) process.exitCode = 1;
}

async function cmdConflicts(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  requireKey(rt);
  requireMemory(rt);
  const limit = Math.max(1, Math.min(200, Number(flags.limit || 50)));
  const out = await request(
    rt,
    'GET',
    `/memories/${rt.memoryId}/sync-conflicts?resolved=false&limit=${limit}`,
  );
  if (flags.json) { printJson(out); return; }
  const conflicts = out?.conflicts || [];
  if (!conflicts.length) {
    console.log('No unresolved sync conflicts.');
    return;
  }
  console.log(`${conflicts.length} unresolved sync conflict(s):`);
  for (const conflict of conflicts) {
    const created = typeof conflict.created_at === 'string'
      ? conflict.created_at
      : (conflict.created_at ? JSON.stringify(conflict.created_at) : '-');
    console.log(`- ${conflict.id}  card=${conflict.card_id}  type=${conflict.conflict_type}  ` +
      `device=${conflict.device_id || '-'}  created=${created}`);
  }
  console.log('Resolve them in the console memory page (Sync conflicts) or via the sync-conflicts API.');
}

function defaultConfigPath(client) {
  const home = homedir();
  if (client === 'cursor') return join(home, '.cursor', 'mcp.json');
  if (client === 'claude-code') return join(home, '.claude.json');
  if (client === 'windsurf') return join(home, '.codeium', 'windsurf', 'mcp_config.json');
  if (client === 'opencode') return join(home, '.config', 'opencode', 'opencode.json');
  if (process.platform === 'win32') {
    return join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json');
  }
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  return join(home, '.config', 'Claude', 'claude_desktop_config.json');
}

const HELP = `aw — Awareness Workbench CLI (AI Database, knowledge, multi-agent workspace)

Cloud (no signup):
  aw start                          Create a cloud AI Database instantly (saved to ~/.awareness/config.json)
  aw connect --token <awc_...> [--import-local]  Connect via one-time token (or aw_ API key)
  aw import-local [--local-dir <project>] [--dry-run] [--json]
                                    Migrate local .awareness Markdown memories/cards into the connected cloud memory
  aw login                          Device-code browser login (existing account)
  aw claim --email <e> [--password <p>]  Bind email/password to the current account
  aw logout                         Remove local credentials

Knowledge & agents:
  aw context ["query"] [--json]     Read verified context (cards, tasks, risks) in one call
  aw search "<query>" [--limit N] [--json]
  aw record "<content>"             Record an event
  aw record --draft "<content>" [--title "..."] [--category ...]  Propose a draft card (review required)
  aw status [--json]                Account, plan, usage, credits and pending drafts
  aw integrate [claude-code|cursor|windsurf|opencode] [--print]
                                    Wire MCP via local stdio bridge (API key never leaves ~/.awareness)
  aw mcp                            Stdio MCP bridge (used by IDEs)
  aw doctor [--json]                Diagnose config / network / auth / memory

Knowledge versioning (Git-style local workspace):
  aw pull [--dir knowledge] [--force] [--json]   Pull verified cards into Markdown files
  aw push [--dir knowledge] [--json]             Push local edits (optimistic lock → conflicts on 409)
  aw sync [--dir knowledge] [--watch] [--interval 30] [--json]
                                    Pull + push in one step; --watch auto-syncs on an interval
  aw conflicts [--limit N] [--json] List unresolved sync conflicts

Account / marketplace:
  aw balance | aw recall "<query>" | aw pack {install|list|publish} | aw agent {list|install}
`;

async function main() {
  const [cmd, ...rest] = argv.slice(2);
  switch (cmd) {
    case 'start':    await cmdStart(rest); break;
    case 'connect':  await cmdConnect(rest); break;
    case 'import-local': await cmdImportLocal(rest); break;
    case 'login':    await cmdLogin(rest); break;
    case 'logout':   await cmdLogout(rest); break;
    case 'claim':    await cmdClaim(rest); break;
    case 'context':  await cmdContext(rest); break;
    case 'search':   await cmdSearch(rest); break;
    case 'recall':   await cmdSearch(rest, { asRecall: true }); break;
    case 'record':   await cmdRecord(rest); break;
    case 'status':   await cmdStatus(rest); break;
    case 'doctor':   await cmdDoctor(rest); break;
    case 'integrate': await cmdIntegrate(rest); break;
    case 'mcp':      await cmdMcp(rest); break;
    case 'pull':     await cmdPull(rest); break;
    case 'push':     await cmdPush(rest); break;
    case 'sync':     await cmdSync(rest); break;
    case 'conflicts': await cmdConflicts(rest); break;
    case 'balance':  await cmdBalance(rest); break;
    case 'pack':     await cmdPack(rest); break;
    case 'agent':    await cmdAgent(rest); break;
    case '-v':
    case '--version':
      console.log('0.4.0');
      break;
    case '-h':
    case '--help':
    case undefined:
      console.log(HELP);
      break;
    default:
      die(`unknown command: ${cmd} (run "aw --help")`);
  }
}

main().catch((e) => die(e?.message || String(e), 2));
