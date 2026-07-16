# Recall — deploy guide

An AI study tool: paste your notes → it generates active-recall questions → you answer from memory → it grades your answer against your notes and shows exactly what you missed.

The frontend is one static HTML file. The AI runs inside a Netlify serverless function that holds your Gemini key, so the key is never exposed in the browser.

## Folder structure (keep this exactly)

```
recall-site/
├── netlify.toml                ← config: publish = "public"
├── .gitignore
├── public/                     ← the published site (everything here is public)
│   └── index.html              ← the app
└── netlify/
    └── functions/
        └── ai.js               ← serverless function, holds the key
```

**Why `public/` exists.** Netlify publishes everything inside the publish directory as downloadable static files. The functions folder is deliberately kept *outside* `public/`, per Netlify's own guidance, so `ai.js` source is never served to visitors. Don't move the functions folder into `public/`.

## Step 1 — Get a free Gemini API key

1. Go to https://aistudio.google.com/apikey
2. Sign in with a Google account → **Create API key**. No credit card needed.
3. Copy the key.

## Step 2 — Deploy to Netlify

1. Push this folder to a GitHub repo.
2. https://app.netlify.com → **Add new site → Import an existing project** → pick the repo.
3. Build settings: leave the build command empty. `netlify.toml` already sets publish = `public` and functions = `netlify/functions`.
4. After the first deploy: **Site settings → Environment variables → Add a variable**
   - Key: `GEMINI_API_KEY`
   - Value: *(paste your key)*
5. **Deploys → Trigger deploy → Deploy site** — the function only picks up the key on a fresh build.

Open your site URL → **Load sample notes → Generate**.

## Test locally (optional)

```bash
npm install -g netlify-cli
# in recall-site/, create a file named .env containing:
#   GEMINI_API_KEY=your_key_here
netlify dev
```

Open the localhost URL it prints. `.env` is gitignored, so the key stays out of your repo.

> **Do not just double-click `public/index.html`.** Opening it as a plain file gives you no server for the function, so "Generate" will fail. Always use `netlify dev` or the deployed URL.

## If you get "high demand" / 503

That is Google's capacity, not your setup. The function already handles it: it retries the model once, then falls through to the next model in `MODELS` (each model has its own capacity pool). If every model is busy it returns a plain-English message — press the button again.

If `gemini-3.5-flash` is busy often, move `gemini-3.1-flash-lite` to the **front** of the `MODELS` array. Lite generally has more headroom and higher free-tier limits, at slightly lower quality.

## If you get "model is no longer available"

Google closes older models to **new** API keys, so a model name that works in a tutorial may 404 for you. Two things handle this:

1. **Fallback chain.** `MODELS` in `netlify/functions/ai.js` is a list, tried in order. If one is unavailable, the next is used automatically.
2. **Diagnostic endpoint.** Open `https://<your-site>/.netlify/functions/ai` in a browser. A plain GET returns the models *your* key can actually use. That list is the ground truth — trust it over any docs page or blog. Put a name from `available` at the top of `MODELS` and redeploy.

## Free-tier notes

- Models are set via the `MODELS` array in `netlify/functions/ai.js`. Default order: `gemini-3.5-flash`, then `gemini-3.1-flash-lite`, then `gemini-2.5-flash` (legacy, older keys only).
- Free-tier limits move — Google has changed them more than once, and third-party blogs are frequently out of date. Check the live number for your project in Google AI Studio and at https://ai.google.dev/gemini-api/docs/rate-limits rather than trusting any figure quoted elsewhere. Expect it to be comfortable for solo use and a demo, not for a whole class hitting it at once.
- A `429` means you hit a rate limit. Wait a minute and retry.
- On the free tier, Google may use prompts to improve its models. Don't send anything private through it.

## Changing the model

Edit the `MODELS` array in `netlify/functions/ai.js`. Check the diagnostic endpoint first to see what your key supports.

The function builds its request differently per model family, because Gemini changed the API:

- **Gemini 3.x** uses `thinkingLevel` (`"minimal"` / `"low"` / `"medium"` / `"high"`). The legacy `thinkingBudget` is rejected — sending both returns a 400. Google also recommends *not* tuning `temperature` on 3.x, since its reasoning is calibrated for the defaults, so the function omits it.
- **Gemini 2.5 and earlier** use `thinkingBudget` and accept `temperature`.

`buildConfig()` handles this split, so adding a model name to `MODELS` is usually all you need.

**Pro models** cannot disable thinking at all, and are no longer on the free tier.

## The 10-second budget (important)

Netlify's free and Personal plans kill a synchronous function at **10 seconds**. Everything the function does — retries, fallbacks, and Gemini's own thinking time — must fit inside that, or Netlify returns an opaque platform error instead of a useful one.

The function is therefore deadline-aware: it tracks elapsed time, aborts a slow Gemini call before the ceiling, and stops retrying when the clock runs low. Worst case (every model busy, every retry used) it returns in roughly 2 seconds; a hung Gemini returns at about 8 seconds. Both land safely under 10.

If you ever raise `MODELS` to a long list or add more retries, re-check this. Pro plan raises the ceiling to 26s; the free plan cannot.

## Known design choices

- **Grading requests a low temperature (0.15)** for consistent scores. This applies on Gemini 2.5-class models; on Gemini 3.x it is deliberately omitted per Google's guidance, and thinking-mode reasoning does the stabilising instead.
- **A failed AI request never records a score.** It returns you to your answer with an error, so a network blip can't fake a 0/100 in your results.
- **The function is same-origin only** (no CORS headers) so other sites can't use your endpoint as a free Gemini proxy on your quota.
- **Errors are classified, not blanket-retried.** A bad key fails instantly (retrying can't fix it). Capacity errors retry then fall through. Rate limits jump straight to the next model, since limits are per-model. This keeps the 10s budget for failures that retrying can actually solve.
