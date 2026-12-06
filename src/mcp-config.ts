// One-command MCP client config generator (`litco-mcp mcp config` / `setup-mcp`).
//
// Produces ready-to-paste MCP server configs and connector guides for
// Claude Desktop, Claude Code, Cursor, ChatGPT, Microsoft 365 Copilot /
// Copilot Studio, and generic MCP clients.
//
// Security invariant: never reads, prints, logs, or writes any bearer token
// (`lku_…`, `lkf_…`, `llx_…`). Local stdio configs authenticate via the 0600
// credentials file written by `litco-mcp login` (or an explicit safe env
// reference `${LITCO_CONNECTION_TOKEN}` when `--auth-env` is opted in).

import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  ConfigError,
  DEFAULT_BASE_URL,
  getActiveProfileSummary,
  normalizeBaseUrl,
  resolveBaseUrl,
  validateFirmSlug,
} from "./client.js";

export const MCP_CONFIG_CLIENTS = [
  "claude-desktop",
  "claude-code",
  "cursor",
  "chatgpt",
  "copilot",
  "generic",
] as const;

export type McpConfigClient = (typeof MCP_CONFIG_CLIENTS)[number];

const SERVER_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const DEFAULT_NPX_PACKAGE = "github:yavarb/litco-cursor-plugin";

export function validateMcpConfigClient(raw: string): McpConfigClient {
  const normalized = raw.trim().toLowerCase();
  if ((MCP_CONFIG_CLIENTS as readonly string[]).includes(normalized)) {
    return normalized as McpConfigClient;
  }
  throw new ConfigError(`--client must be one of ${MCP_CONFIG_CLIENTS.join(", ")}.`);
}

export function validateServerName(raw: string): string {
  const trimmed = raw.trim();
  if (!SERVER_NAME_RE.test(trimmed)) {
    throw new ConfigError("Server name must be 1–64 letters, digits, underscores, or hyphens.");
  }
  return trimmed;
}

export interface StdioServerEntry {
  type?: "stdio";
  command: string;
  args: string[];
  env?: Record<string, string>;
}

export interface BuildMcpConfigOptions {
  client: McpConfigClient;
  firm?: string;
  url?: string;
  readOnly?: boolean;
  serverName?: string;
  command?: string;
  authEnv?: boolean;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export interface GeneratedMcpConfig {
  client: McpConfigClient;
  transport: "stdio" | "streamable-http";
  serverName: string;
  baseUrl: string;
  firm?: string;
  readOnly: boolean;
  writable: boolean;
  defaultConfigPath?: string;
  cliCommand?: string;
  loginCommand: string;
  config: Record<string, unknown>;
  serverEntry: StdioServerEntry;
  instructions: string[];
}

export function defaultClientConfigPath(
  client: McpConfigClient,
  opts: { platform?: NodeJS.Platform; homeDir?: string; env?: NodeJS.ProcessEnv } = {},
): string | undefined {
  const platform = opts.platform ?? process.platform;
  const home = opts.homeDir ?? homedir();
  const env = opts.env ?? process.env;

  if (client === "claude-desktop") {
    if (platform === "darwin") {
      return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
    }
    if (platform === "win32") {
      const appData = env.APPDATA?.trim() || join(home, "AppData", "Roaming");
      return join(appData, "Claude", "claude_desktop_config.json");
    }
    const xdg = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
    return join(xdg, "Claude", "claude_desktop_config.json");
  }
  if (client === "cursor") {
    return join(home, ".cursor", "mcp.json");
  }
  if (client === "claude-code") {
    return join(home, ".claude.json");
  }
  return undefined;
}

function buildLoginCommand(client: McpConfigClient, firm?: string, url?: string): string {
  const loginClient =
    client === "cursor"
      ? "cursor"
      : client === "claude-code"
        ? "claude-code"
        : client === "chatgpt"
          ? "chatgpt"
          : "other";
  const parts = ["npx", "-y", DEFAULT_NPX_PACKAGE, "login", "--client", loginClient];
  if (client === "claude-desktop") parts.push("--name", '"Claude Desktop"');
  else if (client === "copilot") parts.push("--name", '"Microsoft 365 Copilot"');
  if (firm) parts.push("--firm", firm);
  else if (url) parts.push("--url", url);
  return parts.join(" ");
}

export async function buildMcpConfig(opts: BuildMcpConfigOptions): Promise<GeneratedMcpConfig> {
  const env = opts.env ?? process.env;
  const serverName = validateServerName(opts.serverName ?? "litco");
  const readOnly = Boolean(opts.readOnly);

  // Validate mutually exclusive --firm / --url first.
  if (opts.firm !== undefined && opts.url !== undefined) {
    throw new ConfigError("Pass either --firm or --url, not both.");
  }

  let firm: string | undefined;
  let explicitUrl: string | undefined;
  let baseUrl: string;

  if (opts.firm !== undefined) {
    firm = validateFirmSlug(opts.firm);
    baseUrl = resolveBaseUrl(env, { firm });
  } else if (opts.url !== undefined) {
    explicitUrl = normalizeBaseUrl(opts.url, "--url");
    baseUrl = explicitUrl;
  } else {
    const active = await getActiveProfileSummary(env);
    baseUrl = resolveBaseUrl(env, { fallback: active?.baseUrl ?? DEFAULT_BASE_URL });
    if (active && baseUrl === active.baseUrl && /^[a-z0-9][a-z0-9-]{0,62}$/.test(active.name)) {
      firm = active.name;
    }
  }

  const serverArgs: string[] = [];
  let command: string;
  if (opts.command) {
    const trimmedCmd = opts.command.trim();
    if (!trimmedCmd) throw new ConfigError("--command requires a non-empty executable path.");
    command = trimmedCmd;
  } else {
    command = "npx";
    serverArgs.push("-y", DEFAULT_NPX_PACKAGE);
  }

  if (opts.firm !== undefined && firm) {
    serverArgs.push("--firm", firm);
  } else if (explicitUrl) {
    serverArgs.push("--url", explicitUrl);
  } else if (baseUrl !== DEFAULT_BASE_URL) {
    serverArgs.push("--url", baseUrl);
  }
  if (readOnly) {
    serverArgs.push("--read-only");
  }

  const entryEnv: Record<string, string> = {};
  if (opts.authEnv) {
    // Safe env reference placeholder only — NEVER interpolate a live secret.
    entryEnv.LITCO_CONNECTION_TOKEN = "${LITCO_CONNECTION_TOKEN}";
  }
  if (readOnly) {
    entryEnv.LITCO_READ_ONLY = "1";
  }

  const serverEntry: StdioServerEntry = {
    ...(opts.client === "cursor" ? { type: "stdio" as const } : {}),
    command,
    args: serverArgs,
    ...(Object.keys(entryEnv).length > 0 ? { env: entryEnv } : {}),
  };

  const stdioConfig = { mcpServers: { [serverName]: serverEntry } };
  const loginCommand = buildLoginCommand(opts.client, opts.firm ? firm : undefined, explicitUrl);
  const defaultConfigPath = defaultClientConfigPath(opts.client, {
    platform: opts.platform,
    homeDir: opts.homeDir,
    env,
  });

  if (opts.client === "claude-desktop") {
    return {
      client: "claude-desktop",
      transport: "stdio",
      serverName,
      baseUrl,
      ...(firm ? { firm } : {}),
      readOnly,
      writable: true,
      defaultConfigPath,
      loginCommand,
      config: stdioConfig,
      serverEntry,
      instructions: [
        `1. Sign in once from your terminal (saves an origin-bound 0600 token to ~/.config/litco/connection.json):`,
        `   ${loginCommand}`,
        `2. Merge the config below into ${defaultConfigPath} (or run this command with --write).`,
        `3. Quit and reopen Claude Desktop. Call litco_whoami to confirm your matters and research access.`,
      ],
    };
  }

  if (opts.client === "claude-code") {
    const envArgs = opts.authEnv ? ' -e LITCO_CONNECTION_TOKEN="${LITCO_CONNECTION_TOKEN}"' : "";
    const cliCommand = `claude mcp add ${serverName}${envArgs} -- ${command} ${serverArgs.join(" ")}`.trim();
    return {
      client: "claude-code",
      transport: "stdio",
      serverName,
      baseUrl,
      ...(firm ? { firm } : {}),
      readOnly,
      writable: true,
      defaultConfigPath,
      cliCommand,
      loginCommand,
      config: stdioConfig,
      serverEntry,
      instructions: [
        `1. Sign in once from your terminal:`,
        `   ${loginCommand}`,
        `2. Register the MCP server in Claude Code:`,
        `   ${cliCommand}`,
        `   (Or run this command with --write to merge into ${defaultConfigPath}.)`,
        `3. Restart Claude Code and call litco_whoami to verify.`,
      ],
    };
  }

  if (opts.client === "cursor") {
    return {
      client: "cursor",
      transport: "stdio",
      serverName,
      baseUrl,
      ...(firm ? { firm } : {}),
      readOnly,
      writable: true,
      defaultConfigPath,
      loginCommand,
      config: stdioConfig,
      serverEntry,
      instructions: [
        `1. Sign in once from your terminal:`,
        `   ${loginCommand}`,
        `2. Merge the config below into ${defaultConfigPath} (or run this command with --write).`,
        `3. Reload MCP servers in Cursor (Settings → Tools & MCP) and call litco_whoami.`,
      ],
    };
  }

  if (opts.client === "chatgpt") {
    const mcpEndpoint = `${baseUrl}/api/mcp`;
    const connectorConfig = {
      client: "chatgpt",
      serverName,
      transport: "streamable-http",
      fallbackTransport: "sse",
      baseUrl,
      mcpEndpoint,
      authentication: {
        type: "bearer",
        header: "Authorization",
        scheme: "Bearer",
        tokenSource: "LitCo → Settings → Connections (personal lku_… token; never share a personal token across users)",
        envReference: "${LITCO_CONNECTION_TOKEN}",
      },
      readOnly,
      localStdioConfig: stdioConfig,
    };
    return {
      client: "chatgpt",
      transport: "streamable-http",
      serverName,
      baseUrl,
      ...(firm ? { firm } : {}),
      readOnly,
      writable: false,
      loginCommand,
      config: connectorConfig,
      serverEntry,
      instructions: [
        `1. In LitCo (${baseUrl}), open Settings → Connections and create a personal connection token (lku_…) scoped to your matters and LitCo Research.`,
        `2. In ChatGPT (Settings → Connectors / Apps → Create custom MCP connector):`,
        `   - Name: LitCo (${serverName})`,
        `   - MCP Server URL: ${mcpEndpoint}`,
        `   - Transport: Streamable HTTP (fallback: SSE)`,
        `   - Authentication: Bearer token (paste your personal lku_… token into ChatGPT's encrypted credential field; never commit it to files or prompts).`,
        `3. For local CLI / desktop MCP proxy setups, use the localStdioConfig block after running: ${loginCommand}`,
      ],
    };
  }

  if (opts.client === "copilot") {
    const mcpEndpoint = `${baseUrl}/api/mcp`;
    const copilotConfig = {
      client: "copilot",
      serverName,
      transport: "streamable-http",
      fallbackTransport: "sse",
      baseUrl,
      mcpEndpoint,
      authentication: {
        type: "api-key-header",
        header: "Authorization",
        prefix: "Bearer ",
        secretStore: "Store each user's personal lku_… connection token in Power Platform / Azure Key Vault; never share one personal token firm-wide.",
        envReference: "${LITCO_CONNECTION_TOKEN}",
      },
      readOnly,
      copilotStudioConnector: {
        name: serverName,
        description: "LitCo unified MCP — matter evidence (LitCo Review & Files), verified case-law research, and deterministic cite-checking.",
        endpoint: mcpEndpoint,
        transport: "streamable-http",
      },
      vscodeCopilotMcpConfig: {
        servers: {
          [serverName]: {
            type: "stdio",
            command,
            args: serverArgs,
            ...(Object.keys(entryEnv).length > 0 ? { env: entryEnv } : {}),
          },
        },
      },
    };
    return {
      client: "copilot",
      transport: "streamable-http",
      serverName,
      baseUrl,
      ...(firm ? { firm } : {}),
      readOnly,
      writable: false,
      loginCommand,
      config: copilotConfig,
      serverEntry,
      instructions: [
        `1. Microsoft Copilot Studio / Microsoft 365 Copilot (remote MCP connector):`,
        `   - Open Copilot Studio → Agents → Tools → Add a tool → Model Context Protocol (MCP).`,
        `   - Server URL: ${mcpEndpoint} (Streamable HTTP; fallback SSE).`,
        `   - Auth: Authorization header ("Bearer <personal lku_… token>") via per-user connection reference or Azure Key Vault.`,
        `2. VS Code / GitHub Copilot local MCP (.vscode/mcp.json):`,
        `   - Run: ${loginCommand}`,
        `   - Paste the vscodeCopilotMcpConfig block into .vscode/mcp.json.`,
      ],
    };
  }

  // generic
  return {
    client: "generic",
    transport: "stdio",
    serverName,
    baseUrl,
    ...(firm ? { firm } : {}),
    readOnly,
    writable: false,
    loginCommand,
    config: stdioConfig,
    serverEntry,
    instructions: [
      `1. Sign in once from your terminal:`,
      `   ${loginCommand}`,
      `2. Paste the mcpServers block below into your MCP client configuration (or pass --write --config-path <file>).`,
      `3. Call litco_whoami to verify your connection, matters, and research access.`,
    ],
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

/**
 * Safely merge one server entry into `<targetPath>` under `mcpServers[serverName]`.
 * Preserves all existing top-level keys and sibling `mcpServers` entries,
 * refuses malformed JSON without clobbering, and writes atomically via rename.
 */
export async function writeMcpConfig(
  targetPath: string,
  serverName: string,
  serverEntry: StdioServerEntry,
): Promise<{ path: string; created: boolean; serverName: string }> {
  const safeName = validateServerName(serverName);
  let root: Record<string, unknown> = {};
  let created = false;

  try {
    const raw = await readFile(targetPath, "utf8");
    if (raw.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new ConfigError(`Refusing to overwrite ${targetPath}: existing file is not valid JSON.`);
      }
      if (!isPlainObject(parsed)) {
        throw new ConfigError(`Refusing to overwrite ${targetPath}: expected a JSON object at top level.`);
      }
      root = parsed;
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      created = true;
    } else {
      throw err;
    }
  }

  const existingServers = root.mcpServers;
  if (existingServers !== undefined && !isPlainObject(existingServers)) {
    throw new ConfigError(`Refusing to overwrite ${targetPath}: existing "mcpServers" field is not a JSON object.`);
  }

  const nextServers: Record<string, unknown> = {
    ...(existingServers as Record<string, unknown> | undefined),
    [safeName]: serverEntry,
  };
  const nextRoot: Record<string, unknown> = {
    ...root,
    mcpServers: nextServers,
  };

  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tmpPath = join(dir, `.litco-mcp-config-${randomBytes(8).toString("hex")}.tmp`);
  try {
    await writeFile(tmpPath, JSON.stringify(nextRoot, null, 2) + "\n", "utf8");
    await rename(tmpPath, targetPath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }

  return { path: targetPath, created, serverName: safeName };
}

export function formatMcpConfigOutput(
  result: GeneratedMcpConfig,
  opts: { json?: boolean; writtenTo?: string } = {},
): string {
  if (opts.json) {
    return JSON.stringify(result.config, null, 2);
  }
  const lines: string[] = [
    `LitCo MCP setup — ${result.client} (${result.baseUrl})`,
    "",
    ...result.instructions,
  ];
  if (result.cliCommand) {
    lines.push("", "Quick CLI command:", `  ${result.cliCommand}`);
  }
  lines.push("", "Configuration:", JSON.stringify(result.config, null, 2));
  if (opts.writtenTo) {
    lines.push("", `Merged "${result.serverName}" into ${opts.writtenTo} (existing entries preserved).`);
  }
  return lines.join("\n");
}
