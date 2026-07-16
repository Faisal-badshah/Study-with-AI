// netlify/functions/ai.js
// -----------------------------------------------------------------------------
// Serverless function: holds the Gemini API key server-side and proxies calls.
// The browser never sees the key.
//
// SETUP: Netlify -> Site settings -> Environment variables:
//        GEMINI_API_KEY = <key from https://aistudio.google.com/apikey>
//
// This file lives OUTSIDE the publish dir ("public") on purpose, so its source
// is never served as a static asset.
//
// DIAGNOSTIC: open  https://<your-site>/.netlify/functions/ai  in a browser.
// A GET returns the list of models YOUR key can actually use. Model access is
// per-account: Google closes older models to new keys, so this list is the
// ground truth, not any blog post or docs page.
// -----------------------------------------------------------------------------

// Tried in order. If one 404s (retired / closed to new keys), the next is used.
// Google retires models faster than code gets updated; this keeps the app alive.
const MODELS = [
  "gemini-3.5-flash",      // current recommended Flash
  "gemini-3.1-flash-lite", // higher rate limits, lighter
  "gemini-2.5-flash",      // legacy: works only on older keys
];

const GEMINI_ROOT = "https://generativelanguage.googleapis.com/v1beta";
const JSON_HEADERS = { "Content-Type": "application/json" };
const fail = (code, msg, extra) => ({
  statusCode: code,
  headers: JSON_HEADERS,
  body: JSON.stringify({ error: msg, ...(extra || {}) }),
});

// Gemini 3.x replaced thinking_budget with thinking_level. Sending both, or
// sending thinking_budget to a 3.x model, returns a 400. So build the config
// per model family rather than assuming one shape fits all.
function buildConfig(model, { maxTokens, json, temperature }) {
  const cfg = { maxOutputTokens: maxTokens };
  const isGemini3 = /^gemini-3/.test(model);

  if (isGemini3) {
    // "low" = a quick reasoning pass. Keeps latency down without the model
    // spending the whole output budget thinking and returning empty text.
    cfg.thinkingConfig = { thinkingLevel: "low" };
    // Google explicitly recommends NOT tuning temperature on 3.x — its
    // reasoning is calibrated for the defaults. So we omit it deliberately.
  } else {
    cfg.thinkingConfig = { thinkingBudget: 0 };
    if (typeof temperature === "number") cfg.temperature = temperature;
  }

  if (json) cfg.responseMimeType = "application/json";
  return cfg;
}

// Netlify's free plan kills a synchronous function at 10s. Every retry and
// fallback must fit inside that, or the user gets an opaque 502 from Netlify
// instead of our readable error. Leave ~1.5s of margin.
const DEADLINE_MS = 8500;

function classify(status, msg) {
  const m = (msg || "").toLowerCase();

  // Model retired or closed to this key. Another model may work — move on now.
  if (status === 404 || m.includes("not found") || m.includes("no longer available") || m.includes("is not supported"))
    return "next-model";

  // Google capacity, not us. Retrying the SAME model can work, and a different
  // model has its own capacity pool — so retry briefly, then fall through.
  if (status === 503 || status === 500 || m.includes("high demand") || m.includes("overloaded"))
    return "retry-then-next";

  // Rate limits are per-model, so another model may still have headroom.
  if (status === 429) return "next-model";

  // Bad key, bad request, blocked content: retrying changes nothing.
  return "fatal";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listModels(key) {
  const r = await fetch(`${GEMINI_ROOT}/models`, { headers: { "x-goog-api-key": key } });
  const data = await r.json();
  if (!r.ok) return fail(r.status, data?.error?.message || "Could not list models.");
  const usable = (data.models || [])
    .filter((m) => (m.supportedGenerationMethods || []).includes("generateContent"))
    .map((m) => (m.name || "").replace(/^models\//, ""))
    .sort();
  return {
    statusCode: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify(
      {
        note: "These are the models your API key can use with generateContent. Set MODELS in netlify/functions/ai.js to one of these.",
        configured: MODELS,
        available: usable,
      },
      null,
      2
    ),
  };
}

exports.handler = async (event) => {
  const key = process.env.GEMINI_API_KEY;
  if (!key) return fail(500, "Server is missing GEMINI_API_KEY. Add it in Netlify environment variables, then redeploy.");

  // GET = diagnostic model list (safe: exposes model names, never the key).
  if (event.httpMethod === "GET") return listModels(key);

  // Same-origin only: no CORS headers, so other sites can't use this endpoint
  // as a free Gemini proxy billed to your quota.
  if (event.httpMethod !== "POST") return fail(405, "Use POST.");

  let payload;
  try { payload = JSON.parse(event.body || "{}"); }
  catch { return fail(400, "Bad JSON in request."); }

  const prompt = String(payload.prompt || "");
  if (!prompt.trim()) return fail(400, "No prompt provided.");

  const maxTokens = Math.min(Math.max(parseInt(payload.maxTokens, 10) || 1024, 64), 16384);
  const temperature = typeof payload.temperature === "number"
    ? Math.min(Math.max(payload.temperature, 0), 1)
    : undefined;

  const started = Date.now();
  const timeLeft = () => DEADLINE_MS - (Date.now() - started);
  const tried = [];
  let lastErr = "No models configured.";
  let lastStatus = 503;

  for (const model of MODELS) {
    const generationConfig = buildConfig(model, { maxTokens, json: payload.json, temperature });
    const body = JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig });

    // Up to 2 attempts per model, but only while the clock allows.
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (timeLeft() < 1500) {
        return fail(503, "Gemini is busy and we ran out of time to retry. Press the button again — this is usually temporary.", { tried });
      }

      let r, data;
      try {
        r = await fetch(`${GEMINI_ROOT}/models/${model}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": key },
          body,
          signal: AbortSignal.timeout(Math.max(timeLeft() - 500, 1000)),
        });
        data = await r.json();
      } catch (e) {
        // Aborted / network blip: treat like a transient failure.
        lastErr = e.name === "TimeoutError" ? "Gemini took too long to respond." : (e.message || "network error");
        lastStatus = 504;
        tried.push(`${model} (attempt ${attempt}): ${lastErr}`);
        break; // move to the next model
      }

      if (r.ok) {
        const cand = data?.candidates?.[0];
        const finish = cand?.finishReason;
        const text = (cand?.content?.parts || []).map((p) => p.text || "").join("");

        if (finish === "MAX_TOKENS")
          return fail(502, "The response was cut off before it finished (token limit). Try fewer questions or shorter notes.");
        if (finish === "SAFETY" || finish === "PROHIBITED_CONTENT")
          return fail(400, "Gemini blocked that content. Try different notes.");
        if (!text)
          return fail(502, `Gemini returned no text (${finish || "no output"}). Try again.`);

        return { statusCode: 200, headers: JSON_HEADERS, body: JSON.stringify({ text, model }) };
      }

      const msg = data?.error?.message || `Gemini error (status ${r.status}).`;
      const action = classify(r.status, msg);
      lastErr = msg; lastStatus = r.status;
      tried.push(`${model} (attempt ${attempt}): ${String(r.status)} ${msg.slice(0, 70)}`);

      if (action === "fatal") return fail(r.status, msg, { model });
      if (action === "next-model") break;

      // retry-then-next: one short backoff, then give up on this model.
      if (attempt === 1 && timeLeft() > 2500) { await sleep(600); continue; }
      break;
    }
  }

  return fail(
    lastStatus === 429 ? 429 : 503,
    lastStatus === 429
      ? "All models hit their rate limit. Wait about a minute and try again."
      : `Every model was busy or unavailable just now. This is Google's capacity, not your setup — press the button again. Last error: ${lastErr}`,
    { tried }
  );
};
