# Read Aloud

Listen to long agent replies in Paseo like an audiobook across desktop, web, and mobile.

Click **Read aloud** under any completed assistant reply to expand an inline player, or open the **Read Aloud** pill above the composer to browse completed replies in the conversation. Audio plays only when started by the user.

## Capabilities

- **Scrubbing with live text preview**: Drag the seek bar to preview the heading and passage under your cursor; release to jump. Seeking while paused stays paused.
- **Listening-time skip and live speed**: Jump `-15s` / `+15s` scaled by the active playback speed (`0.8×–3×`). On desktop and web, speed switches apply live without re-synthesizing audio.
- **Chapters TOC and resume bookmarks**: Markdown headings become a jumpable **Chapters** list, and each reply saves its reading position, voice, and speed so you can resume where you left off.
- **Cross-chat playback controls**: When you switch to another chat or workspace, the global sidebar footer and composer pill continue showing playback progress with pause, stop, and **Go to chat** jump controls. Command Center actions (`Stop Read Aloud`, `Pause / Resume Read Aloud`, `Configure Read Aloud Voices`) are available globally.
- **Three voice tiers**:
  - **Microsoft Edge Neural (`Ava`, `Emma`, `Andrew`, `Brian`)**: Default out-of-the-box online voices with no API key required; automatically routes English and Chinese text to native voices.
  - **Google HD (`Aoede`, `Sulafat`, `Leda`, `Umbriel`)**: Optional high-naturalness voices powered by your own **Gemini API key** (`gemini-3.8-flash-tts`, `gemini-3.8-flash-lite-tts`, `gemini-3.1-flash-tts-preview`, `gemini-2.5-flash-preview-tts`, `gemini-2.5-pro-preview-tts`) or **Google Cloud Text-to-Speech / Vertex AI API key** configured in **Settings → Plugins → Read Aloud**. Locks one model and language per reply and batches subsequent passages to reduce API requests.
  - **Kokoro Offline**: Local 24kHz CPU synthesis using `sherpa-onnx` when a local Kokoro (`kokoro-int8-multi-lang-v1_1`) or Melo (`vits-melo-tts-zh_en`) model is present in `<PASEO_HOME>/models/local-speech`.

## Setup and requirements

- Requires Paseo daemon 0.21.5 or later and app 0.21.0 or later. Works on Windows, macOS, and Linux daemons.
- Requires Python 3 on the daemon host. For online voices, install `edge-tts` and `aiohttp` in that Python environment (see the repository README for setup commands). For local offline synthesis, install `numpy` and `sherpa-onnx` and place supported model files in `<PASEO_HOME>/models/local-speech`.
- The plugin never downloads or installs Python packages or model files automatically.

## Data access, permissions, and limitations

- Adds client playback controls only and never sends messages to agents or modifies conversation history.
- Replaces completed `assistant_message` timeline items to render the inline player alongside Paseo's `Markdown` component, preserving `testID="assistant-message"` and a Copy button.
- **Where text goes**: Only passages from the reply you choose to play are synthesized. When using Edge voices, text is sent to Microsoft Edge speech synthesis. When using Google HD voices, text is sent to Google's Gemini API (`generativelanguage.googleapis.com`), Vertex AI (`aiplatform.googleapis.com`), or Google Cloud Text-to-Speech (`texttospeech.googleapis.com`) using the API key saved in plugin settings. When using **Kokoro Offline**, synthesis stays entirely on the local daemon host.
- **Local storage and credentials**: `<PASEO_HOME>/read-aloud/progress.json` stores SHA-256 hashes of reply IDs, playback fraction, voice, and speed for the last 250 replies (never reply text). `<PASEO_HOME>/read-aloud/cooldowns.json` caches HTTP 429 retry timestamps. API keys are saved in Paseo's host plugin settings and passed to the local Python subprocess over stdin JSON only, never on command-line arguments or in logs.
- On iOS and Android native apps, audio plays in short natural phrases through Paseo's `playAudio` API; pausing finishes the current short phrase, and background playback when the OS suspends the app is not guaranteed.
