import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import { saveProfile } from "../src/client.js";
import {
  MCP_CONFIG_CLIENTS,
  buildMcpConfig,
  defaultClientConfigPath,
  writeMcpConfig,
} from "../src/mcp-config.js";

const LKU_SECRET = "lku_" + "S".repeat(43);
const LKF_SECRET = "lkf_" + "K".repeat(43);
const LLX_SECRET = "llx_" + "R".repeat(32);

async function tempDir(prefix = "litco-mcp-config-"): Promise<string> {
  return mkdtemp(join(tmpdir(), prefix));
}

describe("mcp config generator across all supported client targets", () => {
  it("generates clean JSON and human setup guides for every client target without leaking secrets", async () => {
    const dir = await tempDir();
    const env: NodeJS.ProcessEnv = {
      XDG_CONFIG_HOME: dir,
      LITCO_CONNECTION_TOKEN: LKU_SECRET,
      LITCO_API_KEY: LKF_SECRET,
      LITCO_RESEARCH_API_KEY: LLX_SECRET,
    };
    await saveProfile(LKU_SECRET, "https://acme.litco.ai", env, "acme");

    for (const client of MCP_CONFIG_CLIENTS) {
      const jsonOut: string[] = [];
      const humanOut: string[] = [];

      const codeJson = await main(["mcp", "config", "--client", client, "--firm", "acme", "--json"], {
        env,
        out: (l) => jsonOut.push(l),
        log: (l) => jsonOut.push(l),
        homeDir: dir,
        platform: "darwin",
      });
      expect(codeJson, client).toBe(0);
      const rawJson = jsonOut.join("\n");
      const parsed = JSON.parse(rawJson) as Record<string, unknown>;
      expect(rawJson, `${client} leaked LKU`).not.toContain(LKU_SECRET);
      expect(rawJson, `${client} leaked LKF`).not.toContain(LKF_SECRET);
      expect(rawJson, `${client} leaked LLX`).not.toContain(LLX_SECRET);

      if (client === "claude-desktop" || client === "claude-code" || client === "cursor" || client === "generic") {
        const servers = parsed.mcpServers as Record<string, { command: string; args: string[]; type?: string }>;
        expect(servers.litco?.command).toBe("npx");
        expect(servers.litco?.args).toEqual(["-y", "github:yavarb/litco-cursor-plugin", "--firm", "acme"]);
        if (client === "cursor") expect(servers.litco?.type).toBe("stdio");
      } else if (client === "chatgpt") {
        expect(parsed.transport).toBe("streamable-http");
        expect(parsed.mcpEndpoint).toBe("https://acme.litco.ai/api/mcp");
        expect(parsed.localStdioConfig).toBeTruthy();
      } else if (client === "copilot") {
        expect(parsed.transport).toBe("streamable-http");
        expect(parsed.mcpEndpoint).toBe("https://acme.litco.ai/api/mcp");
        expect(parsed.copilotStudioConnector).toBeTruthy();
        expect(parsed.vscodeCopilotMcpConfig).toBeTruthy();
      }

      const codeHuman = await main(["setup-mcp", "--client", client, "--firm", "acme"], {
        env,
        out: (l) => humanOut.push(l),
        log: (l) => humanOut.push(l),
        homeDir: dir,
        platform: "darwin",
      });
      expect(codeHuman, client).toBe(0);
      const text = humanOut.join("\n");
      expect(text).toContain("https://acme.litco.ai");
      expect(text).not.toContain(LKU_SECRET);
      expect(text).not.toContain(LKF_SECRET);
      expect(text).not.toContain(LLX_SECRET);
      expect(text).not.toMatch(/LitKit|LitLex|Tempo/);
    }
  });

  it("uses active saved firm profile when neither --firm nor --url is passed, and supports --url, --read-only, --name, --auth-env", async () => {
    const dir = await tempDir();
    const env: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: dir, LITCO_CONNECTION_TOKEN: LKU_SECRET };
    await saveProfile(LKU_SECRET, "https://northstar.litco.ai", env, "northstar");

    const fromActive = await buildMcpConfig({ client: "claude-desktop", env, homeDir: dir, platform: "darwin" });
    expect(fromActive.baseUrl).toBe("https://northstar.litco.ai");
    expect(fromActive.serverEntry.args).toContain("https://northstar.litco.ai");
    expect(JSON.stringify(fromActive)).not.toContain(LKU_SECRET);

    const custom = await buildMcpConfig({
      client: "claude-code",
      url: "https://litco.example.com",
      serverName: "litco-ro",
      command: "/usr/local/bin/litco-mcp",
      readOnly: true,
      authEnv: true,
      env,
      homeDir: dir,
      platform: "darwin",
    });
    expect(custom.serverEntry).toEqual({
      command: "/usr/local/bin/litco-mcp",
      args: ["--url", "https://litco.example.com", "--read-only"],
      env: {
        LITCO_CONNECTION_TOKEN: "${LITCO_CONNECTION_TOKEN}",
        LITCO_READ_ONLY: "1",
      },
    });
    expect(custom.cliCommand).toContain("claude mcp add litco-ro");
    expect(custom.cliCommand).not.toContain(LKU_SECRET);
  });

  it("resolves OS-specific default paths for Claude Desktop, Cursor, and Claude Code", () => {
    expect(defaultClientConfigPath("claude-desktop", { platform: "darwin", homeDir: "/Users/test" })).toBe(
      "/Users/test/Library/Application Support/Claude/claude_desktop_config.json",
    );
    expect(
      defaultClientConfigPath("claude-desktop", {
        platform: "win32",
        homeDir: "C:\\Users\\test",
        env: { APPDATA: "C:\\Users\\test\\AppData\\Roaming" },
      }),
    ).toContain("claude_desktop_config.json");
    expect(defaultClientConfigPath("claude-desktop", { platform: "linux", homeDir: "/home/test", env: {} })).toBe(
      "/home/test/.config/Claude/claude_desktop_config.json",
    );
    expect(defaultClientConfigPath("cursor", { platform: "darwin", homeDir: "/Users/test" })).toBe(
      "/Users/test/.cursor/mcp.json",
    );
    expect(defaultClientConfigPath("claude-code", { platform: "darwin", homeDir: "/Users/test" })).toBe(
      "/Users/test/.claude.json",
    );
    expect(defaultClientConfigPath("chatgpt", { platform: "darwin", homeDir: "/Users/test" })).toBeUndefined();
    expect(defaultClientConfigPath("copilot", { platform: "darwin", homeDir: "/Users/test" })).toBeUndefined();
  });
});

describe("safe non-destructive --write merge", () => {
  it("merges into an existing Claude Desktop config preserving sibling servers and top-level keys", async () => {
    const home = await tempDir("litco-home-");
    const target = defaultClientConfigPath("claude-desktop", { platform: "darwin", homeDir: home })!;
    const out: string[] = [];

    // First write creates the file and parent directories
    const code1 = await main(["mcp", "config", "--client", "claude-desktop", "--firm", "acme", "--write"], {
      env: { XDG_CONFIG_HOME: home, LITCO_CONNECTION_TOKEN: LKU_SECRET },
      homeDir: home,
      platform: "darwin",
      out: (l) => out.push(l),
      log: (l) => out.push(l),
    });
    expect(code1).toBe(0);
    const created = JSON.parse(await readFile(target, "utf8"));
    expect(created.mcpServers.litco.args).toEqual(["-y", "github:yavarb/litco-cursor-plugin", "--firm", "acme"]);

    // Add unrelated keys and a sibling MCP server, then run --write again for another server name / update
    await writeFile(
      target,
      JSON.stringify(
        {
          theme: "dark",
          mcpServers: {
            existingTool: { command: "node", args: ["other.js"] },
            litco: { command: "old", args: [] },
          },
        },
        null,
        2,
      ) + "\n",
      "utf8",
    );

    const code2 = await main(["mcp", "config", "--client", "claude-desktop", "--firm", "beta", "--write"], {
      env: { XDG_CONFIG_HOME: home, LITCO_CONNECTION_TOKEN: LKU_SECRET },
      homeDir: home,
      platform: "darwin",
      out: () => {},
      log: () => {},
    });
    expect(code2).toBe(0);
    const mergedRaw = await readFile(target, "utf8");
    expect(mergedRaw).not.toContain(LKU_SECRET);
    const merged = JSON.parse(mergedRaw);
    expect(merged.theme).toBe("dark");
    expect(merged.mcpServers.existingTool).toEqual({ command: "node", args: ["other.js"] });
    expect(merged.mcpServers.litco.args).toEqual(["-y", "github:yavarb/litco-cursor-plugin", "--firm", "beta"]);
  });

  it("refuses to overwrite malformed JSON or non-object mcpServers files", async () => {
    const dir = await tempDir();
    const corrupt = join(dir, "bad.json");
    await writeFile(corrupt, "{ not valid json", "utf8");
    await expect(writeMcpConfig(corrupt, "litco", { command: "npx", args: [] })).rejects.toThrow(/not valid JSON/);
    expect(await readFile(corrupt, "utf8")).toBe("{ not valid json");

    const badShape = join(dir, "array-servers.json");
    await writeFile(badShape, JSON.stringify({ mcpServers: [] }), "utf8");
    await expect(writeMcpConfig(badShape, "litco", { command: "npx", args: [] })).rejects.toThrow(/not a JSON object/);
  });

  it("rejects --write without --config-path for remote-only clients and invalid flags cleanly", async () => {
    const errs: string[] = [];
    expect(
      await main(["mcp", "config", "--client", "chatgpt", "--write"], {
        env: {},
        log: (l) => errs.push(l),
        out: (l) => errs.push(l),
      }),
    ).toBe(1);
    expect(errs.at(-1)).toMatch(/connector UI/);

    expect(
      await main(["mcp", "config", "--client", "unknown-client"], {
        env: {},
        log: (l) => errs.push(l),
        out: (l) => errs.push(l),
      }),
    ).toBe(1);
    expect(errs.at(-1)).toMatch(/--client must be one of/);

    expect(
      await main(["mcp", "config", "--firm", "acme", "--url", "https://acme.litco.ai"], {
        env: {},
        log: (l) => errs.push(l),
        out: (l) => errs.push(l),
      }),
    ).toBe(1);
    expect(errs.at(-1)).toMatch(/not both/);

    expect(
      await main(["mcp"], {
        env: {},
        log: (l) => errs.push(l),
        out: (l) => errs.push(l),
      }),
    ).toBe(1);
    expect(errs.at(-1)).toMatch(/Usage: litco-mcp mcp config/);
  });
});
