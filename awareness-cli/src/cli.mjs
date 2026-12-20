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
import { readFile, mkdir, writeFile, chmod, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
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
    if (a === '--json' || a === '--draft' || a === '--print' || a === '--global' || a === '--tenant') {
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

// ── New workbench commands ────────────────────────────────────────────────

async function cmdStart(rest) {
  const { flags } = parseFlags(rest);
  const rt = await runtime(flags);
  const out = await request(rt, 'POST', '/onboarding/instant', {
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
    if (flags.json) {
      printJson({
        connected: true, user_id: out.user_id, memory_id: out.memory_id,
        memory_name: out.memory_name, host: rt.host, config: CONFIG_PATH,
      });
      return;
    }
    console.log('Connected to Awareness cloud.');
    console.log(`  memory : ${out.memory_name} (${out.memory_id})`);
    console.log(`  account: ${out.email || 'anonymous (bind email anytime with: aw claim --email ...)'}`);
    console.log(`  config : ${CONFIG_PATH}`);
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
  aw connect --token <awc_...>      Connect via one-time token (or aw_ API key)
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

Account / marketplace:
  aw balance | aw recall "<query>" | aw pack {install|list|publish} | aw agent {list|install}
`;

async function main() {
  const [cmd, ...rest] = argv.slice(2);
  switch (cmd) {
    case 'start':    await cmdStart(rest); break;
    case 'connect':  await cmdConnect(rest); break;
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
    case 'balance':  await cmdBalance(rest); break;
    case 'pack':     await cmdPack(rest); break;
    case 'agent':    await cmdAgent(rest); break;
    case '-v':
    case '--version':
      console.log('0.3.0');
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
