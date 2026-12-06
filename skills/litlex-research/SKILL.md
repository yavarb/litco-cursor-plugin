---
name: litco-litlex-research
description: Research case law with LitCo Research — search opinions, read them, check how later courts treated them, resolve citations and verify quotations. Use for any legal-research question or before citing a case.
---

# LitCo Research

Preferred tools: `litco_research_search`, `litco_research_citator`, `litco_cite_check`.
Additional corpus tools: `litlex_search`, `litlex_get_opinion`, `litlex_citator`,
`litlex_resolve_citations`, `litlex_check_quote`, `litlex_statute`.

## Workflow

1. **Search** with `litco_research_search` (`q` ≥ 3 characters) for federal/state opinions,
   USC statutes, and CFR regulations. Terms-and-connectors syntax routes to the boolean lane
   automatically; force it with `mode: "boolean"`. Narrow with `court`, `level`, `after`,
   `before` (YYYY-MM-DD), `judge`, `reporter`, or `treatment`. Set `scope: "statute"` (or pass
   a USC/CFR cite) for statutory text.
2. **Read** the strongest hits with `litlex_get_opinion` before relying on them.
   Quote from the text you read — never from memory.
3. **Check treatment** with `litco_research_citator` (by `opinionId` or directly by reporter
   `cite`, optionally with `includeAuthorities: true`) before citing an opinion as good law.
4. **Verify every citation, quotation, and Bates reference** you put in a draft with
   `litco_cite_check` — single citation, a mixed batch of case/statute/Bates items in
   `citations`, or full `briefText`. Report any `fail` or `warning` item (including exact word
   diffs and pincite mismatches) rather than silently rewriting quotes.

## Rules

- Never invent a citation, pin cite, or quotation. If LitCo Research can't find it,
  say so.
- Give the opinion id and citation for every authority you rely on, so the
  person can open it.
