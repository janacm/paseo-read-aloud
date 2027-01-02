import type { RpcInput } from "@getpaseo/plugin";
import { spawnProcess } from "@getpaseo/plugin/server";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import {
  audio,
  DEFAULT_ELEVENLABS_TTS_MODEL,
  DEFAULT_ELEVENLABS_VOICE_ID,
  DEFAULT_FISH_TTS_MODEL,
  SpeechBuffer,
  type AudioParts,
  type speakRpc,
} from "../shared/reader";
import { worker } from "./worker";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function validateOpenAiSpeechUrl(rawUrl: string): {
  endpoint: string;
  hostname: string;
  isLoopback: boolean;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("OpenAI-compatible TTS base URL is not configured.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid OpenAI-compatible TTS base URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("TTS base URL must use https:// (or http:// for loopback addresses).");
  }
  if (parsed.username || parsed.password) {
    throw new Error("TTS base URL must not contain embedded credentials.");
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  if (parsed.protocol === "http:" && !isLoopback) {
    throw new Error(
      "Remote TTS endpoints must use https://. Plain http:// is allowed only for localhost/127.0.0.1/[::1].",
    );
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = cleanPath.endsWith("/audio/speech")
    ? cleanPath
    : `${cleanPath}/audio/speech`;
  return {
    endpoint: parsed.toString(),
    hostname,
    isLoopback,
  };
}

function ensureWorkerScriptPath(): string {
  const hash = createHash("sha256").update(worker).digest("hex").slice(0, 16);
  const filePath = join(tmpdir(), `paseo-read-aloud-worker-${hash}.py`);
  if (!existsSync(filePath)) {
    const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, worker, "utf8");
    try {
      renameSync(tmp, filePath);
    } catch {
      if (!existsSync(filePath)) writeFileSync(filePath, worker, "utf8");
    }
  }
  return filePath;
}

type Request = RpcInput<typeof speakRpc>;
type Pending = {
  id: number;
  buffer: SpeechBuffer;
  readers: number;
  timer: ReturnType<typeof setTimeout>;
  cacheKey?: string;
};

export interface SpeechConfig {
  googleCloudApiKey: string;
  geminiApiKey: string;
  geminiModel: string;
  openaiTtsBaseUrl: string;
  openaiTtsApiKey: string;
  openaiTtsFishModel: string;
  openaiTtsFishVoice: string;
  openaiTtsElevenModel: string;
  openaiTtsElevenVoice: string;
  openaiTtsCustomModel: string;
  openaiTtsCustomVoice: string;
}

export class Speech {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<number, Pending>();
  private inflight = new Map<string, Pending>();
  private cache = new Map<string, SpeechBuffer>();
  private nextId = 1;
  private config: SpeechConfig = {
    googleCloudApiKey: "",
    geminiApiKey: "",
    geminiModel: "gemini-3.8-flash-tts",
    openaiTtsBaseUrl: "",
    openaiTtsApiKey: "",
    openaiTtsFishModel: DEFAULT_FISH_TTS_MODEL,
    openaiTtsFishVoice: "",
    openaiTtsElevenModel: DEFAULT_ELEVENLABS_TTS_MODEL,
    openaiTtsElevenVoice: DEFAULT_ELEVENLABS_VOICE_ID,
    openaiTtsCustomModel: "",
    openaiTtsCustomVoice: "",
  };
  private configVersion = 0;

  constructor(private readonly modelDir: string) {}

  /** Update provider keys in-place without exposing secrets in argv or logs. */
  configure(next: Partial<SpeechConfig>) {
    const merged: SpeechConfig = {
      googleCloudApiKey: (next.googleCloudApiKey ?? this.config.googleCloudApiKey).trim(),
      geminiApiKey: (next.geminiApiKey ?? this.config.geminiApiKey).trim(),
      geminiModel: (next.geminiModel ?? this.config.geminiModel).trim() || "gemini-3.8-flash-tts",
      openaiTtsBaseUrl: (next.openaiTtsBaseUrl ?? this.config.openaiTtsBaseUrl).trim(),
      openaiTtsApiKey: (next.openaiTtsApiKey ?? this.config.openaiTtsApiKey).trim(),
      openaiTtsFishModel:
        (next.openaiTtsFishModel ?? this.config.openaiTtsFishModel).trim() || DEFAULT_FISH_TTS_MODEL,
      openaiTtsFishVoice: (next.openaiTtsFishVoice ?? this.config.openaiTtsFishVoice).trim(),
      openaiTtsElevenModel:
        (next.openaiTtsElevenModel ?? this.config.openaiTtsElevenModel).trim() ||
        DEFAULT_ELEVENLABS_TTS_MODEL,
      openaiTtsElevenVoice:
        (next.openaiTtsElevenVoice ?? this.config.openaiTtsElevenVoice).trim() ||
        DEFAULT_ELEVENLABS_VOICE_ID,
      openaiTtsCustomModel: (next.openaiTtsCustomModel ?? this.config.openaiTtsCustomModel).trim(),
      openaiTtsCustomVoice: (next.openaiTtsCustomVoice ?? this.config.openaiTtsCustomVoice).trim(),
    };
    const unchanged = (Object.keys(merged) as Array<keyof SpeechConfig>).every(
      (key) => merged[key] === this.config[key],
    );
    if (unchanged) {
      return;
    }
    this.config = merged;
    this.configVersion++;
    this.cache.clear();
    if (this.child) {
      try {
        this.child.stdin.write(JSON.stringify({ config: this.config }) + "\n");
      } catch {
        // Worker will receive config on next start.
      }
    }
  }

  /** Pre-spawn lightweight Python worker and prime DNS/TLS connection so first click starts fast. */
  warmup() {
    try {
      const child = this.child ?? this.start();
      child.stdin.write(JSON.stringify({ warmup: true }) + "\n");
    } catch {
      // Non-fatal; will start on demand.
    }
  }

  private cacheKey(input: Request) {
    return `${this.configVersion}|${input.voice}|${input.speed}|${input.shortClips ? 1 : 0}|${input.docLang ?? ""}|${input.preferredModel ?? ""}|${input.text}`;
  }

  async speak(input: Request): Promise<AudioParts> {
    const buffer = this.request(input);
    await buffer.wait();
    if (buffer.error) throw buffer.error;
    return buffer.clips;
  }

  request(input: Request, signal?: AbortSignal) {
    const key = `${signal ? "stream" : "file"}|${this.cacheKey(input)}`;
    if (!input.strict) {
      const cached = this.cache.get(key);
      if (cached) {
        this.cache.delete(key);
        this.cache.set(key, cached);
        return cached;
      }
    }
    const job = input.strict ? this.submit(input, !!signal)
      : this.inflight.get(key) ?? this.submit(input, !!signal, key);
    if (signal) {
      job.readers++;
      const release = () => {
        if (--job.readers === 0 && !job.buffer.finished) {
          this.finish(job, new Error("Reading stopped."));
        }
      };
      if (signal.aborted) release();
      else {
        signal.addEventListener("abort", release, { once: true });
        void job.buffer.wait().then(() => signal.removeEventListener("abort", release));
      }
    }
    return job.buffer;
  }

  private submit(input: Request, stream: boolean, cacheKey?: string) {
    if (this.pending.size >= 32) {
      throw new Error("Too many speech requests in flight. Please try again in a moment.");
    }
    const child = this.child ?? this.start();
    const id = this.nextId++;
    const timer = setTimeout(() => {
      this.finish(job, new Error("Speech synthesis timed out. Please try again."));
    }, stream ? 15_000 : 28_000);
    const job: Pending = { id, buffer: new SpeechBuffer(), readers: 0, timer, cacheKey };
    this.pending.set(id, job);
    if (cacheKey) this.inflight.set(cacheKey, job);
    child.stdin.write(JSON.stringify({ reqId: id, input, stream }) + "\n");
    return job;
  }

  private finish(job: Pending, error?: Error) {
    if (!this.pending.delete(job.id)) return;
    clearTimeout(job.timer);
    const { buffer, cacheKey } = job;
    buffer.finish(error);
    if (error && this.child?.stdin.writable) {
      this.child.stdin.write(JSON.stringify({ cancel: job.id }) + "\n");
    }
    if (!cacheKey) return;
    this.inflight.delete(cacheKey);
    if (!buffer.error && !buffer.clips.some(c => c.fallback)) {
      this.cache.set(cacheKey, buffer);
      if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value!);
    }
  }

  private start() {
    const workerScriptPath = ensureWorkerScriptPath();
    const child = spawnProcess(
      process.platform === "win32" ? "python.exe" : "python3",
      ["-I", "-u", "-X", "utf8", workerScriptPath, this.modelDir],
      { stdio: "pipe", shell: false, windowsHide: true },
    );
    this.child = child;
    try {
      child.stdin.write(JSON.stringify({ config: this.config }) + "\n");
    } catch {
      // Handled by error listener below.
    }
    const fail = () => {
      if (this.child === child) {
        this.close(new Error("Speech worker exited unexpectedly. Check your Python environment."));
      }
    };
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("close", fail);
    // Native diagnostics can include input text; keep reply text out of plugin logs.
    child.stderr.resume();
    createInterface({ input: child.stdout }).on("line", (line) => {
      if (this.child !== child) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || !("reqId" in parsed)) return;
      const msg = parsed as { reqId: number; parts?: unknown; error?: unknown; partial?: boolean };
      const entry = this.pending.get(msg.reqId);
      if (!entry) return;
      if (typeof msg.error === "string") {
        this.finish(entry, new Error(msg.error));
      } else {
        const result = audio.safeParse(msg.parts);
        if (!result.success) {
          this.finish(entry, new Error("Speech service returned invalid audio."));
          return;
        }
        entry.buffer.append(result.data);
        if (msg.partial) entry.timer.refresh();
        else this.finish(entry);
      }
    });
    return child;
  }

  close(error = new Error("Read Aloud service closed.")) {
    const child = this.child;
    this.child = undefined;
    child?.kill();
    for (const entry of this.pending.values()) this.finish(entry, error);
  }
}
