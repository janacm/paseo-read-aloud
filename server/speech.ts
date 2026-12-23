import type { RpcInput } from "@getpaseo/plugin";
import { spawnProcess } from "@getpaseo/plugin/server";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { audio, type AudioParts, type speakRpc } from "../shared/reader";
import { worker } from "./worker";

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
  resolve(parts: AudioParts): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
  cacheKey: string;
};

export interface SpeechConfig {
  googleCloudApiKey: string;
  geminiApiKey: string;
  geminiModel: string;
}

export class Speech {
  private child?: ChildProcessWithoutNullStreams;
  private pending = new Map<number, Pending>();
  private inflight = new Map<string, Promise<AudioParts>>();
  private cache = new Map<string, AudioParts>();
  private nextId = 1;
  private config: SpeechConfig = {
    googleCloudApiKey: "",
    geminiApiKey: "",
    geminiModel: "gemini-3.8-flash-tts",
  };
  private configVersion = 0;

  constructor(private readonly modelDir: string) {}

  /** Update provider keys in-place without exposing secrets in argv or logs. */
  configure(next: Partial<SpeechConfig>) {
    const merged: SpeechConfig = {
      googleCloudApiKey: (next.googleCloudApiKey ?? this.config.googleCloudApiKey).trim(),
      geminiApiKey: (next.geminiApiKey ?? this.config.geminiApiKey).trim(),
      geminiModel: (next.geminiModel ?? this.config.geminiModel).trim() || "gemini-3.8-flash-tts",
    };
    if (
      merged.googleCloudApiKey === this.config.googleCloudApiKey &&
      merged.geminiApiKey === this.config.geminiApiKey &&
      merged.geminiModel === this.config.geminiModel
    ) {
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

  speak(input: Request): Promise<AudioParts> {
    const key = this.cacheKey(input);
    if (!input.strict) {
      const cached = this.cache.get(key);
      if (cached) {
        this.cache.delete(key);
        this.cache.set(key, cached);
        return Promise.resolve(cached);
      }
      const existing = this.inflight.get(key);
      if (existing) return existing;
    }
    if (this.pending.size >= 32) {
      return Promise.reject(new Error("Too many speech requests in flight. Please try again in a moment."));
    }
    const promise = new Promise<AudioParts>((resolve, reject) => {
      const reqId = this.nextId++;
      try {
        const child = this.child ?? this.start();
        const timer = setTimeout(() => {
          const entry = this.pending.get(reqId);
          if (!entry) return;
          this.pending.delete(reqId);
          entry.reject(new Error("Speech synthesis timed out. Please try again."));
        }, 28_000);
        this.pending.set(reqId, { resolve, reject, timer, cacheKey: key });
        child.stdin.write(JSON.stringify({ reqId, input }) + "\n");
      } catch (error) {
        reject(error instanceof Error ? error : new Error("Unable to start speech service."));
      }
    }).finally(() => {
      if (!input.strict && this.inflight.get(key) === promise) this.inflight.delete(key);
    });
    if (!input.strict) this.inflight.set(key, promise);
    return promise;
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
      const msg = parsed as { reqId: number; parts?: unknown; error?: unknown };
      const entry = this.pending.get(msg.reqId);
      if (!entry) return;
      this.pending.delete(msg.reqId);
      clearTimeout(entry.timer);
      if (typeof msg.error === "string") {
        entry.reject(new Error(msg.error));
      } else {
        try {
          const clips = audio.parse(msg.parts);
          if (!clips.some((c) => c.fallback)) {
            this.cache.set(entry.cacheKey, clips);
            if (this.cache.size > 128) {
              const oldest = this.cache.keys().next().value;
              if (oldest !== undefined) this.cache.delete(oldest);
            }
          }
          entry.resolve(clips);
        } catch {
          entry.reject(new Error("Speech service returned invalid audio."));
        }
      }
    });
    return child;
  }

  close(error = new Error("Read Aloud service closed.")) {
    const child = this.child;
    this.child = undefined;
    child?.kill();
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }
}
