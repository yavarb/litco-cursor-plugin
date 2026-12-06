# LitCo MCP — Matter Evidence, Verified Legal Research & Deterministic Cite-Check Everywhere

LitCo works with your agents. One unified [MCP](https://modelcontextprotocol.io) server connects **Claude Desktop**, **Claude Code**, **Cursor**, **ChatGPT**, **Microsoft 365 Copilot**, and any MCP client to:

- **LitCo Review** — matter documents, search, families, coding, tags, notes, and threads;
- **LitCo Research** — verified federal and state case law, U.S. Code statutes, CFR regulations, and subsequent citator treatment;
- **Deterministic Cite-Check** (`litco_cite_check`) — quote, pincite, and good-law verification across BOTH reporter text and your matter's Bates-numbered discovery documents, returning structured pass/fail results with exact word diffs;
- **LitCo Files & Billing** — matter vaults and time/expense entries.

Every request runs **as you** using your personal LitCo connection token (`lku_…`) and is enforced on the server against your live roles, your firm's agent-connection policy, and the products and matters you selected. Administration, exports, launching review runs, and adding people are browser-only, so no connected agent can perform them. Every action is audited under your name.

Every agent your Firm admin enables gets the same tools and the same access. There is no per-agent read-only mode on the server, and writes (coding, tags, notes, thread posts, uploads) take effect immediately, as in LitCo. Set `LITCO_READ_ONLY=1` (or pass `--read-only`) on any local install to omit write tools locally.

---

## Connect Anywhere (30-Second Setup)

### 1. Sign in once (recommended for local clients)

```bash
npx -y github:yavarb/litco-cursor-plugin login --firm acme
```

Open the approval link, check the code, pick products and matters, and approve. Your token and firm address are saved to `~/.config/litco/connection.json` with mode `0600`. A saved token is bound to its origin and is never sent to a different origin.

If your firm uses the default address (`https://app.litco.ai`), omit `--firm`. For a custom address, pass `--url https://litco.example.com`.

### 2. Generate or write your client config

Use the built-in config generator (`mcp config`, alias `setup-mcp`) for any client — it never prints or writes bearer tokens into client config files:

```bash
npx -y github:yavarb/litco-cursor-plugin mcp config --client <client> [--firm <slug>] [--json] [--write]
```

Supported `--client` targets: `claude-desktop`, `claude-code`, `cursor`, `chatgpt`, `copilot`, `generic`.

---

### Claude Desktop

Write the config directly (non-destructive merge into `claude_desktop_config.json`, preserving all other MCP servers):

```bash
npx -y github:yavarb/litco-cursor-plugin login --client other --name "Claude Desktop" --firm acme
npx -y github:yavarb/litco-cursor-plugin mcp config --client claude-desktop --firm acme --write
```

Or paste into `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS) / `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "litco": {
      "command": "npx",
      "args": ["-y", "github:yavarb/litco-cursor-plugin", "--firm", "acme"]
    }
  }
}
```

Quit and reopen Claude Desktop, then ask it to call `litco_whoami`.

### Claude Code

Install the plugin marketplace package:

```text
/plugin marketplace add yavarb/litco-cursor-plugin
/plugin install litco@litco
```

Sign in from a terminal:

```bash
npx -y github:yavarb/litco-cursor-plugin login --client claude-code --firm acme
```

Or add the stdio server directly with one command:

```bash
claude mcp add litco -- npx -y github:yavarb/litco-cursor-plugin --firm acme
```

### Cursor

1. Install the **LitCo** plugin from the Cursor marketplace, or write `~/.cursor/mcp.json` automatically:
   ```bash
   npx -y github:yavarb/litco-cursor-plugin login --client cursor --firm acme
   npx -y github:yavarb/litco-cursor-plugin mcp config --client cursor --firm acme --write
   ```
2. Reload MCP servers in Cursor (**Settings → Tools & MCP**) and call `litco_whoami`.

### ChatGPT

Print the ready-to-paste remote connector settings for your firm shard:

```bash
npx -y github:yavarb/litco-cursor-plugin mcp config --client chatgpt --firm acme
```

1. In LitCo (`https://acme.litco.ai`), open **Settings → Connections** and create a personal connection token (`lku_…`).
2. In ChatGPT (**Settings → Connectors / Apps → Create custom MCP connector**):
   - **Server URL:** `https://acme.litco.ai/api/mcp`
   - **Transport:** Streamable HTTP (fallback: SSE)
   - **Authentication:** Bearer token using your personal `lku_…` token (each user supplies their own token; never share one personal token across a team).

### Microsoft 365 Copilot / Copilot Studio

Print the connector descriptor and VS Code Copilot config for your firm shard:

```bash
npx -y github:yavarb/litco-cursor-plugin mcp config --client copilot --firm acme
```

- **Microsoft Copilot Studio / Microsoft 365 Copilot:** Go to **Agents → Tools → Add a tool → Model Context Protocol (MCP)**, enter `https://acme.litco.ai/api/mcp` (Streamable HTTP; fallback SSE), and configure `Authorization: Bearer <personal lku_… token>` via a per-user connection reference or Azure Key Vault.
- **VS Code / GitHub Copilot (local stdio):** Run `login`, then paste the generated `vscodeCopilotMcpConfig` block into `.vscode/mcp.json`.

### Any Other MCP Client

```bash
npx -y github:yavarb/litco-cursor-plugin mcp config --client generic --firm acme --json
```

Run `node dist/litco-mcp.mjs` (or `npx -y github:yavarb/litco-cursor-plugin`) as a stdio MCP server after `login`, or pass `LITCO_CONNECTION_TOKEN` in the process environment.

---

## Credentials & Environment Variables

| Variable | What | Scope |
|---|---|---|
| `LITCO_CONNECTION_TOKEN` | Personal connection token, `lku_…` (LitCo → **Settings → Connections**, or saved via `login`) | LitCo Review, LitCo Research, LitCo Files, and Billing, as you, within your firm's policy |
| `LITCO_API_KEY` | Firm API key, `lkf_…`, from your Firm admin | LitCo Research and case-law/statute cite-check only |
| `LITCO_API_BASE_URL` | Your firm's LitCo address (default `https://app.litco.ai`) | Overrides target origin when using env credentials |
| `LITCO_READ_ONLY=1` | Optional. Omits all write tools on **this local install** | Local install only |
| `LITCO_RESEARCH_API_URL` & `LITCO_RESEARCH_API_KEY` | Optional standalone LitCo Research API endpoint and `llx_…` key (strictly origin-isolated from `lku_`/`lkf_`) | Direct Research `/v1/*` routes |

**Never commit a token. Never place a personal `lku_` token in a shared team config:** it would make everyone act as you.

---

## Tools

| Product | Read | Write (direct) |
|---|---|---|
| Identity | `litco_whoami` | — |
| LitCo Research & Cite-Check | `litco_research_search`, `litco_research_citator`, `litco_cite_check`, `litlex_search`, `litlex_get_opinion`, `litlex_citator`, `litlex_resolve_citations`, `litlex_check_quote`, `litlex_statute` | — |
| LitCo Review | `litkit_list_matters`, `litkit_search_documents`, `litkit_get_document`, `litkit_document_text`, `litkit_document_family`, `litkit_list_tags`, `litkit_list_threads`, `litkit_get_thread`, `litkit_list_review_jobs`, `litkit_get_coding` | `litkit_set_coding`, `litkit_tag_document`, `litkit_untag_document`, `litkit_save_note`, `litkit_post_to_thread` |
| LitCo Files | `litspace_list_files`, `litspace_search`, `litspace_read_file` | `litspace_upload_file` |
| Billing | `billing_list_entries`, `billing_search_entries`, `billing_get_entry` | `billing_create_entry`, `billing_update_entry`, `billing_move_entries`, `billing_copy_entry`, `billing_delete_entries`, `billing_undo_change` |

### First-Class Research & Deterministic Cite-Check Tools

- **`litco_research_search`** — Search federal and state court opinions (hybrid or boolean terms-and-connectors with court, jurisdiction level, date, judge, reporter, and treatment filters) or look up U.S. Code / CFR text by citation (`scope: "statute"`, or auto-detected from a USC/CFR cite like `"17 U.S.C. § 107"`).
- **`litco_research_citator`** — Check subsequent appellate history, good-law treatment status, and citing authorities by `opinionId` or directly by reporter `cite` (e.g. `"550 U.S. 544"`). Set `includeAuthorities: true` to also fetch the opinion's table of cited authorities.
- **`litco_cite_check`** — Deterministic verification across **both** published legal authorities (opinions, USC, CFR) **and** your matter's Bates-numbered discovery documents:
  - Verify a single case, statute, or Bates quote+pincite;
  - Pass a mixed batch of up to 25 case, statute, and matter Bates citations in `citations`;
  - Or pass `briefText` / `briefDocumentId` for full-brief deterministic cite-checking.
  - Returns a structured `summary` (`total`, `passed`, `warnings`, `failed`, `unchecked`, `allPassed`) and per-citation `results` with `status`, `resolved`, exact `quoteCheck` (`verified_exact` / `verified_fuzzy` with word diff / `not_found`, plus `pinpointCorrect`), `treatment`, and human-readable `issues`.

With a firm key (`lkf_`), only the LitCo Research tools are registered (and matter Bates / full-brief checks require a personal `lku_` connection token).

A document's responsiveness (Responsive / Not Responsive / Unsure), privilege, and confidentiality are its coding: set or clear them with `litkit_set_coding`. LitCo refuses responsiveness tags through `litkit_tag_document`.

Billing tools work on your own time and expense entries (and everyone's on a matter you administer for billing). Changes affecting more than one entry, deletes, or moves to another matter return a dry-run preview and a `confirm_token` first; call again with that token to apply, and revert any applied change with `billing_undo_change`. A connection pinned to matters cannot reach Billing.

Skills in `skills/` teach connected agents the workflows for Getting Started, LitCo Research, LitCo Review, and LitCo Files.

---

## CLI Commands

```text
litco-mcp [--firm <slug> | --url <https://...>] [--read-only]
                          Run the stdio MCP server
litco-mcp login [--firm <slug> | --url <https://...>] [--client cursor|claude-code|chatgpt|grokbot|other] [--name "…"]
                          Sign in via browser device flow and save a 0600 profile
litco-mcp mcp config [--client claude-desktop|claude-code|cursor|chatgpt|copilot|generic]
                     [--firm <slug> | --url <https://...>] [--json] [--write]
                     [--config-path <file>] [--name <server>] [--command <path>]
                     [--read-only] [--auth-env]
                          Print or safely merge MCP configuration (alias: setup-mcp)
litco-mcp firms           List saved firm profiles
litco-mcp use <firm>      Switch the active firm profile
litco-mcp whoami [--firm <slug> | --url <https://...>]
                          Show who the connection acts as
litco-mcp logout [--firm <slug> | --all]
                          Forget a saved token (revoke it in LitCo too)
```

Multi-firm support: `login --firm acme` saves `https://acme.litco.ai` under profile `acme` in `~/.config/litco/connection.json` without overwriting other firms. Switch with `litco-mcp use <firm>` or pin a session with `--firm <slug>`. A token saved for one origin is never sent to another origin.

---

## Revoking

Revoke a connection in LitCo → **Settings → Connections**. Your Firm admin can revoke any connection, or all of a person's connections, from **Admin → Billing → API keys**.

A connection also stops working automatically if it expires, your password changes, your role no longer allows connections, or your firm disables agent connections.

---

## Develop

```bash
npm install
npm run typecheck && npm test
npm run build        # bundles src/ → dist/litco-mcp.mjs (committed so installs need no build step)
npm run check        # typecheck + test + build + clean dist verification
```

## License

Apache-2.0. See [LICENSE](LICENSE).
