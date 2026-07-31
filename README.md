# hypervideo

**One-line brief → finished multi-shot AI video ad, in one command.**

```
./hypervideo "30s ad for my protein coffee" --no-text --vo --captions --music
```

A single-file Bun CLI that runs the whole pipeline a video team would:

1. **Clarifying questions** — an LLM turns your description into 3–4 quick questions (duration, aspect ratio, tone, audience); Enter accepts smart defaults
2. **Prompt council** — three LLM personas draft the script in parallel (a retention/hook engineer, a direct-response salesperson, a cinematic story editor), each on a different model
3. **Judge merge** — a stronger model merges the drafts into a beat sheet of 10–15s shots, each visual written to a fixed grammar (style · subject and motion arc · camera move · lighting · colour palette · ends-on), repeating character/style descriptors verbatim so independently generated clips stay consistent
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

All three council drafts and the merged beat sheet are printed to the terminal as they're produced — both land **before** the cost gate, so a script that has gone wrong can be killed with `n` instead of discovered after the spend.

## Reference images

Shots are generated independently and in parallel, so nothing inherently ties them to *your* product or character. `--ref` fixes that — the images ride along with every clip request as `input_references`, and the judge is instructed to anchor each beat's visual to them rather than redescribing the subject.

```sh
./hypervideo "10s stop-motion teaser for Oatish oat milk, miniature diorama world" \
  --ref theme=./diorama-set.jpg \
  --ref product=./carton-oat.png \
  --ref product=./carton-choc.png \
  --ref mascot=./cow-2d.png \
  --no-text --vo --captions --music
```

**Labels give each reference a role.** `--ref mascot=./cow.png` marks that image as the character. The label is parsed only when the text before the first `=` is a bare word, so `--ref "https://…?q=x&s=10"` stays a URL rather than being split on its query string.

**A vision pass reads them before the script is written.** The API has no per-reference role field — `input_references` is a flat, unlabelled array, and the only thing that assigns roles is the prompt text. So each run captions the references first and hands the council and judge a roster:

```
Reference images (attached to every clip request — the model sees them):
  - the chartreuse OATISH oat milk carton (product): matte carton, oat-sprig
    illustration on chartreuse, serif OATISH wordmark upper-left…
  - the flat hand-drawn 2D cow mascot (character): black line art on white,
    uneven marker weight, blue-checked shorts, no shading…
```

The council then writes about your actual products instead of generic ones, and the judge is told to point at them by those exact noun phrases — descriptively, never by number, since "reference image 3" means nothing to the model. Captions are saved to `refs.json`, and the assembled council/judge prompts are written to `run.log` for debugging.

- **Images only.** `input_references` is image-only on every OpenRouter video model; the sole model taking video input is `alibaba/wan-2.7`, via a separate `videos` passthrough. Passing a video path errors with the ffmpeg one-liner to extract a frame.
- **Local files are inlined** as base64 data URIs (under 8MB each), so no hosting is required. `https://` URLs are passed through untouched. OpenRouter documents URLs only — if a provider rejects an inlined image, the error says so explicitly and tells you to host it, rather than silently retrying.
- **Model support is checked before spend.** Reference-capable today: `bytedance/seedance-2.0` (default) and `-fast`, `alibaba/wan-2.7` / `wan-2.6`, `alibaba/happyhorse-1.x`, `minimax/hailuo-2.3`, `x-ai/grok-imagine-video`. Frame-only models (Kling, Veo, Sora, Seedance 1.5 Pro) fail immediately with the list of alternatives.
- **Fewer is usually better.** Start with the smallest set that holds consistency — one clean product shot often beats five mixed angles.

## Soundtrack: native vs separate

Clips are generated silent by default and audio is rebuilt in post — a TTS voiceover (`--vo`) and a Lyria music bed (`--music`). That gives you full control: edit a `vo` line in `beats.json` and re-run finishing, and captions always match the narration exactly.

`--audio native` switches the soundtrack source: the video model scores its own clips.

| | `--music` (default path) | `--audio native` |
|---|---|---|
| Source | Lyria bed generated from your stated tone | the video model, per clip |
| Sync | none — it can't know what's on screen | foley locked to on-screen events |
| Control | regenerate the bed alone, cheaply | re-roll the whole clip to change it |
| Cost | ~$0.04 | **free on Seedance 2.0**, 2× on Seedance 1.5 Pro |

Pick `native` when sound must hit the action — a pour, an impact, a stop-motion pop. Pick `--music` when you want a controllable bed under narration. **They are mutually exclusive**; passing both is an error rather than one silently overwriting the other.

```sh
# foley synced to the action, with narration mixed on top
./hypervideo "10s stop-motion teaser…" --audio native --vo --captions
```

`--audio native` composes with `--vo`: the model's audio is kept and sidechain-ducked under the narration, rather than discarded. When native audio is on, the judge is also told to end each visual with an `Audio:` clause specifying diegetic sound — and, if `--vo` is also set, to ask only for foley/ambience so the two don't talk over each other.

Audio is validated against the model's live `generate_audio` field before any spend, and the cost estimate reprices for the mode: models with an explicit `without_audio` SKU are quoted at that rate when audio is off (Seedance 1.5 Pro drops from $1.56 to $0.78 per 30s). Models without one, like Kling, keep the conservative priciest-SKU quote.

## When a clip fails

Providers accept a job (`202`), generate it, and *then* run their own filter over the result — so a rejection arrives minutes later, on the terminal poll. The provider's reason is printed inline:

```
beat 1/1 failed: The request failed because the output audio may be related to copyright restrictions.
```

These blocks carry no `usage.cost`, so they are **not billed**, and they are **stochastic** — measurably so. Submitting one prompt three times at 480p/4s produced two completions and one block; the block landed on the run with audio *off*, while both runs with `--audio native` passed. So the flags are not the discriminator, and a resubmit is the cheapest fix: content-filter failures are retried up to 4 times automatically, costing only wall time.

The two filters seen in the wild — `output video may contain sensitive information` and `output audio may be related to copyright restrictions` — both screen the *rendered result*, not your request. Prompt vocabulary is not what's being checked, so there is no list of words to avoid.

If a beat still fails after the retries, treat the prompt as the trigger rather than the flags: soften whatever is most literal about real packaging, logos, or people. Edit that beat in `beats.json` and re-run to skip the council spend.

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
| `--audio <mode>` | soundtrack source: `off` (default) or `native` — let the video model score its own clips. Conflicts with `--music` |
| `--model <slug>` | any OpenRouter video model (e.g. `bytedance/seedance-1-5-pro` for cheaper drafts) |
| `--resolution <r>` | `480p` / `720p` / `1080p` / `4k` (default `720p`) — validated against the model, drives the cost estimate |
| `--ref [label=]<path\|url>` | reference image for product/character/style consistency; repeat for multiple, optional role label |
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
- **Consistency** comes from two things: reference images (`--ref`, see below) and repeating exact character/style descriptor phrases across every beat prompt. Without refs, only the second applies.
- Music beds are ~30s Lyria clips, looped for longer videos.
- Per-model constraints (durations, resolutions, aspect ratios, passthrough params) come from `GET /api/v1/videos/models`; the default model supports 4–15s clips at 480p–4K across seven aspect ratios.
- `--no-text` sends a `negative_prompt` passthrough only on models whose live allowlist accepts it (Kling does; Seedance's is `watermark`/`req_key`). Elsewhere it steers via the prompt alone, which is weaker — pair with `--captions`.
- `HVD_FAKE_LLM=1` serves canned council/judge output for offline pipeline testing.

## License

MIT
