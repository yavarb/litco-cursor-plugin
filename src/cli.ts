// litco-mcp — the LitCo agent connector.
//
//   litco-mcp [--firm <slug> | --url <https://...>] [--read-only]
//                               run the stdio MCP server (what Cursor / Claude Code / Claude Desktop start)
//   litco-mcp login [--firm <slug> | --url <https://...>] [--client cursor|claude-code|chatgpt|grokbot|other] [--name "…"]
//   litco-mcp mcp config [--client claude-desktop|claude-code|cursor|chatgpt|copilot|generic]
//                        [--firm <slug> | --url <https://...>] [--json] [--write] [--config-path <file>]
//                        [--name <server>] [--command <path>] [--read-only] [--auth-env]
//   litco-mcp setup-mcp [...]   alias for `mcp config`
//   litco-mcp firms             list saved firm profiles
//   litco-mcp use <firm>        switch the active firm profile
//   litco-mcp logout [--firm <slug> | --all]
//                               forget a saved connection token (revoke it in LitCo too)
//   litco-mcp whoami [--firm <slug> | --url <https://...>]
//                               show who the connection acts as
//
// Env: LITCO_CONNECTION_TOKEN (lku_…) or LITCO_API_KEY (lkf_…, LitCo Research only),
// LITCO_API_BASE_URL (overrides the active profile's saved address; default https://app.litco.ai),
// LITCO_READ_ONLY=1, and optional LITCO_RESEARCH_API_URL + LITCO_RESEARCH_API_KEY (llx_…).
// stdout belongs to the MCP protocol in server mode: messages go to stderr.

import { hostname } from "node:os";
import {
  ConfigError,
  LitcoClient,
  ResearchApiClient,
  clearCredential,
  listProfiles,
  removeProfile,
  resolveBaseUrl,
  resolveConnection,
  resolveResearchApiConfig,
  useProfile,
  validateFirmSlug,
} from "./client.js";
import { CLIENT_IDS, login, type ClientId } from "./login.js";
import {
  MCP_CONFIG_CLIENTS,
  buildMcpConfig,
  formatMcpConfigOutput,
  validateMcpConfigClient,
  writeMcpConfig,
} from "./mcp-config.js";
import { serve } from "./mcp-server.js";

const stdoutLog = (line: string) => process.stdout.write(line + "\n");
const stderrLog = (line: string) => process.stderr.write(line + "\n");

const USAGE = [
  "LitCo MCP connector (litco-mcp)",
  "",
  "Commands:",
  "  litco-mcp [--firm <slug> | --url <https://...>] [--read-only]",
  "      Run the stdio MCP server.",
  "  litco-mcp login [--firm <slug> | --url <https://...>] [--client cursor|claude-code|chatgpt|grokbot|other] [--name \"…\"]",
  "      Sign in with your browser and save an origin-bound 0600 connection token.",
  `  litco-mcp mcp config [--client ${MCP_CONFIG_CLIENTS.join("|")}] [--firm <slug> | --url <https://...>] [--json] [--write] [--config-path <file>] [--read-only] [--auth-env]`,
  "      Generate (or safely merge with --write) MCP configuration for any client. Alias: setup-mcp.",
  "  litco-mcp firms",
  "      List saved firm profiles.",
  "  litco-mcp use <firm>",
  "      Switch the active firm profile.",
  "  litco-mcp whoami [--firm <slug> | --url <https://...>]",
  "      Show who the connection acts as.",
  "  litco-mcp logout [--firm <slug> | --all]",
  "      Forget a saved token (revoke it in LitCo → Settings → Connections too).",
].join("\n");

function flag(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === name) {
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new ConfigError(`${name} requires a value.`);
      }
      return next;
    }
    if (arg.startsWith(`${name}=`)) {
      const value = arg.slice(name.length + 1);
      if (!value) throw new ConfigError(`${name} requires a value.`);
      return value;
    }
  }
  return undefined;
}

export interface MainOptions {
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
  out?: (line: string) => void;
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  serveImpl?: typeof serve;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export async function main(argv: string[] = process.argv.slice(2), opts: MainOptions = {}): Promise<number> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? stderrLog;
  const out = opts.out ?? opts.log ?? stdoutLog;
  if (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    out(USAGE);
    return 0;
  }
  const [cmd = "serve", ...rest] = argv[0]?.startsWith("--") ? ["serve", ...argv] : argv;
  try {
    if (cmd === "mcp" || cmd === "setup-mcp") {
      const configArgs = cmd === "mcp" ? (rest[0] === "config" ? rest.slice(1) : null) : rest;
      if (!configArgs) {
        throw new ConfigError(
          `Usage: litco-mcp mcp config [--client ${MCP_CONFIG_CLIENTS.join("|")}] [--firm <slug> | --url <https://...>] [--json] [--write]`,
        );
      }
      const client = validateMcpConfigClient(flag(configArgs, "--client") ?? "generic");
      const firm = flag(configArgs, "--firm");
      const url = flag(configArgs, "--url");
      const serverName = flag(configArgs, "--name");
      const command = flag(configArgs, "--command");
      const configPathFlag = flag(configArgs, "--config-path");
      const jsonMode = configArgs.includes("--json");
      const writeMode = configArgs.includes("--write");
      const readOnly = configArgs.includes("--read-only") || env.LITCO_READ_ONLY === "1";
      const authEnv = configArgs.includes("--auth-env");

      const generated = await buildMcpConfig({
        client,
        firm,
        url,
        serverName,
        command,
        readOnly,
        authEnv,
        env,
        platform: opts.platform,
        homeDir: opts.homeDir,
      });

      let writtenTo: string | undefined;
      if (writeMode) {
        const targetPath = configPathFlag ?? generated.defaultConfigPath;
        if (!targetPath) {
          throw new ConfigError(
            client === "chatgpt" || client === "copilot"
              ? `--write is only for local desktop/IDE config files; ${client} is configured via its connector UI using the printed endpoint (or pass --config-path <file> to save a local stdio config).`
              : `--write for --client ${client} requires --config-path <file>.`,
          );
        }
        const saved = await writeMcpConfig(targetPath, generated.serverName, generated.serverEntry);
        writtenTo = saved.path;
      }

      out(formatMcpConfigOutput(generated, { json: jsonMode, writtenTo }));
      return 0;
    }
    if (cmd === "login") {
      const firm = flag(rest, "--firm");
      const url = flag(rest, "--url");
      const baseUrl = resolveBaseUrl(env, { firm, baseUrl: url });
      const profile = firm !== undefined ? validateFirmSlug(firm) : undefined;
      const client = (flag(rest, "--client") ?? "other") as ClientId;
      if (!CLIENT_IDS.includes(client)) throw new ConfigError(`--client must be one of ${CLIENT_IDS.join(", ")}`);
      const name = flag(rest, "--name") ?? `${client} on ${hostname()}`;
      const r = await login({
        baseUrl,
        clientId: client,
        clientName: name,
        profile,
        env,
        log,
        fetchImpl: opts.fetchImpl,
        sleepImpl: opts.sleepImpl,
      });
      const scopePart = r.scope ? ` (${r.scope})` : "";
      log(`Connected to ${r.baseUrl} as "${r.profile}"${scopePart}. Token saved to ${r.savedTo}.`);
      return 0;
    }
    if (cmd === "firms") {
      const profiles = await listProfiles(env);
      if (profiles.length === 0) {
        log("No saved firms. Run `litco-mcp login --firm <slug>` or `litco-mcp login --url <https://...>`.");
        return 0;
      }
      for (const p of profiles) {
        log(`${p.active ? "*" : " "} ${p.name}  ${p.baseUrl}`);
      }
      return 0;
    }
    if (cmd === "use") {
      const target = rest[0];
      if (!target || target.startsWith("--")) throw new ConfigError("Usage: litco-mcp use <firm>");
      const switched = await useProfile(target, env);
      log(`Switched active firm to "${switched.name}" (${switched.baseUrl}).`);
      return 0;
    }
    if (cmd === "logout") {
      if (rest.includes("--all")) {
        await clearCredential(env);
        log("Forgot all saved tokens. Revoke the connections in LitCo → Settings → Connections to stop them everywhere.");
        return 0;
      }
      const firm = flag(rest, "--firm") ?? (rest[0] && !rest[0].startsWith("--") ? rest[0] : undefined);
      const removed = await removeProfile(firm, env);
      if (!removed.removed) {
        log("No saved token to forget.");
      } else if (removed.nextActive) {
        log(
          `Forgot the saved token for "${removed.removed}" (${removed.baseUrl}). Active firm is now "${removed.nextActive}". Revoke the connection in LitCo → Settings → Connections to stop it everywhere.`,
        );
      } else {
        log("Forgot the saved token. Revoke the connection in LitCo → Settings → Connections to stop it everywhere.");
      }
      return 0;
    }
    if (cmd !== "whoami" && cmd !== "serve") {
      throw new ConfigError(`Unknown command: ${cmd}`);
    }
    const firm = flag(rest, "--firm");
    const url = flag(rest, "--url");
    const conn = await resolveConnection(env, { firm, baseUrl: url });
    if (!conn) {
      const hint = firm ? `litco-mcp login --firm ${firm}` : url ? `litco-mcp login --url ${url}` : "litco-mcp login";
      throw new ConfigError(
        `No LitCo credential. Set LITCO_CONNECTION_TOKEN (from LitCo → Settings → Connections) or run \`${hint}\`.`,
      );
    }
    const client = new LitcoClient(conn.baseUrl, conn.credential, opts.fetchImpl);
    if (cmd === "whoami") {
      log(JSON.stringify(await client.request("/api/me"), null, 2));
      return 0;
    }
    const readOnly = env.LITCO_READ_ONLY === "1" || rest.includes("--read-only");
    const researchCfg = resolveResearchApiConfig(env);
    const researchApi = researchCfg ? new ResearchApiClient(researchCfg, opts.fetchImpl) : undefined;
    await (opts.serveImpl ?? serve)(client, { readOnly, ...(researchApi ? { researchApi } : {}) });
    return -1; // keep running; the transport owns the process
  } catch (e) {
    log(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

const isEntry = process.argv[1] && /(?:litco-mcp|litco)(\.mjs)?$|cli\.(ts|js)$/.test(process.argv[1]);
if (isEntry) {
  void main().then((code) => {
    if (code >= 0) process.exit(code);
  });
}
