// The plugin host bundles TypeScript, not Python files. Only this fixed program goes on
// the command line; text is always passed as JSON on stdin, never as executable input.
export const worker = String.raw`
import asyncio, base64, inspect, io, json, os, re, sys, threading, time, urllib.parse, wave
from pathlib import Path

try:
    import aiohttp
    import edge_tts
except Exception:
    aiohttp = None
    edge_tts = None

# Older edge-tts versions emit word events without a boundary option.
edge_timing = {"boundary": "WordBoundary"} if edge_tts and "boundary" in inspect.signature(edge_tts.Communicate).parameters else {}

# Pre-import native extension DLLs on the main thread before any worker threads start;
# lazy-importing numpy/OpenBLAS inside asyncio.to_thread can deadlock Windows DllMain.
try:
    import numpy as np
except Exception:
    np = None

try:
    import sherpa_onnx as so
except Exception:
    so = None

root = Path(sys.argv[1])
local_melo_engine = None
local_kokoro_engine = None
local_lock = threading.Lock()
write_lock = threading.Lock()
edge_connector = None
google_session = None
gemini_sem = None
openai_tts_session = None
openai_tts_sem = None

runtime_config = {
    "googleCloudApiKey": "",
    "geminiApiKey": "",
    "geminiModel": "gemini-3.8-flash-tts",
    "openaiTtsBaseUrl": "",
    "openaiTtsApiKey": "",
    "openaiTtsFishModel": "s3-pro",
    "openaiTtsFishVoice": "",
    "openaiTtsElevenModel": "eleven-v4-turbo",
    "openaiTtsElevenVoice": "EXAVITQu4vr4xnSDxMaL",
    "openaiTtsCustomModel": "",
    "openaiTtsCustomVoice": "",
}

OPENAI_TTS_VOICES = {"fish", "eleven", "openai"}
OPENAI_TTS_EDGE_FALLBACK = {
    "fish": "ava",
    "eleven": "ava",
    "openai": "ava",
}
OPENAI_LOOPBACK_HOSTS = {"localhost", "127.0.0.1", "[::1]", "::1"}

GOOGLE_VOICES = {
    "aoede": "Aoede",
    "sulafat": "Sulafat",
    "leda": "Leda",
    "umbriel": "Umbriel",
}
GOOGLE_EDGE_FALLBACK = {
    "aoede": "ava",
    "sulafat": "emma",
    "leda": "emma",
    "umbriel": "andrew",
}
GEMINI_MODEL_POOL = [
    "gemini-3.8-flash-tts",
    "gemini-3.8-flash-lite-tts",
    "gemini-3.1-flash-tts-preview",
    "gemini-2.5-flash-preview-tts",
    "gemini-2.5-pro-preview-tts",
]

# Track per-model 429 cooldown timestamps (persisted beside progress.json so restarts don't re-hit dead models).
cooldown_file = root.parent.parent / "read-aloud" / "cooldowns.json"
model_cooldowns: dict[str, float] = {}

def _load_cooldowns():
    try:
        if cooldown_file.is_file():
            raw = json.loads(cooldown_file.read_text(encoding="utf-8"))
            if isinstance(raw, dict):
                now = time.time()
                for k, v in raw.items():
                    if isinstance(k, str) and isinstance(v, (int, float)) and v > now:
                        model_cooldowns[k] = float(v)
    except Exception:
        pass

def _save_cooldowns():
    try:
        now = time.time()
        live = {k: v for k, v in model_cooldowns.items() if v > now}
        cooldown_file.parent.mkdir(parents=True, exist_ok=True)
        tmp = cooldown_file.with_suffix(".tmp")
        tmp.write_text(json.dumps(live), encoding="utf-8")
        tmp.replace(cooldown_file)
    except Exception:
        pass

def is_model_cooling_down(key: str) -> bool:
    until = model_cooldowns.get(key, 0.0)
    if until > time.time():
        return True
    model_cooldowns.pop(key, None)
    return False

def parse_retry_delay_seconds(body: str) -> float:
    m = re.search(r'"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"', body)
    if m:
        return max(30.0, min(86400.0, float(m.group(1))))
    if "PerDay" in body or "per day" in body.lower():
        return 3600.0
    if "PerMinute" in body or "per minute" in body.lower():
        return 62.0
    return 180.0

def mark_model_cooldown(key: str, seconds: float):
    model_cooldowns[key] = time.time() + max(15.0, min(86400.0, float(seconds)))
    _save_cooldowns()

_load_cooldowns()

# Native zh-CN neural voices synthesize Chinese-dominant text fast and naturally;
# English-dominant text uses Microsoft's Conversation/Copilot-generation en-US neural
# voices (Ava, Andrew, Emma, Brian) for warm, expressive native American intonation,
# with MultilingualNeural used only when an English-dominant passage embeds Chinese.
EDGE_VOICES_ZH = {
    "ava": "zh-CN-XiaoxiaoNeural",
    "andrew": "zh-CN-YunxiNeural",
    "emma": "zh-CN-XiaoyiNeural",
    "brian": "zh-CN-YunjianNeural",
}
EDGE_VOICES_EN = {
    "ava": "en-US-AvaNeural",
    "andrew": "en-US-AndrewNeural",
    "emma": "en-US-EmmaNeural",
    "brian": "en-US-BrianNeural",
}
EDGE_VOICES_EN_MULTI = {
    "ava": "en-US-AvaMultilingualNeural",
    "andrew": "en-US-AndrewMultilingualNeural",
    "emma": "en-US-EmmaMultilingualNeural",
    "brian": "en-US-BrianMultilingualNeural",
}
EDGE_VOICES = EDGE_VOICES_ZH

ABBREV_END_RE = re.compile(
    r"(?:\b(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|vs|etc|Inc|Ltd|Corp|Co|No|Fig|Vol|Dept|Est|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)"
    r"|(?:[A-Za-z]\.){2,}|(?:e\.g|i\.e|a\.m|p\.m|U\.S|U\.K|U\.N|Ph\.D))\.$",
    re.I,
)

def classify_language(text: str) -> str:
    cjk = len(re.findall(r"[\u3400-\u9fff]", text))
    if cjk == 0:
        return "en"
    latin = len(re.findall(r"[A-Za-z]", text))
    if latin >= 20 and latin >= cjk * 5:
        return "en_mixed"
    return "zh"

def resolve_edge_voices(voice_id: str, text: str, doc_lang: str | None = None) -> tuple[str, str | None]:
    if doc_lang == "zh":
        return (EDGE_VOICES_ZH[voice_id], None)
    lang = classify_language(text)
    if doc_lang == "en" and lang == "zh":
        return (EDGE_VOICES_EN_MULTI[voice_id], EDGE_VOICES_EN[voice_id])
    if lang == "en":
        return (EDGE_VOICES_EN[voice_id], None)
    if lang == "en_mixed":
        return (EDGE_VOICES_EN_MULTI[voice_id], EDGE_VOICES_EN[voice_id])
    return (EDGE_VOICES_ZH[voice_id], None)

def resolve_edge_voice(voice_id: str, text: str) -> str:
    return resolve_edge_voices(voice_id, text)[0]

def prepare_speech_text(text: str, lang: str) -> str:
    s = text.strip()
    if lang == "zh":
        return s
    # Keep conversational dash pauses natural instead of abrupt or read as "minus".
    s = re.sub(r"\s*(?:--|—|–)\s*", " — ", s)
    # Speak comparison operators naturally without duplicating "under/over".
    s = re.sub(r"\b(under|below|less than)\s*<\s*(?=\d)", r"\1 ", s, flags=re.I)
    s = re.sub(r"\b(over|above|more than|greater than)\s*>\s*(?=\d)", r"\1 ", s, flags=re.I)
    s = re.sub(r"(?<![A-Za-z0-9])<=\s*(?=\d)", "at most ", s)
    s = re.sub(r"(?<![A-Za-z0-9])>=\s*(?=\d)", "at least ", s)
    s = re.sub(r"(?<![A-Za-z0-9])<\s*(?=\d)", "less than ", s)
    s = re.sub(r"(?<![A-Za-z0-9])>\s*(?=\d)", "more than ", s)
    s = re.sub(r"±\s*(?=\d)", "plus or minus ", s)
    s = re.sub(r"(\d+(?:\.\d+)?)\s*×", r"\1x", s)
    s = re.sub(r"\breq/s\b", "requests per second", s, flags=re.I)
    return re.sub(r"\s+", " ", s).strip()

RATE_MAP = {
    0.8: "-20%",
    1: "+0%",
    1.0: "+0%",
    1.25: "+25%",
    1.5: "+50%",
    2: "+100%",
    2.0: "+100%",
    2.5: "+100%",
    3: "+100%",
    3.0: "+100%",
}

BITRATES_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
BITRATES_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
SR_MAP = {
    3: [44100, 48000, 32000],
    2: [22050, 24000, 16000],
    0: [11025, 12000, 8000],
}

def mp3_duration_seconds(buf: bytes) -> float:
    total = 0.0
    i = 0
    n = len(buf)
    if n >= 10 and buf[:3] == b"ID3":
        flags = buf[5]
        tag_size = (
            ((buf[6] & 0x7F) << 21)
            | ((buf[7] & 0x7F) << 14)
            | ((buf[8] & 0x7F) << 7)
            | (buf[9] & 0x7F)
        )
        footer = 10 if (flags & 0x10) else 0
        i = min(n, 10 + tag_size + footer)
    while i + 4 <= n:
        if buf[i] == 0xFF and (buf[i + 1] & 0xE0) == 0xE0:
            ver = (buf[i + 1] >> 3) & 0x03
            layer = (buf[i + 1] >> 1) & 0x03
            br_idx = (buf[i + 2] >> 4) & 0x0F
            sr_idx = (buf[i + 2] >> 2) & 0x03
            pad = (buf[i + 2] >> 1) & 0x01
            if ver in SR_MAP and layer == 1 and 0 < br_idx < 15 and sr_idx < 3:
                sr = SR_MAP[ver][sr_idx]
                br = (BITRATES_V1_L3[br_idx] if ver == 3 else BITRATES_V2_L3[br_idx]) * 1000
                samples = 1152 if ver == 3 else 576
                fsize = (samples // 8) * br // sr + pad
                if fsize > 4 and i + fsize <= n:
                    total += samples / sr
                    i += fsize
                    continue
        i += 1
    return total

def strip_mp3_id3(buf: bytes) -> bytes:
    """Strip leading ID3v2 tags (such as watermark PRIV frames) so decoders start on an MPEG frame."""
    n = len(buf)
    pos = 0
    while pos + 10 <= n and buf[pos:pos + 3] == b"ID3":
        flags = buf[pos + 5]
        tag_size = (
            ((buf[pos + 6] & 0x7F) << 21)
            | ((buf[pos + 7] & 0x7F) << 14)
            | ((buf[pos + 8] & 0x7F) << 7)
            | (buf[pos + 9] & 0x7F)
        )
        footer = 10 if (flags & 0x10) else 0
        next_pos = pos + 10 + tag_size + footer
        if next_pos >= n:
            return buf
        pos = next_pos
    if pos == 0:
        return buf
    while pos + 4 <= n:
        if buf[pos] == 0xFF and (buf[pos + 1] & 0xE0) == 0xE0:
            ver = (buf[pos + 1] >> 3) & 0x03
            layer = (buf[pos + 1] >> 1) & 0x03
            br_idx = (buf[pos + 2] >> 4) & 0x0F
            sr_idx = (buf[pos + 2] >> 2) & 0x03
            pad = (buf[pos + 2] >> 1) & 0x01
            if ver in SR_MAP and layer == 1 and 0 < br_idx < 15 and sr_idx < 3:
                sr = SR_MAP[ver][sr_idx]
                br = (BITRATES_V1_L3[br_idx] if ver == 3 else BITRATES_V2_L3[br_idx]) * 1000
                samples = 1152 if ver == 3 else 576
                fsize = (samples // 8) * br // sr + pad
                if fsize > 4 and pos + fsize <= n:
                    candidate = buf[pos:]
                    return candidate if mp3_duration_seconds(candidate) > 0.05 else buf
        pos += 1
    return buf

def split_mobile_phrases(text: str) -> list[str]:
    """Split text at natural clause punctuation for glitch-free mobile pause responsiveness."""
    cjk_count = len(re.findall(r"[\u3400-\u9fff]", text))
    limit = 36 if cjk_count >= len(text) * 0.25 else 140
    min_buf = 12 if limit == 36 else 40
    if len(text) <= limit:
        return [text]
    raw_parts = re.findall(r".+?(?:[。！？!?；;，,、：:]|\.(?=\s|$)|\n|$)", text, re.S)
    phrases: list[str] = []
    buf = ""
    for piece in raw_parts:
        if not piece:
            continue
        if (
            buf
            and len(buf) + len(piece) > limit
            and len(buf) >= min_buf
            and not ABBREV_END_RE.search(buf.strip())
        ):
            phrases.append(buf.strip())
            buf = piece
        else:
            buf += piece
    if buf.strip():
        if phrases and len(buf.strip()) < 8:
            sep = " " if re.search(r"[A-Za-z0-9]$", phrases[-1]) and re.search(r"^[A-Za-z0-9]", buf.strip()) else ""
            phrases[-1] += sep + buf.strip()
        else:
            phrases.append(buf.strip())
    return [p for p in phrases if re.search(r"[A-Za-z0-9\u3400-\u9fff]", p)] or [text]

def split_openai_mobile_phrases(text: str) -> list[str]:
    """Split OpenAI-compatible TTS mobile text on sentence boundaries to reduce clip churn."""
    cjk_count = len(re.findall(r"[\u3400-\u9fff]", text))
    is_cjk = cjk_count >= len(text) * 0.25
    limit = 65 if is_cjk else 220
    hard_limit = 85 if is_cjk else 260
    min_buf = 20 if is_cjk else 60
    if len(text) <= limit:
        return [text]
    raw_parts = re.findall(r".+?(?:[。！？!?；;]|\.(?=\s|$)|\n|$)", text, re.S)
    sentences: list[str] = []
    sbuf = ""
    for piece in raw_parts:
        if not piece:
            continue
        sbuf += piece
        stripped = sbuf.strip()
        if not ABBREV_END_RE.search(stripped):
            if stripped:
                sentences.append(stripped)
            sbuf = ""
    if sbuf.strip():
        sentences.append(sbuf.strip())
    packed: list[str] = []
    buf = ""
    for sentence in sentences:
        sep = "" if (is_cjk or not buf) else " "
        if buf and len(buf) + len(sep) + len(sentence) > limit and len(buf) >= min_buf:
            packed.append(buf.strip())
            buf = sentence
        else:
            buf = f"{buf}{sep}{sentence}" if buf else sentence
    if buf.strip():
        packed.append(buf.strip())
    phrases: list[str] = []
    for piece in packed:
        if len(piece) > hard_limit:
            phrases.extend(split_mobile_phrases(piece))
        else:
            phrases.append(piece)
    merged: list[str] = []
    for p in phrases:
        clean = p.strip()
        if not clean:
            continue
        if merged and len(clean) < 8:
            sep = " " if re.search(r"[A-Za-z0-9]$", merged[-1]) and re.search(r"^[A-Za-z0-9]", clean) else ""
            merged[-1] += sep + clean
        elif re.search(r"[A-Za-z0-9\u3400-\u9fff]", clean):
            merged.append(clean)
    return merged or [text]

def get_edge_connector():
    global edge_connector
    if edge_connector is None and aiohttp is not None:
        edge_connector = aiohttp.TCPConnector(limit=16, keepalive_timeout=180, ttl_dns_cache=300)
    return edge_connector

async def get_google_session():
    global google_session
    if google_session is None or google_session.closed:
        if aiohttp is None:
            raise RuntimeError("aiohttp is required for Google HD voices.")
        conn = aiohttp.TCPConnector(limit=12, keepalive_timeout=180, ttl_dns_cache=300)
        google_session = aiohttp.ClientSession(connector=conn)
    return google_session

def wav_from_pcm_or_wav(raw: bytes, mime_type: str) -> tuple[bytes, float]:
    """Ensure audio bytes are a valid RIFF WAV and compute exact duration."""
    if raw[:4] == b"RIFF" and raw[8:12] == b"WAVE":
        with wave.open(io.BytesIO(raw), "rb") as w:
            dur = w.getnframes() / float(w.getframerate() or 24000)
        return raw, dur
    # Raw signed 16-bit little-endian PCM (audio/L16;codec=pcm;rate=24000)
    m = re.search(r"rate=(\d+)", mime_type or "", re.I)
    rate = int(m.group(1)) if m else 24000
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setparams((1, 2, rate, 0, "NONE", "not compressed"))
        w.writeframes(raw)
    dur = (len(raw) / 2.0) / float(rate)
    return buf.getvalue(), dur

async def _google_cloud_gemini_one_clip(text: str, voice_label: str, lang: str, api_key: str) -> dict:
    session = await get_google_session()
    locale = "cmn-CN" if lang == "zh" else "en-US"
    prompt = (
        "用自然、温柔、放松的真人聊天语气朗读，像面对面分享一样自然停顿。"
        if lang == "zh"
        else "Speak in a warm, natural, breezy podcast narrator tone with effortless human pacing."
    )
    payload = {
        "input": {"text": text, "prompt": prompt},
        "voice": {
            "languageCode": locale,
            "name": voice_label,
            "modelName": "gemini-2.5-flash-tts",
        },
        "audioConfig": {"audioEncoding": "LINEAR16", "sampleRateHertz": 24000},
    }
    url = "https://texttospeech.googleapis.com/v1/text:synthesize"
    headers = {"Content-Type": "application/json", "X-Goog-Api-Key": api_key}
    async with session.post(url, json=payload, headers=headers, timeout=aiohttp.ClientTimeout(total=20)) as resp:
        body = await resp.text()
        if resp.status != 200:
            detail = body[:240]
            try:
                err_obj = json.loads(body)
                detail = err_obj.get("error", {}).get("message", detail)
            except Exception:
                pass
            raise RuntimeError(f"Google Cloud Gemini TTS HTTP {resp.status}: {detail}")
        data = json.loads(body)
        b64 = data.get("audioContent")
        if not b64:
            raise ValueError("empty_google_cloud_gemini_audio")
        raw = base64.b64decode(b64)
        wav_bytes, dur = wav_from_pcm_or_wav(raw, "audio/L16;codec=pcm;rate=24000")
        if dur <= 0.05:
            raise ValueError("invalid_google_cloud_gemini_wav")
        return {
            "base64": base64.b64encode(wav_bytes).decode("ascii"),
            "seconds": round(dur, 4),
            "mimeType": "audio/wav",
            "provider": f"Google Cloud Gemini 2.5 Flash TTS ({voice_label})",
        }

async def render_google_cloud_gemini(req: dict, api_key: str) -> list[dict]:
    raw_text = req["text"].strip()
    lang = classify_language(raw_text)
    text = prepare_speech_text(raw_text, lang)
    voice_label = GOOGLE_VOICES[req["voice"]]
    if req.get("shortClips"):
        phrases = split_mobile_phrases(text)
        if len(phrases) > 1:
            return list(await asyncio.gather(*(_google_cloud_gemini_one_clip(p, voice_label, lang, api_key) for p in phrases)))
    return [await _google_cloud_gemini_one_clip(text, voice_label, lang, api_key)]

async def _google_cloud_one_clip(text: str, voice_label: str, lang: str, speed: float, api_key: str) -> dict:
    session = await get_google_session()
    locale = "cmn-CN" if lang == "zh" else "en-US"
    voice_name = f"{locale}-Chirp3-HD-{voice_label}"
    rate = max(0.25, min(2.0, float(speed)))
    payload = {
        "input": {"text": text},
        "voice": {"languageCode": locale, "name": voice_name},
        "audioConfig": {"audioEncoding": "LINEAR16", "sampleRateHertz": 24000, "speakingRate": rate},
    }
    url = "https://texttospeech.googleapis.com/v1/text:synthesize"
    headers = {"Content-Type": "application/json", "X-Goog-Api-Key": api_key}
    async with session.post(url, json=payload, headers=headers, timeout=aiohttp.ClientTimeout(total=18)) as resp:
        body = await resp.text()
        if resp.status != 200:
            detail = body[:240]
            try:
                err_obj = json.loads(body)
                detail = err_obj.get("error", {}).get("message", detail)
            except Exception:
                pass
            raise RuntimeError(f"Google Cloud TTS HTTP {resp.status}: {detail}")
        data = json.loads(body)
        b64 = data.get("audioContent")
        if not b64:
            raise ValueError("empty_google_cloud_audio")
        raw = base64.b64decode(b64)
        wav_bytes, dur = wav_from_pcm_or_wav(raw, "audio/L16;codec=pcm;rate=24000")
        if dur <= 0.05:
            raise ValueError("invalid_google_cloud_wav")
        return {
            "base64": base64.b64encode(wav_bytes).decode("ascii"),
            "seconds": round(dur, 4),
            "mimeType": "audio/wav",
            "provider": f"Google Cloud Chirp 3: HD ({voice_name})",
        }

async def render_google_cloud(req: dict, api_key: str) -> list[dict]:
    raw_text = req["text"].strip()
    lang = classify_language(raw_text)
    text = prepare_speech_text(raw_text, lang)
    voice_label = GOOGLE_VOICES[req["voice"]]
    speed = float(req.get("speed", 1.0))
    if req.get("shortClips"):
        phrases = split_mobile_phrases(text)
        if len(phrases) > 1:
            return list(await asyncio.gather(*(_google_cloud_one_clip(p, voice_label, lang, speed, api_key) for p in phrases)))
    return [await _google_cloud_one_clip(text, voice_label, lang, speed, api_key)]

def get_gemini_sem():
    global gemini_sem
    if gemini_sem is None:
        gemini_sem = asyncio.Semaphore(3)
    return gemini_sem

def get_openai_tts_sem():
    global openai_tts_sem
    if openai_tts_sem is None:
        openai_tts_sem = asyncio.Semaphore(3)
    return openai_tts_sem

async def get_openai_tts_session():
    global openai_tts_session
    if openai_tts_session is None or openai_tts_session.closed:
        if aiohttp is None:
            raise RuntimeError("aiohttp is required for OpenAI-compatible TTS voices.")
        conn = aiohttp.TCPConnector(limit=12, keepalive_timeout=180, ttl_dns_cache=300)
        openai_tts_session = aiohttp.ClientSession(connector=conn)
    return openai_tts_session

def resolve_openai_tts_endpoint(raw_url: str) -> tuple[str, str, bool]:
    trimmed = (raw_url or "").strip()
    if not trimmed:
        raise RuntimeError("OpenAI-compatible TTS base URL is not configured. Configure it in Settings → Plugins → Read Aloud.")
    parsed = urllib.parse.urlsplit(trimmed)
    scheme = (parsed.scheme or "").lower()
    if scheme not in ("https", "http"):
        raise RuntimeError("OpenAI-compatible TTS base URL must use https:// (or http:// for loopback addresses).")
    if parsed.username or parsed.password:
        raise RuntimeError("OpenAI-compatible TTS base URL must not contain embedded credentials.")
    hostname = (parsed.hostname or "").lower()
    if not hostname:
        raise RuntimeError("Invalid OpenAI-compatible TTS base URL.")
    is_loopback = hostname in OPENAI_LOOPBACK_HOSTS
    if scheme == "http" and not is_loopback:
        raise RuntimeError("Remote TTS endpoints must use https://. Plain http:// is allowed only for localhost/127.0.0.1/[::1].")
    clean_path = parsed.path.rstrip("/")
    final_path = clean_path if clean_path.endswith("/audio/speech") else f"{clean_path}/audio/speech"
    endpoint = urllib.parse.urlunsplit((scheme, parsed.netloc, final_path, parsed.query, ""))
    return endpoint, hostname, is_loopback

def resolve_openai_tts_target(voice: str) -> tuple[str, str, str]:
    if voice == "fish":
        return (
            runtime_config["openaiTtsFishModel"] or "s3-pro",
            runtime_config["openaiTtsFishVoice"],
            "Fish",
        )
    if voice == "eleven":
        return (
            runtime_config["openaiTtsElevenModel"] or "eleven-v4-turbo",
            runtime_config["openaiTtsElevenVoice"] or "EXAVITQu4vr4xnSDxMaL",
            "ElevenLabs",
        )
    model = runtime_config["openaiTtsCustomModel"].strip()
    if not model:
        raise RuntimeError("Custom OpenAI-compatible TTS model is not configured. Set it in Settings → Plugins → Read Aloud.")
    return (model, runtime_config["openaiTtsCustomVoice"], "OpenAI TTS")

async def _openai_tts_one_clip(text: str, voice_id: str, speed: float) -> dict:
    endpoint, hostname, is_loopback = resolve_openai_tts_endpoint(runtime_config["openaiTtsBaseUrl"])
    model, voice_param, tag = resolve_openai_tts_target(voice_id)
    api_key = runtime_config["openaiTtsApiKey"].strip()
    if not api_key and not is_loopback:
        raise RuntimeError(f"OpenAI-compatible TTS API key is required for {hostname}.")
    session = await get_openai_tts_session()
    headers = {
        "Content-Type": "application/json",
        "User-Agent": "paseo-read-aloud/1.1",
    }
    if api_key:
        headers["Authorization"] = f"Bearer {api_key}"

    async def post_speech(include_speed: bool):
        payload: dict = {
            "model": model,
            "input": text,
            "response_format": "mp3",
        }
        if voice_param.strip():
            payload["voice"] = voice_param.strip()
        if include_speed:
            payload["speed"] = max(0.25, min(4.0, float(speed)))
        async with session.post(
            endpoint,
            json=payload,
            headers=headers,
            allow_redirects=False,
            timeout=aiohttp.ClientTimeout(total=22),
        ) as resp:
            raw = await resp.read()
            return resp.status, raw

    send_speed = abs(float(speed) - 1.0) > 1e-6
    for attempt in range(2):
        async with get_openai_tts_sem():
            status, raw = await post_speech(send_speed)
            if status == 400 and send_speed:
                detail_probe = raw[:400].decode("utf-8", errors="replace")
                if re.search(r"speed|unknown|unrecognized|extra_forbidden|invalid", detail_probe, re.I):
                    send_speed = False
                    status, raw = await post_speech(False)

        if status != 200:
            detail = raw[:240].decode("utf-8", errors="replace").strip()
            try:
                err_obj = json.loads(raw.decode("utf-8", errors="replace"))
                err_val = err_obj.get("error")
                if isinstance(err_val, dict) and err_val.get("message"):
                    detail = str(err_val["message"])[:240]
                elif isinstance(err_val, str) and err_val:
                    detail = err_val[:240]
            except Exception:
                pass
            label = tag if "TTS" in tag else f"{tag} TTS"
            err = RuntimeError(f"{label} HTTP {status} ({model}): {detail}" if detail else f"{label} HTTP {status} ({model})")
            err.http_status = status  # type: ignore[attr-defined]
            raise err

        if not raw:
            if attempt == 0:
                continue
            raise ValueError("empty_openai_tts_audio")
        if raw[:4] == b"RIFF" and raw[8:12] == b"WAVE":
            wav_bytes, dur = wav_from_pcm_or_wav(raw, "audio/wav")
            if dur <= 0.05 or (len(text) >= 40 and dur < 0.4):
                if attempt == 0:
                    continue
                raise ValueError("invalid_openai_tts_wav")
            audio_bytes, mime_type = wav_bytes, "audio/wav"
        else:
            audio_bytes = strip_mp3_id3(raw)
            dur = mp3_duration_seconds(audio_bytes)
            if dur <= 0.05 or (len(text) >= 40 and dur < 0.4):
                if attempt == 0:
                    continue
                raise ValueError("invalid_openai_tts_mp3")
            mime_type = "audio/mpeg"
        return {
            "base64": base64.b64encode(audio_bytes).decode("ascii"),
            "seconds": round(dur, 4),
            "mimeType": mime_type,
            "provider": f"{tag} ({model})",
            "model": model,
        }
    raise ValueError("empty_openai_tts_audio")

async def render_openai_tts(req: dict) -> list[dict]:
    raw_text = req["text"].strip()
    doc_lang = req.get("docLang")
    lang = doc_lang or classify_language(raw_text)
    text = prepare_speech_text(raw_text, lang)
    voice_id = req["voice"]
    speed = float(req.get("speed", 1.0))
    if req.get("shortClips"):
        phrases = split_openai_mobile_phrases(text)
        if len(phrases) > 1:
            return list(await asyncio.gather(*(_openai_tts_one_clip(p, voice_id, speed) for p in phrases)))
    return [await _openai_tts_one_clip(text, voice_id, speed)]

async def gemini_audio_frames(resp):
    # Audio events can exceed aiohttp's line limit and span multiple TCP reads.
    pending = bytearray()
    async for block in resp.content.iter_chunked(32768):
        pending.extend(block)
        while (end := pending.find(b"\n")) >= 0:
            line = pending[:end].strip()
            del pending[:end+1]
            if not line.startswith(b"data:"):
                continue
            payload = line[5:].strip()
            if payload == b"[DONE]":
                return
            event = json.loads(payload)
            if "error" in event:
                raise RuntimeError("Gemini speech stream failed.")
            for candidate in event.get("candidates", []):
                for part in candidate.get("content", {}).get("parts", []):
                    inline = part.get("inlineData")
                    if not inline or not inline.get("data"):
                        continue
                    raw = base64.b64decode(inline["data"], validate=True)
                    if raw[:4] == b"RIFF":
                        with wave.open(io.BytesIO(raw), "rb") as wav:
                            if (wav.getnchannels(), wav.getsampwidth(), wav.getframerate()) != (1, 2, 24000):
                                raise ValueError("Unexpected Gemini audio format.")
                            raw = wav.readframes(wav.getnframes())
                    elif not re.match(r"audio/(?:L16|pcm)\b", inline.get("mimeType", ""), re.I):
                        raise ValueError("Unexpected Gemini audio format.")
                    yield raw
                reason = candidate.get("finishReason")
                if reason == "STOP":
                    return
                if reason:
                    raise RuntimeError("Gemini did not finish this passage.")
    raise RuntimeError("Gemini speech stream ended early.")

def pcm_cut(pcm: bytearray, limit: int) -> int:
    # Prefer a quiet 10ms interval over cutting a word. Keep all samples, including silence.
    if np is None:
        return limit
    start = limit // 2
    samples = np.frombuffer(pcm, dtype="<i2", count=(limit - start) // 2, offset=start)
    energy = np.abs(samples.astype(np.float32).reshape(-1, 240)).mean(axis=1)
    return limit - int(np.argmin(energy[::-1])) * 480 - 240

def cut_gemini_clips(pcm: bytearray, provider: dict, mobile: bool, final: bool, buffered: float):
    def clip(raw):
        wav, duration = wav_from_pcm_or_wav(bytes(raw), "audio/L16;rate=24000")
        return {**provider, "mimeType": "audio/wav", "seconds": duration,
                "base64": base64.b64encode(wav).decode("ascii")}

    # At 24 kHz mono, 48,000 bytes play for one second. Grow desktop clips only
    # once enough audio has been delivered to cover the next network read.
    while True:
        limit = 67200 if not buffered else 96000
        if not mobile and buffered >= 4:
            limit = 192000 if buffered < 10 else 384000
        if len(pcm) < limit + 4800:
            break
        cut = pcm_cut(pcm, limit)
        yield clip(pcm[:cut])
        del pcm[:cut]
        buffered += cut / 48000
    if final:
        if len(pcm) < 2 or len(pcm) % 2:
            raise ValueError("Invalid Gemini audio length.")
        yield clip(pcm)

async def stream_gemini_clips(resp, provider: dict, emit, mobile: bool) -> list[dict]:
    pcm = bytearray()
    buffered = 0
    async for frame in gemini_audio_frames(resp):
        pcm.extend(frame)
        for clip in cut_gemini_clips(pcm, provider, mobile, False, buffered):
            emit([clip])
            buffered += clip["seconds"]
    return list(cut_gemini_clips(pcm, provider, mobile, True, buffered))

async def _gemini_call_model(text: str, voice_label: str, model: str, api_key: str,
                             vertex: bool = False, emit=None, mobile: bool = False) -> list[dict]:
    session = await get_google_session()
    safe_model = re.sub(r"[^A-Za-z0-9._-]", "", model or "gemini-3.8-flash-tts")
    base = ("https://aiplatform.googleapis.com/v1/publishers/google/models/" if vertex
            else "https://generativelanguage.googleapis.com/v1beta/models/")
    streaming = emit is not None and not vertex
    url = base + safe_model + (":streamGenerateContent?alt=sse" if streaming else ":generateContent")
    headers = {"Content-Type": "application/json", "x-goog-api-key": api_key}
    part_obj: dict = {"text": text}
    if safe_model.startswith("gemini-3.8"):
        part_obj["speech_metadata"] = {"style": "warm, natural, pleasant narration"}
    elif safe_model.startswith("gemini-2.5"):
        # gemini-2.5-*-tts requires a short instruction cue so it never returns HTTP 400 text-generation error.
        part_obj = {"text": f"Read aloud naturally: {text}"}
    payload = {
        "contents": [{
            "role": "user",
            "parts": [part_obj],
        }],
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {
                "voiceConfig": {
                    "prebuiltVoiceConfig": {"voiceName": voice_label},
                }
            },
        },
    }
    tag = "Vertex Gemini TTS" if vertex else "Gemini TTS"
    provider = {"provider": f"{tag} ({safe_model} / {voice_label})", "model": safe_model}
    timeout = aiohttp.ClientTimeout(total=60 if streaming else 22, sock_read=8 if streaming else None)
    async with get_gemini_sem():
        async with session.post(url, json=payload, headers=headers, timeout=timeout) as resp:
            if streaming and resp.status == 200:
                return await stream_gemini_clips(resp, provider, emit, mobile)
            body = await resp.text()
            if resp.status != 200:
                detail = body[:240]
                try:
                    err_obj = json.loads(body)
                    detail = err_obj.get("error", {}).get("message", detail)
                except Exception:
                    pass
                err = RuntimeError(f"Gemini TTS HTTP {resp.status} ({safe_model}): {detail}")
                err.http_status = resp.status  # type: ignore[attr-defined]
                err.raw_body = body  # type: ignore[attr-defined]
                raise err
            data = json.loads(body)
            parts = data.get("candidates", [{}])[0].get("content", {}).get("parts", [])
            inline = None
            for p in parts:
                if isinstance(p, dict) and "inlineData" in p:
                    inline = p["inlineData"]
                    break
            if not inline or not inline.get("data"):
                raise ValueError("empty_gemini_audio")
            raw = base64.b64decode(inline["data"])
            wav_bytes, dur = wav_from_pcm_or_wav(raw, inline.get("mimeType", ""))
            if dur <= 0.05:
                raise ValueError("invalid_gemini_wav")
            if mobile:
                with wave.open(io.BytesIO(wav_bytes), "rb") as wav:
                    pcm = bytearray(wav.readframes(wav.getnframes()))
                return list(cut_gemini_clips(pcm, provider, True, True, 0))
            return [{
                "base64": base64.b64encode(wav_bytes).decode("ascii"),
                "seconds": round(dur, 4),
                "mimeType": "audio/wav",
                **provider,
            }]

async def _gemini_one_clip(text: str, voice_label: str, model: str, api_key: str,
                           vertex: bool = False, emit=None, mobile: bool = False) -> list[dict]:
    preferred = model or "gemini-3.8-flash-tts"
    key_prefix = f"{'vx' if vertex else 'ai'}:{api_key[-6:]}"
    order = [preferred] + [m for m in GEMINI_MODEL_POOL if m != preferred]
    # Skip models known to be in 429 cooldown so startup is instant instead of burning 600ms+ per dead model.
    candidates = [m for m in order if not is_model_cooling_down(f"{key_prefix}:{m}")]
    if not candidates:
        raise RuntimeError("Gemini TTS HTTP 429: All free-tier models are currently in quota cooldown.")
    last_err = None
    for idx, candidate in enumerate(candidates):
        try:
            return await _gemini_call_model(text, voice_label, candidate, api_key, vertex, emit, mobile)
        except Exception as exc:
            last_err = exc
            status = getattr(exc, "http_status", None)
            if status == 429:
                delay = parse_retry_delay_seconds(getattr(exc, "raw_body", str(exc)))
                mark_model_cooldown(f"{key_prefix}:{candidate}", delay)
            # Cascade across remaining live Gemini TTS models on rate limits (429) or transient 5xx/404 issues.
            if status in (429, 500, 503, 404) and idx + 1 < len(candidates):
                continue
            raise
    raise last_err if last_err else RuntimeError("Gemini TTS failed.")

async def render_gemini(req: dict, api_key: str, model: str, vertex: bool = False, emit=None) -> list[dict]:
    raw_text = req["text"].strip()
    lang = req.get("docLang") or classify_language(raw_text)
    text = prepare_speech_text(raw_text, lang)
    voice_label = GOOGLE_VOICES[req["voice"]]
    chosen_model = req.get("preferredModel") or model
    return await _gemini_one_clip(text, voice_label, chosen_model, api_key, vertex, emit, req.get("shortClips", False))

async def _edge_stream_once(text: str, voice_name: str, rate_str: str, connector) -> dict:
    comm = edge_tts.Communicate(
        text, voice=voice_name, rate=rate_str, connector=connector, **edge_timing
    )
    chunks, words = [], []
    async for msg in comm.stream():
        if msg["type"] == "audio":
            chunks.append(msg["data"])
        elif msg["type"] == "WordBoundary" and msg.get("text"):
            # Edge reports clip-relative times in 100 ns ticks.
            words.append({"text": msg["text"], "start": msg["offset"] / 10_000_000,
                          "duration": msg["duration"] / 10_000_000})
    raw = b"".join(chunks)
    dur = mp3_duration_seconds(raw)
    if not raw or dur <= 0.05:
        raise ValueError("empty_edge_audio")
    return {
        "base64": base64.b64encode(raw).decode("ascii"),
        "seconds": round(dur, 4),
        "mimeType": "audio/mpeg",
        "words": words,
    }

async def edge_one_clip(text: str, voice_name: str, rate_str: str) -> dict:
    """Synthesize one clip with hedged fast-retry at 2.4s to escape occasional Edge backend stalls."""
    t1 = asyncio.create_task(_edge_stream_once(text, voice_name, rate_str, get_edge_connector()))
    done, _ = await asyncio.wait({t1}, timeout=2.4)
    if done:
        try:
            return t1.result()
        except Exception:
            pass
    hedge_conn = aiohttp.TCPConnector(limit=2, force_close=True) if aiohttp is not None else None
    t2 = asyncio.create_task(_edge_stream_once(text, voice_name, rate_str, hedge_conn))
    pending = {t for t in (t1, t2) if not t.done()}
    last_err = None
    try:
        while pending:
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for t in done:
                if t.cancelled():
                    continue
                exc = t.exception()
                if exc is None:
                    for other in pending:
                        other.cancel()
                    return t.result()
                last_err = exc
        if not t1.cancelled() and t1.done() and t1.exception() is None:
            return t1.result()
        raise RuntimeError(f"edge_tts_failed: {last_err}")
    finally:
        for other in (t1, t2):
            if not other.done():
                other.cancel()
        if hedge_conn is not None:
            try:
                await hedge_conn.close()
            except Exception:
                pass

async def _render_edge_with_voice(text: str, voice_name: str, rate_str: str, short_clips: bool) -> list[dict]:
    if short_clips:
        phrases = split_mobile_phrases(text)
        if len(phrases) > 1:
            return list(await asyncio.gather(*(edge_one_clip(p, voice_name, rate_str) for p in phrases)))
    return [await edge_one_clip(text, voice_name, rate_str)]

async def render_edge(req: dict) -> list[dict]:
    if edge_tts is None:
        raise RuntimeError("edge_tts_missing")
    raw_text = req["text"].strip()
    doc_lang = req.get("docLang")
    lang = doc_lang or classify_language(raw_text)
    text = prepare_speech_text(raw_text, lang)
    primary_voice, fallback_voice = resolve_edge_voices(req["voice"], raw_text, doc_lang)
    rate_str = RATE_MAP.get(req["speed"], "+0%")
    short_clips = bool(req.get("shortClips"))
    if fallback_voice is not None:
        try:
            return await asyncio.wait_for(
                _render_edge_with_voice(text, primary_voice, rate_str, short_clips),
                timeout=6.0,
            )
        except Exception:
            return await _render_edge_with_voice(text, fallback_voice, rate_str, short_clips)
    return await _render_edge_with_voice(text, primary_voice, rate_str, short_clips)

ONES = [
    "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine",
    "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen",
    "seventeen", "eighteen", "nineteen",
]
TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"]

def _int_to_words(n: int) -> str:
    if n < 0:
        return "minus " + _int_to_words(-n)
    if n < 20:
        return ONES[n]
    if n < 100:
        t, r = divmod(n, 10)
        return TENS[t] + (f" {ONES[r]}" if r else "")
    if n < 1000:
        h, r = divmod(n, 100)
        return f"{ONES[h]} hundred" + (f" {_int_to_words(r)}" if r else "")
    for scale, name in ((1_000_000_000, "billion"), (1_000_000, "million"), (1000, "thousand")):
        if n >= scale:
            q, r = divmod(n, scale)
            return f"{_int_to_words(q)} {name}" + (f" {_int_to_words(r)}" if r else "")
    return " ".join(ONES[int(d)] for d in str(n))

def _num_str_to_words(raw: str) -> str:
    clean = raw.replace(",", "")
    if "." in clean:
        left, right = clean.split(".", 1)
        left_w = _int_to_words(int(left)) if left else "zero"
        right_w = " ".join(ONES[int(d)] for d in right if d.isdigit())
        return f"{left_w} point {right_w}" if right_w else left_w
    val = int(clean)
    if 1900 <= val <= 2099 and len(clean) == 4:
        hi, lo = divmod(val, 100)
        if lo == 0:
            return f"{_int_to_words(hi)} hundred"
        if lo < 10:
            return f"{_int_to_words(hi)} oh {ONES[lo]}"
        return f"{_int_to_words(hi)} {_int_to_words(lo)}"
    return _int_to_words(val)

KOKORO_ABBREV = [
    (re.compile(r"\bDr\."), "Doctor"),
    (re.compile(r"\bMr\."), "Mister"),
    (re.compile(r"\bMrs\."), "Missus"),
    (re.compile(r"\bMs\."), "Miz"),
    (re.compile(r"\bProf\."), "Professor"),
    (re.compile(r"\bU\.S\."), "u s"),
    (re.compile(r"\bU\.K\."), "u k"),
    (re.compile(r"\be\.g\.", re.I), "for example"),
    (re.compile(r"\bi\.e\.", re.I), "that is"),
    (re.compile(r"\betc\.", re.I), "et cetera"),
    (re.compile(r"\bvs\.", re.I), "versus"),
]
COMMON_CAPS_WORDS = {"THE", "AND", "FOR", "NOT", "YES", "ALL", "NEW", "PRO", "MAX", "MIN", "ONE", "TWO", "OUT", "NOW", "HOW", "WHY", "ARE", "BUT", "CAN", "YOU"}

def normalize_english_for_kokoro(text: str) -> str:
    s = prepare_speech_text(text, "en")
    s = s.replace("’", "'").replace("“", '"').replace("”", '"')
    for pat, repl in KOKORO_ABBREV:
        s = pat.sub(repl, s)
    s = re.sub(r"\$(\d[\d,]*(?:\.\d+)?)\s*(billion|million|thousand)\b", lambda m: f"{_num_str_to_words(m.group(1))} {m.group(2)} dollars", s, flags=re.I)
    s = re.sub(r"\$(\d[\d,]*(?:\.\d+)?)", lambda m: f"{_num_str_to_words(m.group(1))} dollars", s)
    s = re.sub(r"(\d[\d,]*(?:\.\d+)?)\s*%", lambda m: f"{_num_str_to_words(m.group(1))} percent", s)
    s = re.sub(r"(\d[\d,]*(?:\.\d+)?)\s*(?:x\b|×)", lambda m: f"{_num_str_to_words(m.group(1))} x", s, flags=re.I)
    s = re.sub(r"(\d[\d,]*(?:\.\d+)?)\s*ms\b", lambda m: f"{_num_str_to_words(m.group(1))} milliseconds", s)
    s = re.sub(r"\b\d[\d,]*(?:\.\d+)?\b", lambda m: _num_str_to_words(m.group(0)), s)
    s = re.sub(r"\b([A-Z]{2,5})\b", lambda m: m.group(1).lower() if m.group(1) in COMMON_CAPS_WORDS else " ".join(m.group(1).lower()), s)
    return re.sub(r"\s+", " ", s).strip()

def get_kokoro_en_engine():
    global local_kokoro_engine
    if local_kokoro_engine is not None:
        return local_kokoro_engine
    if so is None:
        return None
    folder = root / "kokoro-int8-multi-lang-v1_1"
    required = ("model.int8.onnx", "voices.bin", "tokens.txt", "lexicon-us-en.txt")
    if not all((folder / f).is_file() for f in required):
        return None
    settings = so.OfflineTtsConfig(
        model=so.OfflineTtsModelConfig(
            kokoro=so.OfflineTtsKokoroModelConfig(
                model=str(folder / "model.int8.onnx"),
                voices=str(folder / "voices.bin"),
                tokens=str(folder / "tokens.txt"),
                lexicon=str(folder / "lexicon-us-en.txt"),
            ),
            num_threads=min(6, os.cpu_count() or 2),
            provider="cpu",
        ),
    )
    if not settings.validate():
        return None
    local_kokoro_engine = so.OfflineTts(settings)
    return local_kokoro_engine

def get_local_engine():
    global local_melo_engine
    if local_melo_engine is not None:
        return local_melo_engine
    if so is None:
        raise RuntimeError("sherpa_onnx_missing")
    folder = root / "vits-melo-tts-zh_en"
    def path(name):
        file = folder / name
        if not file.is_file():
            raise FileNotFoundError(name)
        return str(file)
    vits_kwargs = dict(model=path("model.onnx"), tokens=path("tokens.txt"), lexicon=path("lexicon.txt"))
    dict_dir = folder / "dict"
    if dict_dir.is_dir():
        vits_kwargs["dict_dir"] = str(dict_dir)
    rules = [path(r) for r in ("phone.fst", "date.fst", "number.fst")]
    heteronym = folder / "new_heteronym.fst"
    if heteronym.is_file():
        rules.append(str(heteronym))
    settings = so.OfflineTtsConfig(
        model=so.OfflineTtsModelConfig(
            vits=so.OfflineTtsVitsModelConfig(**vits_kwargs),
            num_threads=min(8, os.cpu_count() or 2),
            provider="cpu",
        ),
        rule_fsts=",".join(rules),
    )
    if not settings.validate():
        raise ValueError("model")
    local_melo_engine = so.OfflineTts(settings)
    return local_melo_engine

def render_local_sync(req: dict, fallback: bool = False) -> list[dict]:
    if np is None:
        raise RuntimeError("numpy_missing")
    raw_text = req["text"].strip()
    lang = classify_language(raw_text)
    with local_lock:
        kokoro = get_kokoro_en_engine() if lang in ("en", "en_mixed") else None
        if kokoro is not None:
            # sid=0 is af_maple (native American English female voice in Kokoro v1.1).
            text = normalize_english_for_kokoro(raw_text)
            sound = kokoro.generate(text, sid=0, speed=req["speed"])
        else:
            tts = get_local_engine()
            text = re.sub(r"\b[A-Z]{2,5}\b", lambda m: " ".join(m[0]), raw_text)
            sound = tts.generate(text, sid=0, speed=req["speed"])
    samples = np.asarray(sound.samples, dtype=np.float32)
    rate = sound.sample_rate
    if not samples.size or not np.all(np.isfinite(samples)) or np.max(np.abs(samples)) < 0.001:
        raise ValueError("empty")
    nz = np.where(np.abs(samples) > 0.006)[0]
    if nz.size:
        lead = max(0, int(nz[0]) - int(rate * 0.03))
        trail = min(samples.size, int(nz[-1]) + int(rate * 0.06))
        samples = samples[lead:trail]
    if rate == 44100:
        kernel = np.array([-0.015, 0.0, 0.085, 0.25, 0.36, 0.25, 0.085, 0.0, -0.015], dtype=np.float32)
        kernel /= kernel.sum()
        samples = np.convolve(samples, kernel, mode="same")[::2]
        rate //= 2
    rms = float(np.sqrt(np.mean(samples * samples)))
    if rms > 1e-4:
        gain = min(0.16 / rms, 0.92 / max(float(np.max(np.abs(samples))), 1e-4))
        samples = np.tanh(samples * gain * 1.05) * 0.95
    fade = min(int(rate * 0.004), samples.size // 4)
    if fade > 1:
        ramp = np.linspace(0.0, 1.0, fade, dtype=np.float32)
        samples[:fade] *= ramp
        samples[-fade:] *= ramp[::-1]
    pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2")
    parts = []
    start = 0
    while start < pcm.size:
        end = pcm.size
        if req.get("shortClips") and end - start > int(rate * 1.2):
            left = start + int(rate * 0.8)
            right = min(pcm.size, start + int(rate * 1.2))
            window = pcm[left:right].astype(np.float32)
            if window.size >= 64:
                energy = np.convolve(np.abs(window), np.ones(64, dtype=np.float32), mode="valid")
                end = left + int(np.argmin(energy)) + 32
            else:
                end = right
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wav:
            wav.setparams((1, 2, rate, 0, "NONE", "not compressed"))
            wav.writeframes(pcm[start:end].tobytes())
        clip = {
            "base64": base64.b64encode(buf.getvalue()).decode("ascii"),
            "seconds": round((end - start) / rate, 4),
            "mimeType": "audio/wav",
        }
        if fallback:
            clip["fallback"] = True
        parts.append(clip)
        start = end
    return parts

def send_response(payload: dict):
    line = json.dumps(payload, separators=(",", ":"))
    with write_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()

async def warmup_edge():
    if edge_tts is None:
        return
    async def prime(sample: str, voice_name: str):
        try:
            await asyncio.wait_for(
                _edge_stream_once(sample, voice_name, "+0%", get_edge_connector()),
                timeout=6.0,
            )
        except Exception:
            pass
    await asyncio.gather(
        prime("就绪", EDGE_VOICES_ZH["ava"]),
        prime("Ready.", EDGE_VOICES_EN["ava"]),
    )

async def handle_request(envelope: dict):
    if "config" in envelope and isinstance(envelope["config"], dict):
        cfg = envelope["config"]
        runtime_config["googleCloudApiKey"] = str(cfg.get("googleCloudApiKey") or "").strip()
        runtime_config["geminiApiKey"] = str(cfg.get("geminiApiKey") or "").strip()
        runtime_config["geminiModel"] = str(cfg.get("geminiModel") or "gemini-3.8-flash-tts").strip() or "gemini-3.8-flash-tts"
        runtime_config["openaiTtsBaseUrl"] = str(cfg.get("openaiTtsBaseUrl") or "").strip()
        runtime_config["openaiTtsApiKey"] = str(cfg.get("openaiTtsApiKey") or "").strip()
        runtime_config["openaiTtsFishModel"] = str(cfg.get("openaiTtsFishModel") or "s3-pro").strip() or "s3-pro"
        runtime_config["openaiTtsFishVoice"] = str(cfg.get("openaiTtsFishVoice") or "").strip()
        runtime_config["openaiTtsElevenModel"] = str(cfg.get("openaiTtsElevenModel") or "eleven-v4-turbo").strip() or "eleven-v4-turbo"
        runtime_config["openaiTtsElevenVoice"] = str(cfg.get("openaiTtsElevenVoice") or "EXAVITQu4vr4xnSDxMaL").strip() or "EXAVITQu4vr4xnSDxMaL"
        runtime_config["openaiTtsCustomModel"] = str(cfg.get("openaiTtsCustomModel") or "").strip()
        runtime_config["openaiTtsCustomVoice"] = str(cfg.get("openaiTtsCustomVoice") or "").strip()
        return
    if envelope.get("warmup"):
        await warmup_edge()
        return
    req_id = envelope.get("reqId")
    req = envelope.get("input", envelope)
    started = False
    def emit(clips):
        nonlocal started
        started = True
        send_response({"reqId": req_id, "parts": clips, "partial": True})

    stream = emit if envelope.get("stream") else None
    voice = req.get("voice", "ava")
    strict = bool(req.get("strict"))
    try:
        if voice in GOOGLE_VOICES:
            gcp_key = runtime_config["googleCloudApiKey"]
            gem_key = runtime_config["geminiApiKey"]
            gem_model = runtime_config["geminiModel"]
            doc_lang = req.get("docLang") or ("zh" if classify_language(req.get("text", "")) == "zh" else "en")
            last_google_err = None
            parts = None
            # 1. If user saved a Vertex AI Auth Key (AQ. bound to Agent Platform API in GCP), use $300-credit Vertex Gemini TTS first!
            if gcp_key.startswith("AQ."):
                try:
                    parts = await asyncio.wait_for(render_gemini(req, gcp_key, gem_model, vertex=True, emit=stream), timeout=22.0)
                except Exception as exc:
                    if started:
                        raise
                    last_google_err = exc
            # 2. Next prefer direct Gemini TTS API (3.8 -> 3.8-lite -> 3.1 -> 2.5-flash -> 2.5-pro, true human LLM prosody).
            if parts is None and gem_key:
                try:
                    parts = await asyncio.wait_for(render_gemini(req, gem_key, gem_model, vertex=False, emit=stream), timeout=60.0 if stream else 22.0)
                except Exception as exc:
                    if started:
                        raise
                    last_google_err = exc
            # 3. For English-dominant documents, Google Cloud Chirp 3: HD (24kHz lossless WAV, 1M free chars/mo) is crisp and consistent;
            #    for Chinese-dominant documents, never switch mid-reply to English/Mandarin Chirp 3 HD — fall back cleanly to one native Edge voice.
            if parts is None and gcp_key and not gcp_key.startswith("AQ.") and doc_lang == "en":
                try:
                    parts = await asyncio.wait_for(render_google_cloud(req, gcp_key), timeout=18.0)
                except Exception as exc:
                    last_google_err = exc
            if parts is None:
                if strict:
                    if not gcp_key and not gem_key:
                        raise RuntimeError("No Google API key configured. Paste a Google Cloud TTS or Gemini API key above and click Save first.")
                    raise RuntimeError(str(last_google_err) if last_google_err else "Google TTS request failed.")
                is_quota = last_google_err is not None and ("429" in str(last_google_err) or "quota" in str(last_google_err).lower())
                reason = (
                    "Add a Google Cloud or Gemini API key in Settings → Plugins → Read Aloud to use Google HD voices (using Edge fallback)."
                    if not gcp_key and not gem_key
                    else (
                        "Gemini free-tier daily quota reached (~50 req/day, resets midnight PT) — using consistent Edge voice."
                        if is_quota
                        else "Google HD voice unavailable — using consistent Edge voice."
                    )
                )
                edge_req = {**req, "voice": GOOGLE_EDGE_FALLBACK.get(voice, "ava"), "docLang": doc_lang}
                try:
                    parts = await asyncio.wait_for(render_edge(edge_req), timeout=14.0)
                except Exception:
                    parts = await asyncio.to_thread(render_local_sync, req, True)
                    reason = (
                        "Add a Google API key in Settings → Plugins → Read Aloud (network unavailable — using Kokoro Offline)."
                        if not gcp_key and not gem_key
                        else "Network unavailable — switched to Kokoro Offline voice."
                    )
                for c in parts:
                    c["fallback"] = True
                    c["fallbackReason"] = reason
        elif voice in OPENAI_TTS_VOICES:
            doc_lang = req.get("docLang") or ("zh" if classify_language(req.get("text", "")) == "zh" else "en")
            try:
                parts = await asyncio.wait_for(render_openai_tts(req), timeout=26.0)
            except Exception as exc:
                if strict:
                    raise
                err_msg = str(exc)
                status = getattr(exc, "http_status", None)
                if "model is not configured" in err_msg.lower():
                    reason = "Set a custom OpenAI-compatible TTS model in Settings → Plugins → Read Aloud (using Edge fallback)."
                elif "not configured" in err_msg.lower() or "api key is required" in err_msg.lower():
                    reason = "Configure an OpenAI-compatible TTS endpoint and key in Settings → Plugins → Read Aloud (using Edge fallback)."
                elif status in (402, 429) or re.search(r"quota|billing|insufficient|credit|balance", err_msg, re.I):
                    reason = "OpenAI-compatible TTS quota or billing limit reached — using Edge fallback."
                else:
                    reason = "OpenAI-compatible TTS unavailable — using Edge fallback."
                edge_req = {**req, "voice": OPENAI_TTS_EDGE_FALLBACK.get(voice, "ava"), "docLang": doc_lang}
                try:
                    parts = await asyncio.wait_for(render_edge(edge_req), timeout=14.0)
                except Exception:
                    parts = await asyncio.to_thread(render_local_sync, req, True)
                    reason = "Network unavailable — switched to Kokoro Offline voice."
                for c in parts:
                    c["fallback"] = True
                    c["fallbackReason"] = reason
        elif voice in EDGE_VOICES:
            try:
                parts = await asyncio.wait_for(render_edge(req), timeout=14.0)
            except Exception:
                parts = await asyncio.to_thread(render_local_sync, req, True)
                for c in parts:
                    c["fallbackReason"] = "Network unavailable — switched to Kokoro Offline voice."
        else:
            parts = await asyncio.to_thread(render_local_sync, req, False)
        send_response({"reqId": req_id, "parts": parts})
    except FileNotFoundError:
        send_response({"reqId": req_id, "error": "Local voice model files are missing. Check your models directory."})
    except Exception as exc:
        detail = str(exc).strip() or ("Request timed out." if isinstance(exc, TimeoutError) else type(exc).__name__)
        msg = detail if strict else "Couldn't synthesize this passage. Retry or skip ahead."
        send_response({"reqId": req_id, "error": msg, "kind": type(exc).__name__})

async def main():
    loop = asyncio.get_running_loop()
    tasks = {}
    sem = asyncio.Semaphore(10)

    async def bounded(envelope):
        async with sem:
            await handle_request(envelope)

    def read_line():
        return sys.stdin.readline()

    while True:
        line = await loop.run_in_executor(None, read_line)
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            envelope = json.loads(line)
        except Exception:
            continue
        if "config" in envelope and isinstance(envelope["config"], dict):
            await handle_request(envelope)
            continue
        if "cancel" in envelope:
            task = tasks.get(envelope["cancel"])
            if task:
                task.cancel()
            continue
        task = asyncio.create_task(bounded(envelope))
        key = envelope.get("reqId", task)
        tasks[key] = task
        task.add_done_callback(lambda _, key=key: tasks.pop(key, None))

    if tasks:
        await asyncio.gather(*tasks.values(), return_exceptions=True)
    if edge_connector is not None:
        await edge_connector.close()
    if google_session is not None and not google_session.closed:
        await google_session.close()
    if openai_tts_session is not None and not openai_tts_session.closed:
        await openai_tts_session.close()

asyncio.run(main())
`;
