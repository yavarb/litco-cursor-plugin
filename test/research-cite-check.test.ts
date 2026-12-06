import { describe, expect, it } from "vitest";
import {
  buildWordDiff,
  detectPageForOffset,
  isStatuteCite,
  normalizeCorpusText,
  normalizeQuoteSide,
  verifyQuoteInText,
} from "../src/cite-check.js";
import {
  ConfigError,
  LitcoClient,
  ResearchApiClient,
  resolveResearchApiConfig,
} from "../src/client.js";
import { registerTools } from "../src/mcp-server.js";

const LKU = "lku_" + "A".repeat(43);
const LKF = "lkf_" + "B".repeat(43);
const LLX = "llx_" + "R".repeat(32);

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function captureTools(
  fetchImpl: typeof fetch,
  opts: {
    kind?: "connection" | "firm_key";
    readOnly?: boolean;
    baseUrl?: string;
    researchApi?: ResearchApiClient;
  } = {},
) {
  const handlers = new Map<string, Handler>();
  const descriptions = new Map<string, string>();
  const server = {
    registerTool: (name: string, meta: { description: string }, cb: Handler) => {
      handlers.set(name, cb);
      descriptions.set(name, meta.description);
    },
  } as never;
  const kind = opts.kind ?? "connection";
  const client = new LitcoClient(
    opts.baseUrl ?? "https://acme.litco.ai",
    {
      kind,
      token: kind === "connection" ? LKU : LKF,
      source: kind === "connection" ? "file" : "env:LITCO_API_KEY",
      ...(kind === "connection" ? { baseUrl: opts.baseUrl ?? "https://acme.litco.ai" } : {}),
    },
    fetchImpl,
  );
  const specs = registerTools(server, client, {
    readOnly: opts.readOnly ?? false,
    researchApi: opts.researchApi,
  });
  return { handlers, descriptions, specs };
}

describe("deterministic quote normalization, diffing, and page detection", () => {
  it("normalizes curly quotes, soft hyphens, ellipses, and bracketed alterations", () => {
    expect(normalizeCorpusText("“Plaus\u00ADibility” requires   more")).toBe('"plausibility" requires more');
    expect(normalizeQuoteSide("[T]he claim [of plaintiff] ... must be plausible")).toBe("the claim must be plausible");
  });

  it("detects exact and fuzzy quotes with word-level diffs and page markers", () => {
    const doc = [
      "--- Page 1 ---",
      "Board minutes for Example Corp. dated January 12.",
      "--- Page 2 ---",
      "The committee approved the quarterly licensing agreement without objection.",
    ].join("\n");

    const exact = verifyQuoteInText("approved the quarterly licensing agreement without objection", doc, {
      claimedPage: 2,
    });
    expect(exact.verdict).toBe("verified_exact");
    expect(exact.detectedPage).toBe(2);
    expect(exact.pinpointCorrect).toBe(true);

    const wrongPage = verifyQuoteInText("approved the quarterly licensing agreement without objection", doc, {
      claimedPage: 1,
    });
    expect(wrongPage.verdict).toBe("verified_exact");
    expect(wrongPage.pinpointCorrect).toBe(false);

    const fuzzy = verifyQuoteInText("The committee approved the annual licensing contract without objection", doc);
    expect(fuzzy.verdict).toBe("verified_fuzzy");
    expect(fuzzy.similarity).toBeGreaterThanOrEqual(0.55);
    expect(fuzzy.diff).toContain("-annual");
    expect(fuzzy.diff).toContain("+quarterly");

    const missing = verifyQuoteInText("completely unrelated sentence about maritime salvage law", doc);
    expect(missing.verdict).toBe("not_found");
  });

  it("detects form-feed page offsets and statutory citations", () => {
    const ffDoc = "First page content\fSecond page text here\fThird page";
    expect(detectPageForOffset(ffDoc, 5)).toBe(1);
    expect(detectPageForOffset(ffDoc, ffDoc.indexOf("Second"))).toBe(2);
    expect(detectPageForOffset(ffDoc, ffDoc.indexOf("Third"))).toBe(3);

    expect(isStatuteCite("17 U.S.C. § 107")).toBe(true);
    expect(isStatuteCite("17 C.F.R. § 240.10b-5")).toBe(true);
    expect(isStatuteCite("usc:15:2")).toBe(true);
    expect(isStatuteCite("550 U.S. 544")).toBe(false);
    expect(buildWordDiff("a b c", "a d c")).toBe("a -b +d c");
  });
});

describe("standalone ResearchApiClient isolation and origin guards", () => {
  it("requires both URL and key together and rejects lku_/lkf_ tokens", () => {
    expect(resolveResearchApiConfig({})).toBeNull();
    expect(() => resolveResearchApiConfig({ LITCO_RESEARCH_API_URL: "https://research.litco.ai" })).toThrow(ConfigError);
    expect(() => resolveResearchApiConfig({ LITCO_RESEARCH_API_KEY: LLX })).toThrow(ConfigError);
    expect(() =>
      resolveResearchApiConfig({ LITCO_RESEARCH_API_URL: "https://research.litco.ai", LITCO_RESEARCH_API_KEY: LKU }),
    ).toThrow(ConfigError);
    expect(() =>
      resolveResearchApiConfig({ LITCO_RESEARCH_API_URL: "https://research.litco.ai", LITCO_RESEARCH_API_KEY: LKF }),
    ).toThrow(ConfigError);
    expect(() =>
      resolveResearchApiConfig({ LITCO_RESEARCH_API_URL: "http://research.litco.ai", LITCO_RESEARCH_API_KEY: LLX }),
    ).toThrow(ConfigError);

    const cfg = resolveResearchApiConfig({
      LITCO_RESEARCH_API_URL: "https://research.litco.ai/extra",
      LITCO_RESEARCH_API_KEY: LLX,
    });
    expect(cfg).toEqual({ baseUrl: "https://research.litco.ai", apiKey: LLX });
  });

  it("enforces /v1/ path prefix, no redirects, and never leaks API key on errors", async () => {
    const client = new ResearchApiClient(
      { baseUrl: "https://research.litco.ai", apiKey: LLX },
      (async (_url: string, init: RequestInit) => {
        expect(init.redirect).toBe("error");
        expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${LLX}`);
        return json({ error: { code: "unauthorized", message: "bad key" } }, 401);
      }) as never,
    );
    expect(() => client.url("/api/me")).toThrow(/\/v1\//);
    const err = (await client.request("/v1/search", { method: "POST", json: { query: "test" } }).catch((e) => e)) as Error;
    expect(err.message).toMatch(/refused the key/);
    expect(err.message).not.toContain(LLX);
  });
});

describe("litco_research_search", () => {
  it("routes case-law searches with full filter params and auto-routes USC/CFR statutes", async () => {
    const seen: Array<{ url: string; auth: string }> = [];
    const { handlers, descriptions } = captureTools((async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), auth: (init.headers as Record<string, string>).authorization });
      if (String(url).includes("/api/litlex/statute")) {
        return json({ statute: { status: "ok", unit: { citation: "17 U.S.C. § 107", text: "Fair use text" } } });
      }
      return json({ hits: [{ opinion_id: "op_1", case_name: "Example v. Board" }], total: 1 });
    }) as never);

    expect(descriptions.get("litco_research_search")).toContain("verified legal research corpus");
    expect(descriptions.get("litco_research_search")).not.toMatch(/LitKit|LitLex/);

    const casesRes = await handlers.get("litco_research_search")!({
      q: "plausibility pleading standard",
      mode: "boolean",
      court: "scotus,ca9",
      level: "federal_supreme",
      after: "2007-01-01",
      before: "2025-12-31",
      treatment: "clean",
      topK: 10,
    });
    expect(casesRes.isError).toBeUndefined();
    expect(JSON.parse(casesRes.content[0]!.text).hits).toHaveLength(1);
    expect(seen[0]!.url).toContain("https://acme.litco.ai/api/litlex/search?");
    expect(seen[0]!.url).toContain("mode=boolean");
    expect(seen[0]!.url).toContain("court=scotus%2Cca9");
    expect(seen[0]!.url).toContain("treatment=clean");
    expect(seen[0]!.auth).toBe(`Bearer ${LKU}`);

    // Auto-detected statute citation routes to /api/litlex/statute
    const statRes = await handlers.get("litco_research_search")!({ q: "17 U.S.C. § 107" });
    expect(statRes.isError).toBeUndefined();
    expect(seen[1]!.url).toBe("https://acme.litco.ai/api/litlex/statute?cite=17+U.S.C.+%C2%A7+107");
  });

  it("stays registered in --read-only mode and routes to isolated ResearchApiClient when configured", async () => {
    const shardCalls: string[] = [];
    const researchCalls: Array<{ url: string; auth: string }> = [];
    const researchApi = new ResearchApiClient(
      { baseUrl: "https://research.litco.ai", apiKey: LLX },
      (async (url: string, init: RequestInit) => {
        researchCalls.push({ url: String(url), auth: (init.headers as Record<string, string>).authorization });
        return json({ data: { hits: [{ opinion_id: "op_v1" }] } });
      }) as never,
    );
    const { handlers } = captureTools(
      (async (url: string) => {
        shardCalls.push(String(url));
        return json({});
      }) as never,
      { readOnly: true, researchApi },
    );

    const res = await handlers.get("litco_research_search")!({ q: "summary judgment burden", court: "scotus" });
    expect(res.isError).toBeUndefined();
    expect(shardCalls).toHaveLength(0);
    expect(researchCalls).toEqual([{ url: "https://research.litco.ai/v1/search", auth: `Bearer ${LLX}` }]);
    // Verify firm connection token never leaked to research API
    expect(researchCalls[0]!.auth).not.toContain(LKU);
  });

  it("returns clean structured error on 403/401 without echoing tokens", async () => {
    const { handlers } = captureTools((async () => json({ error: "forbidden" }, 403)) as never);
    const res = await handlers.get("litco_research_search")!({ q: "hearsay exception" });
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/permission/i);
    expect(res.content[0]!.text).not.toContain(LKU);
  });
});

describe("litco_research_citator", () => {
  it("resolves a reporter cite automatically, fetches treatment, and optionally loads authorities", async () => {
    const urls: string[] = [];
    const { handlers } = captureTools((async (url: string) => {
      urls.push(String(url));
      if (String(url).endsWith("/api/litlex/cite-resolve")) {
        return json({
          results: [{ cite: "550 U.S. 544", matches: [{ opinion_id: "op_twombly", case_name: "Bell Atlantic v. Twombly" }] }],
        });
      }
      if (String(url).includes("/citator")) {
        return json({
          status: "ok",
          banner_status: "clean",
          assessment: { status: "likely_yes" },
          negative_treatment_count: 0,
        });
      }
      if (String(url).includes("/authorities")) {
        return json({ authorities: [{ raw_cite: "355 U.S. 41", resolved: true }] });
      }
      return json({}, 404);
    }) as never);

    const res = await handlers.get("litco_research_citator")!({
      cite: "550 U.S. 544",
      treatment: "negative",
      limit: 5,
      includeAuthorities: true,
    });
    expect(res.isError).toBeUndefined();
    const parsed = JSON.parse(res.content[0]!.text);
    expect(parsed.banner_status).toBe("clean");
    expect(parsed.resolvedFrom).toEqual({
      cite: "550 U.S. 544",
      opinionId: "op_twombly",
      caseName: "Bell Atlantic v. Twombly",
    });
    expect(parsed.authorities.authorities).toHaveLength(1);
    expect(urls).toEqual([
      "https://acme.litco.ai/api/litlex/cite-resolve",
      "https://acme.litco.ai/api/litlex/opinions/op_twombly/citator?treatment=negative&limit=5",
      "https://acme.litco.ai/api/litlex/opinions/op_twombly/authorities",
    ]);
  });

  it("handles unresolved citations cleanly and fails soft when authorities lookup fails", async () => {
    const { handlers: unresolvedHandlers } = captureTools((async () =>
      json({ results: [{ cite: "999 U.S. 999", matches: [] }] })) as never);
    const unresolved = await unresolvedHandlers.get("litco_research_citator")!({ cite: "999 U.S. 999" });
    expect(unresolved.isError).toBeUndefined();
    expect(JSON.parse(unresolved.content[0]!.text).status).toBe("unresolved");

    const { handlers: authFailHandlers } = captureTools((async (url: string) => {
      if (String(url).includes("/authorities")) return json({ error: "not_found" }, 404);
      return json({ status: "ok", banner_status: "clean" });
    }) as never);
    const partial = await authFailHandlers.get("litco_research_citator")!({
      opinionId: "op_123",
      includeAuthorities: true,
    });
    expect(partial.isError).toBeUndefined();
    const body = JSON.parse(partial.content[0]!.text);
    expect(body.banner_status).toBe("clean");
    expect(body.authoritiesError).toBeTruthy();

    const missingInput = await authFailHandlers.get("litco_research_citator")!({});
    expect(missingInput.isError).toBe(true);
    expect(missingInput.content[0]!.text).toMatch(/opinionId or cite/);
  });
});

describe("litco_cite_check", () => {
  it("verifies a mixed batch of case law, statute/CFR, and matter Bates documents in one unified call", async () => {
    const { handlers } = captureTools((async (url: string, init: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/api/litlex/cite-resolve")) {
        const body = JSON.parse(String(init.body)) as { cites: string[] };
        if (body.cites[0] === "550 U.S. 544") {
          return json({ results: [{ matches: [{ opinion_id: "op_twombly", case_name: "Bell Atlantic Corp. v. Twombly" }] }] });
        }
        if (body.cites[0] === "355 U.S. 41") {
          return json({ results: [{ matches: [{ opinion_id: "op_conley", case_name: "Conley v. Gibson" }] }] });
        }
        return json({ results: [{ matches: [] }] });
      }
      if (u.endsWith("/api/litlex/cite-check")) {
        const body = JSON.parse(String(init.body)) as { opinionId?: string; quote: string };
        if (body.opinionId === "op_twombly") {
          return json({
            verdict: "verified_exact",
            pinpoint_correct: true,
            match: {
              anchor: "twombly::p.14",
              opinion_id: "op_twombly",
              case_name: "Bell Atlantic Corp. v. Twombly",
              paragraph_number: 14,
              matched_text: "enough facts to state a claim to relief that is plausible on its face",
            },
          });
        }
        return json({
          verdict: "verified_fuzzy",
          pinpoint_correct: false,
          match: {
            anchor: "conley::p.5",
            opinion_id: "op_conley",
            case_name: "Conley v. Gibson",
            paragraph_number: 5,
            similarity: 0.72,
            matched_text: "no set of facts in support of his claim",
            diff: "no set of facts -proving +in +support +of his claim",
          },
        });
      }
      if (u.includes("/opinions/op_twombly/citator")) {
        return json({ status: "ok", banner_status: "clean", negative_treatment_count: 0 });
      }
      if (u.includes("/opinions/op_conley/citator")) {
        return json({
          status: "ok",
          banner_status: "negative",
          assessment: { status: "no" },
          negative_treatment_count: 12,
          most_negative_treatment: { treatment: "overruled", citing_case: "Bell Atlantic Corp. v. Twombly" },
        });
      }
      if (u.includes("/api/litlex/statute")) {
        return json({
          statute: {
            status: "ok",
            unit: {
              citation: "17 U.S.C. § 107",
              heading: "Limitations on exclusive rights: Fair use",
              text: "Notwithstanding the provisions of sections 106 and 106A, the fair use of a copyrighted work is not an infringement of copyright.",
            },
          },
        });
      }
      if (u.includes("/api/matters/mat_1/search")) {
        return json({
          documents: [{ id: "doc_bates_1", title: "Quarterly Board Minutes", batesBegin: "ACME-000123", batesEnd: "ACME-000125" }],
        });
      }
      if (u.endsWith("/api/documents/doc_bates_1/text")) {
        return json({
          text: "--- Page 1 ---\nOpening remarks.\n--- Page 2 ---\nThe board declined to renew the vendor contract on March 15.",
        });
      }
      return json({ error: "not_found" }, 404);
    }) as never);

    const res = await handlers.get("litco_cite_check")!({
      citations: [
        {
          cite: "550 U.S. 544",
          quote: "enough facts to state a claim to relief that is plausible on its face",
          paragraphNumber: 14,
        },
        {
          cite: "355 U.S. 41",
          quote: "no set of facts proving his claim",
          paragraphNumber: 9,
        },
        {
          cite: "17 U.S.C. § 107",
          quote: "fair use of a copyrighted work is not an infringement of copyright",
        },
        {
          matterId: "mat_1",
          bates: "ACME-000123",
          quote: "The board declined to renew the vendor contract on March 15.",
          pincite: 2,
        },
      ],
    });

    expect(res.isError).toBeUndefined();
    const report = JSON.parse(res.content[0]!.text);
    expect(report.mode).toBe("citations");
    expect(report.summary).toEqual({
      total: 4,
      passed: 3,
      warnings: 0,
      failed: 1,
      unchecked: 0,
      allPassed: false,
    });

    // Item 0: exact case match + pincite + clean treatment -> pass
    expect(report.results[0]).toMatchObject({
      kind: "case",
      passed: true,
      status: "pass",
      opinionId: "op_twombly",
      quoteCheck: { verdict: "verified_exact", pinpointCorrect: true },
      treatment: { status: "clean" },
      issues: [],
    });

    // Item 1: fuzzy match + pincite mismatch + negative treatment -> fail with exact diff
    expect(report.results[1].passed).toBe(false);
    expect(report.results[1].status).toBe("fail");
    expect(report.results[1].quoteCheck.verdict).toBe("verified_fuzzy");
    expect(report.results[1].quoteCheck.diff).toContain("-proving");
    expect(report.results[1].quoteCheck.pinpointCorrect).toBe(false);
    expect(report.results[1].treatment.status).toBe("negative");
    expect(report.results[1].issues.length).toBeGreaterThanOrEqual(3);

    // Item 2: statute verified exact -> pass
    expect(report.results[2]).toMatchObject({
      kind: "statute",
      passed: true,
      status: "pass",
      quoteCheck: { verdict: "verified_exact" },
    });

    // Item 3: matter Bates verified exact + page 2 verified -> pass
    expect(report.results[3]).toMatchObject({
      kind: "bates",
      passed: true,
      status: "pass",
      documentId: "doc_bates_1",
      resolved: { found: true, batesRange: "ACME-000123–ACME-000125" },
      quoteCheck: { verdict: "verified_exact", pinpointCorrect: true },
    });
  });

  it("flags matter Bates fuzzy quote diffs and page mismatches, and refuses Bates checks on firm API keys (lkf_)", async () => {
    const { handlers } = captureTools((async (url: string) => {
      if (String(url).endsWith("/api/documents/doc_99")) {
        return json({ id: "doc_99", title: "Pricing Memo", batesBegin: "ACME-000900" });
      }
      if (String(url).endsWith("/api/documents/doc_99/text")) {
        return json({
          text: "--- Page 1 ---\nAnnual rebate cap is fifteen percent.\n--- Page 2 ---\nSigned by finance.",
        });
      }
      return json({}, 404);
    }) as never);

    const fuzzyRes = await handlers.get("litco_cite_check")!({
      documentId: "doc_99",
      quote: "Annual rebate cap is twenty percent.",
      pincite: 2,
    });
    const fuzzyReport = JSON.parse(fuzzyRes.content[0]!.text);
    expect(fuzzyReport.summary.failed).toBe(1);
    expect(fuzzyReport.results[0].quoteCheck.verdict).toBe("verified_fuzzy");
    expect(fuzzyReport.results[0].quoteCheck.diff).toContain("-twenty");
    expect(fuzzyReport.results[0].quoteCheck.diff).toContain("+fifteen");
    expect(fuzzyReport.results[0].quoteCheck.pinpointCorrect).toBe(false);

    // Firm API key cannot access matter Bates documents (no network call, no token leak)
    let called = false;
    const { handlers: firmHandlers } = captureTools(
      (async () => {
        called = true;
        return json({});
      }) as never,
      { kind: "firm_key" },
    );
    const firmBates = await firmHandlers.get("litco_cite_check")!({
      matterId: "mat_1",
      bates: "ACME-000123",
      quote: "some claimed quote",
    });
    expect(called).toBe(false);
    expect(firmBates.isError).toBeUndefined();
    const firmReport = JSON.parse(firmBates.content[0]!.text);
    expect(firmReport.results[0].status).toBe("fail");
    expect(firmReport.results[0].resolved.reason).toBe("requires_connection_token");
    expect(firmBates.content[0]!.text).not.toContain(LKF);
  });

  it("supports full-brief deterministic cite-check via /api/litlex/brief-check and rejects it on firm keys", async () => {
    const { handlers } = captureTools((async (url: string, init: RequestInit) => {
      expect(String(url)).toBe("https://acme.litco.ai/api/litlex/brief-check");
      expect(init.method).toBe("POST");
      return json({
        briefName: "Motion to Dismiss",
        report: {
          authorities: [
            {
              kind: "case",
              citeAsWritten: "550 U.S. 544",
              resolution: { status: "resolved", opinionId: "op_twombly", caseName: "Bell Atlantic Corp. v. Twombly" },
              quoteChecks: [{ verdict: "verified_exact", matchedParagraph: 14, anchor: "twombly::p.14" }],
              pincites: [{ status: "verified" }],
              treatment: { status: "checked", verdict: "likely_yes" },
              overall: "clean",
            },
            {
              kind: "case",
              citeAsWritten: "999 F.3d 123",
              resolution: { status: "unresolved", reason: "not_in_corpus" },
              quoteChecks: [],
              pincites: [],
              treatment: { status: "unavailable" },
              overall: "unresolved",
            },
          ],
        },
      });
    }) as never);

    const res = await handlers.get("litco_cite_check")!({
      briefText: "See 550 U.S. 544 and 999 F.3d 123.",
      briefName: "Motion to Dismiss",
    });
    expect(res.isError).toBeUndefined();
    const report = JSON.parse(res.content[0]!.text);
    expect(report.mode).toBe("brief");
    expect(report.briefName).toBe("Motion to Dismiss");
    expect(report.summary).toEqual({
      total: 2,
      passed: 1,
      warnings: 0,
      failed: 1,
      unchecked: 0,
      allPassed: false,
    });

    const { handlers: firmHandlers } = captureTools((async () => json({})) as never, { kind: "firm_key" });
    const firmBrief = await firmHandlers.get("litco_cite_check")!({ briefText: "See 550 U.S. 544." });
    expect(firmBrief.isError).toBe(true);
    expect(firmBrief.content[0]!.text).toMatch(/personal LitCo connection token/);
    expect(firmBrief.content[0]!.text).not.toContain(LKF);
  });

  it("routes case-law cite-check to standalone Research API /v1/cite-check without leaking shard tokens", async () => {
    const researchUrls: Array<{ url: string; auth: string }> = [];
    const shardUrls: string[] = [];
    const researchApi = new ResearchApiClient(
      { baseUrl: "https://research.litco.ai", apiKey: LLX },
      (async (url: string, init: RequestInit) => {
        researchUrls.push({ url: String(url), auth: (init.headers as Record<string, string>).authorization });
        if (String(url).includes("/v1/cite/resolve")) {
          return json({ data: { matches: [{ opinion_id: "op_42", case_name: "Example v. State" }] } });
        }
        if (String(url).endsWith("/v1/cite-check")) {
          return json({
            data: {
              verdict: "verified_exact",
              pinpoint_correct: true,
              match: { opinion_id: "op_42", paragraph_number: 3, matched_text: "verified sentence from reporter text" },
            },
          });
        }
        if (String(url).includes("/v1/opinions/op_42/citator")) {
          return json({ data: { assessment: { status: "uncertain" }, negative_treatment_count: 1 } });
        }
        return json({}, 404);
      }) as never,
    );

    const { handlers } = captureTools(
      (async (url: string) => {
        shardUrls.push(String(url));
        return json({});
      }) as never,
      { researchApi },
    );

    const res = await handlers.get("litco_cite_check")!({
      cite: "123 F.3d 456",
      quote: "verified sentence from reporter text",
      paragraphNumber: 3,
    });
    expect(res.isError).toBeUndefined();
    const report = JSON.parse(res.content[0]!.text);
    expect(shardUrls).toHaveLength(0);
    expect(researchUrls.map((r) => r.url)).toEqual([
      "https://research.litco.ai/v1/cite/resolve?cite=123+F.3d+456",
      "https://research.litco.ai/v1/cite-check",
      "https://research.litco.ai/v1/opinions/op_42/citator?max_citing=5",
    ]);
    expect(researchUrls.every((r) => r.auth === `Bearer ${LLX}`)).toBe(true);
    // Exact quote + uncertain citator -> warning
    expect(report.results[0].status).toBe("warning");
    expect(report.summary.warnings).toBe(1);
    expect(report.results[0].treatment.status).toBe("uncertain");
  });
});
