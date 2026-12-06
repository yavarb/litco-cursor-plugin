// Deterministic research search, citator lookup, and unified cite-check
// (case-law reporter text, statutes/CFR, matter Bates documents, and full briefs).

import { ApiError, LitcoClient, ResearchApiClient } from "./client.js";

const seg = (s: string) => encodeURIComponent(s);

export const FUZZY_SIMILARITY_THRESHOLD = 0.55;
const MAX_LCS_WORDS = 240;

// ─── deterministic text normalization & quote diffing ───────────────────────

/** Corpus/document normalization: strip soft hyphens, straighten quotes, lowercase, collapse ws. */
export function normalizeCorpusText(text: string): string {
  return text
    .replace(/\u00AD/g, "")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/[“”]/g, '"')
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

/** Quote-side normalization: unwraps single-letter case alterations `[T]he`, drops longer bracketed alterations `[...]` and ellipses before normalizing. */
export function normalizeQuoteSide(quote: string): string {
  const withoutAlterations = quote
    .replace(/\[([A-Za-z])\]/g, "$1")
    .replace(/\[[^\]]{0,80}\]/g, " ")
    .replace(/…/g, " ")
    .replace(/\.\.\./g, " ");
  return normalizeCorpusText(withoutAlterations);
}

function tokenizeWords(text: string): string[] {
  return normalizeCorpusText(text)
    .split(/[^a-z0-9']+/)
    .filter(Boolean);
}

/** Deterministic word-level LCS diff (`-claimed +actual`) for fuzzy quote mismatches. */
export function buildWordDiff(claimed: string, actual: string): string {
  const a = normalizeQuoteSide(claimed).split(/\s+/).filter(Boolean).slice(0, MAX_LCS_WORDS);
  const b = normalizeCorpusText(actual).split(/\s+/).filter(Boolean).slice(0, MAX_LCS_WORDS);
  const n = a.length;
  const m = b.length;
  const dp: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i]![j] = a[i] === b[j] ? (dp[i + 1]![j + 1]! + 1) : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  const chunks: string[] = [];
  let i = 0;
  let j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && a[i] === b[j]) {
      chunks.push(a[i]!);
      i++;
      j++;
    } else if (i < n && (j === m || dp[i + 1]![j]! >= dp[i]![j + 1]!)) {
      chunks.push(`-${a[i]!}`);
      i++;
    } else if (j < m) {
      chunks.push(`+${b[j]!}`);
      j++;
    }
  }
  return chunks.join(" ");
}

/**
 * Detect page number for a character offset when extracted text has explicit
 * page markers (form feeds `\f`, `--- Page N ---`, or `[Page N]`).
 */
export function detectPageForOffset(text: string, offset: number): number | null {
  if (offset < 0 || offset > text.length) return null;
  const markerRe = /(?:^|\n)\s*(?:---\s*Page\s+(\d+)\s*---|\[Page\s+(\d+)\])/gi;
  let lastPage: number | null = null;
  let foundExplicitMarker = false;
  for (const match of text.matchAll(markerRe)) {
    foundExplicitMarker = true;
    const idx = match.index ?? 0;
    if (idx <= offset) {
      const num = Number(match[1] ?? match[2]);
      if (Number.isInteger(num) && num >= 1) lastPage = num;
    } else {
      break;
    }
  }
  if (foundExplicitMarker) return lastPage ?? 1;
  if (text.includes("\f")) {
    let page = 1;
    for (let i = 0; i < offset; i++) {
      if (text.charCodeAt(i) === 12) page++;
    }
    return page;
  }
  return null;
}

export interface LocalQuoteVerification {
  verdict: "verified_exact" | "verified_fuzzy" | "not_found" | "not_checked";
  similarity?: number;
  matchedText?: string;
  diff?: string;
  detectedPage?: number | null;
  pinpointCorrect?: boolean;
  reason?: string;
}

/** Map a normalized character index back to an approximate raw excerpt in `source`. */
function extractRawExcerpt(source: string, normalizedQuote: string): { excerpt: string; rawOffset: number } {
  const words = normalizedQuote.split(/\s+/).filter(Boolean);
  if (words.length === 0) return { excerpt: source.slice(0, 300), rawOffset: 0 };
  const escaped = words.slice(0, Math.min(words.length, 40)).map((w) =>
    w
      .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      .replace(/'/g, "['‘’ʼ]")
      .replace(/"/g, '["“”]'),
  );
  const re = new RegExp(escaped.join("[\\s\\u00AD]+"), "i");
  const m = re.exec(source);
  if (m && m.index !== undefined) {
    return { excerpt: m[0], rawOffset: m.index };
  }
  return { excerpt: normalizedQuote, rawOffset: 0 };
}

/** Deterministically verify a quotation against local text (matter document or statute text). */
export function verifyQuoteInText(
  quote: string,
  sourceText: string,
  opts: { claimedPage?: number } = {},
): LocalQuoteVerification {
  const normQuote = normalizeQuoteSide(quote);
  if (normQuote.length < 3) {
    return { verdict: "not_checked", reason: "Quotation is too short after normalization to verify reliably." };
  }
  const normSource = normalizeCorpusText(sourceText);
  if (!normSource) {
    return { verdict: "not_found", reason: "Source document has no extracted text." };
  }

  // Pass 1: exact normalized substring match
  if (normSource.includes(normQuote)) {
    const { excerpt, rawOffset } = extractRawExcerpt(sourceText, normQuote);
    const detectedPage = detectPageForOffset(sourceText, rawOffset);
    const pinpointCorrect =
      opts.claimedPage !== undefined && detectedPage !== null ? detectedPage === opts.claimedPage : undefined;
    return {
      verdict: "verified_exact",
      similarity: 1,
      matchedText: excerpt.slice(0, 1200),
      detectedPage,
      ...(pinpointCorrect !== undefined ? { pinpointCorrect } : {}),
    };
  }

  // Pass 2: sliding-window word-similarity fuzzy match (deterministic)
  const quoteWords = tokenizeWords(normQuote);
  const sourceWords = tokenizeWords(sourceText);
  if (quoteWords.length === 0 || sourceWords.length === 0) {
    return { verdict: "not_found" };
  }

  const quoteCounts = new Map<string, number>();
  for (const w of quoteWords) quoteCounts.set(w, (quoteCounts.get(w) ?? 0) + 1);

  const windowSize = Math.min(sourceWords.length, Math.max(quoteWords.length, Math.ceil(quoteWords.length * 1.15)));
  let bestScore = 0;
  let bestStart = 0;

  // Compute overlap across sliding windows in O(sourceWords.length)
  const winCounts = new Map<string, number>();
  let overlap = 0;
  const addWord = (w: string) => {
    const prev = winCounts.get(w) ?? 0;
    const target = quoteCounts.get(w) ?? 0;
    if (prev < target) overlap++;
    winCounts.set(w, prev + 1);
  };
  const removeWord = (w: string) => {
    const prev = winCounts.get(w) ?? 0;
    const target = quoteCounts.get(w) ?? 0;
    if (prev <= target) overlap--;
    if (prev <= 1) winCounts.delete(w);
    else winCounts.set(w, prev - 1);
  };

  for (let i = 0; i < windowSize; i++) addWord(sourceWords[i]!);
  bestScore = overlap / quoteWords.length;

  for (let start = 1; start <= sourceWords.length - windowSize; start++) {
    removeWord(sourceWords[start - 1]!);
    addWord(sourceWords[start + windowSize - 1]!);
    const score = overlap / quoteWords.length;
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }

  if (bestScore >= FUZZY_SIMILARITY_THRESHOLD) {
    const matchedSlice = sourceWords.slice(bestStart, bestStart + windowSize).join(" ");
    // Find approximate raw excerpt around the first matching anchor word
    const anchorWords = sourceWords.slice(bestStart, Math.min(bestStart + 5, sourceWords.length));
    const { rawOffset } = extractRawExcerpt(sourceText, anchorWords.join(" "));
    const detectedPage = detectPageForOffset(sourceText, rawOffset);
    const pinpointCorrect =
      opts.claimedPage !== undefined && detectedPage !== null ? detectedPage === opts.claimedPage : undefined;
    return {
      verdict: "verified_fuzzy",
      similarity: Math.round(bestScore * 1000) / 1000,
      matchedText: matchedSlice.slice(0, 1200),
      diff: buildWordDiff(quote, matchedSlice),
      detectedPage,
      ...(pinpointCorrect !== undefined ? { pinpointCorrect } : {}),
    };
  }

  return { verdict: "not_found" };
}

/** Heuristic check for U.S. Code / CFR / statutory citation strings. */
export function isStatuteCite(cite: string): boolean {
  const t = cite.trim();
  return (
    /^(?:usc|cfr):/i.test(t) ||
    /\b(?:\d+\s+U\.?\s*S\.?\s*C\.?(?:\s*A\.?)?|\d+\s+C\.?\s*F\.?\s*R\.?|Pub\.?\s*L\.?\s*\d+-\d+)\b/i.test(t)
  );
}

// ─── research search & citator ──────────────────────────────────────────────

export interface ResearchSearchInput {
  q: string;
  scope?: "cases" | "statute";
  mode?: "hybrid" | "boolean";
  topK?: number;
  offset?: number;
  sort?: "relevance" | "date_desc" | "date_asc" | "court_rank";
  groupBy?: "opinion" | "paragraph";
  court?: string;
  level?: string;
  after?: string;
  before?: string;
  judge?: string;
  reporter?: string;
  treatment?: "any" | "clean" | "negative" | "overruled";
  reported?: "reported" | "unreported";
  within?: string;
}

export interface ResearchRuntimeOptions {
  researchApi?: ResearchApiClient;
}

export async function runResearchSearch(
  client: LitcoClient,
  input: ResearchSearchInput,
  opts: ResearchRuntimeOptions = {},
): Promise<unknown> {
  const scope = input.scope ?? (isStatuteCite(input.q) ? "statute" : "cases");

  if (scope === "statute") {
    const cite = input.q.trim();
    if (cite.length > 120) {
      throw new Error("Statute citation must be 3–120 characters.");
    }
    if (opts.researchApi) {
      return opts.researchApi.request(`/v1/statutes/${seg(cite)}`);
    }
    return client.request("/api/litlex/statute", { query: { cite } });
  }

  if (opts.researchApi) {
    const courts = input.court
      ? input.court
          .split(",")
          .map((c) => c.trim())
          .filter(Boolean)
      : undefined;
    const filters: Record<string, unknown> = {};
    if (courts && courts.length > 0) filters.courts = courts;
    if (input.after) filters.decided_after = input.after;
    if (input.before) filters.decided_before = input.before;
    if (input.judge) filters.judge = input.judge;
    if (input.reporter) filters.reporter = input.reporter;
    if (input.treatment) filters.treatment_status = input.treatment;
    return opts.researchApi.request("/v1/search", {
      method: "POST",
      json: {
        query: input.q,
        ...(input.topK !== undefined ? { top_k: input.topK } : {}),
        ...(input.offset !== undefined ? { offset: input.offset } : {}),
        ...(input.sort !== undefined ? { sort: input.sort } : {}),
        ...(input.groupBy !== undefined ? { group_by: input.groupBy } : {}),
        ...(Object.keys(filters).length > 0 ? { filters } : {}),
      },
    });
  }

  return client.request("/api/litlex/search", {
    query: {
      q: input.q,
      topK: input.topK,
      offset: input.offset,
      mode: input.mode,
      sort: input.sort,
      groupBy: input.groupBy,
      court: input.court,
      level: input.level,
      after: input.after,
      before: input.before,
      judge: input.judge,
      reporter: input.reporter,
      treatment: input.treatment,
      reported: input.reported,
      within: input.within,
    },
  });
}

export interface ResearchCitatorInput {
  opinionId?: string;
  cite?: string;
  treatment?: string;
  limit?: number;
  includeAuthorities?: boolean;
}

interface ResolvedOpinion {
  opinionId: string;
  caseName?: string;
  citation?: string;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function pickString(obj: Record<string, unknown> | null, keys: string[]): string | undefined {
  if (!obj) return undefined;
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}

function extractResolvedOpinion(payload: unknown): ResolvedOpinion | null {
  const root = asRecord(payload);
  const candidates: unknown[] = [];

  if (Array.isArray(payload)) {
    candidates.push(...payload);
  } else if (root) {
    if (Array.isArray(root.results)) candidates.push(...root.results);
    if (Array.isArray(root.resolved)) candidates.push(...root.resolved);
    if (Array.isArray(root.matches)) candidates.push(...root.matches);
    const data = asRecord(root.data);
    if (data) {
      if (Array.isArray(data.matches)) candidates.push(...data.matches);
      candidates.push(data);
    }
    candidates.push(root);
  }

  for (const item of candidates) {
    const rec = asRecord(item);
    if (!rec) continue;
    // Nested matches inside a single cite-resolve row
    if (Array.isArray(rec.matches) && rec.matches.length > 0) {
      const m = asRecord(rec.matches[0]);
      const id = pickString(m, ["opinion_id", "opinionId", "id", "short_id", "shortId"]);
      if (id) {
        return {
          opinionId: id,
          caseName: pickString(m, ["case_name", "caseName"]),
          citation: pickString(m, ["citation", "canonical_cite", "cite"]),
        };
      }
    }
    const id = pickString(rec, ["opinion_id", "opinionId", "short_id", "shortId"]);
    if (id) {
      return {
        opinionId: id,
        caseName: pickString(rec, ["case_name", "caseName"]),
        citation: pickString(rec, ["citation", "canonical_cite", "cite"]),
      };
    }
  }
  return null;
}

async function resolveCaseCitation(
  client: LitcoClient,
  cite: string,
  opts: ResearchRuntimeOptions = {},
): Promise<{ resolved: ResolvedOpinion | null; raw: unknown }> {
  const raw = opts.researchApi
    ? await opts.researchApi.request("/v1/cite/resolve", { query: { cite } })
    : await client.request("/api/litlex/cite-resolve", { method: "POST", json: { cites: [cite] } });
  return { resolved: extractResolvedOpinion(raw), raw };
}

export async function runResearchCitator(
  client: LitcoClient,
  input: ResearchCitatorInput,
  opts: ResearchRuntimeOptions = {},
): Promise<unknown> {
  if (!input.opinionId && !input.cite) {
    throw new Error("Provide either opinionId or cite.");
  }

  let opinionId = input.opinionId?.trim();
  let resolvedFrom: { cite: string; opinionId: string; caseName?: string } | undefined;

  if (!opinionId && input.cite) {
    const { resolved, raw } = await resolveCaseCitation(client, input.cite, opts);
    if (!resolved) {
      return {
        status: "unresolved",
        cite: input.cite,
        message: `Could not resolve "${input.cite}" in the verified case-law corpus.`,
        resolution: raw,
      };
    }
    opinionId = resolved.opinionId;
    resolvedFrom = {
      cite: input.cite,
      opinionId: resolved.opinionId,
      ...(resolved.caseName ? { caseName: resolved.caseName } : {}),
    };
  }

  const citator = opts.researchApi
    ? await opts.researchApi.request(`/v1/opinions/${seg(opinionId!)}/citator`, {
        query: { treatment: input.treatment, max_citing: input.limit },
      })
    : await client.request(`/api/litlex/opinions/${seg(opinionId!)}/citator`, {
        query: { treatment: input.treatment, limit: input.limit },
      });

  let authorities: unknown;
  let authoritiesError: string | undefined;
  if (input.includeAuthorities) {
    try {
      authorities = opts.researchApi
        ? await opts.researchApi.request(`/v1/opinions/${seg(opinionId!)}/authorities`)
        : await client.request(`/api/litlex/opinions/${seg(opinionId!)}/authorities`);
    } catch (err) {
      authoritiesError = err instanceof Error ? err.message : String(err);
    }
  }

  const citatorObj = asRecord(citator);
  return {
    ...(citatorObj ?? { citator }),
    ...(resolvedFrom ? { resolvedFrom } : {}),
    ...(authorities !== undefined ? { authorities } : {}),
    ...(authoritiesError ? { authoritiesError } : {}),
  };
}

// ─── unified deterministic cite-check ───────────────────────────────────────

export interface CiteCheckItemInput {
  kind?: "case" | "statute" | "bates";
  cite?: string;
  opinionId?: string;
  quote?: string;
  paragraphNumber?: number;
  pincite?: string | number;
  matterId?: string;
  bates?: string;
  documentId?: string;
  checkTreatment?: boolean;
}

export interface CiteCheckToolInput extends CiteCheckItemInput {
  citations?: CiteCheckItemInput[];
  briefText?: string;
  briefDocumentId?: string;
  briefName?: string;
}

export type CiteCheckStatus = "pass" | "warning" | "fail" | "unchecked";

export interface CiteCheckItemReport {
  index: number;
  kind: "case" | "statute" | "bates";
  passed: boolean;
  status: CiteCheckStatus;
  cite?: string;
  bates?: string;
  opinionId?: string;
  documentId?: string;
  resolved: {
    found: boolean;
    caseName?: string;
    citation?: string;
    title?: string;
    batesRange?: string;
    reason?: string;
  };
  quoteCheck?: {
    verdict: "verified_exact" | "verified_fuzzy" | "not_found" | "not_checked";
    similarity?: number;
    diff?: string;
    matchedText?: string;
    anchor?: string;
    matchedParagraph?: number;
    pinpointCorrect?: boolean;
    claimedPincite?: string | number;
    reason?: string;
  };
  treatment?: {
    status: string;
    bannerStatus?: string;
    negativeCount?: number;
    mostNegative?: unknown;
  };
  issues: string[];
}

export interface CiteCheckReport {
  mode: "citations" | "brief";
  briefName?: string | null;
  summary: {
    total: number;
    passed: number;
    warnings: number;
    failed: number;
    unchecked: number;
    allPassed: boolean;
  };
  results: CiteCheckItemReport[];
}

function summarizeResults(
  mode: "citations" | "brief",
  results: CiteCheckItemReport[],
  briefName?: string | null,
): CiteCheckReport {
  let passed = 0;
  let warnings = 0;
  let failed = 0;
  let unchecked = 0;
  for (const r of results) {
    if (r.status === "pass") passed++;
    else if (r.status === "warning") warnings++;
    else if (r.status === "fail") failed++;
    else unchecked++;
  }
  return {
    mode,
    ...(briefName !== undefined ? { briefName } : {}),
    summary: {
      total: results.length,
      passed,
      warnings,
      failed,
      unchecked,
      allPassed: results.length > 0 && passed === results.length,
    },
    results,
  };
}

function parseClaimedPage(pincite?: string | number): number | undefined {
  if (typeof pincite === "number" && Number.isInteger(pincite) && pincite >= 1) return pincite;
  if (typeof pincite === "string") {
    const m = pincite.trim().match(/^(?:p\.?\s*|page\s+)?(\d+)$/i);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n >= 1) return n;
    }
  }
  return undefined;
}

function classifyTreatment(citatorPayload: unknown): {
  summary: CiteCheckItemReport["treatment"];
  severity: "clean" | "warning" | "fail" | "unknown";
  issue?: string;
} {
  const root = asRecord(citatorPayload);
  const data = asRecord(root?.data) ?? root;
  if (!data) {
    return { summary: { status: "unavailable" }, severity: "unknown" };
  }
  const assessment = asRecord(data.assessment);
  const assessmentStatus = pickString(assessment, ["status"]);
  const bannerStatus = pickString(data, ["banner_status", "bannerStatus"]);
  const verdict = pickString(data, ["verdict"]);
  const negativeCount =
    typeof data.negative_treatment_count === "number" ? data.negative_treatment_count : undefined;
  const mostNegative = data.most_negative_treatment ?? undefined;

  const effectiveStatus = bannerStatus ?? assessmentStatus ?? verdict ?? "unknown";
  const summary: CiteCheckItemReport["treatment"] = {
    status: effectiveStatus,
    ...(bannerStatus ? { bannerStatus } : {}),
    ...(negativeCount !== undefined ? { negativeCount } : {}),
    ...(mostNegative !== undefined ? { mostNegative } : {}),
  };

  if (bannerStatus === "negative" || assessmentStatus === "no" || verdict === "no") {
    return {
      summary,
      severity: "fail",
      issue: `Negative treatment flagged (${effectiveStatus}): authority may no longer be good law.`,
    };
  }
  if (bannerStatus === "caution" || assessmentStatus === "uncertain" || verdict === "uncertain") {
    return {
      summary,
      severity: "warning",
      issue: `Citator caution (${effectiveStatus}): review subsequent citing treatment before relying on this authority.`,
    };
  }
  return { summary, severity: "clean" };
}

function collectStatuteText(payload: unknown): { found: boolean; title?: string; citation?: string; text: string } {
  const root = asRecord(payload);
  const inner = asRecord(root?.statute) ?? asRecord(root?.data) ?? root;
  if (!inner) return { found: false, text: "" };
  const status = pickString(inner, ["status"]);
  if (status === "not_found" || status === "unresolved") return { found: false, text: "" };

  const unit = asRecord(inner.unit) ?? inner;
  const parts: string[] = [];
  const mainText = pickString(unit, ["text", "body", "content"]);
  if (mainText) parts.push(mainText);
  const children = Array.isArray(inner.children) ? inner.children : Array.isArray(unit.children) ? unit.children : [];
  for (const child of children) {
    const c = asRecord(child);
    const t = pickString(c, ["text", "body", "content"]);
    if (t) parts.push(t);
  }
  const citation = pickString(unit, ["citation", "cite"]) ?? pickString(inner, ["citation", "cite"]);
  const title = pickString(unit, ["heading", "title", "name"]);
  const found = status === "ok" || Boolean(citation) || parts.length > 0;
  return { found, title, citation, text: parts.join("\n") };
}

async function checkCaseItem(
  client: LitcoClient,
  item: CiteCheckItemInput,
  index: number,
  opts: ResearchRuntimeOptions,
): Promise<CiteCheckItemReport> {
  const issues: string[] = [];
  let opinionId = item.opinionId?.trim();
  let resolvedCaseName: string | undefined;
  let resolvedCitation = item.cite?.trim();
  let found = Boolean(opinionId);

  if (!opinionId && item.cite) {
    const { resolved } = await resolveCaseCitation(client, item.cite, opts);
    if (resolved) {
      found = true;
      opinionId = resolved.opinionId;
      resolvedCaseName = resolved.caseName;
      resolvedCitation = resolved.citation ?? item.cite;
    } else {
      issues.push(`Citation "${item.cite}" could not be resolved in the verified case-law corpus.`);
      return {
        index,
        kind: "case",
        passed: false,
        status: "fail",
        cite: item.cite,
        resolved: { found: false, reason: "not_in_corpus" },
        issues,
      };
    }
  }

  let quoteCheck: CiteCheckItemReport["quoteCheck"];
  let quoteSeverity: "pass" | "fail" | "unchecked" = "pass";
  if (item.quote !== undefined) {
    const trimmedQuote = item.quote.trim();
    if (trimmedQuote.length < 15) {
      quoteCheck = {
        verdict: "not_checked",
        reason: "Case-law quote verification requires at least 15 characters.",
      };
      quoteSeverity = "unchecked";
      issues.push("Quotation is shorter than 15 characters and could not be checked against the corpus.");
    } else {
      const rawCheck = opts.researchApi
        ? await opts.researchApi.request("/v1/cite-check", {
            method: "POST",
            json: {
              quote: trimmedQuote,
              ...(opinionId ? { opinion_id: opinionId } : {}),
              ...(item.paragraphNumber !== undefined ? { paragraph_number: item.paragraphNumber } : {}),
            },
          })
        : await client.request("/api/litlex/cite-check", {
            method: "POST",
            json: {
              quote: trimmedQuote,
              ...(opinionId ? { opinionId } : {}),
              ...(item.paragraphNumber !== undefined ? { paragraphNumber: item.paragraphNumber } : {}),
            },
          });

      const root = asRecord(rawCheck);
      const data = asRecord(root?.data) ?? root;
      const verdict = (pickString(data, ["verdict"]) ?? "not_checked") as
        | "verified_exact"
        | "verified_fuzzy"
        | "not_found"
        | "not_checked";
      const match = asRecord(data?.match);
      if (match) {
        found = true;
        opinionId = opinionId ?? pickString(match, ["opinion_id", "opinionId", "short_id"]);
        resolvedCaseName = resolvedCaseName ?? pickString(match, ["case_name", "caseName"]);
      }
      const pinpointCorrect = typeof data?.pinpoint_correct === "boolean" ? data.pinpoint_correct : undefined;
      const reason = pickString(data, ["reason"]);
      quoteCheck = {
        verdict,
        ...(typeof match?.similarity === "number" ? { similarity: match.similarity } : {}),
        ...(pickString(match, ["diff"]) ? { diff: pickString(match, ["diff"]) } : {}),
        ...(pickString(match, ["matched_text", "matchedText"])
          ? { matchedText: pickString(match, ["matched_text", "matchedText"]) }
          : {}),
        ...(pickString(match, ["anchor"]) ? { anchor: pickString(match, ["anchor"]) } : {}),
        ...(typeof match?.paragraph_number === "number" ? { matchedParagraph: match.paragraph_number } : {}),
        ...(pinpointCorrect !== undefined ? { pinpointCorrect } : {}),
        ...(item.paragraphNumber !== undefined
          ? { claimedPincite: item.paragraphNumber }
          : item.pincite !== undefined
            ? { claimedPincite: item.pincite }
            : {}),
        ...(reason ? { reason } : {}),
      };

      if (verdict === "verified_fuzzy") {
        quoteSeverity = "fail";
        issues.push("Quotation only partially matches reporter text (fuzzy match — review exact word diff).");
      } else if (verdict === "not_found") {
        quoteSeverity = "fail";
        issues.push("Quotation was not found in the cited opinion.");
      } else if (verdict === "not_checked") {
        quoteSeverity = "unchecked";
        issues.push(reason ?? "Quotation could not be verified against the corpus.");
      }
      if (pinpointCorrect === false) {
        quoteSeverity = "fail";
        issues.push("Pincite mismatch: quotation appears at a different paragraph than claimed.");
      }
    }
  }

  let treatment: CiteCheckItemReport["treatment"];
  let treatmentSeverity: "clean" | "warning" | "fail" | "unknown" = "clean";
  if (item.checkTreatment !== false && opinionId) {
    try {
      const citatorPayload = opts.researchApi
        ? await opts.researchApi.request(`/v1/opinions/${seg(opinionId)}/citator`, { query: { max_citing: 5 } })
        : await client.request(`/api/litlex/opinions/${seg(opinionId)}/citator`, { query: { limit: 5 } });
      const classified = classifyTreatment(citatorPayload);
      treatment = classified.summary;
      treatmentSeverity = classified.severity;
      if (classified.issue) issues.push(classified.issue);
    } catch {
      treatment = { status: "unavailable" };
      treatmentSeverity = "unknown";
    }
  }

  let status: CiteCheckStatus;
  if (!found || quoteSeverity === "fail" || treatmentSeverity === "fail") {
    status = "fail";
  } else if (quoteSeverity === "unchecked") {
    status = "unchecked";
  } else if (treatmentSeverity === "warning") {
    status = "warning";
  } else {
    status = "pass";
  }

  return {
    index,
    kind: "case",
    passed: status === "pass",
    status,
    ...(item.cite ? { cite: item.cite } : {}),
    ...(opinionId ? { opinionId } : {}),
    resolved: {
      found,
      ...(resolvedCaseName ? { caseName: resolvedCaseName } : {}),
      ...(resolvedCitation ? { citation: resolvedCitation } : {}),
    },
    ...(quoteCheck ? { quoteCheck } : {}),
    ...(treatment ? { treatment } : {}),
    issues,
  };
}

async function checkStatuteItem(
  client: LitcoClient,
  item: CiteCheckItemInput,
  index: number,
  opts: ResearchRuntimeOptions,
): Promise<CiteCheckItemReport> {
  const cite = item.cite?.trim();
  if (!cite) {
    return {
      index,
      kind: "statute",
      passed: false,
      status: "fail",
      resolved: { found: false, reason: "missing_cite" },
      issues: ["Statute check requires a statute or CFR citation (cite)."],
    };
  }

  const raw = opts.researchApi
    ? await opts.researchApi.request(`/v1/statutes/${seg(cite)}`)
    : await client.request("/api/litlex/statute", { query: { cite } });
  const parsed = collectStatuteText(raw);
  if (!parsed.found) {
    return {
      index,
      kind: "statute",
      passed: false,
      status: "fail",
      cite,
      resolved: { found: false, reason: "not_in_corpus" },
      issues: [`Statute or regulation "${cite}" was not found in the corpus.`],
    };
  }

  const issues: string[] = [];
  let quoteCheck: CiteCheckItemReport["quoteCheck"];
  let status: CiteCheckStatus = "pass";
  if (item.quote !== undefined) {
    const local = verifyQuoteInText(item.quote, parsed.text);
    quoteCheck = {
      verdict: local.verdict,
      ...(local.similarity !== undefined ? { similarity: local.similarity } : {}),
      ...(local.diff ? { diff: local.diff } : {}),
      ...(local.matchedText ? { matchedText: local.matchedText } : {}),
      ...(local.reason ? { reason: local.reason } : {}),
    };
    if (local.verdict === "verified_fuzzy") {
      status = "fail";
      issues.push("Quotation only partially matches statutory text (fuzzy match — review exact word diff).");
    } else if (local.verdict === "not_found") {
      status = "fail";
      issues.push(`Quotation was not found in ${parsed.citation ?? cite}.`);
    } else if (local.verdict === "not_checked") {
      status = "unchecked";
      if (local.reason) issues.push(local.reason);
    }
  }

  return {
    index,
    kind: "statute",
    passed: status === "pass",
    status,
    cite,
    resolved: {
      found: true,
      ...(parsed.citation ? { citation: parsed.citation } : {}),
      ...(parsed.title ? { title: parsed.title } : {}),
    },
    ...(quoteCheck ? { quoteCheck } : {}),
    issues,
  };
}

function extractDocumentIdAndMeta(searchPayload: unknown, bates: string): {
  documentId: string;
  title?: string;
  batesRange?: string;
} | null {
  const root = asRecord(searchPayload);
  const rows = Array.isArray(searchPayload)
    ? searchPayload
    : Array.isArray(root?.documents)
      ? root.documents
      : Array.isArray(root?.results)
        ? root.results
        : Array.isArray(root?.hits)
          ? root.hits
          : [];

  const normBates = bates.trim().toLowerCase();
  let fallback: { documentId: string; title?: string; batesRange?: string } | null = null;

  for (const row of rows) {
    const rec = asRecord(row);
    if (!rec) continue;
    const documentId = pickString(rec, ["id", "documentId", "document_id"]);
    if (!documentId) continue;
    const batesBegin = pickString(rec, ["batesBegin", "bates_begin", "batesStart", "bates_start", "bates"]);
    const batesEnd = pickString(rec, ["batesEnd", "bates_end"]);
    const batesRange = batesBegin && batesEnd && batesBegin !== batesEnd ? `${batesBegin}–${batesEnd}` : batesBegin;
    const candidate = {
      documentId,
      title: pickString(rec, ["title", "fileName", "file_name", "subject"]),
      batesRange,
    };
    if (batesBegin?.toLowerCase() === normBates || batesEnd?.toLowerCase() === normBates) {
      return candidate;
    }
    if (!fallback) fallback = candidate;
  }
  return fallback;
}

function extractDocumentText(payload: unknown): string {
  if (typeof payload === "string") return payload;
  const rec = asRecord(payload);
  return pickString(rec, ["text", "extractedText", "extracted_text", "body", "content"]) ?? "";
}

async function checkBatesItem(
  client: LitcoClient,
  item: CiteCheckItemInput,
  index: number,
): Promise<CiteCheckItemReport> {
  if (client.kind !== "connection") {
    return {
      index,
      kind: "bates",
      passed: false,
      status: "fail",
      ...(item.bates ? { bates: item.bates } : {}),
      ...(item.documentId ? { documentId: item.documentId } : {}),
      resolved: { found: false, reason: "requires_connection_token" },
      issues: [
        "Matter Bates verification requires a personal LitCo connection token (lku_…); a firm API key (lkf_…) reaches published case law only.",
      ],
    };
  }

  let documentId = item.documentId?.trim();
  let title: string | undefined;
  let batesRange: string | undefined = item.bates?.trim();

  if (!documentId) {
    if (!item.matterId || !item.bates) {
      return {
        index,
        kind: "bates",
        passed: false,
        status: "fail",
        ...(item.bates ? { bates: item.bates } : {}),
        resolved: { found: false, reason: "missing_locator" },
        issues: ["Provide either documentId or both matterId and bates to verify a matter document."],
      };
    }
    const searchResult = await client.request(`/api/matters/${seg(item.matterId)}/search`, {
      query: { bates: item.bates.trim(), limit: 5 },
    });
    const matched = extractDocumentIdAndMeta(searchResult, item.bates);
    if (!matched) {
      return {
        index,
        kind: "bates",
        passed: false,
        status: "fail",
        bates: item.bates,
        resolved: { found: false, reason: "bates_not_found" },
        issues: [`No document matching Bates "${item.bates}" was found in this matter.`],
      };
    }
    documentId = matched.documentId;
    title = matched.title;
    batesRange = matched.batesRange ?? batesRange;
  } else {
    try {
      const meta = asRecord(await client.request(`/api/documents/${seg(documentId)}`));
      title = pickString(meta, ["title", "fileName", "file_name", "subject"]);
      const begin = pickString(meta, ["batesBegin", "bates_begin", "bates"]);
      const end = pickString(meta, ["batesEnd", "bates_end"]);
      if (begin) batesRange = end && end !== begin ? `${begin}–${end}` : begin;
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403 || err.status === 404)) {
        throw err;
      }
      // Best-effort metadata fetch; continue to text read
    }
  }

  const textPayload = await client.request(`/api/documents/${seg(documentId)}/text`);
  const docText = extractDocumentText(textPayload);
  const issues: string[] = [];
  let quoteCheck: CiteCheckItemReport["quoteCheck"];
  let status: CiteCheckStatus = "pass";

  if (item.quote !== undefined) {
    const claimedPage = parseClaimedPage(item.pincite ?? item.paragraphNumber);
    const local = verifyQuoteInText(item.quote, docText, { claimedPage });
    quoteCheck = {
      verdict: local.verdict,
      ...(local.similarity !== undefined ? { similarity: local.similarity } : {}),
      ...(local.diff ? { diff: local.diff } : {}),
      ...(local.matchedText ? { matchedText: local.matchedText } : {}),
      ...(local.pinpointCorrect !== undefined ? { pinpointCorrect: local.pinpointCorrect } : {}),
      ...(claimedPage !== undefined
        ? { claimedPincite: claimedPage }
        : item.pincite !== undefined
          ? { claimedPincite: item.pincite }
          : {}),
      ...(local.reason ? { reason: local.reason } : {}),
    };

    if (local.verdict === "verified_fuzzy") {
      status = "fail";
      issues.push("Quotation only partially matches matter document text (fuzzy match — review exact word diff).");
    } else if (local.verdict === "not_found") {
      status = "fail";
      issues.push(`Quotation was not found in matter document ${batesRange ?? documentId}.`);
    } else if (local.verdict === "not_checked") {
      status = "unchecked";
      if (local.reason) issues.push(local.reason);
    }
    if (local.pinpointCorrect === false) {
      status = "fail";
      issues.push(
        `Page pincite mismatch: quotation appears on page ${local.detectedPage ?? "unknown"}, not page ${claimedPage}.`,
      );
    }
  }

  return {
    index,
    kind: "bates",
    passed: status === "pass",
    status,
    ...(item.bates ? { bates: item.bates } : {}),
    documentId,
    resolved: {
      found: true,
      ...(title ? { title } : {}),
      ...(batesRange ? { batesRange } : {}),
    },
    ...(quoteCheck ? { quoteCheck } : {}),
    issues,
  };
}

function normalizeBriefCheckResponse(raw: unknown): CiteCheckReport {
  const root = asRecord(raw);
  const report = asRecord(root?.report) ?? root;
  const briefName = typeof root?.briefName === "string" ? root.briefName : null;
  const authorities = Array.isArray(report?.authorities) ? report.authorities : [];

  const results: CiteCheckItemReport[] = authorities.map((entry, index) => {
    const rec = asRecord(entry) ?? {};
    const kind = rec.kind === "statute" ? "statute" : "case";
    const citeAsWritten = pickString(rec, ["citeAsWritten", "cite"]) ?? "";
    const res = asRecord(rec.resolution) ?? {};
    const resStatus = pickString(res, ["status"]) ?? "unresolved";
    const found = resStatus === "resolved" || resStatus === "statute_resolved";
    const quoteChecks = Array.isArray(rec.quoteChecks) ? rec.quoteChecks : [];
    const firstQuote = asRecord(quoteChecks[0]);
    const pincites = Array.isArray(rec.pincites) ? rec.pincites : [];
    const firstPincite = asRecord(pincites[0]);
    const treatmentRec = asRecord(rec.treatment);
    const overall = pickString(rec, ["overall"]);
    const issues: string[] = [];

    if (!found) {
      issues.push(`Authority "${citeAsWritten}" could not be resolved (${pickString(res, ["reason"]) ?? resStatus}).`);
    }
    let worstQuoteVerdict: "verified_exact" | "verified_fuzzy" | "not_found" | "not_checked" | undefined;
    for (const q of quoteChecks) {
      const qr = asRecord(q);
      const v = pickString(qr, ["verdict"]) as typeof worstQuoteVerdict;
      if (v === "not_found") {
        worstQuoteVerdict = "not_found";
        issues.push("Quotation was not found in the cited authority.");
      } else if (v === "verified_fuzzy" && worstQuoteVerdict !== "not_found") {
        worstQuoteVerdict = "verified_fuzzy";
        issues.push("Quotation only partially matches reporter text (review word diff).");
      } else if (v === "not_checked" && !worstQuoteVerdict) {
        worstQuoteVerdict = "not_checked";
      } else if (v === "verified_exact" && !worstQuoteVerdict) {
        worstQuoteVerdict = "verified_exact";
      }
    }
    const pinciteStatus = pickString(firstPincite, ["status"]);
    if (pinciteStatus === "drift" || pinciteStatus === "out_of_range") {
      issues.push(pickString(firstPincite, ["detail"]) ?? `Pincite issue: ${pinciteStatus}.`);
    }
    const treatmentVerdict = pickString(treatmentRec, ["verdict"]);
    if (treatmentVerdict === "no") {
      issues.push(pickString(treatmentRec, ["worstFlag"]) ?? "Negative subsequent treatment flagged.");
    } else if (treatmentVerdict === "uncertain") {
      issues.push(pickString(treatmentRec, ["worstFlag"]) ?? "Subsequent treatment caution.");
    }

    let status: CiteCheckStatus;
    if (
      !found ||
      worstQuoteVerdict === "not_found" ||
      worstQuoteVerdict === "verified_fuzzy" ||
      pinciteStatus === "drift" ||
      pinciteStatus === "out_of_range" ||
      treatmentVerdict === "no"
    ) {
      status = "fail";
    } else if (overall === "warning" || treatmentVerdict === "uncertain") {
      status = "warning";
    } else if (worstQuoteVerdict === "not_checked") {
      status = "unchecked";
    } else {
      status = "pass";
    }

    return {
      index,
      kind,
      passed: status === "pass",
      status,
      ...(citeAsWritten ? { cite: citeAsWritten } : {}),
      ...(pickString(res, ["opinionId"]) ? { opinionId: pickString(res, ["opinionId"]) } : {}),
      resolved: {
        found,
        ...(pickString(res, ["caseName"]) ? { caseName: pickString(res, ["caseName"]) } : {}),
        ...(citeAsWritten ? { citation: citeAsWritten } : {}),
        ...(pickString(res, ["reason"]) ? { reason: pickString(res, ["reason"]) } : {}),
      },
      ...(firstQuote
        ? {
            quoteCheck: {
              verdict: (pickString(firstQuote, ["verdict"]) ?? "not_checked") as
                | "verified_exact"
                | "verified_fuzzy"
                | "not_found"
                | "not_checked",
              ...(typeof firstQuote.similarity === "number" ? { similarity: firstQuote.similarity } : {}),
              ...(pickString(firstQuote, ["diff"]) ? { diff: pickString(firstQuote, ["diff"]) } : {}),
              ...(pickString(firstQuote, ["matchedText"])
                ? { matchedText: pickString(firstQuote, ["matchedText"]) }
                : {}),
              ...(pickString(firstQuote, ["anchor"]) ? { anchor: pickString(firstQuote, ["anchor"]) } : {}),
              ...(typeof firstQuote.matchedParagraph === "number"
                ? { matchedParagraph: firstQuote.matchedParagraph }
                : {}),
              ...(pinciteStatus === "verified"
                ? { pinpointCorrect: true }
                : pinciteStatus === "drift" || pinciteStatus === "out_of_range"
                  ? { pinpointCorrect: false }
                  : {}),
            },
          }
        : {}),
      ...(treatmentRec
        ? {
            treatment: {
              status: treatmentVerdict ?? pickString(treatmentRec, ["status"]) ?? "unavailable",
              ...(typeof treatmentRec.negativeCount === "number"
                ? { negativeCount: treatmentRec.negativeCount }
                : {}),
              ...(pickString(treatmentRec, ["worstFlag"])
                ? { mostNegative: pickString(treatmentRec, ["worstFlag"]) }
                : {}),
            },
          }
        : {}),
      issues,
    };
  });

  return summarizeResults("brief", results, briefName);
}

function inferItemKind(item: CiteCheckItemInput): "case" | "statute" | "bates" {
  if (item.kind) return item.kind;
  if (item.bates || item.documentId) return "bates";
  if (item.cite && isStatuteCite(item.cite)) return "statute";
  return "case";
}

export async function runCiteCheck(
  client: LitcoClient,
  input: CiteCheckToolInput,
  opts: ResearchRuntimeOptions = {},
): Promise<CiteCheckReport> {
  // Full brief mode (pasted text or matter document id)
  if (input.briefText !== undefined || input.briefDocumentId !== undefined) {
    if (input.briefText !== undefined && input.briefDocumentId !== undefined) {
      throw new Error("Pass either briefText or briefDocumentId, not both.");
    }
    if (client.kind !== "connection") {
      throw new Error(
        "Full-brief cite-check requires a personal LitCo connection token (lku_…). With a firm API key (lkf_…), pass individual items in `citations` instead.",
      );
    }
    if (input.briefDocumentId !== undefined && !input.matterId) {
      throw new Error("matterId is required when checking a matter document with briefDocumentId.");
    }
    const raw = await client.request("/api/litlex/brief-check", {
      method: "POST",
      json: {
        ...(input.briefText !== undefined ? { text: input.briefText } : {}),
        ...(input.briefDocumentId !== undefined ? { documentId: input.briefDocumentId } : {}),
        ...(input.matterId !== undefined ? { matterId: input.matterId } : {}),
        ...(input.briefName !== undefined ? { briefName: input.briefName } : {}),
      },
    });
    return normalizeBriefCheckResponse(raw);
  }

  // Single-item shorthand or batch citations array
  const items: CiteCheckItemInput[] =
    input.citations && input.citations.length > 0
      ? input.citations
      : [
          {
            kind: input.kind,
            cite: input.cite,
            opinionId: input.opinionId,
            quote: input.quote,
            paragraphNumber: input.paragraphNumber,
            pincite: input.pincite,
            matterId: input.matterId,
            bates: input.bates,
            documentId: input.documentId,
            checkTreatment: input.checkTreatment,
          },
        ];

  const hasAnyLocator = items.some((it) => it.cite || it.opinionId || it.quote || it.bates || it.documentId);
  if (!hasAnyLocator) {
    throw new Error(
      "Provide a citation to check (cite, opinionId, quote, bates/documentId), a `citations` array, or `briefText`.",
    );
  }

  const results: CiteCheckItemReport[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const kind = inferItemKind(item);
    if (kind === "bates") {
      results.push(await checkBatesItem(client, item, i));
    } else if (kind === "statute") {
      results.push(await checkStatuteItem(client, item, i, opts));
    } else {
      results.push(await checkCaseItem(client, item, i, opts));
    }
  }

  return summarizeResults("citations", results);
}
