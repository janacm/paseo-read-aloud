# Paseo Read Aloud

Listen to a Paseo reply and follow the narration in the original text. **Read aloud** highlights the sentence and the current English word or Chinese character. The player shows the same word, even when you open it from another chat.

[中文说明](OVERVIEW.zh-CN.md) · [Install](#install) · [Paseo discussion](https://github.com/getpaseo/paseo/discussions/14435)

![The same word highlighted in the original reply and the player, with a compact progress bar below](assets/read-along.png)

## Following a long reply

On desktop and supported browsers, the text moves up a few lines when the highlighted line reaches about two-thirds of the chat. The progress bar above the composer stays visible. Switch away and come back while following, and the reader brings the current line into view again.

Scroll away to read another paragraph without interrupting the audio. Click the **subtitle** or **Back to reading** to return without seeking. Following also resumes when you press Play, seek, or the narration catches up to text you scrolled ahead to. Pausing keeps the current word highlighted.

On iOS and Android, or if the original reply isn't loaded, tap the subtitle to open **Read along** with the surrounding text. Edge supplies word timings. Timing within a Chinese word and for voices without timestamps is approximate.

## Screenshots

### 1. Inline audiobook player under a reply
![Inline Read Aloud player under assistant reply](assets/inline-player.png)

### 2. Chapters TOC & live speed control
![Read Aloud Chapters TOC and 1.5x speed](assets/chapters-speed.png)

### 3. Cross-chat controls (Sidebar footer + Composer pill + Go to chat)
![Cross-chat Read Aloud controls with Go to chat](assets/cross-chat.png)

## Features

- **Zero-config free online voices** (`Ava`, `Emma`, `Andrew`, `Brian` via Microsoft Edge Neural) with native English & Chinese routing.
- **Optional Google HD voices** (`Aoede`, `Sulafat`, `Leda`, `Umbriel`) via your own Gemini API key or Google Cloud Text-to-Speech / Vertex AI key in **Settings → Plugins → Read Aloud** — complete with built-in audition buttons, 429 cooldown memory, same-reply model/language locking, and multi-passage batching.
- **Optional OpenAI-compatible TTS voices** (`Fish · OpenAI TTS`, `ElevenLabs · OpenAI TTS`, `Custom · OpenAI TTS`) via Cheaper Inference (`https://api.cheaperinference.com/v1`), OpenAI, or any OpenAI-compatible `/v1/audio/speech` endpoint — unlocks Fish Audio (`s3-pro`, `s3-pro-free`, `s2.1-pro`, `s2-pro`, `drama-3`), ElevenLabs (`eleven-v4-turbo`, `eleven-v4`, `eleven-v3`, `eleven-flash-v2.5`, and more), and custom models like `inworld-tts-2-flash` or `tts-1`.
- **Optional 100% private offline mode** (`Kokoro · Offline`) using local `sherpa-onnx` ONNX models on CPU.
- **Optional LLM speech pre-processing** (`Off` / `Smart` / `Always`): rewrites code blocks, tables, math, URLs, and long paths into natural spoken scripts before synthesis using an **OpenAI-compatible endpoint** (NVIDIA NIM, OpenRouter, Ollama, OpenAI), **Gemini API**, or a **Paseo Provider** (no extra API key). Keeps section headings intact for **Chapters**, caches rewrites locally, and includes a one-tap **Spoken / Original** toggle inside the player.
- **Audiobook UX**: interactive seek bar with live heading + text preview on drag, `±15s` listening-time skip, live `0.8×–3×` speed on desktop/web with zero re-synthesis, automatic **Chapters** TOC from Markdown headings, per-reply resume bookmarks, and cross-chat **Sidebar footer** + **Composer pill** + **Go to chat** navigation.

## Prerequisites (on the Paseo daemon host)

Python 3.10 or later with `edge-tts` and `aiohttp`:

```bash
pip install edge-tts aiohttp
```

*(Optional, for local offline `Kokoro · Offline` synthesis: `pip install numpy sherpa-onnx` and place `kokoro-int8-multi-lang-v1_1` or `vits-melo-tts-zh_en` under `~/.paseo/models/local-speech/`.)*

## Install

For the version with synchronized highlighting and automatic scrolling, install the Git tag:

```bash
paseo plugin add git:https://github.com/steven203011/paseo-read-aloud.git --ref v1.1.0
```

Or use the latest version approved by the Paseo registry, which may lag behind GitHub:

```bash
paseo plugin add steven203011/read-aloud
```

## Optional: Enable Google HD Voices (`Aoede`, `Sulafat`, `Leda`, `Umbriel`)

1. Open **Settings → Plugins → Read Aloud** in Paseo (or run `Configure Read Aloud Voices` from Command Center).
2. Paste a **Gemini API key** (from [Google AI Studio](https://aistudio.google.com/apikey)) and/or a **Google Cloud Text-to-Speech / Vertex AI API key**.
3. Click **Save**, then click **Test Aoede** to audition and set it as your default voice.

## Optional: Enable OpenAI-Compatible TTS (Cheaper Inference · ElevenLabs · Fish)

1. Open **Settings → Plugins → Read Aloud** and scroll to **OpenAI-Compatible TTS (Cheaper Inference · ElevenLabs · Fish)**.
2. Pick **Cheaper Inference** (`https://api.cheaperinference.com/v1`), **OpenAI** (`https://api.openai.com/v1`), or a custom endpoint URL (remote hosts must use `https://`; plain `http://` is allowed only for loopback).
3. Enter your **API key** — or leave blank when `CHEAPER_INFERENCE_API_KEY` (for `api.cheaperinference.com`) or `OPENAI_API_KEY` (for `api.openai.com`) is set in the daemon environment, or for loopback servers.
4. Choose your **Fish Audio** model (`s3-pro` default, `s3-pro-free` for free-tier testing, `drama-3`, etc.), **ElevenLabs** model (`eleven-v4-turbo` default) and voice preset/ID, or a **Custom TTS model** (e.g. `inworld-tts-2-flash`, `tts-1`).
5. Click **Save**, then click **Test Fish**, **Test ElevenLabs**, or **Test Custom** to audition and set it as default. Hover prewarm is disabled for metered voices to avoid unnecessary API usage.

## Optional: Enable LLM Speech Pre-processing

1. Open **Settings → Plugins → Read Aloud** and scroll to **Speech Pre-processing (LLM)**.
2. Set **Pre-process mode** to **Smart** (rewrites replies with code blocks, tables, math, long URLs, or file paths) or **Always**.
3. Pick a provider:
   - **OpenAI-compatible endpoint**: set **Base URL** (e.g. `https://integrate.api.nvidia.com/v1`, `https://api.cheaperinference.com/v1`, or `http://127.0.0.1:11434/v1`), **Model** (e.g. `nvidia/nemotron-3.5-super-vl-120b-a12b`), and optional **API key** (`NVIDIA_API_KEY`, `CHEAPER_INFERENCE_API_KEY`, and `OPENAI_API_KEY` are used as environment fallbacks only for their matching official hosts; loopback endpoints need no key).
   - **Gemini API**: reuses your saved Gemini API key (or `GEMINI_API_KEY` / `GOOGLE_API_KEY`), with an optional separate key override, using `gemini-2.5-flash-lite` by default.
   - **Paseo Provider**: pick any available Paseo provider and model to run a temporary background helper agent with no separate API key.
4. Click **Save**, then **Test rewrite** to verify. Inside any reply's player, tap **Spoken** / **Original** to switch modes.

## Development

Use Node.js 22 or later and Python 3.10 or later with the online voice dependencies above.

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
