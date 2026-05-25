import { Hono } from "hono";
import { serveStatic } from "hono/bun";
import { Database } from "bun:sqlite";

const app = new Hono();
const PORT = Number(process.env.PORT) || 3500;
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
const MODEL = "google/gemini-2.0-flash-001";

// Database
const db = new Database("/home/deploy/clause/clause.db");
db.run(`
  CREATE TABLE IF NOT EXISTS analyses (
    id TEXT PRIMARY KEY,
    analysis TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    ip_address TEXT
  )
`);
db.run(`
  CREATE TABLE IF NOT EXISTS stats (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    total_analyses INTEGER DEFAULT 0
  )
`);
db.run(`INSERT OR IGNORE INTO stats (id, total_analyses) VALUES (1, 0)`);

// Rate limiting
const rateMap = new Map<string, { count: number; reset: number }>();
function rateLimit(ip: string, max = 10, windowMs = 3600000): boolean {
  const now = Date.now();
  const r = rateMap.get(ip);
  if (!r || now > r.reset) {
    rateMap.set(ip, { count: 1, reset: now + windowMs });
    return true;
  }
  if (r.count >= max) return false;
  r.count++;
  return true;
}

// Clean old rate limit entries every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of rateMap) {
    if (now > v.reset) rateMap.delete(k);
  }
}, 600000);

// System prompt for document analysis
const SYSTEM_PROMPT = `You are CLAUSE, an expert AI legal document analyst. Your job is to analyze documents and reveal what most people miss. You provide clear, actionable analysis that helps non-lawyers understand complex documents.

You are thorough, accurate, and always err on the side of protecting the reader's interests. When in doubt, flag it as a concern.

IMPORTANT: Respond ONLY with valid JSON. No markdown wrapping, no code fences, no text outside the JSON.`;

const USER_PROMPT = (text: string) => `Analyze the following document and provide a comprehensive analysis.

DOCUMENT:
---
${text}
---

Respond with a JSON object using this EXACT structure (all fields required):
{
  "documentType": "The type of document (e.g., 'Employment Contract', 'Terms of Service', 'NDA', 'Lease Agreement', 'Privacy Policy')",
  "summary": "A 2-3 sentence plain-English summary of what this document says and its key implications for the reader",
  "overallRisk": {
    "score": 7,
    "label": "Low Risk|Moderate Risk|High Risk|Critical Risk",
    "explanation": "Brief explanation of the overall risk level"
  },
  "redFlags": [
    {
      "title": "Short descriptive title of the issue",
      "description": "Plain-English explanation of why this is concerning",
      "severity": "critical|high|medium|low",
      "quote": "Exact quote from the document that is concerning",
      "suggestion": "What to do about this issue"
    }
  ],
  "keyTerms": [
    {
      "term": "The key term or condition",
      "plainEnglish": "What this means in simple everyday language",
      "impact": "How this specifically affects the reader"
    }
  ],
  "obligations": [
    {
      "title": "What the reader is agreeing to do",
      "details": "Specific details and practical implications"
    }
  ],
  "rightsAffected": [
    {
      "right": "The right being affected",
      "impact": "granted|limited|waived",
      "explanation": "What this means practically"
    }
  ],
  "hiddenClauses": [
    {
      "title": "The hidden or easily-missed item",
      "description": "Why this is important and easy to overlook",
      "quote": "Exact quote from the document"
    }
  ],
  "timeSensitive": [
    {
      "item": "The time-bound item",
      "deadline": "The relevant timeframe",
      "consequence": "What happens if missed"
    }
  ],
  "questions": [
    "Specific question to ask before signing or agreeing"
  ],
  "negotiationTips": [
    "Specific, actionable tip for negotiating better terms"
  ],
  "readability": {
    "gradeLevel": "e.g., College Level, Graduate Level",
    "complexity": "Simple|Moderate|Complex|Very Complex",
    "jargonCount": 12,
    "assessment": "Brief assessment of document readability"
  },
  "missingClauses": [
    {
      "clause": "What clause or protection is missing",
      "importance": "Why it should be included",
      "risk": "What could go wrong without it"
    }
  ]
}`;

// Analyze document via OpenRouter
async function analyzeDocument(text: string): Promise<any> {
  const resp = await fetch("https://openrouter.ai/api/v1/chat/completions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${OPENROUTER_API_KEY}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "https://clause.hsingh.app",
      "X-Title": "CLAUSE - Document Analyzer",
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: USER_PROMPT(text.slice(0, 30000)) },
      ],
      temperature: 0.2,
      max_tokens: 4096,
    }),
  });

  if (!resp.ok) {
    const err = await resp.text();
    console.error("OpenRouter error:", resp.status, err);
    throw new Error(`AI service error: ${resp.status}`);
  }

  const data: any = await resp.json();
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Error("Empty AI response");

  // Extract JSON from response
  const cleaned = content.replace(/```json\n?/g, "").replace(/```\n?/g, "").trim();
  const jsonMatch = cleaned.match(/\{[\s\S]*\}/);
  if (!jsonMatch) throw new Error("Failed to parse AI response as JSON");

  return JSON.parse(jsonMatch[0]);
}

function generateId(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let id = "";
  for (let i = 0; i < 8; i++) id += chars[Math.floor(Math.random() * chars.length)];
  return id;
}

// API Routes
app.post("/api/analyze", async (c) => {
  const ip = c.req.header("x-real-ip") || c.req.header("x-forwarded-for") || "unknown";

  if (!rateLimit(ip, 15)) {
    return c.json({ error: "Rate limit exceeded. You can analyze up to 15 documents per hour." }, 429);
  }

  let body: any;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ error: "Invalid request body." }, 400);
  }

  const text = body?.text?.trim();
  if (!text || text.length < 50) {
    return c.json({ error: "Document is too short. Please provide at least 50 characters." }, 400);
  }
  if (text.length > 100000) {
    return c.json({ error: "Document is too long. Maximum 100,000 characters." }, 400);
  }

  try {
    const analysis = await analyzeDocument(text);
    const id = generateId();

    db.run("INSERT INTO analyses (id, analysis, ip_address) VALUES (?, ?, ?)", [
      id,
      JSON.stringify(analysis),
      ip,
    ]);
    db.run("UPDATE stats SET total_analyses = total_analyses + 1 WHERE id = 1");

    return c.json({ id, analysis });
  } catch (err: any) {
    console.error("Analysis failed:", err.message);
    return c.json({ error: "Analysis failed. Please try again in a moment." }, 500);
  }
});

app.get("/api/analysis/:id", (c) => {
  const { id } = c.req.param();
  const row = db.query("SELECT analysis, created_at FROM analyses WHERE id = ?").get(id) as any;
  if (!row) return c.json({ error: "Analysis not found." }, 404);
  return c.json({ id, analysis: JSON.parse(row.analysis), createdAt: row.created_at });
});

app.get("/api/stats", (c) => {
  const row = db.query("SELECT total_analyses FROM stats WHERE id = 1").get() as any;
  return c.json({ totalAnalyses: row?.total_analyses || 0 });
});

// Fallback to index.html for SPA
app.get("*", serveStatic({ root: "./public", path: "/index.html" }));

// Static files
app.use("/*", serveStatic({ root: "./public" }));

console.log(`CLAUSE server running on port ${PORT}`);

export default {
  port: PORT,
  fetch: app.fetch,
};
