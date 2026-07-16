/* ============================================================
   Recall — application logic.

   This file holds behaviour only. All visual design lives in
   styles.css. The AI never runs here: callAI() talks to the
   serverless function at /.netlify/functions/ai, which holds the
   API keys server-side. No key is ever present in the browser.

   Run via `netlify dev` or the deployed URL — opening this as a
   file:// page gives you no server for the function.
   ============================================================ */

const AI_ENDPOINT = "/.netlify/functions/ai";

const state = {
  screen: 'setup',
  notes: '',
  count: 5,
  questions: [],
  index: 0,
  answers: {},
  grades: {},
  error: null,
  retryPool: null,
  gradeError: null,
};

const app = document.getElementById('app');

/* ---------- AI seam ---------- */
async function callAI(prompt, maxTokens, json, temperature){
  const res = await fetch(AI_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, maxTokens: maxTokens || 1024, json: !!json, temperature })
  });
  const data = await res.json().catch(() => ({}));
  if(!res.ok){
    throw new Error(data.error || ("AI request failed (status " + res.status + ")."));
  }
  return data.text || "";
}

/* Pull the first JSON value out of a reply, tolerating fences/prose. */
function extractJSON(text){
  let t = text.replace(/```json/gi, "").replace(/```/g, "").trim();
  const firstArr = t.indexOf("["), firstObj = t.indexOf("{");
  let start = -1, close = "]";
  if(firstArr === -1){ start = firstObj; close = "}"; }
  else if(firstObj === -1){ start = firstArr; }
  else if(firstArr < firstObj){ start = firstArr; }
  else { start = firstObj; close = "}"; }
  if(start === -1) throw new Error("No JSON found.");
  const end = t.lastIndexOf(close);
  return JSON.parse(t.slice(start, end + 1));
}

/* Providers disagree on shape. Gemini can return a bare JSON array; Groq's
   JSON mode forces a top-level OBJECT, so an array request comes back wrapped
   as {"questions":[...]}. Accept either rather than crashing on .map(). */
function asArray(parsed){
  if (Array.isArray(parsed)) return parsed;
  if (parsed && typeof parsed === "object"){
    const arr = Object.values(parsed).find(v => Array.isArray(v));
    if (arr) return arr;
  }
  throw new Error("The model didn't return a list of questions. Try again.");
}

/* ---------- AI tasks ---------- */
async function generateQuestions(){
  const prompt =
`You are a study coach. From the notes below, write exactly ${state.count} active-recall questions that force the student to retrieve and explain ideas in their own words (no yes/no, no multiple-choice). Cover different parts of the material.

Return ONLY valid JSON, no markdown, no preamble: an array of objects with this exact shape:
[{"question":"...","keyPoints":["short point","short point"],"modelAnswer":"1-2 sentence ideal answer"}]

Keep keyPoints to 2-4 short phrases each. Base everything strictly on the notes.

NOTES:
"""${state.notes}"""`;
  const raw = await callAI(prompt, 8192, true, 0.7);
  const arr = asArray(extractJSON(raw));
  return arr.map((q, i) => ({
    id: "q" + i,
    question: String(q.question || "").trim(),
    keyPoints: Array.isArray(q.keyPoints) ? q.keyPoints.map(String) : [],
    modelAnswer: String(q.modelAnswer || "").trim()
  })).filter(q => q.question);
}

async function gradeAnswer(q, studentAnswer){
  const prompt =
`You are grading a student's active-recall answer against the source material. Be fair but honest — reward correct ideas in the student's own words, do not require exact wording.

QUESTION: ${q.question}
KEY POINTS THAT SHOULD APPEAR: ${JSON.stringify(q.keyPoints)}
IDEAL ANSWER: ${q.modelAnswer}
STUDENT ANSWER: """${studentAnswer}"""

Return ONLY valid JSON, no markdown, no preamble, this exact shape:
{"verdict":"correct" | "partial" | "incorrect","score": <integer 0-100>,"missing":["the specific point they left out or got wrong"],"feedback":"one or two encouraging but direct sentences"}

If the answer is empty or off-topic, verdict is "incorrect". "missing" lists only what was actually absent or wrong.`;
  const raw = await callAI(prompt, 2048, true, 0.15);
  const g = extractJSON(raw);
  let v = (g.verdict || "").toLowerCase();
  if(!["correct","partial","incorrect"].includes(v)) v = "partial";
  return {
    verdict: v,
    score: Math.max(0, Math.min(100, parseInt(g.score, 10) || 0)),
    missing: Array.isArray(g.missing) ? g.missing.map(String).filter(Boolean) : [],
    feedback: String(g.feedback || "").trim()
  };
}

/* ---------- sample notes ---------- */
const SAMPLE = `Database Normalization

Normalization is the process of organizing data in a database to reduce redundancy and improve data integrity. It splits larger tables into smaller related tables linked by relationships.

First Normal Form (1NF): Every attribute holds only atomic (indivisible) values and each record is unique. No repeating groups or arrays are allowed in a column.

Second Normal Form (2NF): The table is in 1NF and every non-key attribute is fully functionally dependent on the whole primary key. This removes partial dependencies, where a non-key attribute depends on only part of a composite primary key.

Third Normal Form (3NF): The table is in 2NF and has no transitive dependencies — no non-key attribute depends on another non-key attribute. Every non-key attribute must depend only on the primary key.

Boyce-Codd Normal Form (BCNF): A stricter form of 3NF. For every functional dependency X -> Y, X must be a superkey. BCNF removes certain anomalies that 3NF cannot.

Benefits: less redundancy, fewer insertion/update/deletion anomalies, better consistency. Trade-off: heavy normalization needs more joins, which can slow reads.`;

/* ---------- helpers ---------- */
function esc(s){return String(s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
function activeQuestions(){ return state.retryPool ? state.questions.filter(q=>state.retryPool.includes(q.id)) : state.questions; }

/* The seal: 正 correct, 半 half, 誤 error. Traditional tally marks,
   used here because they carry the meaning the badge would otherwise spell out. */
const SEAL = {
  correct:   { kanji:'正', cls:'seal--correct', word:'Recalled',  mark:'正', markCls:'tally__mark--correct' },
  partial:   { kanji:'半', cls:'seal--partial', word:'Half there', mark:'半', markCls:'tally__mark--partial' },
  incorrect: { kanji:'誤', cls:'',              word:'Not recalled', mark:'誤', markCls:'tally__mark--bad' },
};

/* ============================================================ RENDER ============================================================ */
function render(){
  if(state.screen==='setup') return renderSetup();
  if(state.screen==='generating') return renderLoading('Reading your notes');
  if(state.screen==='study') return renderStudy();
  if(state.screen==='grading') return renderLoading('Checking against your notes');
  if(state.screen==='feedback') return renderFeedback();
  if(state.screen==='results') return renderResults();
}

function renderSetup(){
  app.innerHTML = `
    <section class="panel">
      <p class="eyebrow">The problem</p>
      <h1 class="lede">Re-reading feels like studying. <em>It isn't.</em></h1>
      <p class="sub">You recognise your notes and feel ready — then go blank in the exam. Recall pulls questions out of your own notes, makes you answer from memory, and shows you the exact points you missed.</p>

      <label class="field-label" for="notes">Paste your notes</label>
      <textarea id="notes" placeholder="A topic's worth of notes — a page or two works best.">${esc(state.notes)}</textarea>
      <div style="margin-top:10px"><button class="btn-link" id="sample">Load sample notes — DBMS normalization</button></div>

      <div class="row">
        <div class="ctrl">
          <span class="ctrl__label">How many questions</span>
          <div class="seg" id="count" role="group" aria-label="Number of questions">
            <button data-n="4" aria-pressed="${state.count===4}">4</button>
            <button data-n="5" aria-pressed="${state.count===5}">5</button>
            <button data-n="6" aria-pressed="${state.count===6}">6</button>
          </div>
        </div>
      </div>

      <div class="actions">
        <button class="btn btn--seal" id="go">Generate my questions</button>
        <span class="hint" id="charhint"></span>
      </div>
      ${state.error ? `<div class="error">${esc(state.error)}</div>` : ``}
    </section>`;

  const ta = document.getElementById('notes');
  const hint = document.getElementById('charhint');
  const updHint = ()=>{ const n=ta.value.trim().length; hint.textContent = n ? n+" characters" : ""; };
  ta.addEventListener('input', ()=>{ state.notes = ta.value; updHint(); });
  updHint();

  document.getElementById('sample').onclick = ()=>{ state.notes = SAMPLE; state.error=null; render(); };
  document.querySelectorAll('#count button').forEach(b=>{ b.onclick = ()=>{ state.count = parseInt(b.dataset.n,10); render(); }; });
  document.getElementById('go').onclick = startGeneration;
}

function renderLoading(msg){
  app.innerHTML = `
    <section class="panel">
      <div class="load">
        <div class="load__ring" role="status" aria-label="Working"></div>
        <p>${esc(msg)}</p>
      </div>
    </section>`;
}

function renderStudy(){
  const qs = activeQuestions();
  const q = qs[state.index];
  const pct = Math.round((state.index / qs.length) * 100);
  app.innerHTML = `
    <section class="panel">
      <div class="progress">
        <div class="progress__rail"><div class="progress__fill" style="width:${pct}%"></div></div>
        <div class="progress__count">${state.index+1} / ${qs.length}</div>
      </div>
      <p class="question">${esc(q.question)}</p>
      <label class="field-label" for="ans">Your answer, from memory</label>
      <textarea id="ans" style="min-height:150px" placeholder="Explain it in your own words. Don't scroll back to your notes — that's the point.">${esc(state.answers[q.id]||'')}</textarea>
      <div class="actions">
        <button class="btn btn--seal" id="check">Check my answer</button>
        <span class="hint">No peeking — recall is what builds memory</span>
      </div>
      ${state.gradeError ? `<div class="error">${esc(state.gradeError)}</div>` : ``}
    </section>`;
  const ta = document.getElementById('ans');
  ta.addEventListener('input', ()=>{ state.answers[q.id] = ta.value; });
  ta.focus();
  document.getElementById('check').onclick = ()=> checkCurrent(q);
}

function renderFeedback(){
  const qs = activeQuestions();
  const q = qs[state.index];
  const g = state.grades[q.id];
  const s = SEAL[g.verdict] || SEAL.partial;
  const isLast = state.index === qs.length - 1;

  const missedHTML = g.missing.length
    ? `<div class="block"><h4 class="block__head">What you missed</h4><ul class="points points--missed">${g.missing.map(m=>`<li>${esc(m)}</li>`).join('')}</ul></div>`
    : `<div class="block"><h4 class="block__head">Nothing missed</h4><ul class="points"><li>You covered the key points.</li></ul></div>`;

  app.innerHTML = `
    <section class="panel">
      <div class="verdict">
        <div class="seal ${s.cls}"><span class="seal__kanji" aria-hidden="true">${s.kanji}</span></div>
        <div class="verdict__meta">
          <span class="verdict__word">${s.word}</span>
          <span class="verdict__score">${g.score} / 100 recalled</span>
        </div>
      </div>
      <p class="feedback">${esc(g.feedback)}</p>

      <div class="block"><h4 class="block__head">Your answer</h4><div class="your-answer">${esc(state.answers[q.id]||'(blank)')}</div></div>
      ${missedHTML}

      <details class="reveal"><summary>Show the ideal answer</summary><p>${esc(q.modelAnswer)}</p></details>

      <div class="actions">
        <button class="btn btn--seal" id="next">${isLast ? 'See my results' : 'Next question'}</button>
      </div>
    </section>`;
  document.getElementById('next').onclick = ()=>{
    if(isLast){ state.screen='results'; render(); }
    else { state.index++; state.screen='study'; render(); }
  };
}

function renderResults(){
  const qs = activeQuestions().filter(q => state.grades[q.id]); // graded only
  const scores = qs.map(q => state.grades[q.id].score);
  const avg = Math.round(scores.reduce((a,b)=>a+b,0) / (scores.length||1));
  const weak = qs.filter(q => state.grades[q.id].verdict !== 'correct').map(q=>q.id);

  const line = avg>=80 ? "Strong recall. This topic is close to exam-ready."
            : avg>=55 ? "Partly there. The gold marks are where marks leak in exams."
            : "Mostly recognition, not recall. Worth another pass before you move on.";

  app.innerHTML = `
    <section class="panel">
      <p class="eyebrow">Session result</p>
      <div class="score">
        <div class="score__num">${avg}<span>/100</span></div>
        <div class="score__label">average recall · ${qs.length} questions</div>
      </div>
      <p class="score__verdict">${line}</p>

      <div class="tally">
        ${qs.map(q=>{
          const g = state.grades[q.id];
          const s = SEAL[g.verdict] || SEAL.partial;
          return `<div class="tally__row">
            <span class="tally__mark ${s.markCls}" aria-hidden="true">${s.mark}</span>
            <span class="tally__q">${esc(q.question)}</span>
            <span class="tally__score">${g.score}</span>
          </div>`;
        }).join('')}
      </div>

      <div class="actions">
        ${weak.length ? `<button class="btn btn--seal" id="retry">Retry ${weak.length} weak ${weak.length===1?'question':'questions'}</button>` : ``}
        <button class="btn btn--ghost" id="restart">Start a new session</button>
      </div>
    </section>`;

  if(weak.length){
    document.getElementById('retry').onclick = ()=>{
      state.retryPool = weak;
      weak.forEach(id=>{ delete state.grades[id]; state.answers[id]=''; });
      state.index = 0; state.screen='study'; render();
    };
  }
  document.getElementById('restart').onclick = ()=>{
    Object.assign(state, { screen:'setup', questions:[], index:0, answers:{}, grades:{}, error:null, retryPool:null, gradeError:null });
    render();
  };
}

/* ============================================================ FLOW ============================================================ */
async function startGeneration(){
  if(state.notes.trim().length < 80){
    state.error = "Add a bit more — paste at least a short section of notes so the questions have something to work with.";
    return render();
  }
  state.error = null; state.screen='generating'; render();
  try{
    const qs = await generateQuestions();
    if(!qs.length) throw new Error("Couldn't build questions from that. Try notes with a bit more explanation.");
    state.questions = qs; state.retryPool=null; state.index=0; state.answers={}; state.grades={};
    state.screen='study'; render();
  }catch(e){
    state.error = e.message || "Something went wrong generating questions.";
    state.screen='setup'; render();
  }
}

async function checkCurrent(q){
  const ans = (state.answers[q.id]||'').trim();
  state.gradeError = null;
  state.screen='grading'; render();
  try{
    state.grades[q.id] = await gradeAnswer(q, ans);
    state.screen='feedback'; render();
  }catch(e){
    // A failed request is NOT a wrong answer. Never write a score here —
    // it would poison the session average with a fake 0. Send the student
    // back to their answer, intact, and let them retry.
    state.gradeError = (e.message || 'Grading failed.') + ' Your answer is safe — try again.';
    state.screen='study'; render();
  }
}

render();
