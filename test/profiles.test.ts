import { chmod, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { main } from "../src/cli.js";
import {
  ConfigError,
  DEFAULT_BASE_URL,
  LitcoClient,
  credentialsPath,
  firmBaseUrl,
  listProfiles,
  normalizeBaseUrl,
  profileNameFromBaseUrl,
  removeProfile,
  resolveBaseUrl,
  resolveConnection,
  resolveCredential,
  saveCredential,
  saveProfile,
  useProfile,
  validateFirmSlug,
} from "../src/client.js";

const LKU_ACME = "lku_" + "A".repeat(43);
const LKU_BETA = "lku_" + "B".repeat(43);
const LKU_INST = "lku_" + "C".repeat(43);
const LKU_ENV = "lku_" + "E".repeat(43);

async function tempEnv(): Promise<NodeJS.ProcessEnv> {
  const dir = await mkdtemp(join(tmpdir(), "litco-profiles-"));
  return { XDG_CONFIG_HOME: dir };
}

function deviceFlowFetch(token: string, seenUrls: string[]): typeof fetch {
  let step = 0;
  return (async (url: string) => {
    seenUrls.push(String(url));
    step += 1;
    if (step === 1) {
      return new Response(
        JSON.stringify({
          device_code: "lkud_test",
          user_code: "BCDF-GHJK",
          verification_uri_complete: `${new URL(String(url)).origin}/connect/agent?code=BCDF-GHJK`,
          interval: 1,
          expires_in: 60,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(
      JSON.stringify({ access_token: token, token_type: "Bearer", scope: "litkit litlex", expires_in: 3600 }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as unknown as typeof fetch;
}

describe("firm slug and URL validation", () => {
  it("accepts valid firm slugs and resolves them to https://<slug>.litco.ai", () => {
    expect(validateFirmSlug("a")).toBe("a");
    expect(validateFirmSlug("acme")).toBe("acme");
    expect(validateFirmSlug("acme-law-01")).toBe("acme-law-01");
    expect(validateFirmSlug("0firm")).toBe("0firm");
    expect(validateFirmSlug("a" + "b".repeat(62))).toBe("a" + "b".repeat(62));
    expect(firmBaseUrl("acme")).toBe("https://acme.litco.ai");
  });

  it("rejects invalid or unsafe firm slugs", () => {
    for (const bad of [
      "",
      "   ",
      "-acme",
      "Acme",
      "acme.evil.com",
      "acme/evil",
      "acme@evil.com",
      "acme:8080",
      "acme?x=1",
      "acme#frag",
      "acme_law",
      "acme law",
      "../app",
      "a".repeat(64),
    ]) {
      expect(() => validateFirmSlug(bad), bad).toThrow(ConfigError);
    }
  });

  it("validates URLs: https required except localhost/127.0.0.1/::1, no embedded credentials", () => {
    expect(normalizeBaseUrl("https://ACME.litco.ai:443/some/path")).toBe("https://acme.litco.ai");
    expect(normalizeBaseUrl("https://acme.inst.litco.ai/")).toBe("https://acme.inst.litco.ai");
    expect(normalizeBaseUrl("http://localhost:3000")).toBe("http://localhost:3000");
    expect(normalizeBaseUrl("http://127.0.0.1:4000")).toBe("http://127.0.0.1:4000");
    expect(normalizeBaseUrl("http://[::1]:3000")).toBe("http://[::1]:3000");

    expect(() => normalizeBaseUrl("http://acme.litco.ai")).toThrow(ConfigError);
    expect(() => normalizeBaseUrl("ftp://acme.litco.ai")).toThrow(ConfigError);
    expect(() => normalizeBaseUrl("not-a-url")).toThrow(ConfigError);
    expect(() => normalizeBaseUrl("https://user:pass@acme.litco.ai")).toThrow(ConfigError);
  });

  it("derives clean profile names from LitCo shard URLs and custom origins", () => {
    expect(profileNameFromBaseUrl("https://acme.litco.ai")).toBe("acme");
    expect(profileNameFromBaseUrl("https://acme.inst.litco.ai")).toBe("acme");
    expect(profileNameFromBaseUrl("https://app.litco.ai")).toBe("app");
    expect(profileNameFromBaseUrl("http://localhost:3000")).toBe("localhost:3000");
    expect(profileNameFromBaseUrl("https://litco.example.com")).toBe("litco.example.com");
  });

  it("rejects passing both --firm and --url", () => {
    expect(() => resolveBaseUrl({}, { firm: "acme", baseUrl: "https://acme.litco.ai" })).toThrow(ConfigError);
  });
});

describe("saved baseUrl restoration (P0 fix) and legacy compatibility", () => {
  it("preserves and restores saved baseUrl when LITCO_API_BASE_URL is unset or a literal placeholder", async () => {
    const env = await tempEnv();
    await saveCredential(LKU_ACME, "https://acme.litco.ai", env);

    const cred = await resolveCredential(env);
    expect(cred).toEqual({
      kind: "connection",
      token: LKU_ACME,
      source: "file",
      baseUrl: "https://acme.litco.ai",
      profile: "acme",
    });

    const conn = await resolveConnection(env);
    expect(conn?.baseUrl).toBe("https://acme.litco.ai");
    expect(conn?.credential.token).toBe(LKU_ACME);

    // Cursor mcp.json leaves "${LITCO_API_BASE_URL}" unexpanded when unset.
    const placeholderConn = await resolveConnection({ ...env, LITCO_API_BASE_URL: "${LITCO_API_BASE_URL}" });
    expect(placeholderConn?.baseUrl).toBe("https://acme.litco.ai");
    expect(placeholderConn?.credential.token).toBe(LKU_ACME);
  });

  it("reads legacy single-credential connection.json with baseUrl and migrates without overwriting on second login", async () => {
    const env = await tempEnv();
    const path = credentialsPath(env);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(
      path,
      JSON.stringify({ token: LKU_ACME, baseUrl: "https://acme.litco.ai", savedAt: "2026-10-01T00:00:00.000Z" }) + "\n",
      { mode: 0o644 },
    );

    const legacyConn = await resolveConnection(env);
    expect(legacyConn?.baseUrl).toBe("https://acme.litco.ai");
    expect(legacyConn?.credential.token).toBe(LKU_ACME);
    expect(legacyConn?.credential.profile).toBe("acme");

    // Saving a second firm preserves the migrated legacy firm and tightens mode to 0600.
    await saveProfile(LKU_BETA, "https://beta.litco.ai", env, "beta");
    expect((await stat(path)).mode & 0o777).toBe(0o600);

    const profiles = await listProfiles(env);
    expect(profiles.map((p) => ({ name: p.name, baseUrl: p.baseUrl, active: p.active }))).toEqual([
      { name: "acme", baseUrl: "https://acme.litco.ai", active: false },
      { name: "beta", baseUrl: "https://beta.litco.ai", active: true },
    ]);

    // Top-level legacy mirror reflects the currently active profile.
    const raw = JSON.parse(await readFile(path, "utf8")) as { token: string; baseUrl: string; activeProfile: string };
    expect(raw.token).toBe(LKU_BETA);
    expect(raw.baseUrl).toBe("https://beta.litco.ai");
    expect(raw.activeProfile).toBe("beta");
  });

  it("falls back to DEFAULT_BASE_URL only when a legacy file omits baseUrl", async () => {
    const env = await tempEnv();
    const path = credentialsPath(env);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, JSON.stringify({ token: LKU_ACME }) + "\n", { mode: 0o600 });

    const conn = await resolveConnection(env);
    expect(conn?.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(conn?.credential.token).toBe(LKU_ACME);
  });

  it("rejects a stored file with an insecure non-localhost http baseUrl", async () => {
    const env = await tempEnv();
    const path = credentialsPath(env);
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    await writeFile(path, JSON.stringify({ token: LKU_ACME, baseUrl: "http://acme.litco.ai" }) + "\n", { mode: 0o600 });

    await expect(resolveCredential(env)).rejects.toBeInstanceOf(ConfigError);
  });

  it("tightens existing file permissions to 0600 when switching profiles", async () => {
    const env = await tempEnv();
    const path = await saveCredential(LKU_ACME, "https://acme.litco.ai", env);
    await chmod(path, 0o644);
    await useProfile("acme", env);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });
});

describe("cross-origin token leak prevention", () => {
  it("refuses to send a stored firm token when LITCO_API_BASE_URL overrides to a different origin", async () => {
    const env = await tempEnv();
    await saveCredential(LKU_ACME, "https://acme.litco.ai", env);

    for (const otherOrigin of [
      "https://app.litco.ai",
      "https://beta.litco.ai",
      "https://acme.inst.litco.ai",
      "https://acme.litco.ai:8443",
      "https://acme.litco.ai.evil.example",
      "http://localhost:3000",
    ]) {
      const err = await resolveConnection({ ...env, LITCO_API_BASE_URL: otherOrigin }).catch((e: unknown) => e);
      expect(err, otherOrigin).toBeInstanceOf(ConfigError);
      expect((err as Error).message).not.toContain(LKU_ACME);
    }
  });

  it("refuses --url and --firm overrides that do not match any saved profile origin", async () => {
    const env = await tempEnv();
    await saveCredential(LKU_ACME, "https://acme.litco.ai", env);

    await expect(resolveConnection(env, { baseUrl: "https://beta.litco.ai" })).rejects.toBeInstanceOf(ConfigError);
    await expect(resolveConnection(env, { firm: "beta" })).rejects.toBeInstanceOf(ConfigError);
  });

  it("allows canonical same-origin override (case, default port, trailing slash)", async () => {
    const env = await tempEnv();
    await saveCredential(LKU_ACME, "https://acme.litco.ai", env);

    const conn = await resolveConnection({ ...env, LITCO_API_BASE_URL: "https://ACME.LITCO.AI:443/" });
    expect(conn?.baseUrl).toBe("https://acme.litco.ai");
    expect(conn?.credential.token).toBe(LKU_ACME);
  });

  it("enforces origin match inside LitcoClient constructor as defense in depth", async () => {
    const env = await tempEnv();
    await saveCredential(LKU_ACME, "https://acme.litco.ai", env);
    const cred = (await resolveCredential(env))!;

    expect(() => new LitcoClient("https://app.litco.ai", cred)).toThrow(ConfigError);
    expect(() => new LitcoClient("https://acme.litco.ai/", cred)).not.toThrow();
  });

  it("uses explicit env LITCO_CONNECTION_TOKEN with env/CLI target and never leaks it to a stored firm URL", async () => {
    const env = await tempEnv();
    await saveCredential(LKU_ACME, "https://acme.litco.ai", env);

    // Env token with no baseUrl override defaults to app.litco.ai, NOT the saved acme shard.
    const defaultEnv = await resolveConnection({ ...env, LITCO_CONNECTION_TOKEN: LKU_ENV });
    expect(defaultEnv?.baseUrl).toBe(DEFAULT_BASE_URL);
    expect(defaultEnv?.credential.token).toBe(LKU_ENV);

    // Env token with explicit LITCO_API_BASE_URL or --firm targets that origin.
    const overrideEnv = await resolveConnection({
      ...env,
      LITCO_CONNECTION_TOKEN: LKU_ENV,
      LITCO_API_BASE_URL: "https://beta.litco.ai",
    });
    expect(overrideEnv?.baseUrl).toBe("https://beta.litco.ai");
    expect(overrideEnv?.credential.token).toBe(LKU_ENV);

    const firmEnv = await resolveConnection({ ...env, LITCO_CONNECTION_TOKEN: LKU_ENV }, { firm: "beta" });
    expect(firmEnv?.baseUrl).toBe("https://beta.litco.ai");
    expect(firmEnv?.credential.token).toBe(LKU_ENV);
  });

  it("validates --firm and --url before checking whether a credentials file exists", async () => {
    const env = await tempEnv();
    await expect(resolveCredential(env, { firm: "../evil" })).rejects.toBeInstanceOf(ConfigError);
    await expect(resolveCredential(env, { baseUrl: "http://acme.litco.ai" })).rejects.toBeInstanceOf(ConfigError);
    await expect(resolveCredential({ ...env, LITCO_API_BASE_URL: "http://acme.litco.ai" })).rejects.toBeInstanceOf(
      ConfigError,
    );
  });
});

describe("CLI multi-firm login, profile switching, whoami, serve, and logout", () => {
  it("logs into multiple firm shards via --firm and --url without overwriting tokens, and switches cleanly", async () => {
    const env = await tempEnv();
    const seenUrls: string[] = [];
    const logs: string[] = [];

    // 1. Login to acme via --firm
    const code1 = await main(["login", "--firm", "acme", "--client", "cursor"], {
      env,
      log: (l) => logs.push(l),
      fetchImpl: deviceFlowFetch(LKU_ACME, seenUrls),
      sleepImpl: async () => {},
    });
    expect(code1).toBe(0);
    expect(seenUrls).toEqual([
      "https://acme.litco.ai/api/auth/agent/device/code",
      "https://acme.litco.ai/api/auth/agent/device/token",
    ]);

    // 2. Login to beta via --url (using = syntax as well)
    const betaUrls: string[] = [];
    const code2 = await main(["login", "--url=https://beta.litco.ai/", "--client", "claude-code"], {
      env,
      log: (l) => logs.push(l),
      fetchImpl: deviceFlowFetch(LKU_BETA, betaUrls),
      sleepImpl: async () => {},
    });
    expect(code2).toBe(0);
    expect(betaUrls).toEqual([
      "https://beta.litco.ai/api/auth/agent/device/code",
      "https://beta.litco.ai/api/auth/agent/device/token",
    ]);

    // 3. Login to acme.inst.litco.ai via --url does NOT clobber existing acme (https://acme.litco.ai)
    const instUrls: string[] = [];
    const code3 = await main(["login", "--url", "https://acme.inst.litco.ai"], {
      env,
      log: (l) => logs.push(l),
      fetchImpl: deviceFlowFetch(LKU_INST, instUrls),
      sleepImpl: async () => {},
    });
    expect(code3).toBe(0);

    // 4. `litco-mcp firms` lists all three, marking acme.inst.litco.ai active, never echoing tokens
    const firmsOut: string[] = [];
    expect(await main(["firms"], { env, log: (l) => firmsOut.push(l) })).toBe(0);
    expect(firmsOut).toEqual([
      "  acme  https://acme.litco.ai",
      "* acme.inst.litco.ai  https://acme.inst.litco.ai",
      "  beta  https://beta.litco.ai",
    ]);
    expect(firmsOut.join("\n")).not.toContain("lku_");

    // 5. `litco-mcp use acme` switches active profile back to acme
    const useOut: string[] = [];
    expect(await main(["use", "acme"], { env, log: (l) => useOut.push(l) })).toBe(0);
    expect(useOut[0]).toContain("acme");
    expect(useOut[0]).toContain("https://acme.litco.ai");

    // 6. `litco-mcp whoami` hits active profile (acme) without needing LITCO_API_BASE_URL
    const whoamiCalls: Array<{ url: string; auth: string }> = [];
    const whoamiFetch = (async (url: string, init: RequestInit) => {
      whoamiCalls.push({ url: String(url), auth: (init.headers as Record<string, string>).authorization });
      return new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;

    expect(await main(["whoami"], { env, log: () => {}, fetchImpl: whoamiFetch })).toBe(0);
    expect(whoamiCalls[0]).toEqual({ url: "https://acme.litco.ai/api/me", auth: `Bearer ${LKU_ACME}` });

    // 7. `litco-mcp whoami --firm beta` targets beta WITHOUT mutating active profile (acme stays active)
    expect(await main(["whoami", "--firm", "beta"], { env, log: () => {}, fetchImpl: whoamiFetch })).toBe(0);
    expect(whoamiCalls[1]).toEqual({ url: "https://beta.litco.ai/api/me", auth: `Bearer ${LKU_BETA}` });
    expect((await resolveConnection(env))?.credential.profile).toBe("acme");

    // 8. `litco-mcp --firm beta --read-only` starts serve against beta with beta's token
    let servedClient: LitcoClient | undefined;
    let servedReadOnly = false;
    const serveCode = await main(["--firm", "beta", "--read-only"], {
      env,
      log: () => {},
      serveImpl: async (client, opts) => {
        servedClient = client;
        servedReadOnly = opts.readOnly;
      },
    });
    expect(serveCode).toBe(-1);
    expect(servedClient?.baseUrl).toBe("https://beta.litco.ai");
    expect(servedReadOnly).toBe(true);

    // 9. `litco-mcp whoami --url https://gamma.litco.ai` refuses (cross-origin guard) and makes zero network calls
    const errLogs: string[] = [];
    const beforeCalls = whoamiCalls.length;
    const refusedCode = await main(["whoami", "--url", "https://gamma.litco.ai"], {
      env,
      log: (l) => errLogs.push(l),
      fetchImpl: whoamiFetch,
    });
    expect(refusedCode).toBe(1);
    expect(whoamiCalls.length).toBe(beforeCalls);
    expect(errLogs.join("\n")).toMatch(/Refusing to send/);
    expect(errLogs.join("\n")).not.toContain("lku_");
  });

  it("maps a standalone *.inst.litco.ai shard to its short firm slug so `use` and `--firm` work", async () => {
    const env = await tempEnv();
    const seenUrls: string[] = [];
    expect(
      await main(["login", "--url", "https://northstar.inst.litco.ai"], {
        env,
        log: () => {},
        fetchImpl: deviceFlowFetch(LKU_INST, seenUrls),
        sleepImpl: async () => {},
      }),
    ).toBe(0);

    const profiles = await listProfiles(env);
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.name).toBe("northstar");
    expect(profiles[0]?.baseUrl).toBe("https://northstar.inst.litco.ai");

    const conn = await resolveConnection(env, { firm: "northstar" });
    expect(conn?.baseUrl).toBe("https://northstar.inst.litco.ai");
    expect(conn?.credential.token).toBe(LKU_INST);
  });

  it("handles logout per-firm, active-only, and --all cleanly", async () => {
    const env = await tempEnv();
    await saveProfile(LKU_ACME, "https://acme.litco.ai", env, "acme");
    await saveProfile(LKU_BETA, "https://beta.litco.ai", env, "beta");

    // Active is beta; `logout` removes beta and promotes acme.
    const out1: string[] = [];
    expect(await main(["logout"], { env, log: (l) => out1.push(l) })).toBe(0);
    expect(out1[0]).toContain("beta");
    expect(out1[0]).toContain("acme");
    expect((await listProfiles(env)).map((p) => p.name)).toEqual(["acme"]);

    // Add beta back, then `logout --firm acme` keeps beta active.
    await saveProfile(LKU_BETA, "https://beta.litco.ai", env, "beta");
    expect(await main(["logout", "--firm", "acme"], { env, log: () => {} })).toBe(0);
    expect((await listProfiles(env)).map((p) => p.name)).toEqual(["beta"]);

    // `logout --all` clears everything.
    await saveProfile(LKU_ACME, "https://acme.litco.ai", env, "acme");
    expect(await main(["logout", "--all"], { env, log: () => {} })).toBe(0);
    expect(await listProfiles(env)).toEqual([]);
    expect(await removeProfile(undefined, env)).toEqual({ removed: null, nextActive: null });
  });

  it("returns exit code 1 with clear errors on bad flags and unknown profiles", async () => {
    const env = await tempEnv();
    const errs: string[] = [];
    expect(await main(["login", "--firm"], { env, log: (l) => errs.push(l) })).toBe(1);
    expect(errs.at(-1)).toMatch(/--firm requires a value/);

    expect(await main(["login", "--firm", "acme", "--url", "https://acme.litco.ai"], { env, log: (l) => errs.push(l) })).toBe(1);
    expect(errs.at(-1)).toMatch(/not both/);

    expect(await main(["use"], { env, log: (l) => errs.push(l) })).toBe(1);
    expect(errs.at(-1)).toMatch(/Usage: litco-mcp use <firm>/);

    expect(await main(["use", "missing"], { env, log: (l) => errs.push(l) })).toBe(1);
    expect(errs.at(-1)).toMatch(/No saved firms/);
  });
});
