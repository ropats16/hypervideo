# hypervideo

**One-line brief → finished multi-shot AI video ad, in one command.**

```
./hypervideo "30s ad for my protein coffee" --no-text --vo --captions --music
```

A single-file Bun CLI that runs the whole pipeline a video team would:

1. **Clarifying questions** — an LLM turns your description into 3–4 quick questions (duration, aspect ratio, tone, audience); Enter accepts smart defaults
2. **Prompt council** — three LLM personas draft the script in parallel (a retention/hook engineer, a direct-response salesperson, a cinematic story editor), each on a different model
3. **Judge merge** — a stronger model merges the drafts into a beat sheet of 10–15s shots, repeating character/style descriptors verbatim so independently generated clips stay consistent
4. **Clip factory** — each beat generates in parallel via [OpenRouter's video API](https://openrouter.ai/docs/guides/overview/multimodal/video-generation) (default: Seedance 2.0 at 720p 9:16), with polling, one retry, and a hard cost gate
5. **Stitch** — ffmpeg normalizes every clip (codec/fps/resolution) and concatenates
6. **Finishing (optional)** — narrated voiceover from the script (`--vo`), correctly-spelled burned captions and an end banner (`--captions`, `--banner`), and a mood-music bed ducked under the narration (`--music`)

A finished 30s ad costs about **$4.65** in API spend at the default 720p and takes ~5 minutes. Everything runs through one `OPENROUTER_API_KEY` — video, LLMs, voice (OpenAI gpt-audio), and music (Google Lyria).

## Requirements

- [Bun](https://bun.sh) ≥ 1.1 (zero npm dependencies — Bun built-ins only)
- [ffmpeg](https://ffmpeg.org) on PATH
- An [OpenRouter](https://openrouter.ai) API key with credits
- Optional: `python3` + Pillow (for `--captions`/`--banner` and mock-clip labels)

## Quickstart

```sh
git clone https://github.com/twilson63/hypervideo && cd hypervideo
cp .env.example .env    # paste your OpenRouter key
./hypervideo "20s teaser for a local coffee shop" --mock          # $0 dry run
./hypervideo "20s teaser for a local coffee shop"                 # ~$1.70 real
./hypervideo "30s course ad ..." --no-text --vo --captions --music \
  --banner "My Course|My School|Sat 10am · \$30"                  # the works
```

Every run writes to `out/<slug>/`: `brief.json`, the three council drafts, `beats.json`, raw + normalized clips, and each finishing stage (`final.mp4` → `final-vo.mp4` → `final-captioned.mp4` → `final-music.mp4`).

## Money safety

Real runs print a per-beat cost estimate **before anything is spent** and require a `y` confirm. Estimates use the model's priciest published rate (fetched live from OpenRouter, token-formula-aware for ByteDance models) so displayed ≥ actual. Runs estimated over **$6.00** are blocked unless you pass `--force-budget`. Actual billed cost (`usage.cost`) is reported in the summary. `--mock` renders labeled placeholder clips locally so the whole pipeline — including finishing — is testable for pennies.

Token-priced models (Seedance) bill on pixel volume — `(w × h × 24 × sec) / 1024` tokens — so **cost scales linearly with resolution**, and the estimate is computed from the exact dimensions the run will request. A 30s Seedance 2.0 ad:

| `--resolution` | 9:16 size | 30s cost |
|---|---|---|
| `480p` | 480×854 | $2.02 |
| `720p` *(default)* | 720×1280 | $4.54 |
| `1080p` | 1080×1920 | $10.21 |
| `4k` | 2160×3840 | $40.82 |

There is no upscale endpoint on OpenRouter — higher resolution means regenerating at full price. Generating at 1080p and upscaling locally (`ffmpeg -vf scale=…:flags=lanczos`) is usually the better trade than a $40 4K run.

Before the council runs, the requested resolution and aspect ratio are checked against the model's live `supported_resolutions` / `supported_aspect_ratios`, so an unsupported combination fails immediately instead of after the LLM spend.

## Flags

| Flag | Effect |
|---|---|
| `--mock` | local placeholder clips, $0 video spend |
| `--no-text` | steer generation away from signage/lettering (models can't spell — pair with `--captions` and let post handle typography) |
| `--vo` | narrated voiceover of each beat's script line (verbatim TTS, tempo-fit to the beat) |
| `--captions` | burn each VO line as a caption, correctly spelled, timed to its beat |
| `--banner "a\|b\|c"` | end-card overlay, up to 3 lines (title / subtitle / details) |
| `--music` | instrumental bed generated to match your stated tone, sidechain-ducked under the VO |
| `--model <slug>` | any OpenRouter video model (e.g. `bytedance/seedance-1-5-pro` for cheaper drafts) |
| `--resolution <r>` | `480p` / `720p` / `1080p` / `4k` (default `720p`) — validated against the model, drives the cost estimate |
| `--beats N` | override beat count (debug) |
| `--force-budget` | allow estimates above the $6 cap |

## Use as an agent skill

`SKILL.md` makes this usable from Claude Code (or any harness that reads skill files):

```sh
mkdir -p ~/.claude/skills/hypervideo
ln -s "$(pwd)" ~/.claude/skills/hypervideo
```

Then ask your agent: *"use hypervideo to make a 30s ad for X"*. The skill documents the flags, costs, and confirm-gate behavior so the agent can drive the CLI (answering the REPL questions and the spend confirmation on your behalf, piping input).

## Design notes & known limits

- **Generate text-free, composite text in post.** Video models hallucinate lettering ("Colbaratiing wtth Argerts"); typography is deterministic. `--no-text` + `--captions`/`--banner` is the intended pairing.
- **Consistency** comes from repeating exact character/style descriptor phrases across every beat prompt — no image chaining yet. Kling/Seedance support first/last-frame control if you want to add it.
- Music beds are ~30s Lyria clips, looped for longer videos.
- Per-model constraints (durations, resolutions, aspect ratios, passthrough params) come from `GET /api/v1/videos/models`; the default model supports 4–15s clips at 480p–4K across seven aspect ratios.
- `--no-text` sends a `negative_prompt` passthrough only on models whose live allowlist accepts it (Kling does; Seedance's is `watermark`/`req_key`). Elsewhere it steers via the prompt alone, which is weaker — pair with `--captions`.
- `HVD_FAKE_LLM=1` serves canned council/judge output for offline pipeline testing.

## License

MIT
