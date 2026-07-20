# hypervideo

**One-line brief → finished multi-shot AI video ad, in one command.**

```
./hypervideo "30s ad for my protein coffee" --no-text --vo --captions --music
```

A single-file Bun CLI that runs the whole pipeline a video team would:

1. **Clarifying questions** — an LLM turns your description into 3–4 quick questions (duration, aspect ratio, tone, audience); Enter accepts smart defaults
2. **Prompt council** — three LLM personas draft the script in parallel (a retention/hook engineer, a direct-response salesperson, a cinematic story editor), each on a different model
3. **Judge merge** — a stronger model merges the drafts into a beat sheet of 10–15s shots, repeating character/style descriptors verbatim so independently generated clips stay consistent
4. **Clip factory** — each beat generates in parallel via [OpenRouter's video API](https://openrouter.ai/docs/guides/overview/multimodal/video-generation) (default: Kling v3.0 Standard), with polling, one retry, and a hard cost gate
5. **Stitch** — ffmpeg normalizes every clip (codec/fps/resolution) and concatenates
6. **Finishing (optional)** — narrated voiceover from the script (`--vo`), correctly-spelled burned captions and an end banner (`--captions`, `--banner`), and a mood-music bed ducked under the narration (`--music`)

A finished 30s ad costs about **$2.65** in API spend and takes ~5 minutes. Everything runs through one `OPENROUTER_API_KEY` — video, LLMs, voice (OpenAI gpt-audio), and music (Google Lyria).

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

Real runs print a per-beat cost estimate **before anything is spent** and require a `y` confirm. Estimates use the model's priciest published rate (fetched live from OpenRouter, token-formula-aware for ByteDance models) so displayed ≥ actual. Runs estimated over **$3.00** are blocked unless you pass `--force-budget`. Actual billed cost (`usage.cost`) is reported in the summary. `--mock` renders labeled placeholder clips locally so the whole pipeline — including finishing — is testable for pennies.

## Flags

| Flag | Effect |
|---|---|
| `--mock` | local placeholder clips, $0 video spend |
| `--no-text` | steer generation away from signage/lettering (models can't spell — pair with `--captions` and let post handle typography) |
| `--vo` | narrated voiceover of each beat's script line (verbatim TTS, tempo-fit to the beat) |
| `--captions` | burn each VO line as a caption, correctly spelled, timed to its beat |
| `--banner "a\|b\|c"` | end-card overlay, up to 3 lines (title / subtitle / details) |
| `--music` | instrumental bed generated to match your stated tone, sidechain-ducked under the VO |
| `--model <slug>` | any OpenRouter video model (e.g. `bytedance/seedance-1-5-pro` for 3× cheaper drafts) |
| `--beats N` | override beat count (debug) |
| `--force-budget` | allow estimates above the $3 cap |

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
- Per-model constraints (durations, aspect ratios) come from `GET /api/v1/videos/models`; the default model supports 3–15s clips at 720p in 16:9 / 9:16 / 1:1.
- `HVD_FAKE_LLM=1` serves canned council/judge output for offline pipeline testing.

## License

MIT
