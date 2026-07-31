---
name: hypervideo
description: Generate a finished multi-shot AI video ad (script council → parallel clips → stitch → optional VO/captions/music) from a one-line brief via OpenRouter. Use when the user asks to create a video ad, promo, teaser, or short from a description. Spends real money on confirm — always show the user the cost estimate.
---

# hypervideo — one-command AI video ads

This skill drives the `hypervideo` CLI in this directory. It turns a text brief into a stitched multi-shot video (10–15s beats), optionally finished with narration, burned captions, an end banner, and ducked mood music.

## Requirements check (do this first)

- `bun --version` and `ffmpeg -version` must work
- `OPENROUTER_API_KEY` must exist in `.env` (cwd or repo dir) or the environment; verify with a cheap call if unsure
- `python3 -c "import PIL"` only if using `--captions`/`--banner`

## How to run it

The CLI is interactive: it asks 3–4 clarifying questions (Enter accepts defaults) and, for real runs, requires a `y` at the cost gate. Drive it by piping answers:

```sh
# duration answer, 3 default-accepting blank lines, then 'y' for the cost gate
printf '30\n\n\n\ny\n' | ./hypervideo --no-text --vo --captions --music \
  --banner "Title|Org|Date · Price" "30s ad for <the user's brief, packed with real facts>"
```

Rules:
- **Never confirm spend on your own initiative.** Relay the estimate (printed as "total upper bound: $X") to the user first unless they have already authorized a budget in this conversation. Answer `n` to abort — it exits cleanly, nothing spent.
- Put every factual detail (dates, prices, names) into the description string — the script council uses them, and with `--vo` they are spoken.
- Default recipe for ads: `--no-text --vo --captions --music` plus a `--banner` with the key facts. Video models cannot spell; typography must come from the caption/banner overlays.
- **Soundtrack**: `--music` (Lyria bed, ~$0.04) and `--audio native` (the video model scores its clips) are mutually exclusive. Use `--audio native` when sound must sync to on-screen action — foley, pours, impacts; it is free on Seedance 2.0. Use `--music` for a controllable bed under narration. Both compose with `--vo`; with native, the model's audio is ducked under the voiceover.
- **Label multi-role references**: `--ref theme=./set.jpg --ref product=./carton.png --ref mascot=./cow.png`. A vision pass captions them and hands the council/judge a roster, so the script names your actual products. Captions land in `refs.json`.
- **If the user has a product photo, logo subject, or recurring character, pass it with `--ref <path>` (repeatable).** Shots are generated independently, so without references nothing guarantees the product looks the same across beats. Local paths work directly — no hosting needed. Images only; a video path errors with a frame-extraction hint. Ask the user for a reference image whenever the brief names a specific physical product.
- 30s ≈ $4.54 + ~$0.10 finishing at the default 720p; runs over $6 estimate need `--force-budget`. Cost scales with pixel count: 480p $2.02, 720p $4.54, 1080p $10.21, 4K $40.82 per 30s. Use `--resolution 480p` for drafts.
- **Clip failures print the provider's reason inline.** Output-moderation blocks ("output video may contain sensitive information", "output audio may be related to copyright restrictions") screen the rendered result, not the request — they are unbilled and stochastic (one measured prompt passed 2 of 3 identical submissions), so they are retried up to 4 times automatically. Do not blame the flags: the same prompt was blocked with audio off and passed with `--audio native`. If it still fails, soften whatever is most literal about real packaging/logos/people in that beat and re-run. Always report the provider's reason to the user.
- `--mock` runs the entire pipeline with placeholder clips for ~$0.10 (LLM+audio only) — use it to preview the script and finishing before real spend.
- Wall time for a real 30s run is ~5 minutes (clip generation polls). Run it in the background.

## Outputs

`out/<slug>/` contains `beats.json` (the script — edit vo lines and re-run finishing if needed), raw and normalized clips, and the finishing chain: `final.mp4` → `final-vo.mp4` → `final-captioned.mp4` → `final-music.mp4`. The summary block names the finished file and the actual billed spend — report both to the user, and show frames or open the video if the harness allows.

## Model choice

`--model` accepts any OpenRouter video model. Defaults to `bytedance/seedance-2.0` at `--resolution 720p` in 9:16 — strongest character/style consistency and the only tier that accepts reference images. `bytedance/seedance-2.0-fast` is ~20% cheaper; `bytedance/seedance-1-5-pro` is far cheaper for draft passes; `kwaivgi/kling-v3.0-std` is 720p-only but supports the `negative_prompt` passthrough that sharpens `--no-text`.

The cost gate reprices automatically from the live `/videos/models` pricing SKUs, including the token formula for ByteDance models, and validates the requested resolution/aspect against the model before any spend. There is no upscale API — a higher resolution regenerates at full price.
