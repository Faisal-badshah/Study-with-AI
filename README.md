# Recall — deploy guide

An AI study tool: paste your notes → it generates active-recall questions → you answer from memory → it grades your answer against your notes and shows exactly what you missed.

The frontend is one static HTML file. The AI runs inside a Netlify serverless function that holds your Gemini key, so the key is never exposed in the browser.

## Folder structure (keep this exactly)

```
recall-site/
├── netlify.toml                ← config: publish = "public"
├── .gitignore
├── README.md
├── public/                     ← the published site (all public)
│   ├── index.html              ← page shell only
│   ├── styles.css              ← ALL visual design  (edit this to restyle)
│   └── app.js                  ← app logic          (edit this to change behaviour)
└── netlify/
    └── functions/
        └── ai.js               ← serverless function, holds the API keys
```

**Why `public/` exists.** Netlify publishes everything inside the publish directory as downloadable files. The functions folder is deliberately kept *outside* `public/`, per Netlify's own guidance, so `ai.js` source is never served to visitors. Never move the functions folder into `public/`.

**The three-file split.** `index.html` is a shell — it links the other two and holds no design or logic. Change how it looks: `styles.css` only. Change what it does: `app.js` only. They don't overlap.

## Design — "Neon Shrine" (神社)

Cyberpunk × medieval-anime, grounded in feudal Japanese materials rather than generic sci-fi.

| Token | Value | Job |
|---|---|---|
| `--void` / `--panel` | `#0A0E1C` / `#101733` | Indigo (藍) — the dye of feudal Japan. Dark without being a black void. |
| `--shu` | `#E8433F` | 朱 vermilion — torii/seal. The primary action. |
| `--kin` | `#D9A441` | 金 gold leaf — scores, and the points you missed. |
| `--neon` | `#4FE3D2` | The single cyberpunk intrusion. HUD, progress, system labels only. |

**Type:** Shippori Mincho B1 (brush-carved Japanese serif) for questions · Chakra Petch (angular techno) for HUD · Zen Kaku Gothic New for reading.

**Texture:** an asanoha (麻の葉) hemp-leaf lattice, built from a triangular CSS grid — a traditional textile pattern that is already geometric, so it reads as feudal *and* as a wireframe at once.

**Signature — the verdict seal (印).** A hanko stamps each result with a traditional tally kanji: 正 correct · 半 half · 誤 error. It's the one loud element; everything around it stays quiet on purpose.

**Retheme it in one place.** Every colour and font is a CSS variable in the `:root` block at the top of `styles.css`. Change those and the whole app follows — no other file needs touching.

Accessibility is held to WCAG AA: all body, label and button text measures ≥4.5:1 against its background, focus rings are visible, and `prefers-reduced-motion` disables every animation.

## Providers & failover## Providers & failover

The function tries **Gemini** first, then falls back to **Groq**. Two different companies on different hardware, so when Google's free tier is congested, Groq's capacity is unaffected. This is what actually keeps the app up — falling back between Gemini models alone doesn't help, because they share Google's capacity.

Groq is **optional**. Without `GROQ_API_KEY` the app still works; it just has no safety net when Google is busy. Strongly recommended before any live demo.

## Step 1 — Get a free Gemini API key

1. Go to https://aistudio.google.com/apikey
2. Sign in with a Google account → **Create API key**. No credit card needed.
3. Copy the key.

## Step 1b — Get a free Groq key (recommended)

1. Go to https://console.groq.com/keys
2. Sign up with Google/GitHub. **No credit card.**
3. Create a key, copy it.

Add it as `GROQ_API_KEY` alongside your Gemini key in step 2.

## Step 2 — Deploy to Netlify

1. Push this folder to a GitHub repo.
2. https://app.netlify.com → **Add new site → Import an existing project** → pick the repo.
3. Build settings: leave the build command empty. `netlify.toml` already sets publish = `public` and functions = `netlify/functions`.
4. After the first deploy: **Site settings → Environment variables → Add a variable**
   - `GEMINI_API_KEY` = your Gemini key
   - `GROQ_API_KEY` = your Groq key *(optional but recommended)*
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

That is the provider's capacity, not your setup. The function retries the model once, moves through Gemini's models, then switches to Groq entirely. You only see an error if **both companies** are busy at the same moment — far rarer than one.

If you see this often and haven't added `GROQ_API_KEY`, add it. That is the fix.

## If you get "model is no longer available"

Google closes older models to **new** API keys, so a model name that works in a tutorial may 404 for you. Two things handle this:

1. **Fallback chain.** `MODELS` in `netlify/functions/ai.js` is a list, tried in order. If one is unavailable, the next is used automatically.
2. **Diagnostic endpoint.** Open `https://<your-site>/.netlify/functions/ai` in a browser. A plain GET returns the models *your* key can actually use. That list is the ground truth — trust it over any docs page or blog. Put a name from `available` at the top of `MODELS` and redeploy.

## Free-tier notes

- Models are set via the `MODELS` array in `netlify/functions/ai.js`. Default order: `gemini-3.5-flash`, then `gemini-3.1-flash-lite`, then `gemini-2.5-flash` (legacy, older keys only).
- Free-tier limits move — Google has changed them more than once, and third-party blogs are frequently out of date. Check the live number for your project in Google AI Studio and at https://ai.google.dev/gemini-api/docs/rate-limits rather than trusting any figure quoted elsewhere. Expect it to be comfortable for solo use and a demo, not for a whole class hitting it at once.
- A `429` means you hit a rate limit. Wait a minute and retry.
- On the free tier, Google may use prompts to improve its models. Don't send anything private through it.

## Changing models

Edit the `models` array inside `PROVIDERS` in `netlify/functions/ai.js`. Check the diagnostic endpoint (`GET /.netlify/functions/ai`) first — it lists what each of your keys can actually use. Model IDs churn on every provider; that endpoint is the ground truth.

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
- **Providers return different JSON shapes.** Gemini can return a bare array; Groq's JSON mode forces a top-level object, so an array arrives wrapped as `{"questions":[...]}`. `asArray()` in the frontend accepts either.
- **Errors are classified, not blanket-retried.** A bad key fails instantly (retrying can't fix it). Capacity errors retry then fall through. Rate limits jump straight to the next model, since limits are per-model. This keeps the 10s budget for failures that retrying can actually solve.
