# `@awareness.market/cli` — Awareness Workbench CLI

Command-line workbench for the Awareness cloud AI Database: instant start without signup, context
retrieval, draft knowledge proposals, MCP bridge and marketplace commands.

```bash
npm i -g @awareness.market/cli
# or run without installing:
npx @awareness.market/cli start
```

The binary is available as both `aw` and `awareness`.

## Cloud quick start (no signup)

```bash
aw start
# creates an anonymous cloud account + AI Database + API key,
# saves credentials to ~/.awareness/config.json (chmod 600)

aw context "合同审核流程有哪些要求？" --json
aw record --draft "客户要求保留人工复核环节" --title "合同审核要求"
aw status
aw claim --email you@example.com --password 'at-least-8-chars'   # optional
```

Connect with a one-time token (e.g. issued from the console / setup email):

```bash
aw connect --token awc_...
```

Existing account (device-code browser login):

```bash
aw login
```

## Agent / IDE integration

```bash
aw integrate claude-code     # writes .mcp.json using `npx -y @awareness.market/cli mcp`
aw integrate cursor          # writes .cursor/mcp.json
aw integrate opencode        # writes opencode.json
aw integrate --print         # print snippet for any other client
```

The MCP bridge reads the API key from `~/.awareness/config.json`; the key is never written into the
project config. `aw mcp` speaks stdio JSON-RPC and forwards to the hosted Streamable HTTP MCP endpoint.

## Knowledge versioning — Git-style Markdown workspace

Once connected, pull verified knowledge cards into a local Markdown folder, edit them like any repo
files, and push changes back with optimistic locking:

```bash
aw pull --dir knowledge          # download verified cards as knowledge/<card_id>.md
aw push --dir knowledge          # push local edits (sends If-Match: <version>)
aw sync --dir knowledge          # pull + push in one step
aw sync --dir knowledge --watch --interval 30   # auto pull/push every 30s
aw conflicts                     # list unresolved 409 sync conflicts
```

Each file uses frontmatter that carries the cloud version metadata:

```markdown
---
id: "kc_abc123"
title: "Contract review rule"
category: "decision"
status: "open"
confidence: 0.9
version: 3
write_state: "verified"
updated_at: "2026-12-21T08:00:00+00:00"
tags: ["legal","review"]
---

Client contracts require human legal review before redlines are sent.
```

How it maps to Git-like version control:

- **Pull** only returns `write_state=verified` cards (draft proposals stay in the Review queue).
  `aw pull` skips files with local edits; use `--force` to overwrite them.
- **Push** detects changed Markdown files and sends `If-Match: <version>` to the card sync API.
  If the cloud version advanced (another device / the console edited the same card), the API returns
  `409` and records a sync conflict (visible via `aw conflicts` and the console Sync conflicts panel).
- **New files** (without an `id`) become new cards; the CLI writes the returned `id` and `version`
  back into the file. Keep the CLI device id out of Git by adding `.awareness-sync.json` to
  `.gitignore` when you commit the `knowledge/` folder.
- **Auto sync** with `aw sync --watch` polls at the chosen interval — suitable for background
  terminals, launchd/systemd, or CI jobs.
- Agent/API proposals should still go through `aw record --draft` / MCP `as_draft` so they enter the
  Draft → Verify → Archive review flow.

## Commands

| Command | Purpose |
| --- | --- |
| `aw start` | Create cloud account + starter AI Database (no signup) |
| `aw connect --token <awc_... | aw_...>` | Exchange connect token / raw key |
| `aw login` / `aw logout` | Device-code login / remove local config |
| `aw claim --email <e> [--password <p>]` | Bind email/password to the current account |
| `aw context [query] [--json]` | One-call verified context (cards, tasks, risks) |
| `aw search "<query>" [--limit N] [--json]` | Hybrid retrieval |
| `aw record "<content>"` | Record an event |
| `aw record --draft ...` | Submit a draft knowledge card for review |
| `aw status [--json]` | Account, plan, usage, credits and pending drafts |
| `aw integrate <ide>` | Configure MCP via local stdio bridge |
| `aw mcp` | Stdio MCP bridge |
| `aw doctor [--json]` | Diagnose config / network / auth / memory |
| `aw pull [--dir knowledge] [--force] [--json]` | Pull verified cards into Markdown files |
| `aw push [--dir knowledge] [--json]` | Push local Markdown edits with optimistic locking |
| `aw sync [--dir knowledge] [--watch] [--interval 30] [--json]` | Pull + push; optional auto-sync loop |
| `aw conflicts [--limit N] [--json]` | List unresolved sync conflicts |
| `aw balance` / `aw recall` / `aw pack` / `aw agent` | Legacy marketplace & credits commands |

Environment overrides:

```bash
AWARENESS_HOST=https://awareness.market   # default
AWARENESS_API_KEY=aw_...                  # overrides config; explicit empty forces missing
AWARENESS_MEMORY_ID=<uuid>
AWARENESS_CONFIG_PATH=~/.awareness/config.json
```

## Design notes

- Pure `node:fetch` — no dependencies, single-file bin.
- 402 / 404 / 409 / 429 from the API are surfaced verbatim (no retry logic).
- API keys stay in the local config file (0600) or OS-level env; they are not written into repo files.
- MIT.
