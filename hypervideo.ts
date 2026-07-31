#!/usr/bin/env bun
// hypervideo — one-line brief → finished multi-shot AI video, in one command.
// description → clarifying Q&A → 3-persona prompt council + judge → 10-15s beats
// → parallel OpenRouter video jobs (or --mock ffmpeg placeholders) → normalize +
// concat → optional finishing: --vo narration, --captions/--banner overlays,
// --music ducked bed. Single file, zero npm deps, Bun built-ins only.
// Needs: bun, ffmpeg, OPENROUTER_API_KEY (.env or env). Optional: python3+Pillow.

import { mkdirSync, appendFileSync, existsSync, readFileSync } from "node:fs";

// ---------- constants ----------
const OR = "https://openrouter.ai/api/v1";
const COUNCIL_MODEL = "moonshotai/kimi-k3"; // question generation + persona fallback
const JUDGE_MODEL = "anthropic/claude-sonnet-4.5";
const DEFAULT_VIDEO_MODEL = "bytedance/seedance-2.0";
const DEFAULT_RESOLUTION = "720p";
const DEFAULT_ASPECT = "9:16";
const FALLBACK_RATE_UPPER = 0.126; // $/s, kling audio-on sku — conservative upper bound
const MAX_BUDGET_USD = 6.0; // a 30s 720p seedance-2.0 run is ~$4.54; leaves retry headroom
const POLL_MS = 15_000;
const MODERATION_ATTEMPTS = 4; // output-moderation blocks are unbilled and stochastic — resubmit costs only time
const CLIP_TIMEOUT_MS = 15 * 60_000;

// [w,h] per aspect ratio at each resolution tier. Token-billed models (seedance)
// price linearly in pixel count, so these dims ARE the cost estimate — they must
// stay in sync with the `resolution` we actually send, or the gate under-quotes.
const RES_TIERS: Record<string, Record<string, [number, number]>> = {
  "480p": { "16:9": [854, 480], "9:16": [480, 854], "1:1": [480, 480] },
  "720p": { "16:9": [1280, 720], "9:16": [720, 1280], "1:1": [720, 720] },
  "1080p": { "16:9": [1920, 1080], "9:16": [1080, 1920], "1:1": [1080, 1080] },
  "4k": { "16:9": [3840, 2160], "9:16": [2160, 3840], "1:1": [2160, 2160] },
};
const ASPECTS = Object.keys(RES_TIERS[DEFAULT_RESOLUTION]);
const dims = (aspect: string, resolution: string): [number, number] =>
  RES_TIERS[resolution]?.[aspect] ?? RES_TIERS[DEFAULT_RESOLUTION][DEFAULT_ASPECT];
const BOX_COLORS = ["#1d4ed8", "#b45309", "#166a2b", "#9f1239", "#6d28d9", "#0e7490", "#92400e", "#334155"];

// This ffmpeg build has no drawtext/freetype — mock labels are rendered as PNG
// cards via python3+Pillow (verified present) and composited with overlay.
const LABEL_PY = `
from PIL import Image, ImageDraw, ImageFont
import sys, textwrap
out, w, h, color, title, body = sys.argv[1:7]
w, h = int(w), int(h)
img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
d = ImageDraw.Draw(img)
cw, ch = int(w * 0.82), int(h * 0.62)
x0, y0 = (w - cw) // 2, (h - ch) // 2
d.rounded_rectangle([x0, y0, x0 + cw, y0 + ch], radius=24, fill=color)
try:
    f1 = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", h // 14)
    f2 = ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", h // 26)
except Exception:
    f1 = f2 = ImageFont.load_default()
d.text((x0 + 30, y0 + 22), title, font=f1, fill="white")
y = y0 + 22 + h // 9
for line in textwrap.wrap(body, 40)[:7]:
    d.text((x0 + 30, y), line, font=f2, fill="white")
    y += h // 20
img.save(out)
`;

// A .env (cwd first, then alongside the script) wins over inherited env — a
// stale exported key would otherwise shadow the one the user just wrote down.
const KEY = (() => {
  for (const dir of [process.cwd(), import.meta.dir]) {
    try {
      const m = readFileSync(`${dir}/.env`, "utf8").match(/^\s*OPENROUTER_API_KEY\s*=\s*"?([^"\r\n]+)"?/m);
      if (m) return m[1].trim();
    } catch {}
  }
  return process.env.OPENROUTER_API_KEY ?? "";
})();

class Fail extends Error {} // expected failure → one-line message, no stack

// ---------- cli parsing ----------
const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")));
const positional = argv.filter((a) => !a.startsWith("--"));
const MOCK = flags.has("--mock");
const FORCE_BUDGET = flags.has("--force-budget");
const valueOpts = ["--beats", "--model", "--banner", "--resolution", "--audio"];
const consumed = new Set<number>();
const optValues: Record<string, string | undefined> = {};
argv.forEach((a, i) => { if (valueOpts.includes(a)) { optValues[a] = argv[i + 1]; consumed.add(i); consumed.add(i + 1); } });
const BEATS_OVERRIDE = optValues["--beats"] ? parseInt(optValues["--beats"]!, 10) || undefined : undefined;
const VIDEO_MODEL = optValues["--model"] ?? DEFAULT_VIDEO_MODEL;
// "4K" and "4k" both land on the RES_TIERS key; the API is sent the same string.
const RESOLUTION = (optValues["--resolution"] ?? DEFAULT_RESOLUTION).toLowerCase();
// --ref is repeatable, so it can't ride the single-value optValues map.
// Accepts "path" or "label=path". Only a bare word before the first '=' counts
// as a label, so query strings (…?q=tbn:X&s=10) stay part of the URL.
type RefSpec = { label?: string; src: string };
const REFS: RefSpec[] = [];
argv.forEach((a, i) => {
  if (a !== "--ref") return;
  const v = argv[i + 1];
  consumed.add(i);
  consumed.add(i + 1);
  if (!v || v.startsWith("--")) return;
  const eq = v.indexOf("=");
  const head = eq > 0 ? v.slice(0, eq) : "";
  REFS.push(/^[a-zA-Z][\w-]*$/.test(head) ? { label: head, src: v.slice(eq + 1) } : { src: v });
});
const NO_TEXT = flags.has("--no-text");
const WANT_VO = flags.has("--vo");
const WANT_CAPTIONS = flags.has("--captions");
const WANT_MUSIC = flags.has("--music");
// Soundtrack source. "native" lets the video model score its own clips — the
// only way to get foley locked to on-screen events, since a post-hoc bed can't
// know when the ice drops. "off" keeps clips silent and post owns all audio.
const AUDIO_MODE = (optValues["--audio"] ?? "off").toLowerCase();
const AUDIO_NATIVE = AUDIO_MODE === "native";
const BANNER = optValues["--banner"]; // "Title|Subtitle|Details" end card, needs --captions
const description = argv.filter((a, i) => !a.startsWith("--") && !consumed.has(i)).join(" ").trim();

if (!description) {
  console.error(`usage: hypervideo "<description>" [flags]
  --mock          render placeholder clips locally with ffmpeg ($0 video spend)
  --no-text       keep generated footage free of text/signage (pair with --captions)
  --vo            narrated voiceover from the beat sheet (OpenAI gpt-audio, ~$0.05)
  --captions      burn correct captions per beat (python3+Pillow required)
  --banner "a|b|c"  end-card overlay, up to 3 lines (implies --captions)
  --music         mood music bed ducked under the VO (Google Lyria, ~$0.04)
  --audio MODE    soundtrack source: off (default) | native. "native" lets the
                  video model score its own clips (foley/ambience synced to the
                  action); free on seedance 2.0. Conflicts with --music.
  --model slug    video model (default ${DEFAULT_VIDEO_MODEL})
  --resolution R  ${Object.keys(RES_TIERS).join(" / ")} (default ${DEFAULT_RESOLUTION}) — cost scales with pixel count
  --ref [label=]path|url
                  reference image for product/character/style consistency;
                  repeat for multiple. Optional label names its role, e.g.
                  --ref mascot=./cow.png. Local files inlined; images only.
  --beats N       override beat count (debug)
  --force-budget  allow estimates above the $${MAX_BUDGET_USD.toFixed(2)} cap`);
  process.exit(1);
}

if (!["off", "native"].includes(AUDIO_MODE)) {
  console.error(`unknown --audio "${AUDIO_MODE}" — expected: off, native`);
  process.exit(1);
}
// Two soundtracks fighting for the same track is never what anyone wants, and
// silently dropping one would hide real spend. Make the user choose.
if (AUDIO_NATIVE && WANT_MUSIC) {
  console.error(`--audio native and --music both provide the soundtrack — pick one.\n  --audio native : the video model scores its own clips (foley synced to the action)\n  --music        : a separate Lyria bed laid over silent clips`);
  process.exit(1);
}

if (!RES_TIERS[RESOLUTION]) {
  console.error(`unknown --resolution "${RESOLUTION}" — expected one of: ${Object.keys(RES_TIERS).join(", ")}`);
  process.exit(1);
}

// ---------- run dir + logging ----------
const slug =
  description.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) +
  "-" + new Date().toISOString().replace(/[-:T]/g, "").slice(0, 13);
const runDir = `${process.cwd()}/out/${slug}`;
const clipsDir = `${runDir}/clips`;
mkdirSync(clipsDir, { recursive: true });
const logPath = `${runDir}/run.log`;

const t0 = Date.now();
const ts = () => new Date().toTimeString().slice(0, 8);
function log(line: string) {
  const msg = `${ts()}  ${line}`;
  console.log(msg);
  appendFileSync(logPath, msg + "\n");
}
function logRaw(line: string) {
  appendFileSync(logPath, `${ts()}  [raw] ${line}\n`);
}

// ---------- preflight ----------
if (!KEY) {
  console.error("OPENROUTER_API_KEY not set — export it and retry.");
  process.exit(1);
}
const FFMPEG = Bun.which("ffmpeg") ?? "/opt/homebrew/bin/ffmpeg";
const FFPROBE = Bun.which("ffprobe") ?? "/opt/homebrew/bin/ffprobe";
if (!existsSync(FFMPEG)) {
  console.error("ffmpeg not found — brew install ffmpeg and retry.");
  process.exit(1);
}

// ---------- helpers ----------
async function ffmpeg(args: string[]): Promise<void> {
  const p = Bun.spawn({ cmd: [FFMPEG, "-hide_banner", "-loglevel", "error", "-y", ...args], stdout: "ignore", stderr: "pipe" });
  const err = await new Response(p.stderr).text();
  if ((await p.exited) !== 0) throw new Fail(`ffmpeg failed: ${err.trim().split("\n").slice(-3).join(" | ")}`);
}
async function hasAudioStream(file: string): Promise<boolean> {
  const p = Bun.spawn({ cmd: [FFPROBE, "-v", "error", "-select_streams", "a", "-show_entries", "stream=index", "-of", "csv=p=0", file], stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return out.trim().length > 0;
}
async function ffprobeDuration(file: string): Promise<number> {
  const p = Bun.spawn({ cmd: [FFPROBE, "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file], stdout: "pipe", stderr: "ignore" });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return parseFloat(out.trim()) || 0;
}

async function orFetch(path: string, init?: RequestInit): Promise<Response> {
  const url = path.startsWith("http") ? path : OR + path;
  const host = new URL(url).hostname;
  const auth = host === "openrouter.ai" || host.endsWith(".openrouter.ai") ? { Authorization: `Bearer ${KEY}` } : {};
  return fetch(url, { ...init, headers: { "Content-Type": "application/json", ...auth, ...(init?.headers ?? {}) } });
}

// HVD_FAKE_LLM=1 — offline self-test hook: canned council/judge output so the
// pipeline (REPL → beats → clips → concat) validates without a working API key.
const FAKE_LLM = process.env.HVD_FAKE_LLM === "1";
function fakeLLM(kind: string, n: number): string {
  if (kind === "questions") return JSON.stringify(FALLBACK_QUESTIONS);
  const beats = Array.from({ length: n }, (_, i) => ({
    title: `Beat ${i + 1}`,
    visual: `[offline placeholder] 25yo athlete with brown ponytail in a green hoodie, modern kitchen at golden hour, 35mm handheld close-up, warm rim lighting, slowly raising a can of protein coffee toward camera, beat ${i + 1} of ${n}`,
    vo: `Voiceover line ${i + 1}`,
  }));
  return JSON.stringify({ beats });
}

async function chat(model: string, system: string, user: string, fakeKind?: string, fakeN = 0): Promise<string> {
  if (FAKE_LLM && fakeKind) {
    log(`fake-llm: serving canned ${fakeKind} output (HVD_FAKE_LLM=1)`);
    return fakeLLM(fakeKind, fakeN);
  }
  const res = await orFetch("/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model, messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: 6000 }),
  });
  if (!res.ok) throw new Fail(`LLM call failed (${model}): HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Fail(`LLM call returned no content (${model})`);
  return content;
}

// Multimodal sibling of chat() — /chat/completions accepts an array content
// with image_url parts. Unlike the /videos endpoint, base64 data URIs are a
// documented, first-class input here, so local ref files work without hosting.
async function chatVision(model: string, system: string, user: string, imageUrls: string[]): Promise<string> {
  const res = await orFetch("/chat/completions", {
    method: "POST",
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: [{ type: "text", text: user }, ...imageUrls.map((url) => ({ type: "image_url", image_url: { url } }))] },
      ],
      max_tokens: 2000,
    }),
  });
  if (!res.ok) throw new Fail(`vision call failed (${model}): HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const data: any = await res.json();
  const content = data.choices?.[0]?.message?.content;
  if (!content) throw new Fail(`vision call returned no content (${model})`);
  return content;
}

function stripFences(s: string): string {
  return s.replace(/^[\s\S]*?```(?:json)?\s*/m, (m) => (s.includes("```") ? "" : m)).replace(/```[\s\S]*$/m, "").trim() || s.trim();
}
async function parseJsonWithRepair(raw: string, context: string): Promise<any> {
  for (const candidate of [raw, stripFences(raw)]) {
    try { return JSON.parse(candidate); } catch {}
  }
  const repaired = await chat(JUDGE_MODEL, "You fix malformed JSON. Return ONLY the corrected valid JSON, nothing else.", raw.slice(0, 12_000));
  try { return JSON.parse(stripFences(repaired)); } catch {
    throw new Fail(`could not parse ${context} as JSON after one repair attempt — see run.log`);
  }
}

// ---------- beat math ----------
function planBeats(total: number, override?: number): number[] {
  if (total < 10) return [Math.max(3, Math.min(15, total))];
  let n = override ?? Math.min(8, Math.max(1, Math.round(total / 12)));
  while (n * 10 > total && n > 1) n--;
  while (n * 15 < total && n < 8) n++;
  const durs = new Array(n).fill(10);
  let rem = Math.min(total, n * 15) - 10 * n;
  for (let i = 0; rem > 0; i = (i + 1) % n) {
    if (durs[i] < 15) { durs[i]++; rem--; }
    else if (durs.every((d: number) => d >= 15)) break;
  }
  return durs;
}

// ---------- step 2: clarifying questions → brief ----------
const FALLBACK_QUESTIONS = [
  { key: "duration", question: "Target duration in seconds?", default: "60" },
  { key: "aspect_ratio", question: "Aspect ratio (16:9 / 9:16 / 1:1)?", default: DEFAULT_ASPECT },
  { key: "tone", question: "Tone / vibe?", default: "energetic, premium" },
  { key: "audience", question: "Target audience?", default: "general consumers" },
];

// Buffered line reader: lines arriving before they're awaited are kept, EOF
// resolves pending/future reads with null (→ defaults). Works piped and TTY.
const readLine = (() => {
  let buf = "";
  let ended = false;
  const lines: string[] = [];
  const waiting: ((v: string | null) => void)[] = [];
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (d: string) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, "");
      buf = buf.slice(i + 1);
      const w = waiting.shift();
      w ? w(line) : lines.push(line);
    }
  });
  process.stdin.on("end", () => {
    ended = true;
    waiting.splice(0).forEach((w) => w(null));
  });
  return (): Promise<string | null> =>
    lines.length ? Promise.resolve(lines.shift()!) : ended ? Promise.resolve(null) : new Promise((r) => waiting.push(r));
})();

async function ask(question: string, def: string): Promise<string> {
  process.stdout.write(`${question} [${def}]: `);
  const line = await readLine();
  if (!process.stdin.isTTY) process.stdout.write(`${line ?? "(eof→default)"}\n`);
  return (line ?? "").trim() || def;
}

async function getQuestions(): Promise<typeof FALLBACK_QUESTIONS> {
  try {
    const raw = await chat(
      COUNCIL_MODEL,
      `You help a video-ad CLI ask clarifying questions. Given a video description, return ONLY a JSON array of exactly 4 objects with keys "key","question","default". The keys MUST be exactly: duration (seconds, numeric default inferred from the description), aspect_ratio (default one of 16:9, 9:16, 1:1), tone, audience. Tailor question wording and defaults to the description. No markdown.`,
      description,
      "questions",
    );
    const qs = await parseJsonWithRepair(raw, "clarifying questions");
    if (!Array.isArray(qs)) throw new Error("not array");
    const byKey = Object.fromEntries(qs.filter((q: any) => q?.key && q?.question).map((q: any) => [q.key, q]));
    return FALLBACK_QUESTIONS.map((f) => ({ ...f, ...byKey[f.key] }));
  } catch (e: any) {
    log(`question generation failed (${e?.message ?? e}) — using fallback question set`);
    return FALLBACK_QUESTIONS;
  }
}

async function buildBrief() {
  log(`generating clarifying questions (${COUNCIL_MODEL})`);
  const questions = await getQuestions();
  const answers: Record<string, string> = {};
  for (const q of questions) answers[q.key] = await ask(q.question, String(q.default));
  let duration = parseInt(answers.duration, 10);
  if (!Number.isFinite(duration) || duration <= 0) {
    duration = parseInt(await ask("Duration must be a number of seconds", "60"), 10) || 60;
  }
  duration = Math.min(Math.max(duration, 3), 120);
  const aspectRatio = ASPECTS.includes(answers.aspect_ratio) ? answers.aspect_ratio : DEFAULT_ASPECT;
  const beatDurations = planBeats(duration, BEATS_OVERRIDE);
  const brief = { description, ...answers, duration, aspectRatio, resolution: RESOLUTION, beatDurations, beatCount: beatDurations.length };
  await Bun.write(`${runDir}/brief.json`, JSON.stringify(brief, null, 2));
  log(`brief locked: ${duration}s, ${aspectRatio} @ ${RESOLUTION}, ${brief.beatCount} beats (${beatDurations.join("+")}s) → brief.json`);
  return brief;
}

// ---------- script rendering ----------
// Console-only: full drafts are already on disk as council-*.json / beats.json.
// This is the at-a-glance read of what the council actually wrote, so a bad
// script is visible before the cost gate rather than after the spend.
function wrapText(s: string, indent: string, width = 74): string {
  const lines: string[] = [];
  let cur = "";
  for (const w of String(s).replace(/\s+/g, " ").trim().split(" ")) {
    if (cur && cur.length + w.length + 1 > width) { lines.push(cur); cur = w; }
    else cur = cur ? `${cur} ${w}` : w;
  }
  if (cur) lines.push(cur);
  return lines.join("\n" + indent);
}

function printDrafts(drafts: any[]) {
  console.log(`\n──── council drafts ────`);
  for (const d of drafts) {
    const model = PERSONAS.find((p) => p.name === d.persona)?.model ?? COUNCIL_MODEL;
    console.log(`\n  [${d.persona}] ${model}`);
    (d.draft?.beats ?? []).forEach((b: any, i: number) => {
      console.log(`    ${i + 1}. ${String(b?.title ?? "").trim()}`);
      if (b?.vo) console.log(`       vo: ${wrapText(b.vo, "           ")}`);
    });
  }
  console.log("");
}

function printScript(script: any) {
  console.log(`\n──── beat sheet — ${script.beats.length} beats, ${script.duration}s ────`);
  for (const b of script.beats) {
    console.log(`\n  beat ${b.id} · ${b.seconds}s · ${b.title}`);
    if (b.vo) console.log(`     vo     : ${wrapText(b.vo, "              ")}`);
    if (b.visual) console.log(`     visual : ${wrapText(b.visual, "              ")}`);
  }
  console.log("");
}

// ---------- step 3: prompt council + judge ----------
const PERSONAS = [
  { name: "retention", model: "moonshotai/kimi-k3", system: "You are a Retention Engineer for short-form video, thinking like a MrBeast editor: obsess over the first-3-seconds hook, pattern interrupts every ~8 seconds, open loops and cliffhangers that stop the scroll." },
  { name: "sales", model: "openai/gpt-5.6-sol", system: "You are a direct-response Sales/Product strategist thinking like Sabri Suby: nail the value proposition, stack benefits, handle the objection, and land a clear CTA. Every beat must move the viewer toward buying." },
  { name: "cinematic", model: "anthropic/claude-fable-5", system: "You are a Cinematic story editor: build a satisfying arc, pace the beats, and demand visual variety (wide/mid/close-up), intentional camera moves, and lighting that carries mood." },
];

async function runCouncil(brief: any) {
  const n = brief.beatCount;
  const beatSpec = brief.beatDurations.map((d: number, i: number) => `beat ${i + 1}: ${d}s`).join(", ");
  const userMsg = `Video brief:
- Description: ${brief.description}
- Duration: ${brief.duration}s in exactly ${n} beats (${beatSpec})
- Tone: ${brief.tone} · Audience: ${brief.audience} · Aspect: ${brief.aspectRatio}
${REF_BRIEF ? `\n${REF_BRIEF}\nBuild the ad around these exact things — name them in your visuals using the noun phrases above.\n` : ""}
Draft a beat sheet. Return ONLY JSON: {"beats":[{"title":"...","visual":"...","vo":"..."}]} with exactly ${n} beats. "visual" is a concrete text-to-video prompt (subject, setting, camera, lighting, motion). "vo" is a one-line voiceover. No markdown.`;

  logRaw(`council prompt:\n${userMsg}`);
  const settled = await Promise.allSettled(
    PERSONAS.map(async (p) => {
      const raw = await chat((p as any).model ?? COUNCIL_MODEL, p.system + " Respond with JSON only.", userMsg, "council", n);
      const draft = await parseJsonWithRepair(raw, `council draft (${p.name})`);
      await Bun.write(`${runDir}/council-${p.name}.json`, JSON.stringify(draft, null, 2));
      log(`council: ${p.name} draft done (${(p as any).model ?? COUNCIL_MODEL}, ${draft.beats?.length ?? "?"} beats)`);
      return { persona: p.name, draft };
    }),
  );
  const drafts = settled.filter((s) => s.status === "fulfilled").map((s: any) => s.value);
  settled.filter((s) => s.status === "rejected").forEach((s: any) => log(`council: persona failed — ${s.reason?.message ?? s.reason}`));
  if (drafts.length < 2) throw new Fail("fewer than 2 council drafts succeeded — cannot judge; retry the run");
  printDrafts(drafts); // after the barrier so the three read side by side, not interleaved
  return drafts;
}

async function runJudge(brief: any, drafts: any[]) {
  const n = brief.beatCount;
  log(`judge: merging ${drafts.length} drafts (${JUDGE_MODEL})`);
  const judgeUser = `Brief: ${JSON.stringify({ description: brief.description, duration: brief.duration, tone: brief.tone, audience: brief.audience, beatDurations: brief.beatDurations })}
${REF_BRIEF ? `\n${REF_BRIEF}\n` : ""}
Council drafts:
${drafts.map((d) => `--- ${d.persona} ---\n${JSON.stringify(d.draft).slice(0, 8000)}`).join("\n")}

Merge into the single best beat sheet: keep the retention draft's hook energy, the sales draft's persuasion and CTA, the cinematic draft's shot craft. Return ONLY JSON {"beats":[{"title":"...","visual":"...","vo":"..."}]} with EXACTLY ${n} beats.${NO_TEXT ? ` CRITICAL: visuals must contain absolutely NO text of any kind — no signs, banners, posters, title cards, captions, logos, or readable screens. Never ask for words to appear on screen. If a laptop/phone appears, describe it at an oblique angle, out of focus, or as a soft glow so no UI text is visible. Anything the ad needs to SAY goes in the "vo" line instead.` : ""}${REF_BRIEF ? ` The reference images listed above are attached to every clip request, so the model can SEE them. Each "visual" MUST point at them by their exact noun phrase ("the flat hand-drawn 2D cow mascot from the reference images") and state which attributes to hold (colour, label artwork, linework, proportions). Describe the new setting, camera and motion AROUND those fixed subjects — never redescribe their appearance in words that could contradict the reference. Refer to them descriptively, never by number ("reference image 3" means nothing to the model).` : ""} Each "visual" must be a self-contained 60-100 word text-to-video prompt with NO references to other beats ("same as before" is forbidden), covering these slots in this order:
  Style/genre · Subject and its motion arc across the clip · Camera (a specific move: locked-off, slow push-in, orbit, whip-pan) · Lighting and mood · Colour palette (name the actual colours) · Ends on (the final frame this beat should settle to)${AUDIO_NATIVE ? `\nThen end each "visual" with an "Audio:" clause — the model scores the clip itself, so specify diegetic sound locked to what happens on screen (foley for each impact/pop/pour, ambience, and any musical texture).${WANT_VO ? ` Do NOT write dialogue or narration there — the voiceover is recorded separately and mixed on top; ask only for foley, ambience and music.` : ""}` : ""}
Repeat the exact same main-character and visual-style descriptor phrases verbatim in every beat so clips generated independently stay consistent. No markdown.`;

  logRaw(`judge prompt:\n${judgeUser}`);
  let merged = await parseJsonWithRepair(await chat(JUDGE_MODEL, "You are the writer's-room judge. JSON only.", judgeUser, "judge", n), "judge merge");
  let beats: any[] = merged?.beats;
  if (!Array.isArray(beats) || Math.abs(beats.length - n) > 1) {
    log(`judge: got ${beats?.length ?? 0} beats, expected ${n} — one repair pass`);
    merged = await parseJsonWithRepair(await chat(JUDGE_MODEL, "You are the writer's-room judge. JSON only.", judgeUser + `\nIMPORTANT: exactly ${n} beats.`, "judge", n), "judge repair");
    beats = merged?.beats;
  }
  if (!Array.isArray(beats) || beats.length === 0 || Math.abs(beats.length - n) > 1) throw new Fail("judge could not produce a valid beat sheet — see run.log");
  let durations: number[] = beats.length === n ? brief.beatDurations : planBeats(brief.duration, beats.length);
  if (durations.length !== beats.length) {
    // planBeats may adjust the count for [10,15]s feasibility — reconcile so
    // every beat has a real duration and the cost gate prices actual seconds.
    const m = Math.min(durations.length, beats.length);
    durations = durations.slice(0, m);
    beats = beats.slice(0, m);
    log(`judge: reconciled to ${m} beats to keep 10-15s clip durations`);
  }
  let cursor = 0;
  const finalBeats = beats.map((b: any, i: number) => {
    const seconds = durations[i];
    const beat = { id: i + 1, sec: `${cursor}-${cursor + seconds}`, seconds, title: String(b.title ?? `Beat ${i + 1}`), visual: String(b.visual ?? "").trim(), vo: String(b.vo ?? "") };
    cursor += seconds;
    if (!beat.visual) throw new Fail(`judge beat ${beat.id} has empty visual prompt`);
    return beat;
  });
  const script = { duration: cursor, aspect_ratio: brief.aspectRatio, resolution: RESOLUTION, model: VIDEO_MODEL, beats: finalBeats };
  await Bun.write(`${runDir}/beats.json`, JSON.stringify(script, null, 2));
  log(`judge: beat sheet locked — ${finalBeats.length} beats, ${cursor}s total → beats.json`);
  printScript(script); // printed before the cost gate, so a bad script can be aborted with 'n'
  return script;
}

// ---------- step 4: clip factory ----------
// Per-second models price via duration_seconds* skus; token models (seedance)
// via video_tokens — estimated with the ByteDance formula w*h*fps*sec/1024 @24fps.
// Upper bound always uses the priciest sku so displayed >= actual first-attempt cost.
// ---------- reference images ----------
// input_references is image-only across every model OpenRouter exposes; the sole
// model taking video input is alibaba/wan-2.7, and only via a `videos` passthrough.
// Reject video paths outright rather than silently sending something else.
const REF_IMAGE_MIME: Record<string, string> = {
  jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp", gif: "image/gif",
};
const REF_VIDEO_EXT = ["mp4", "mov", "webm", "avi", "mkv", "m4v", "gif"];
const MAX_REF_BYTES = 8 * 1024 * 1024;

type RefPart = { type: "image_url"; image_url: { url: string } };

// Built once and reused for every beat — same references on all beats is what
// makes independently-generated clips share a product/character.
let REF_PARTS: RefPart[] = [];

function buildRefs(): RefPart[] {
  return REFS.map(({ src }) => {
    if (/^https?:\/\//i.test(src)) return { type: "image_url" as const, image_url: { url: src } };
    const ext = src.split(".").pop()?.toLowerCase() ?? "";
    if (ext !== "gif" && REF_VIDEO_EXT.includes(ext)) {
      throw new Fail(
        `--ref "${src}" is a video. Reference inputs are image-only on every OpenRouter video model except alibaba/wan-2.7 — extract a frame first:\n  ffmpeg -i "${src}" -vf "select=eq(n\\,0)" -vframes 1 ref.png`,
      );
    }
    const mime = REF_IMAGE_MIME[ext];
    if (!mime) throw new Fail(`--ref "${src}" has unsupported type ".${ext}" — use ${Object.keys(REF_IMAGE_MIME).join(", ")} or an https URL`);
    if (!existsSync(src)) throw new Fail(`--ref "${src}" not found`);
    const buf = readFileSync(src);
    if (buf.byteLength > MAX_REF_BYTES) {
      throw new Fail(`--ref "${src}" is ${(buf.byteLength / 1e6).toFixed(1)}MB — inlined references must stay under ${MAX_REF_BYTES / 1e6}MB. Downscale it or host it and pass the URL.`);
    }
    return { type: "image_url" as const, image_url: { url: `data:${mime};base64,${buf.toString("base64")}` } };
  });
}

// The council and judge are text-only, so without this they write blind about
// whatever the user typed rather than what is actually in the reference images.
// One vision pass turns each ref into a descriptor the writers can name.
let REF_BRIEF = ""; // roster block spliced into the council + judge prompts

async function describeRefs(): Promise<void> {
  if (!REF_PARTS.length) return;
  const roster = REFS.map((r, i) => `${i + 1}. ${r.label ? `[${r.label}] ` : ""}${r.src.slice(0, 80)}`).join("\n");
  log(`refs: describing ${REF_PARTS.length} image(s) (${JUDGE_MODEL})`);
  const raw = FAKE_LLM
    ? JSON.stringify({ refs: REFS.map((r, i) => ({ name: `[offline] ${r.label ?? `reference ${i + 1}`}`, role: r.label ?? "product", detail: "offline placeholder description — identity-critical colours, artwork layout and proportions would appear here." })) })
    : await chatVision(
    JUDGE_MODEL,
    "You are a art-director's eye for a video production. Describe reference images factually and compactly. JSON only.",
    `These ${REF_PARTS.length} reference images are attached to every clip of an AI-generated video ad, in this order:
${roster}

For each image IN ORDER return an entry with:
- "name": a short noun phrase a writer can reuse verbatim to point at this exact thing (e.g. "the chartreuse OATISH oat milk carton", "the flat hand-drawn 2D cow mascot"). Honour the user's label where given.
- "role": one of product | character | style | setting | logo — what this image contributes.
- "detail": 25-45 words of the identity-critical specifics — exact colours, materials, label/artwork layout, linework, proportions, finish. What MUST stay identical for this to still read as the same thing.

Return ONLY JSON: {"refs":[{"name":"...","role":"...","detail":"..."}]}. No markdown.`,
    REF_PARTS.map((p) => p.image_url.url),
  );
  const parsed = await parseJsonWithRepair(raw, "ref descriptions");
  const items: any[] = Array.isArray(parsed?.refs) ? parsed.refs : [];
  if (!items.length) throw new Fail("vision pass returned no reference descriptions — see run.log");
  await Bun.write(`${runDir}/refs.json`, JSON.stringify(items, null, 2));
  REF_BRIEF = `Reference images (attached to every clip request — the model sees them):
${items.map((r, i) => `  - ${r.name}${r.role ? ` (${r.role})` : ""}: ${r.detail}`).join("\n")}`;
  console.log(`\n──── reference images ────\n`);
  items.forEach((r: any) => {
    console.log(`  ${r.name}${r.role ? `  ·  ${r.role}` : ""}`);
    console.log(`     ${wrapText(String(r.detail ?? ""), "     ")}\n`);
  });
}

type ModelMeta = {
  perSec?: number;
  perToken?: number;
  resolutions?: string[];
  aspects?: string[];
  passthrough: string[];
  refs?: boolean;
  audio?: boolean;
};

// No dedicated capability field exists for input_references — OpenRouter's own
// cookbook says to confirm from the model description. This cleanly separates
// reference-capable models (seedance 2.0/fast, wan, happyhorse, hailuo, grok)
// from frame-only ones (kling, veo, sora, seedance-1.5-pro).
const supportsRefs = (desc: string) => /reference/i.test(desc);

// One call serves three jobs: pricing basis, capability validation (so we fail
// before spending on a resolution/aspect the model will reject), and the
// passthrough allowlist (negative_prompt is kling-only; seedance 400s on it).
async function fetchModelMeta(): Promise<ModelMeta> {
  try {
    const res = await orFetch("/videos/models");
    const m = (((await res.json()) as any).data ?? []).find((x: any) => x.id === VIDEO_MODEL);
    const skus = m?.pricing_skus ?? {};
    const base: ModelMeta = {
      resolutions: m?.supported_resolutions ?? undefined,
      aspects: m?.supported_aspect_ratios ?? undefined,
      passthrough: m?.allowed_passthrough_parameters ?? [],
      refs: m ? supportsRefs(String(m.description ?? "")) : undefined,
      audio: m?.generate_audio ?? undefined,
    };
    // With audio off, the without_audio sku IS the rate we will be billed, so
    // quoting it stays displayed >= actual while dropping a misleading 2x
    // over-quote on models that really do surcharge audio (seedance 1.5 pro).
    // With audio on, fall back to the priciest sku as the upper bound.
    const pick = (keys: string[], quiet: RegExp) => {
      const vals = keys.map((k) => [k, parseFloat(skus[k])] as const).filter(([, v]) => v > 0);
      if (!vals.length) return undefined;
      // max, not min, within the group: quiet skus still vary by resolution
      // (veo prices 4k-without-audio at 2x its base), so min could underquote.
      // Models with no explicit without_audio sku (kling) fall back to the
      // priciest sku overall — an over-quote, which stays on the safe side.
      const quietVals = vals.filter(([k]) => quiet.test(k)).map(([, v]) => v);
      if (!AUDIO_NATIVE && quietVals.length) return Math.max(...quietVals);
      return Math.max(...vals.map(([, v]) => v));
    };
    const perToken = pick(["video_tokens", "video_tokens_without_audio"], /without_audio/);
    if (perToken) return { ...base, perToken };
    const perSec = pick(Object.keys(skus).filter((k) => k.includes("duration_seconds")), /without_audio/);
    if (perSec) return { ...base, perSec };
    return base;
  } catch {}
  return { perSec: FALLBACK_RATE_UPPER, passthrough: [] };
}

// Cached so generateClipReal can consult the passthrough allowlist without refetching.
let MODEL_META: ModelMeta = { passthrough: [] };
// The API echoes its own casing ("4K", not "4k") — send back exactly what it lists.
let API_RESOLUTION = RESOLUTION;

// Fail before any spend if the model can't do the requested resolution/aspect.
// Silent on an unreachable models endpoint — the estimate falls back to the
// conservative per-second rate rather than blocking the run.
async function preflightModel(aspect: string): Promise<void> {
  MODEL_META = await fetchModelMeta();
  const { resolutions, aspects } = MODEL_META;
  if (resolutions?.length) {
    const match = resolutions.find((r) => r.toLowerCase() === RESOLUTION);
    if (!match) {
      throw new Fail(`${VIDEO_MODEL} does not support ${RESOLUTION} — supported: ${resolutions.join(", ")}`);
    }
    API_RESOLUTION = match;
  }
  if (aspects?.length && !aspects.includes(aspect)) {
    throw new Fail(`${VIDEO_MODEL} does not support ${aspect} — supported: ${aspects.join(", ")}`);
  }
  if (AUDIO_NATIVE && MODEL_META.audio === false) {
    throw new Fail(`${VIDEO_MODEL} cannot generate audio — drop --audio native, or use --music for a separate bed`);
  }
  if (REFS.length) {
    if (MODEL_META.refs === false) {
      throw new Fail(`${VIDEO_MODEL} does not accept reference images — use bytedance/seedance-2.0 (default), seedance-2.0-fast, alibaba/wan-2.7, or minimax/hailuo-2.3`);
    }
    REF_PARTS = buildRefs(); // throws on a video/oversized/missing ref, before any spend
    const inlined = REF_PARTS.filter((r) => r.image_url.url.startsWith("data:")).length;
    log(`refs: ${REF_PARTS.length} reference image(s), ${inlined} inlined as data URIs`);
  }
  log(`model: ${VIDEO_MODEL} @ ${API_RESOLUTION} ${aspect}, audio ${AUDIO_NATIVE ? "native" : "off"} (passthrough: ${MODEL_META.passthrough.join(", ") || "none"})`);
}

async function costGate(script: any): Promise<void> {
  const pricing = MODEL_META;
  const [w, h] = dims(script.aspect_ratio, script.resolution);
  const beatCost = (s: number) => (pricing.perToken ? ((w * h * 24 * s) / 1024) * pricing.perToken : s * (pricing.perSec ?? FALLBACK_RATE_UPPER));
  const lines = script.beats.map((b: any) => `  beat ${b.id}: ${b.seconds}s = $${beatCost(b.seconds).toFixed(2)}`);
  const total = script.beats.reduce((sum: number, b: any) => sum + beatCost(b.seconds), 0);
  const worstRetry = Math.max(...script.beats.map((b: any) => beatCost(b.seconds)));
  const basis = pricing.perToken ? `token-priced, est. at 24fps ${w}x${h}` : `$${(pricing.perSec ?? FALLBACK_RATE_UPPER).toFixed(3)}/s upper bound`;
  console.log(`\nCost estimate — ${VIDEO_MODEL} @ ${script.resolution} ${script.aspect_ratio} (${w}x${h}), audio ${AUDIO_NATIVE ? "native" : "off"} (${basis}):\n${lines.join("\n")}\n  total upper bound: $${total.toFixed(2)}\n  (a failed clip is resubmitted once — each retry can add up to $${worstRetry.toFixed(2)};\n   content-filter blocks are resubmitted up to ${MODERATION_ATTEMPTS - 1} more times and bill nothing)\n`);
  if (total > MAX_BUDGET_USD && !FORCE_BUDGET) {
    throw new Fail(`estimate $${total.toFixed(2)} exceeds the $${MAX_BUDGET_USD.toFixed(2)} cap — lower the duration or pass --force-budget`);
  }
  const answer = (await ask(`Proceed and spend up to $${total.toFixed(2)}? (y/N)`, "n")).toLowerCase();
  if (answer !== "y") {
    log("aborted at cost gate — nothing spent");
    process.exit(0);
  }
  log(`cost gate confirmed: up to $${total.toFixed(2)} for ${script.beats.length} clips`);
}

let spentUSD = 0;

// Providers reject finished jobs at an output-moderation stage, minutes after a
// 202. The reason only ever arrives in the terminal poll body, so it has to be
// surfaced — otherwise a policy block is indistinguishable from a timeout.
const isModerationBlock = (err: string) => /copyright|sensitive|moderat|policy|violat|blocked|nsfw|infring/i.test(err);

function moderationHint(err: string): string {
  if (!isModerationBlock(err)) return "";
  return [
    "\n  The provider's filter rejected its own finished output — the request was accepted and rendered",
    "  before being blocked, and blocked jobs carry no usage.cost, so this was not billed.",
    "",
    "  It is stochastic, and measurably so: one prompt measured here passed 2 of 3 identical submissions,",
    "  failing once on the video filter. Audio mode is not the discriminator — the same prompt was blocked",
    "  with audio off and passed with --audio native. So a resubmit is the fix, and this run already made",
    `  ${MODERATION_ATTEMPTS} of them.`,
    "",
    "  Past that, treat the prompt as the trigger rather than the flags: soften whatever is most literal",
    "  about real packaging, logos or people, and re-run. Editing beats.json and re-running skips the",
    "  council spend.",
  ].join("\n");
}

async function generateClipReal(beat: any, total: number, aspect: string): Promise<string> {
  const tag = `beat ${beat.id}/${total}`;
  const out = `${clipsDir}/beat-${String(beat.id).padStart(2, "0")}.mp4`;
  let lastError = "";
  // A moderation block bills nothing and is stochastic, so resubmitting costs
  // only wall time — worth more than one shot. Everything else keeps the single
  // retry, since a submit error or timeout can still bill.
  for (let attempt = 0; attempt < (isModerationBlock(lastError) ? MODERATION_ATTEMPTS : 2); attempt++) {
    // negative_prompt is a per-model passthrough (kling yes, seedance no — its
    // allowlist is watermark/req_key). Sending it where unsupported 400s the job,
    // so gate on the live allowlist; elsewhere --no-text rides the prompt alone.
    const noText =
      NO_TEXT && attempt === 0 && MODEL_META.passthrough.includes("negative_prompt")
        ? { provider: { negative_prompt: "text, words, letters, writing, signage, signs, banners, posters, title cards, captions, subtitles, watermarks, logos, readable screens, user interface" } }
        : {};
    // Refs ride every attempt — they are the point of the run, so unlike
    // negative_prompt they are never dropped on retry.
    const refs = REF_PARTS.length ? { input_references: REF_PARTS } : {};
    const res = await orFetch("/videos", {
      method: "POST",
      body: JSON.stringify({ model: VIDEO_MODEL, prompt: beat.visual, duration: beat.seconds, aspect_ratio: aspect, resolution: API_RESOLUTION, generate_audio: AUDIO_NATIVE, ...refs, ...noText }),
    });
    if (res.status !== 202 && !res.ok) {
      const detail = (await res.text()).slice(0, 500);
      log(`${tag} submit failed: HTTP ${res.status}${attempt === 0 ? " — retry 1/1" : ""}`);
      logRaw(`${tag} submit response: ${detail}`);
      // Data URIs are undocumented — OpenRouter's guide only shows https URLs.
      // If that is what broke, say so plainly instead of burning the retry.
      const inlined = REF_PARTS.some((r) => r.image_url.url.startsWith("data:"));
      if (inlined && res.status === 400) {
        throw new Fail(
          `${tag} rejected an inlined --ref image (HTTP 400). This provider appears to require publicly reachable https URLs for references — host the image and pass the URL instead.\n  detail: ${detail}`,
        );
      }
      if (attempt === 1) throw new Fail(`${tag} failed to submit after retry`);
      continue;
    }
    const job: any = await res.json();
    log(`${tag} submitted (id=${job.id})`);
    const start = Date.now();
    let status = job.status ?? "pending";
    while (Date.now() - start < CLIP_TIMEOUT_MS) {
      await Bun.sleep(POLL_MS);
      const poll = await orFetch(`/videos/${job.id}`);
      const state: any = await poll.json();
      status = state.status;
      const elapsed = Math.round((Date.now() - start) / 1000);
      // count billed cost on ANY terminal state — failed jobs may still bill
      if (state.usage?.cost && ["completed", "failed", "cancelled", "expired"].includes(status)) spentUSD += Number(state.usage.cost) || 0;
      if (status === "completed") {
        logRaw(`${tag} final: ${JSON.stringify(state).slice(0, 800)}`);
        const dl = await orFetch(`/videos/${job.id}/content?index=0`);
        if (!dl.ok) throw new Fail(`${tag} download failed: HTTP ${dl.status}`);
        await Bun.write(out, await dl.arrayBuffer());
        log(`${tag} downloaded (${((await Bun.file(out).size) / 1e6).toFixed(1)} MB, ${elapsed}s)`);
        return out;
      }
      if (["failed", "cancelled", "expired"].includes(status)) {
        logRaw(`${tag} terminal: ${JSON.stringify(state).slice(0, 800)}`);
        lastError = String(state.error ?? state.error_message ?? status);
        log(`${tag} ${status}: ${lastError}`);
        break;
      }
      log(`${tag} polling (${status}, ${elapsed}s)`);
    }
    const budget = isModerationBlock(lastError) ? MODERATION_ATTEMPTS : 2;
    if (attempt < budget - 1) {
      log(`${tag} ${status === "pending" || status === "in_progress" ? "timed out" : status} — retry ${attempt + 1}/${budget - 1}${isModerationBlock(lastError) ? " (moderation block, unbilled)" : ""}`);
    }
  }
  const tries = isModerationBlock(lastError) ? MODERATION_ATTEMPTS : 2;
  throw new Fail(`${tag} failed after ${tries} attempts${lastError ? ` — ${lastError}` : ""}${moderationHint(lastError)}`);
}

async function generateClipMock(beat: any, total: number, aspect: string): Promise<string> {
  const [w, h] = dims(aspect, RESOLUTION);
  const nn = String(beat.id).padStart(2, "0");
  const out = `${clipsDir}/beat-${nn}.mp4`;
  const label = `${clipsDir}/beat-${nn}.png`;
  const color = BOX_COLORS[(beat.id - 1) % BOX_COLORS.length];
  const py = Bun.spawn({
    cmd: ["python3", "-c", LABEL_PY, label, String(w), String(h), color, `BEAT ${beat.id} — ${beat.title}`.slice(0, 60), beat.visual.slice(0, 220)],
    stdout: "ignore", stderr: "pipe",
  });
  if ((await py.exited) !== 0) log(`beat ${beat.id} label render failed (${(await new Response(py.stderr).text()).trim().slice(0, 120)}) — plain clip`);
  const inputs = existsSync(label)
    ? ["-f", "lavfi", "-i", `testsrc2=size=${w}x${h}:rate=24:duration=${beat.seconds}`, "-i", label, "-filter_complex", "[0][1]overlay=0:0", "-shortest"]
    : ["-f", "lavfi", "-i", `testsrc2=size=${w}x${h}:rate=24:duration=${beat.seconds}`];
  await ffmpeg([...inputs, "-pix_fmt", "yuv420p", out]);
  log(`beat ${beat.id}/${total} mock clip rendered (${beat.seconds}s)`);
  return out;
}

// ---------- step 5: stitcher ----------
async function stitch(script: any, clipPaths: string[]): Promise<string> {
  const [w, h] = dims(script.aspect_ratio, script.resolution);
  const normPaths: string[] = [];
  const vf = `scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2`;
  const vEnc = ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p", "-r", "24"];
  for (const [i, clip] of clipPaths.entries()) {
    const norm = clip.replace(/\.mp4$/, ".norm.mp4");
    if (!AUDIO_NATIVE) {
      await ffmpeg(["-i", clip, "-vf", vf, ...vEnc, "-an", norm]);
    } else if (await hasAudioStream(clip)) {
      // Uniform codec/rate/layout across clips — the concat demuxer copies
      // streams, so a mismatch here surfaces as garbled audio after the join.
      await ffmpeg(["-i", clip, "-vf", vf, ...vEnc, "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", norm]);
    } else {
      // A silent beat still needs a matching track, or concat drops audio from
      // that point on. Mock clips and audio-less retries land here.
      log(`stitch: beat ${i + 1} came back silent — padding with a silent track`);
      await ffmpeg([
        "-i", clip, "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
        "-vf", vf, ...vEnc, "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-shortest", norm,
      ]);
    }
    normPaths.push(norm);
    log(`normalized beat ${i + 1}/${clipPaths.length}`);
  }
  const concatList = normPaths.map((p) => `file '${p.replace(/'/g, `'\\''`)}'`).join("\n");
  await Bun.write(`${clipsDir}/concat.txt`, concatList + "\n");
  const finalPath = `${runDir}/final.mp4`;
  await ffmpeg(["-f", "concat", "-safe", "0", "-i", `${clipsDir}/concat.txt`, "-c", "copy", finalPath]);
  log(`concatenated ${normPaths.length} clips → final.mp4`);
  return finalPath;
}

// ---------- finishing: voiceover, captions/banner, music ----------
const VO_MODEL = "openai/gpt-audio";
const VO_VOICE = "ash";
const MUSIC_MODEL = "google/lyria-3-clip-preview";

// Stream an audio-modality chat completion; returns pcm16@24k bytes + transcript.
async function streamAudio(model: string, messages: any[], audioOpts: any): Promise<{ pcm: Uint8Array; transcript: string; raw: Uint8Array }> {
  const res = await orFetch("/chat/completions", {
    method: "POST",
    body: JSON.stringify({ model, stream: true, modalities: ["text", "audio"], ...(audioOpts ? { audio: audioOpts } : {}), messages }),
  });
  if (!res.ok) throw new Fail(`audio call failed (${model}): HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let carry = "", transcript = "";
  const chunks: Uint8Array[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    carry += dec.decode(value, { stream: true });
    const lines = carry.split("\n");
    carry = lines.pop()!;
    for (const l of lines) {
      if (!l.startsWith("data: ") || l.trim() === "data: [DONE]") continue;
      try {
        const a = (JSON.parse(l.slice(6)).choices?.[0]?.delta ?? {}).audio;
        if (a?.data) chunks.push(Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0)));
        if (a?.transcript) transcript += a.transcript;
      } catch {}
    }
  }
  const buf = new Uint8Array(chunks.reduce((s, p) => s + p.length, 0));
  let o = 0; for (const p of chunks) { buf.set(p, o); o += p.length; }
  return { pcm: buf, transcript, raw: buf };
}

async function addVoiceover(script: any, videoIn: string): Promise<string> {
  const segs: string[] = [];
  for (const b of script.beats) {
    const wav = `${runDir}/vo-${b.id}.wav`;
    let dur = 0;
    // gpt-audio occasionally goes off-script or reads slowly — retry while way over
    for (let t = 0; t < 4; t++) {
      const { pcm } = await streamAudio(VO_MODEL, [
        { role: "system", content: "You are a text-to-speech engine. Speak the user's message verbatim as a warm, confident ad narrator at a brisk pace (~190 wpm). Never reply, answer, or add words — output is ONLY the given text read aloud, then stop." },
        { role: "user", content: b.vo },
      ], { voice: VO_VOICE, format: "pcm16" });
      await Bun.write(wav + ".pcm", pcm);
      await ffmpeg(["-f", "s16le", "-ar", "24000", "-ac", "1", "-i", wav + ".pcm", wav]);
      dur = pcm.length / 2 / 24000;
      if (dur <= b.seconds * 1.4) break;
      log(`vo: beat ${b.id} came back ${dur.toFixed(1)}s for a ${b.seconds}s window — regenerating`);
    }
    const fit = `${runDir}/vo-${b.id}-fit.wav`;
    if (dur > b.seconds - 0.3) {
      const tempo = Math.min(dur / (b.seconds - 0.4), 1.25);
      await ffmpeg(["-i", wav, "-af", `atempo=${tempo.toFixed(3)},apad`, "-t", String(b.seconds), fit]);
      if (dur / tempo > b.seconds) log(`vo: beat ${b.id} still overruns after 1.25x — shorten its vo line in beats.json and re-run`);
    } else {
      await ffmpeg(["-i", wav, "-af", "adelay=300|300,apad", "-t", String(b.seconds), fit]);
    }
    log(`vo: beat ${b.id} narrated (${dur.toFixed(1)}s into ${b.seconds}s window)`);
    segs.push(fit);
  }
  await Bun.write(`${runDir}/vo-concat.txt`, segs.map((s) => `file '${s.replace(/'/g, `'\\''`)}'`).join("\n") + "\n");
  await ffmpeg(["-f", "concat", "-safe", "0", "-i", `${runDir}/vo-concat.txt`, "-af", "loudnorm=I=-16:TP=-1.5", "-ar", "48000", `${runDir}/vo.m4a`]);
  const out = `${runDir}/final-vo.mp4`;
  if (AUDIO_NATIVE && (await hasAudioStream(videoIn))) {
    // Keep the model's foley/ambience, ducked under the narration — mapping the
    // VO alone would silently throw away the audio we just paid to generate.
    await ffmpeg([
      "-i", videoIn, "-i", `${runDir}/vo.m4a`, "-filter_complex",
      `[0:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=0.45[amb];[1:a]asplit=2[vo1][vo2];[amb][vo2]sidechaincompress=threshold=0.03:ratio=8:attack=80:release=500[ambd];[vo1][ambd]amix=inputs=2:duration=first:normalize=0[aout]`,
      "-map", "0:v", "-map", "[aout]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-shortest", out,
    ]);
    log(`vo: mixed over ducked native audio → final-vo.mp4`);
  } else {
    await ffmpeg(["-i", videoIn, "-i", `${runDir}/vo.m4a`, "-map", "0:v", "-map", "1:a", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k", "-shortest", out]);
    log(`vo: mixed → final-vo.mp4`);
  }
  return out;
}

const CAPTION_PY = `
from PIL import Image, ImageDraw, ImageFont
import sys, textwrap, json
spec = json.load(open(sys.argv[1]))
W, H = spec["w"], spec["h"]
def font(sz):
    try: return ImageFont.truetype("/System/Library/Fonts/Helvetica.ttc", sz)
    except Exception:
        try: return ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", sz)
        except Exception: return ImageFont.load_default()
for c in spec["captions"]:
    f = font(max(18, W // 34))
    lines = textwrap.wrap(c["text"], max(24, int(W / (W // 34) * 1.7)))
    lh = int((W // 34) * 1.35)
    box_h = len(lines) * lh + 34
    img = Image.new("RGBA", (W, box_h + 10), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    box_w = min(W - 40, int(max(d.textlength(l, font=f) for l in lines)) + 56)
    x0 = (W - box_w) // 2
    d.rounded_rectangle([x0, 0, x0 + box_w, box_h], radius=14, fill=(10, 10, 14, 190))
    y = 17
    for l in lines:
        d.text((W / 2, y), l, font=f, fill="white", anchor="ma")
        y += lh
    img.save(c["out"])
if spec.get("banner"):
    parts = spec["banner"]
    f1, f2, f3 = font(W // 26), font(W // 36), font(W // 38)
    img = Image.new("RGBA", (W, H // 3), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    bw = min(W - 60, int(W * 0.78))
    bh = 60 + 52 * len(parts)
    x0, y0 = (W - bw) // 2, 8
    d.rounded_rectangle([x0, y0, x0 + bw, y0 + bh], radius=18, fill=(250, 250, 248, 242))
    d.rounded_rectangle([x0, y0, x0 + bw, y0 + 9], radius=5, fill=(29, 78, 216, 255))
    y = y0 + 26
    for i, (line, fo, col) in enumerate(zip(parts, [f1, f2, f3], [(20,20,28), (70,70,80), (29,78,216)])):
        d.text((W / 2, y), line, font=fo, fill=col, anchor="ma")
        y += 52
    img.save(spec["banner_out"])
print("ok")
`;

async function addCaptions(script: any, videoIn: string, hasAudio: boolean): Promise<string> {
  const [w, h] = dims(script.aspect_ratio, script.resolution);
  const spec: any = {
    w, h,
    captions: script.beats.filter((b: any) => b.vo).map((b: any) => ({ text: b.vo, out: `${runDir}/cap-${b.id}.png` })),
  };
  if (BANNER) {
    spec.banner = BANNER.split("|").map((s: string) => s.trim()).filter(Boolean).slice(0, 3);
    spec.banner_out = `${runDir}/banner.png`;
  }
  await Bun.write(`${runDir}/captions-spec.json`, JSON.stringify(spec));
  const py = Bun.spawn({ cmd: ["python3", "-c", CAPTION_PY, `${runDir}/captions-spec.json`], stdout: "ignore", stderr: "pipe" });
  if ((await py.exited) !== 0) {
    log(`captions: Pillow render failed (${(await new Response(py.stderr).text()).trim().slice(0, 120)}) — skipping overlays`);
    return videoIn;
  }
  const inputs: string[] = ["-i", videoIn];
  const parts: string[] = [];
  let cursor = 0, chain = "0", idx = 1;
  for (const b of script.beats) {
    if (b.vo) {
      inputs.push("-i", `${runDir}/cap-${b.id}.png`);
      const next = `v${idx}`;
      parts.push(`[${chain}][${idx}]overlay=(W-w)/2:H-h-28:enable='between(t,${cursor + 0.4},${cursor + b.seconds - 0.2})'[${next}]`);
      chain = next; idx++;
    }
    cursor += b.seconds;
  }
  if (BANNER) {
    inputs.push("-i", `${runDir}/banner.png`);
    const start = Math.max(0, cursor - 6.5);
    parts.push(`[${chain}][${idx}]overlay=(W-w)/2:30:enable='between(t,${start},${cursor + 1})'[vout]`);
    chain = "vout"; idx++;
  } else if (parts.length) {
    parts[parts.length - 1] = parts[parts.length - 1].replace(/\[v\d+\]$/, "[vout]");
    chain = "vout";
  } else {
    log("captions: nothing to overlay (no vo lines, no banner) — skipping");
    return videoIn;
  }
  const out = `${runDir}/final-captioned.mp4`;
  await ffmpeg([...inputs, "-filter_complex", parts.join(";"), "-map", "[vout]", ...(hasAudio ? ["-map", "0:a", "-c:a", "copy"] : []), "-c:v", "libx264", "-preset", "veryfast", "-crf", "19", "-pix_fmt", "yuv420p", out]);
  log(`captions: overlaid${BANNER ? " + end banner" : ""} → final-captioned.mp4`);
  return out;
}

async function addMusic(script: any, brief: any, videoIn: string, hasVO: boolean): Promise<string> {
  log(`music: generating ${script.duration}s bed (${MUSIC_MODEL}, ~$0.04)`);
  const { raw } = await streamAudio(MUSIC_MODEL, [
    { role: "user", content: `${brief.tone} instrumental background music, no vocals, steady mellow energy, suitable as a quiet bed under a spoken voiceover` },
  ], undefined);
  if (raw.length < 10_000) throw new Fail("music generation returned no audio");
  await Bun.write(`${runDir}/music.mp3`, raw);
  const out = `${runDir}/final-music.mp4`;
  const end = script.duration;
  const musicChain =`[1:a]aformat=sample_rates=48000:channel_layouts=stereo,volume=0.38,afade=t=in:d=1.2,afade=t=out:st=${(end - 2.8).toFixed(1)}:d=2.8[m]`;
  if (hasVO) {
    // -stream_loop: lyria clips are ~30s; loop the bed for longer videos
    await ffmpeg(["-i", videoIn, "-stream_loop", "-1", "-i", `${runDir}/music.mp3`, "-filter_complex",
      `[0:a]asplit=2[vo1][vo2];${musicChain};[m][vo2]sidechaincompress=threshold=0.02:ratio=6:attack=120:release=700[md];[vo1][md]amix=inputs=2:duration=first:normalize=0[aout]`,
      "-map", "0:v", "-map", "[aout]", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", out]);
  } else {
    await ffmpeg(["-i", videoIn, "-stream_loop", "-1", "-i", `${runDir}/music.mp3`, "-filter_complex", `${musicChain.replace("volume=0.38", "volume=0.6")}`,
      "-map", "0:v", "-map", "[m]", "-t", String(end), "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", out]);
  }
  log(`music: ducked under narration → final-music.mp4`);
  return out;
}

// ---------- main ----------
try {
  log(`hypervideo start${MOCK ? " (MOCK — $0 video spend)" : ""}: "${description}"`);
  const brief = await buildBrief();
  await preflightModel(brief.aspectRatio); // capability check before any council spend
  await describeRefs(); // vision pass so the council writes about the real refs
  const drafts = await runCouncil(brief);
  const script = await runJudge(brief, drafts);

  if (!MOCK) await costGate(script);
  process.stdin.pause();

  const renderBeat = MOCK ? generateClipMock : generateClipReal;
  const settled = await Promise.allSettled(script.beats.map((b: any) => renderBeat(b, script.beats.length, script.aspect_ratio)));
  const clipPaths = settled.filter((s) => s.status === "fulfilled").map((s: any) => s.value as string).sort();
  const failedIds = script.beats.filter((_: any, i: number) => settled[i].status === "rejected").map((b: any) => b.id);
  failedIds.forEach((id: number) => log(`WARNING: beat ${id} failed — ${(settled[id - 1] as any).reason?.message ?? "unknown"}`));
  if (clipPaths.length === 0) throw new Fail(`all ${script.beats.length} clips failed — artifacts kept in ${runDir}`);
  if (failedIds.length) log(`stitching ${clipPaths.length}/${script.beats.length} surviving clips (missing beats: ${failedIds.join(", ")})`);

  let finalPath = await stitch(script, clipPaths);
  if (WANT_VO) finalPath = await addVoiceover(script, finalPath);
  if (WANT_CAPTIONS || BANNER) finalPath = await addCaptions(script, finalPath, WANT_VO);
  if (WANT_MUSIC) finalPath = await addMusic(script, brief, finalPath, WANT_VO);
  const finalDur = await ffprobeDuration(finalPath);
  const wall = Math.round((Date.now() - t0) / 1000);
  log("done");
  console.log(`
──────────────────────────────────────────
  final video : ${finalPath}
  duration    : ${finalDur.toFixed(1)}s (${script.beats.length} beats)
  wall time   : ${Math.floor(wall / 60)}m${wall % 60}s
  video spend : ${MOCK ? "$0.00 (mock)" : `$${spentUSD.toFixed(2)} (billed)`}
──────────────────────────────────────────`);
  process.exit(0);
} catch (e: any) {
  if (e instanceof Fail) {
    log(`ERROR: ${e.message}`);
    console.error(`\n${e.message}`);
    process.exit(1);
  }
  throw e;
}
