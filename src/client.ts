// Credentials and the HTTP client for the LitCo API.
//
// Which credential, in order:
//   1. LITCO_CONNECTION_TOKEN — your own connection token (`lku_…`), from
//      Settings → Connections in LitCo, or written by `litco-mcp login`.
//      It acts as YOU: LitCo, LitCo Research and LitCo Files, inside what your firm's
//      admin allows and what you chose when you created it.
//   2. LITCO_API_KEY — a firm API key (`lkf_…`). LitCo Research only.
//   3. The credentials file `litco-mcp login` writes
//      (~/.config/litco/connection.json, mode 0600).
//
// The token is sent only as `Authorization: Bearer …` to the resolved LitCo
// origin (https only, except localhost). A stored credential is bound to the
// origin it was issued for and is never sent to a different origin. It is
// never logged, never written anywhere but the 0600 credentials file, and no
// acting-for header is ever sent: a connection token names one person and
// cannot act for anyone else.

import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_BASE_URL = "https://app.litco.ai";
export const USER_AGENT = "litco-agent-connector/0.1.0";
export const FIRM_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;

export type CredentialKind = "connection" | "firm_key";

export interface Credential {
  kind: CredentialKind;
  token: string;
  source: "env:LITCO_CONNECTION_TOKEN" | "env:LITCO_API_KEY" | "file";
  /** Origin this stored credential belongs to (always set when source === "file"). */
  baseUrl?: string;
  /** Profile name when loaded from the credentials file. */
  profile?: string;
}

export interface StoredProfile {
  token: string;
  baseUrl: string;
  savedAt?: string;
}

export interface ProfileSummary {
  name: string;
  baseUrl: string;
  active: boolean;
  savedAt?: string;
}

export interface ResolveOptions {
  baseUrl?: string;
  firm?: string;
}

export interface ResolvedConnection {
  baseUrl: string;
  credential: Credential;
}

interface CredentialStore {
  activeProfile: string | null;
  profiles: Record<string, StoredProfile>;
}

const TOKEN_RE = /^(lku|lkf)_[A-Za-z0-9_-]{43}$/;

export function credentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_CONFIG_HOME?.trim() || join(homedir(), ".config");
  return join(base, "litco", "connection.json");
}

/** Shape-check a token; returns its kind or null. Never echoes the token. */
export function tokenKind(token: string): CredentialKind | null {
  const t = token.trim();
  if (!TOKEN_RE.test(t)) return null;
  return t.startsWith("lku_") ? "connection" : "firm_key";
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function validateFirmSlug(slug: string): string {
  const trimmed = slug.trim();
  if (!FIRM_SLUG_RE.test(trimmed)) {
    throw new ConfigError(
      "Firm slug must be 1–63 lowercase letters, digits, or hyphens, starting with a letter or digit.",
    );
  }
  return trimmed;
}

export function firmBaseUrl(slug: string): string {
  return `https://${validateFirmSlug(slug)}.litco.ai`;
}

export function normalizeBaseUrl(raw: string, label = "LITCO_API_BASE_URL"): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ConfigError(`${label} is not a valid URL.`);
  }
  if (url.username || url.password) {
    throw new ConfigError(`${label} must not include credentials.`);
  }
  const local =
    url.hostname === "localhost" ||
    url.hostname === "127.0.0.1" ||
    url.hostname === "::1" ||
    url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    throw new ConfigError(`${label} must use https (http is allowed only for localhost).`);
  }
  return url.origin;
}

export function profileNameFromBaseUrl(baseUrl: string): string {
  const url = new URL(normalizeBaseUrl(baseUrl, "baseUrl"));
  const host = url.hostname.toLowerCase();
  const portSuffix = url.port ? `:${url.port}` : "";
  if (!portSuffix) {
    const match = host.match(/^([a-z0-9][a-z0-9-]{0,62})\.(?:inst\.)?litco\.ai$/);
    if (match) return match[1]!;
  }
  return `${host}${portSuffix}`;
}

export function resolveBaseUrl(
  env: NodeJS.ProcessEnv = process.env,
  opts: ResolveOptions & { fallback?: string } = {},
): string {
  if (opts.firm !== undefined && opts.baseUrl !== undefined) {
    throw new ConfigError("Pass either --firm or --url, not both.");
  }
  if (opts.baseUrl !== undefined) return normalizeBaseUrl(opts.baseUrl, "--url");
  if (opts.firm !== undefined) return firmBaseUrl(opts.firm);
  const fromEnv = envValue(env.LITCO_API_BASE_URL);
  if (fromEnv) return normalizeBaseUrl(fromEnv, "LITCO_API_BASE_URL");
  if (opts.fallback !== undefined) return normalizeBaseUrl(opts.fallback, "baseUrl");
  return DEFAULT_BASE_URL;
}

/** An env value the host left as a literal `${VAR}` placeholder counts as unset. */
function envValue(v: string | undefined): string | undefined {
  const t = v?.trim();
  return t && !/^\$\{[A-Za-z0-9_]+\}$/.test(t) ? t : undefined;
}

function parseStoredProfile(entry: unknown, fallbackUrl = DEFAULT_BASE_URL): StoredProfile | null {
  if (!entry || typeof entry !== "object") return null;
  const raw = entry as { token?: unknown; baseUrl?: unknown; savedAt?: unknown };
  if (typeof raw.token !== "string" || tokenKind(raw.token) !== "connection") return null;
  const rawUrl = typeof raw.baseUrl === "string" && raw.baseUrl.trim() ? raw.baseUrl : fallbackUrl;
  const baseUrl = normalizeBaseUrl(rawUrl, "Saved connection baseUrl");
  const savedAt = typeof raw.savedAt === "string" ? raw.savedAt : undefined;
  return savedAt ? { token: raw.token.trim(), baseUrl, savedAt } : { token: raw.token.trim(), baseUrl };
}

async function readCredentialStore(env: NodeJS.ProcessEnv = process.env): Promise<CredentialStore> {
  let text: string;
  try {
    text = await readFile(credentialsPath(env), "utf8");
  } catch {
    return { activeProfile: null, profiles: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { activeProfile: null, profiles: {} };
  }
  if (!parsed || typeof parsed !== "object") return { activeProfile: null, profiles: {} };
  const raw = parsed as {
    token?: unknown;
    baseUrl?: unknown;
    savedAt?: unknown;
    activeProfile?: unknown;
    profiles?: unknown;
  };

  const profiles: Record<string, StoredProfile> = Object.create(null);
  if (raw.profiles && typeof raw.profiles === "object" && !Array.isArray(raw.profiles)) {
    for (const [name, entry] of Object.entries(raw.profiles as Record<string, unknown>)) {
      if (!name.trim() || name === "__proto__" || name === "constructor" || name === "prototype") continue;
      const profile = parseStoredProfile(entry);
      if (profile) profiles[name] = profile;
    }
  }

  // Legacy single-credential format: `{ token, baseUrl?, savedAt? }`.
  if (Object.keys(profiles).length === 0) {
    const legacy = parseStoredProfile(raw);
    if (legacy) {
      const name = profileNameFromBaseUrl(legacy.baseUrl);
      profiles[name] = legacy;
      return { activeProfile: name, profiles };
    }
    return { activeProfile: null, profiles: {} };
  }

  const active =
    typeof raw.activeProfile === "string" && profiles[raw.activeProfile]
      ? raw.activeProfile
      : Object.keys(profiles)[0]!;
  return { activeProfile: active, profiles };
}

async function writeCredentialStore(store: CredentialStore, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const path = credentialsPath(env);
  const names = Object.keys(store.profiles);
  if (names.length === 0) {
    await rm(path, { force: true });
    return path;
  }
  const activeName = store.activeProfile && store.profiles[store.activeProfile] ? store.activeProfile : names[0]!;
  const active = store.profiles[activeName]!;
  // Keep top-level token/baseUrl/savedAt mirrored to the active profile so
  // legacy readers remain compatible while multi-firm profiles live alongside.
  const payload = {
    token: active.token,
    baseUrl: active.baseUrl,
    ...(active.savedAt ? { savedAt: active.savedAt } : {}),
    activeProfile: activeName,
    profiles: store.profiles,
  };
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await writeFile(path, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

function findProfileByOrigin(store: CredentialStore, origin: string): [string, StoredProfile] | null {
  if (store.activeProfile) {
    const active = store.profiles[store.activeProfile];
    if (active && active.baseUrl === origin) return [store.activeProfile, active];
  }
  for (const [name, profile] of Object.entries(store.profiles)) {
    if (profile.baseUrl === origin) return [name, profile];
  }
  return null;
}

export async function resolveCredential(
  env: NodeJS.ProcessEnv = process.env,
  opts: ResolveOptions = {},
): Promise<Credential | null> {
  if (opts.firm !== undefined && opts.baseUrl !== undefined) {
    throw new ConfigError("Pass either --firm or --url, not both.");
  }
  const validatedFirm = opts.firm !== undefined ? validateFirmSlug(opts.firm) : undefined;
  const validatedUrl = opts.baseUrl !== undefined ? normalizeBaseUrl(opts.baseUrl, "--url") : undefined;

  const conn = envValue(env.LITCO_CONNECTION_TOKEN);
  if (conn) {
    if (tokenKind(conn) !== "connection") {
      throw new ConfigError("LITCO_CONNECTION_TOKEN must be a connection token starting with lku_.");
    }
    return { kind: "connection", token: conn, source: "env:LITCO_CONNECTION_TOKEN" };
  }
  const key = envValue(env.LITCO_API_KEY);
  if (key) {
    if (tokenKind(key) !== "firm_key") {
      throw new ConfigError("LITCO_API_KEY must be a firm API key starting with lkf_.");
    }
    return { kind: "firm_key", token: key, source: "env:LITCO_API_KEY" };
  }

  const envBaseUrl = envValue(env.LITCO_API_BASE_URL);
  const validatedEnvUrl = envBaseUrl !== undefined ? normalizeBaseUrl(envBaseUrl, "LITCO_API_BASE_URL") : undefined;

  const store = await readCredentialStore(env);
  if (!store.activeProfile) return null;

  if (validatedFirm !== undefined) {
    const expectedOrigin = firmBaseUrl(validatedFirm);
    const direct = store.profiles[validatedFirm];
    if (direct) {
      return {
        kind: "connection",
        token: direct.token,
        source: "file",
        baseUrl: direct.baseUrl,
        profile: validatedFirm,
      };
    }
    const byOrigin = findProfileByOrigin(store, expectedOrigin);
    if (byOrigin) {
      const [name, profile] = byOrigin;
      return { kind: "connection", token: profile.token, source: "file", baseUrl: profile.baseUrl, profile: name };
    }
    const active = store.profiles[store.activeProfile]!;
    throw new ConfigError(
      `No saved connection for firm "${validatedFirm}" (${expectedOrigin}); refusing to send the credential saved for ${active.baseUrl}. Run \`litco-mcp login --firm ${validatedFirm}\`.`,
    );
  }

  const requestedOrigin = validatedUrl ?? validatedEnvUrl;
  if (requestedOrigin !== undefined) {
    const matched = findProfileByOrigin(store, requestedOrigin);
    if (matched) {
      const [name, profile] = matched;
      return { kind: "connection", token: profile.token, source: "file", baseUrl: profile.baseUrl, profile: name };
    }
    const active = store.profiles[store.activeProfile]!;
    throw new ConfigError(
      `Refusing to send a credential saved for ${active.baseUrl} to ${requestedOrigin}. Run \`litco-mcp login --url ${requestedOrigin}\`, or set LITCO_CONNECTION_TOKEN explicitly.`,
    );
  }

  const active = store.profiles[store.activeProfile]!;
  return {
    kind: "connection",
    token: active.token,
    source: "file",
    baseUrl: active.baseUrl,
    profile: store.activeProfile,
  };
}

export async function resolveConnection(
  env: NodeJS.ProcessEnv = process.env,
  opts: ResolveOptions = {},
): Promise<ResolvedConnection | null> {
  const credential = await resolveCredential(env, opts);
  if (!credential) return null;
  const baseUrl = credential.source === "file" ? credential.baseUrl! : resolveBaseUrl(env, opts);
  return { baseUrl, credential };
}

export async function saveProfile(
  token: string,
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  profile?: string,
): Promise<{ path: string; profile: string; baseUrl: string }> {
  if (tokenKind(token) !== "connection") throw new ConfigError("refusing to save a token that is not lku_");
  const normalizedUrl = normalizeBaseUrl(baseUrl, "baseUrl");
  const store = await readCredentialStore(env);

  let name: string;
  if (profile !== undefined) {
    name = validateFirmSlug(profile);
  } else {
    const existing = findProfileByOrigin(store, normalizedUrl);
    if (existing) {
      name = existing[0];
    } else {
      const candidate = profileNameFromBaseUrl(normalizedUrl);
      name = store.profiles[candidate] && store.profiles[candidate]!.baseUrl !== normalizedUrl
        ? new URL(normalizedUrl).host
        : candidate;
    }
  }

  store.profiles[name] = {
    token: token.trim(),
    baseUrl: normalizedUrl,
    savedAt: new Date().toISOString(),
  };
  store.activeProfile = name;
  const path = await writeCredentialStore(store, env);
  return { path, profile: name, baseUrl: normalizedUrl };
}

export async function saveCredential(
  token: string,
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  profile?: string,
): Promise<string> {
  const saved = await saveProfile(token, baseUrl, env, profile);
  return saved.path;
}

export async function listProfiles(env: NodeJS.ProcessEnv = process.env): Promise<ProfileSummary[]> {
  const store = await readCredentialStore(env);
  return Object.keys(store.profiles)
    .sort()
    .map((name) => {
      const p = store.profiles[name]!;
      return {
        name,
        baseUrl: p.baseUrl,
        active: name === store.activeProfile,
        ...(p.savedAt ? { savedAt: p.savedAt } : {}),
      };
    });
}

/** Non-sensitive active profile metadata (never exposes the token). */
export async function getActiveProfileSummary(
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ name: string; baseUrl: string } | null> {
  const store = await readCredentialStore(env);
  if (!store.activeProfile) return null;
  const active = store.profiles[store.activeProfile];
  return active ? { name: store.activeProfile, baseUrl: active.baseUrl } : null;
}

function resolveProfileKey(store: CredentialStore, selector: string): string | null {
  const trimmed = selector.trim();
  if (!trimmed) return null;
  if (store.profiles[trimmed]) return trimmed;
  if (FIRM_SLUG_RE.test(trimmed)) {
    const bySlugOrigin = findProfileByOrigin(store, firmBaseUrl(trimmed));
    if (bySlugOrigin) return bySlugOrigin[0];
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const origin = normalizeBaseUrl(trimmed, "URL");
      const byOrigin = findProfileByOrigin(store, origin);
      if (byOrigin) return byOrigin[0];
    } catch {
      // ignore invalid URL here; caller formats error
    }
  }
  return null;
}

export async function useProfile(
  selector: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ name: string; baseUrl: string }> {
  const store = await readCredentialStore(env);
  const names = Object.keys(store.profiles).sort();
  if (names.length === 0) {
    throw new ConfigError(`No saved firms. Run \`litco-mcp login --firm ${selector.trim() || "<slug>"}\` first.`);
  }
  const key = resolveProfileKey(store, selector);
  if (!key) {
    throw new ConfigError(`Unknown firm "${selector}". Saved firms: ${names.join(", ")}.`);
  }
  store.activeProfile = key;
  await writeCredentialStore(store, env);
  return { name: key, baseUrl: store.profiles[key]!.baseUrl };
}

export async function removeProfile(
  selector?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ removed: string | null; baseUrl?: string; nextActive: string | null }> {
  const store = await readCredentialStore(env);
  if (!store.activeProfile) return { removed: null, nextActive: null };
  const target = selector !== undefined ? resolveProfileKey(store, selector) : store.activeProfile;
  if (!target) {
    const names = Object.keys(store.profiles).sort();
    throw new ConfigError(`Unknown firm "${selector}". Saved firms: ${names.join(", ")}.`);
  }
  const removed = store.profiles[target]!;
  delete store.profiles[target];
  const remaining = Object.keys(store.profiles).sort();
  store.activeProfile = remaining.length === 0
    ? null
    : store.activeProfile === target
      ? remaining[0]!
      : store.activeProfile;
  await writeCredentialStore(store, env);
  return { removed: target, baseUrl: removed.baseUrl, nextActive: store.activeProfile };
}

export async function clearCredential(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  await rm(credentialsPath(env), { force: true });
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/**
 * Human explanation of a refusal, so the agent can tell its person what to do.
 * `detail` is a route's own sentence (Billing's `detail`/`title`); `message` is
 * the human reason LitCo Review routes send beside their `error` code (e.g. a
 * responsiveness tag refused with `coding_tag`), shown after the code.
 */
export function explainStatus(status: number, code: string, detail = "", message = ""): string {
  if (status === 401) {
    return "LitCo refused the token (unknown, revoked, expired, or no longer allowed by your firm). Create a new connection in LitCo → Settings → Connections, or run `litco-mcp login`.";
  }
  if (status === 403 && (code === "connection_token_forbidden" || code === "firm_api_key_forbidden")) {
    return "A connection cannot use this part of LitCo (administration, exports, launches and adding people are browser-only).";
  }
  if (status === 501 && code === "billing_not_updated") {
    return "Billing hasn't been updated yet to let connected agents work with entries. Use the Billing page for now.";
  }
  // Billing explains its own refusals (locked or billed entries, an expired
  // confirm token, an entry edited since); pass its words through.
  if (detail && (code === "connection_pinned" || [400, 409, 410, 422].includes(status))) return detail;
  if (message) return `LitCo returned HTTP ${status}${code ? ` (${code})` : ""}: ${message}`;
  if (status === 403) return "You don't have permission for this here, or it's outside the products or matters this connection covers.";
  if (status === 404) return "Not found, or not visible to you.";
  if (status === 429) return "Rate limited — wait a moment and retry.";
  return `LitCo returned HTTP ${status}${code ? ` (${code})` : ""}.`;
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  query?: Record<string, string | number | boolean | undefined | null>;
  json?: unknown;
  form?: FormData;
  /** Return raw text instead of parsing JSON. */
  text?: boolean;
}

export class LitcoClient {
  readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly credential: Credential,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = normalizeBaseUrl(baseUrl, "baseUrl");
    if (credential.baseUrl !== undefined) {
      const credOrigin = normalizeBaseUrl(credential.baseUrl, "Saved connection baseUrl");
      if (credOrigin !== this.baseUrl) {
        throw new ConfigError(
          `Refusing to send a credential saved for ${credOrigin} to ${this.baseUrl}. Run \`litco-mcp login --url ${this.baseUrl}\`, or set LITCO_CONNECTION_TOKEN explicitly.`,
        );
      }
    }
  }

  get kind(): CredentialKind {
    return this.credential.kind;
  }

  url(path: string, query?: RequestOptions["query"]): string {
    if (!path.startsWith("/api/")) throw new Error("path must start with /api/");
    const u = new URL(path, this.baseUrl);
    if (u.origin !== this.baseUrl) throw new ConfigError("Request URL origin mismatch.");
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  async request<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.credential.token}`,
      accept: opts.text ? "text/plain, */*" : "application/json",
      "user-agent": USER_AGENT,
    };
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.form) {
      body = opts.form;
    }
    const res = await this.fetchImpl(this.url(path, opts.query), {
      method: opts.method ?? "GET",
      headers,
      body,
      redirect: "error",
    });
    if (!res.ok) {
      let code = "";
      let detail = "";
      let message = "";
      try {
        const j = (await res.json()) as {
          error?: unknown;
          type?: unknown;
          title?: unknown;
          detail?: unknown;
          message?: unknown;
        };
        code = typeof j.error === "string" ? j.error : typeof j.type === "string" ? j.type : "";
        const d = typeof j.detail === "string" ? j.detail : typeof j.title === "string" ? j.title : "";
        detail = d.slice(0, 500);
        message = typeof j.message === "string" ? j.message.trim().slice(0, 500) : "";
      } catch {
        // non-JSON error body
      }
      throw new ApiError(res.status, code, explainStatus(res.status, code, detail, message));
    }
    if (opts.text) return (await res.text()) as T;
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("json")) return (await res.text()) as T;
    return (await res.json()) as T;
  }
}

/** Escape hatch for unauthenticated device-flow calls. */
export async function postForm(
  baseUrl: string,
  path: string,
  params: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetchImpl(new URL(path, baseUrl).toString(), {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": USER_AGENT },
    body: JSON.stringify(params),
    redirect: "error",
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  return { status: res.status, body };
}

export interface ResearchApiConfig {
  baseUrl: string;
  apiKey: string;
}

const RESEARCH_KEY_RE = /^llx_[A-Za-z0-9_-]{16,128}$/;

/**
 * Resolve optional standalone LitCo Research API credentials (`LITCO_RESEARCH_API_URL`
 * + `LITCO_RESEARCH_API_KEY`). Completely isolated from firm shard credentials so
 * a user connection token (`lku_`) or firm key (`lkf_`) is never sent to a
 * separate Research API origin.
 */
export function resolveResearchApiConfig(env: NodeJS.ProcessEnv = process.env): ResearchApiConfig | null {
  const rawUrl = envValue(env.LITCO_RESEARCH_API_URL);
  const rawKey = envValue(env.LITCO_RESEARCH_API_KEY);
  if (!rawUrl && !rawKey) return null;
  if (!rawUrl || !rawKey) {
    throw new ConfigError(
      "Set both LITCO_RESEARCH_API_URL and LITCO_RESEARCH_API_KEY together, or leave both unset to route research through your firm's LitCo address.",
    );
  }
  const baseUrl = normalizeBaseUrl(rawUrl, "LITCO_RESEARCH_API_URL");
  if (tokenKind(rawKey) !== null) {
    throw new ConfigError(
      "LITCO_RESEARCH_API_KEY must be a standalone Research API key (llx_…), not a LitCo connection token or firm key.",
    );
  }
  if (!RESEARCH_KEY_RE.test(rawKey)) {
    throw new ConfigError("LITCO_RESEARCH_API_KEY must be a valid Research API key starting with llx_.");
  }
  return { baseUrl, apiKey: rawKey };
}

/**
 * Isolated HTTP client for direct LitCo Research `/v1/*` endpoints.
 * Only sends its own `llx_` key to its own origin, never follows redirects,
 * and never echoes the key in errors.
 */
export class ResearchApiClient {
  readonly baseUrl: string;

  constructor(
    config: ResearchApiConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = normalizeBaseUrl(config.baseUrl, "LITCO_RESEARCH_API_URL");
    if (tokenKind(config.apiKey) !== null || !RESEARCH_KEY_RE.test(config.apiKey)) {
      throw new ConfigError("LITCO_RESEARCH_API_KEY must be a valid Research API key starting with llx_.");
    }
    this.apiKey = config.apiKey;
  }

  private readonly apiKey: string;

  url(path: string, query?: RequestOptions["query"]): string {
    if (!path.startsWith("/v1/")) throw new Error("Research API path must start with /v1/");
    const u = new URL(path, this.baseUrl);
    if (u.origin !== this.baseUrl) throw new ConfigError("Research API URL origin mismatch.");
    for (const [k, v] of Object.entries(query ?? {})) {
      if (v !== undefined && v !== null && v !== "") u.searchParams.set(k, String(v));
    }
    return u.toString();
  }

  async request<T = unknown>(path: string, opts: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.apiKey}`,
      accept: "application/json",
      "user-agent": USER_AGENT,
    };
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(opts.json);
    }
    const res = await this.fetchImpl(this.url(path, opts.query), {
      method: opts.method ?? "GET",
      headers,
      body,
      redirect: "error",
    });
    if (!res.ok) {
      let code = "";
      let message = "";
      try {
        const j = (await res.json()) as {
          error?: unknown;
          message?: unknown;
          detail?: unknown;
        };
        if (j.error && typeof j.error === "object") {
          const nested = j.error as { code?: unknown; message?: unknown };
          code = typeof nested.code === "string" ? nested.code : "";
          message = typeof nested.message === "string" ? nested.message.trim().slice(0, 500) : "";
        } else {
          code = typeof j.error === "string" ? j.error : "";
          message =
            typeof j.message === "string"
              ? j.message.trim().slice(0, 500)
              : typeof j.detail === "string"
                ? j.detail.trim().slice(0, 500)
                : "";
        }
      } catch {
        // non-JSON error body
      }
      if (res.status === 401) {
        throw new ApiError(401, code || "unauthorized", "LitCo Research API refused the key (unknown, revoked, or expired).");
      }
      if (res.status === 429) {
        throw new ApiError(429, code || "rate_limited", "LitCo Research API rate limit exceeded — wait a moment and retry.");
      }
      throw new ApiError(
        res.status,
        code,
        message
          ? `LitCo Research API returned HTTP ${res.status}${code ? ` (${code})` : ""}: ${message}`
          : `LitCo Research API returned HTTP ${res.status}${code ? ` (${code})` : ""}.`,
      );
    }
    const ct = res.headers.get("content-type") ?? "";
    if (!ct.includes("json")) return (await res.text()) as T;
    return (await res.json()) as T;
  }
}
