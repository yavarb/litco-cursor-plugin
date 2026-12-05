// litco-mcp — the LitCo agent connector.
//
//   litco-mcp [--firm <slug> | --url <https://...>] [--read-only]
//                               run the stdio MCP server (what Cursor / Claude Code start)
//   litco-mcp login [--firm <slug> | --url <https://...>] [--client cursor|claude-code|grokbot|other] [--name "…"]
//   litco-mcp firms             list saved firm profiles
//   litco-mcp use <firm>        switch the active firm profile
//   litco-mcp logout [--firm <slug> | --all]
//                               forget a saved connection token (revoke it in LitCo too)
//   litco-mcp whoami [--firm <slug> | --url <https://...>]
//                               show who the connection acts as
//
// Env: LITCO_CONNECTION_TOKEN (lku_…) or LITCO_API_KEY (lkf_…, LitCo Research only),
// LITCO_API_BASE_URL (overrides the active profile's saved address; default https://app.litco.ai),
// LITCO_READ_ONLY=1.
// stdout belongs to the MCP protocol in server mode: messages go to stderr.

import { hostname } from "node:os";
import {
  ConfigError,
  LitcoClient,
  clearCredential,
  listProfiles,
  removeProfile,
  resolveBaseUrl,
  resolveConnection,
  useProfile,
  validateFirmSlug,
} from "./client.js";
import { CLIENT_IDS, login, type ClientId } from "./login.js";
import { serve } from "./mcp-server.js";

const stderrLog = (line: string) => process.stderr.write(line + "\n");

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
  fetchImpl?: typeof fetch;
  sleepImpl?: (ms: number) => Promise<void>;
  serveImpl?: typeof serve;
}

export async function main(argv: string[] = process.argv.slice(2), opts: MainOptions = {}): Promise<number> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? stderrLog;
  const [cmd = "serve", ...rest] = argv[0]?.startsWith("--") ? ["serve", ...argv] : argv;
  try {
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
    await (opts.serveImpl ?? serve)(client, { readOnly });
    return -1; // keep running; the transport owns the process
  } catch (e) {
    log(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

const isEntry = process.argv[1] && /litco-mcp(\.mjs)?$|cli\.(ts|js)$/.test(process.argv[1]);
if (isEntry) {
  void main().then((code) => {
    if (code >= 0) process.exit(code);
  });
}
