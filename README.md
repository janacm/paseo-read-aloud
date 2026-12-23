# Paseo Read Aloud

Audiobook-style text-to-speech reader for Paseo agent replies — with live seek-bar text preview, `±15s` skip, live `0.8×–3×` speed, Markdown **Chapters** TOC, per-reply resume bookmarks, cross-chat **Now Playing** controls, Google Gemini/Chirp HD voices, free Microsoft Edge Neural voices, and local offline Kokoro TTS.

Related Paseo workflow discussion: [getpaseo/paseo#14435](https://github.com/getpaseo/paseo/discussions/14435)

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
- **Optional 100% private offline mode** (`Kokoro · Offline`) using local `sherpa-onnx` ONNX models on CPU.
- **Audiobook UX**: interactive seek bar with live heading + text preview on drag, `±15s` listening-time skip, live `0.8×–3×` speed on desktop/web with zero re-synthesis, automatic **Chapters** TOC from Markdown headings, per-reply resume bookmarks, and cross-chat **Sidebar footer** + **Composer pill** + **Go to chat** navigation.

## Prerequisites (on the Paseo daemon host)

Python 3 with `edge-tts` and `aiohttp`:

```bash
pip install edge-tts aiohttp
```

*(Optional, for local offline `Kokoro · Offline` synthesis: `pip install numpy sherpa-onnx` and place `kokoro-int8-multi-lang-v1_1` or `vits-melo-tts-zh_en` under `~/.paseo/models/local-speech/`.)*

## Install

```bash
paseo plugin add git:https://github.com/steven203011/paseo-read-aloud.git
```

Or install from the Paseo Plugin Registry once listed:

```bash
paseo plugin add steven203011/read-aloud
```

## Optional: Enable Google HD Voices (`Aoede`, `Sulafat`, `Leda`, `Umbriel`)

1. Open **Settings → Plugins → Read Aloud** in Paseo (or run `Configure Read Aloud Voices` from Command Center).
2. Paste a **Gemini API key** (from [Google AI Studio](https://aistudio.google.com/apikey)) and/or a **Google Cloud Text-to-Speech / Vertex AI API key**.
3. Click **Save**, then click **Test Aoede** to audition and set it as your default voice.

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
