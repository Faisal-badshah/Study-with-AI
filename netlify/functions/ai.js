// netlify/functions/ai.js
// -----------------------------------------------------------------------------
// Serverless AI proxy with PROVIDER-LEVEL failover.
//
// Why two providers: falling back between Gemini models only helps if Google
// has capacity at all. When their free tier is congested, every Gemini model
// is busy at once. Groq is a different company on different hardware, so its
// capacity is independent — that is what actually raises success odds.
//
// Order: Gemini first (better grading), Groq as the safety net.
// Groq is OPTIONAL — if GROQ_API_KEY isn't set, it's skipped silently.
//
// SETUP (Netlify -> Site settings -> Environment variables):
//   GEMINI_API_KEY = key from https://aistudio.google.com/apikey
//   GROQ_API_KEY   = key from https://console.groq.com/keys   (optional)
//
// DIAGNOSTIC: GET https://<your-site>/.netlify/functions/ai
//   Shows which providers are configured and which models your keys can use.
// -----------------------------------------------------------------------------

// Netlify free/Personal plans hard-kill a synchronous function at 10s.
// Everything below must fit inside that or the user gets an opaque 502.
const DEADLINE_MS = 8500;
const ATTEMPT_CAP_MS = 6000; // never let one call eat the whole budget

const JSON_HEADERS = { "Content-Type": "application/json" };
const fail = (code, msg, extra) => ({
  statusCode: code,
  headers: JSON_HEADERS,
  body: JSON.stringify({ error: msg, ...(extra || {}) }),
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/* ------------------------------------------------------------------ */
/* Providers                                                           */
/* ------------------------------------------------------------------ */

async function callGemini({ model, key, prompt, maxTokens, json, temperature, signal }) {
  const cfg = { maxOutputTokens: maxTokens };

  // Gemini 3.x replaced thinking_budget with thinking_level. Sending the old
  // one — or both — returns a 400. So branch by family.
  if (/^gemini-3/.test(model)) {
    cfg.thinkingConfig = { thinkingLevel: "low" };
    // Google advises against tuning temperature on 3.x; omitted deliberately.
  } else {
    cfg.thinkingConfig = { thinkingBudget: 0 };
    if (typeof temperature === "number") cfg.temperature = temperature;
  }
  if (json) cfg.responseMimeType = "application/json";

  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: cfg }),
    signal,
  });
  const data = await r.json();
  if (!r.ok) return { ok: false, status: r.status, error: data?.error?.message || `Gemini ${r.status}` };

  const cand = data?.candidates?.[0];
  return {
    ok: true,
    text: (cand?.content?.parts || []).map((p) => p.text || "").join(""),
    truncated: cand?.finishReason === "MAX_TOKENS",
    blocked: cand?.finishReason === "SAFETY" || cand?.finishReason === "PROHIBITED_CONTENT",
    finish: cand?.finishReason,
  };
}

async function callGroq({ model, key, prompt, maxTokens, json, temperature, signal }) {
  const body = {
    model,
    messages: [{ role: "user", content: prompt }],
    max_tokens: maxTokens,
    temperature: typeof temperature === "number" ? temperature : 0.7,
  };
  // OpenAI-style JSON mode. Note: it forces a top-level OBJECT, so a request
  // for a bare array comes back wrapped (e.g. {"questions":[...]}). The caller
  // unwraps that — see normalisation in the frontend.
  if (json) body.response_format = { type: "json_object" };

  const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal,
  });
  const data = await r.json();
  if (!r.ok) return { ok: false, status: r.status, error: data?.error?.message || `Groq ${r.status}` };

  const choice = data?.choices?.[0];
  return {
    ok: true,
    text: choice?.message?.content || "",
    truncated: choice?.finish_reason === "length",
    blocked: false,
    finish: choice?.finish_reason,
  };
}

// Model IDs churn on every provider. Check the diagnostic endpoint if one dies.
const PROVIDERS = [
  {
    id: "gemini",
    envKey: "GEMINI_API_KEY",
    call: callGemini,
    models: ["gemini-3.5-flash", "gemini-3.1-flash-lite"],
  },
  {
    id: "groq",
    envKey: "GROQ_API_KEY",
    call: callGroq,
    models: ["llama-3.3-70b-versatile", "openai/gpt-oss-120b"],
  },
];

/* ------------------------------------------------------------------ */
/* Error policy                                                        */
/* ------------------------------------------------------------------ */

function classify(status, msg) {
  const m = (msg || "").toLowerCase();

  // Model retired / closed to this key -> move on immediately.
  if (status === 404 || m.includes("not found") || m.includes("no longer available") ||
      m.includes("is not supported") || m.includes("decommissioned"))
    return "next-model";

  // Provider capacity. Worth one quick retry, then move on.
  if (status === 503 || status === 500 || status === 502 ||
      m.includes("high demand") || m.includes("overloaded") || m.includes("capacity"))
    return "retry-then-next";

  // Rate limits are per-model and per-provider -> another one may be free.
  if (status === 429) return "next-model";

  // Bad key / bad request / blocked: retrying cannot fix it. Skip this
  // provider entirely rather than burning the clock on its other models.
  if (status === 401 || status === 403) return "next-provider";

  return "fatal";
}

/* ------------------------------------------------------------------ */
/* Diagnostic                                                          */
/* ------------------------------------------------------------------ */

async function diagnose() {
  const out = { providers: {} };

  const gKey = process.env.GEMINI_API_KEY;
  out.providers.gemini = { configured: !!gKey, tries: PROVIDERS[0].models };
  if (gKey) {
    try {
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models", {
        headers: { "x-goog-api-key": gKey },
      });
      const d = await r.json();
      out.providers.gemini.available = r.ok
        ? (d.models || [])
            .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
            .map((m) => (m.name || "").replace(/^models\//, ""))
            .sort()
        : `error: ${d?.error?.message || r.status}`;
    } catch (e) { out.providers.gemini.available = `error: ${e.message}`; }
  }

  const qKey = process.env.GROQ_API_KEY;
  out.providers.groq = { configured: !!qKey, tries: PROVIDERS[1].models };
  if (qKey) {
    try {
      const r = await fetch("https://api.groq.com/openai/v1/models", {
        headers: { Authorization: `Bearer ${qKey}` },
      });
      const d = await r.json();
      out.providers.groq.available = r.ok ? (d.data || []).map((m) => m.id).sort() : `error: ${r.status}`;
    } catch (e) { out.providers.groq.available = `error: ${e.message}`; }
  } else {
    out.providers.groq.hint = "Optional. Add GROQ_API_KEY (free, no card: https://console.groq.com/keys) so the app still works when Gemini is busy.";
  }

  out.note = "Put a name from 'available' into the matching models list in netlify/functions/ai.js.";
  return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify(out, null, 2) };
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

exports.handler = async (event) => {
  if (event.httpMethod === "GET") return diagnose();
  // Same-origin only: no CORS headers, so other sites can't spend your quota.
  if (event.httpMethod !== "POST") return fail(405, "Use POST.");

  const active = PROVIDERS.filter((p) => process.env[p.envKey]);
  if (!active.length)
    return fail(500, "No AI provider is configured. Add GEMINI_API_KEY (and optionally GROQ_API_KEY) in Netlify environment variables, then redeploy.");

  let payload;
  try { payload = JSON.parse(event.body || "{}"); }
  catch { return fail(400, "Bad JSON in request."); }

  const prompt = String(payload.prompt || "");
  if (!prompt.trim()) return fail(400, "No prompt provided.");

  const maxTokens = Math.min(Math.max(parseInt(payload.maxTokens, 10) || 1024, 64), 16384);
  const temperature = typeof payload.temperature === "number"
    ? Math.min(Math.max(payload.temperature, 0), 1) : undefined;

  const started = Date.now();
  const timeLeft = () => DEADLINE_MS - (Date.now() - started);
  const tried = [];
  let lastErr = "nothing tried";
  let sawRateLimit = false;

  for (const provider of active) {
    const key = process.env[provider.envKey];
    let providerDead = false;

    for (const model of provider.models) {
      if (providerDead) break;

      for (let attempt = 1; attempt <= 2; attempt++) {
        if (timeLeft() < 1200) {
          return fail(503, "Every model we tried was busy and we ran out of time. Press the button again — this is usually temporary.", { tried });
        }

        let res;
        try {
          res = await provider.call({
            model, key, prompt, maxTokens, json: payload.json, temperature,
            signal: AbortSignal.timeout(Math.min(timeLeft() - 800, ATTEMPT_CAP_MS)),
          });
        } catch (e) {
          lastErr = e.name === "TimeoutError" ? `${model} took too long` : (e.message || "network error");
          tried.push(`${provider.id}/${model} #${attempt}: ${lastErr}`);
          break; // treat as dead, next model
        }

        if (res.ok) {
          if (res.truncated)
            return fail(502, "The response was cut off before it finished (token limit). Try fewer questions or shorter notes.");
          if (res.blocked)
            return fail(400, "The model blocked that content. Try different notes.");
          if (!res.text) { lastErr = `${model} returned no text (${res.finish})`; tried.push(lastErr); break; }
          return {
            statusCode: 200,
            headers: JSON_HEADERS,
            body: JSON.stringify({ text: res.text, provider: provider.id, model }),
          };
        }

        const action = classify(res.status, res.error);
        lastErr = res.error;
        if (res.status === 429) sawRateLimit = true;
        tried.push(`${provider.id}/${model} #${attempt}: ${res.status} ${String(res.error).slice(0, 60)}`);

        if (action === "fatal") return fail(res.status, res.error, { provider: provider.id, model });
        if (action === "next-provider") { providerDead = true; break; }
        if (action === "next-model") break;
        // retry-then-next
        if (attempt === 1 && timeLeft() > 2500) { await sleep(500); continue; }
        break;
      }
    }
  }

  const onlyGemini = active.length === 1 && active[0].id === "gemini";
  const hint = onlyGemini
    ? " Tip: add a free GROQ_API_KEY (https://console.groq.com/keys) as a second provider so Google being busy doesn't stop the app."
    : "";

  return fail(
    sawRateLimit ? 429 : 503,
    sawRateLimit
      ? "All providers hit their rate limit. Wait about a minute and try again."
      : `Every provider was busy just now — this is their capacity, not your setup. Press the button again. Last error: ${lastErr}${hint}`,
    { tried }
  );
};
