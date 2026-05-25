# clause

Paste a contract, lease, ToS, or NDA and get a structured breakdown: red flags, hidden clauses, rights waived, obligations, and questions to ask before signing.

## What it does

- Accepts up to 100,000 characters of document text
- Sends it through an LLM (via OpenRouter, Gemini 2.0 Flash by default) with a strict JSON schema
- Returns: document type, summary, overall risk score, red flags with quotes, key terms in plain English, time-sensitive items, missing clauses, negotiation tips
- Stores each analysis in SQLite under a short ID so it can be re-fetched
- Per-IP rate limit (15 analyses / hour)

## Stack

Bun + Hono server, `bun:sqlite` for persistence, static HTML/JS frontend in `public/`.

## Run it

```bash
bun install
export OPENROUTER_API_KEY=sk-or-...
bun run dev   # or: bun run start
```

Then open http://localhost:3500.

## Notes

- Required env: `OPENROUTER_API_KEY`. Optional: `PORT` (defaults to 3500).
- SQLite file is hardcoded to `/home/deploy/clause/clause.db` in `src/index.ts` — change that path if running elsewhere.
- Model is set via a `MODEL` constant in `src/index.ts`; swap for any OpenRouter-compatible model.
