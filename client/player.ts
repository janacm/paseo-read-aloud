import type { PluginClientContext } from "@getpaseo/plugin/client";
import { initialBookmark, progressRpc, speakRpc, type AudioParts, type Bookmark } from "../shared/reader";
import { locate, prepare, type Article } from "./article";

export interface Reply {
  id: string;
  agent: string;
  text: string;
}

export interface Reading extends Bookmark {
  id: string;
  agent: string;
  article: Article;
  phase: "loading" | "playing" | "paused" | "done" | "error";
  provider?: string;
  error?: string;
  warning?: string;
}

export type ClipOutput = (clip: AudioParts[number], offset: number, speed: number) => {
  done: Promise<void>;
  position(): number;
  setSpeed?(speed: number): void;
  stop(): void;
};

export const isRunning = (r: Reading) => r.phase === "playing" || r.phase === "loading";
const clamp = (x: number) => Math.max(0, Math.min(1, x));
const isGoogleVoiceId = (voice: string) =>
  voice === "aoede" || voice === "sulafat" || voice === "leda" || voice === "umbriel";
type DocLang = "zh" | "en";

export function detectArticleLang(article: Article): DocLang {
  const sample = article.passages.slice(0, 12).map((p) => p.text).join(" ");
  const cjk = (sample.match(/[\u3400-\u9fff]/g) ?? []).length;
  const latin = (sample.match(/[A-Za-z]/g) ?? []).length;
  if (cjk === 0) return "en";
  return latin >= 30 && latin >= cjk * 5 ? "en" : "zh";
}

export interface SpeechBatch {
  text: string;
  start: number;
  end: number;
  lastIndex: number;
}

/**
 * For metered LLM voices (Google HD), keep the starting passage alone for fast playback start,
 * then merge up to 5 adjacent passages (~520 chars) within the same chapter to cut API requests 4-5x
 * and keep voice timbre & prosody completely consistent.
 */
export function buildSpeechBatches(article: Article, first: number, batchSubsequent: boolean): SpeechBatch[] {
  const batches: SpeechBatch[] = [];
  const list = article.passages;
  let i = first;
  while (i < list.length) {
    const startPart = list[i];
    if (!batchSubsequent || i === first) {
      batches.push({ text: startPart.text, start: startPart.start, end: startPart.end, lastIndex: i });
      i++;
      continue;
    }
    let endIdx = i;
    let combined = startPart.text;
    while (endIdx + 1 < list.length && endIdx - i + 1 < 5) {
      const nextPart = list[endIdx + 1];
      if (nextPart.chapter !== startPart.chapter) break;
      const sep = /[\u3400-\u9fff]$/.test(combined) ? "\n" : " ";
      if (combined.length + sep.length + nextPart.text.length > 520) break;
      combined += sep + nextPart.text;
      endIdx++;
    }
    batches.push({
      text: combined,
      start: startPart.start,
      end: list[endIdx].end,
      lastIndex: endIdx,
    });
    i = endIdx + 1;
  }
  return batches;
}
type Result = { clips: AudioParts } | { error: unknown };

export interface PillPresentation {
  icon: "Volume2" | "Headphones";
  label: string;
  title: string;
  active: boolean;
}

export interface SidebarPresentation {
  icon: "Volume2" | "Headphones";
  label: string;
  running: boolean;
}

export function pillPresentation(reading: Reading | null, agentId: string): PillPresentation | null {
  if (!reading) return null;
  const running = isRunning(reading);
  const pct = Math.round(reading.fraction * 100);
  if (reading.agent === agentId) {
    return {
      icon: running ? "Volume2" : "Headphones",
      label: running ? `Reading ${pct}%` : reading.phase === "done" ? "Finished" : `Read Aloud ${pct}%`,
      title: "Read Aloud: control playback or pick another reply",
      active: running,
    };
  }
  if (running) {
    return {
      icon: "Volume2",
      label: `Playing ${pct}%`,
      title: "Read Aloud: playing from another chat — click to pause, stop, or jump back",
      active: true,
    };
  }
  return null;
}

export function sidebarPresentation(reading: Reading | null): SidebarPresentation | null {
  if (!reading) return null;
  const running = isRunning(reading);
  const pct = Math.round(reading.fraction * 100);
  return {
    icon: running ? "Volume2" : "Headphones",
    label: running ? `Reading · ${pct}%` : reading.phase === "done" ? "Read Aloud · Done" : `Paused · ${pct}%`,
    running,
  };
}

export function initialPopupMode(reading: Reading | null, agentId: string): "player" | "history" {
  return reading && (reading.agent === agentId || isRunning(reading)) ? "player" : "history";
}

export function agentDeepLink(hostId: string, agentId: string): string | null {
  const h = hostId.trim();
  const a = agentId.trim();
  if (!h || !a) return null;
  return `paseo://h/${encodeURIComponent(h)}/agent/${encodeURIComponent(a)}`;
}

// One player for the whole client, independent of virtualized chat rows and popovers.
export class Player {
  private current: Reading | null = null;
  private listeners = new Set<() => void>();
  private revision = 0;
  private clip?: ReturnType<ClipOutput>;
  private pendingNative?: Promise<void>;
  private cache = new Map<string, Promise<Result>>();
  private prewarmed = new Set<string>();
  private defaults: Pick<Bookmark, "voice" | "speed"> = {
    voice: initialBookmark.voice,
    speed: initialBookmark.speed,
  };
  private lastSave = 0;
  private loadingBookmark = false;

  constructor(private client: Pick<PluginClientContext, "playAudio" | "rpc">,
              private output?: ClipOutput,
              private onStopAll?: () => void,
              private prepareClip?: (clip: AudioParts[number]) => void) {}

  snapshot = () => this.current;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private set(next: Reading | null) {
    this.current = next;
    for (const notify of this.listeners) notify();
  }

  private save() {
    const r = this.current;
    if (!r || this.loadingBookmark || !r.article.seconds) return;
    this.lastSave = Date.now();
    const { id, speed, voice, fraction } = r;
    this.defaults = { voice, speed };
    void this.client.rpc(progressRpc, {
      id, save: { fraction: fraction >= 1 ? 0 : fraction, voice, speed },
    }).catch(() => {
      if (this.current?.id === id) {
        this.set({ ...this.current, warning: "Progress couldn't be saved. Check your host connection." });
      }
    });
  }

  private interrupt() {
    this.revision++;
    this.loadingBookmark = false;
    this.clip?.stop();
    this.clip = undefined;
    this.onStopAll?.();
  }

  private fetchAudio(
    text: string,
    voice: Bookmark["voice"],
    speed: Bookmark["speed"],
    docLang?: DocLang,
    preferredModel?: string,
  ) {
    // Desktop adjusts playbackRate natively (supports 0.8x-3x live at 0ms), so synthesize canonical 1x audio.
    const synthSpeed: Bookmark["speed"] = this.output ? 1 : speed;
    const key = `${synthSpeed}:${voice}:${docLang ?? ""}:${preferredModel ?? ""}:${text}`;
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const request = this.client.rpc(speakRpc, {
      text,
      speed: synthSpeed,
      voice,
      shortClips: !this.output,
      ...(docLang ? { docLang } : {}),
      ...(preferredModel ? { preferredModel } : {}),
    }).then<Result, Result>(
      clips => ({ clips }),
      error => {
        if (this.cache.get(key) === request) this.cache.delete(key);
        return { error };
      },
    );
    this.cache.set(key, request);
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
    return request;
  }

  /** Silently warm up passages 0 & 1 on hover/press-in for free Edge/Local voices (skip metered Google voices). */
  prewarm = (reply: Reply) => {
    if (isGoogleVoiceId(this.defaults.voice)) return;
    if (this.current?.id === reply.id || this.prewarmed.has(reply.id)) return;
    const article = prepare(reply.text);
    const docLang = detectArticleLang(article);
    const first = article.passages[0]?.text;
    if (!first) return;
    this.prewarmed.add(reply.id);
    if (this.prewarmed.size > 24) this.prewarmed.delete(this.prewarmed.values().next().value!);
    void this.fetchAudio(first, this.defaults.voice, this.defaults.speed, docLang).then(res => {
      if ("clips" in res && res.clips[0]) this.prepareClip?.(res.clips[0]);
    });
    const second = article.passages[1]?.text;
    if (second) void this.fetchAudio(second, this.defaults.voice, this.defaults.speed, docLang);
  };

  close = () => {
    this.save();
    this.interrupt();
    this.set(null);
  };

  select = async ({ agent, id, text }: Reply) => {
    this.close();
    const article = prepare(text);
    const docLang = detectArticleLang(article);
    const base = { fraction: 0, ...this.defaults, id, agent, article };
    if (!article.seconds) {
      this.set({ ...base, phase: "error", error: "No readable text found (links and code blocks were skipped)." });
      return;
    }
    const revision = this.revision;
    this.loadingBookmark = true;
    this.set({ ...base, phase: "loading" });
    // Start synthesizing passage 0 immediately in parallel with progressRpc (zero serial wait).
    if (article.passages[0]) {
      void this.fetchAudio(article.passages[0].text, this.defaults.voice, this.defaults.speed, docLang);
    }
    let saved: Bookmark = { fraction: 0, ...this.defaults };
    let warning: string | undefined;
    try {
      saved = await this.client.rpc(progressRpc, { id });
      this.defaults = { voice: saved.voice, speed: saved.speed };
    } catch {
      warning = "Couldn't restore previous progress; starting from the beginning.";
    }
    if (revision !== this.revision) return;
    this.loadingBookmark = false;
    this.play({ ...base, ...saved, phase: "loading", warning });
  };

  pause = () => {
    if (!this.current || !isRunning(this.current)) return;
    this.save();
    this.interrupt();
    this.set({ ...this.current, phase: "paused" });
  };

  toggle = () => {
    const r = this.current;
    if (!r || !r.article.seconds) return;
    if (isRunning(r)) this.pause();
    else this.play({ ...r, fraction: r.fraction >= 1 ? 0 : r.fraction });
  };

  seek = (fraction: number, resume: boolean) => {
    if (!this.current || !this.current.article.seconds || !Number.isFinite(fraction)) return;
    this.interrupt();
    const next = { ...this.current, fraction: clamp(fraction), error: undefined };
    this.set({ ...next, phase: next.fraction === 1 ? "done" : "paused" });
    this.save();
    if (resume && next.fraction < 1) this.play(next);
  };

  /** Jump by listening-time seconds (scaled by current playback speed so displayed time shifts by exact deltaSeconds). */
  skip = (deltaSeconds: number) => {
    const r = this.current;
    if (!r || !r.article.seconds || !Number.isFinite(deltaSeconds)) return;
    const delta = (deltaSeconds * r.speed) / r.article.seconds;
    this.seek(r.fraction + delta, isRunning(r));
  };

  configure = (update: Partial<Pick<Bookmark, "speed" | "voice">>) => {
    const r = this.current;
    if (!r) return;
    const next = { ...r, ...update };
    this.defaults = { voice: next.voice, speed: next.speed };
    const voiceChanged = update.voice !== undefined && update.voice !== r.voice;
    const speedChanged = update.speed !== undefined && update.speed !== r.speed;
    if (!voiceChanged && speedChanged && this.output) {
      // Live 0ms speed switch on desktop without restarting or re-synthesizing.
      this.clip?.setSpeed?.(next.speed);
      this.set(next);
      this.save();
      return;
    }
    if (isRunning(r)) this.play(next);
    else this.set(next);
    this.save();
  };

  private loadBatch(r: Reading, text: string, docLang: DocLang, preferredModel?: string) {
    return this.fetchAudio(text, r.voice, r.speed, docLang, preferredModel);
  }

  private play(r: Reading) {
    this.interrupt();
    const revision = this.revision;
    this.set({ ...r, phase: "loading", error: undefined });
    void this.read(r, revision).catch(error => {
      if (revision !== this.revision || !this.current) return;
      this.cache.clear();
      this.set({ ...this.current, phase: "error",
        error: error instanceof Error ? error.message : "Playback failed. Please try again." });
    });
  }

  private async read(r: Reading, revision: number) {
    const { article } = r;
    const docLang = detectArticleLang(article);
    const first = locate(article, r.fraction);
    const isGoogleVoice = isGoogleVoiceId(r.voice);
    const batches = buildSpeechBatches(article, first, isGoogleVoice);
    const lookahead = isGoogleVoice ? 1 : 5;
    let lockedModel: string | undefined;

    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi];
      // For Google HD, wait for batch 0 to resolve its active model before prefetching batch 1 so the entire reply locks to one model.
      const pending = this.loadBatch(r, batch.text, docLang, lockedModel);
      if (!isGoogleVoice) {
        for (let look = 1; look <= lookahead && bi + look < batches.length; look++) {
          const nextReq = this.loadBatch(r, batches[bi + look].text, docLang, lockedModel);
          if (look === 1 && this.prepareClip) {
            void nextReq.then(res => {
              if (revision === this.revision && "clips" in res && res.clips[0]) {
                this.prepareClip?.(res.clips[0]);
              }
            });
          }
        }
      }
      const result = await pending;
      if (revision !== this.revision) return;
      if ("error" in result) throw result.error;
      const { clips } = result;
      const returnedModel = clips.find(c => c.model)?.model;
      if (isGoogleVoice && returnedModel && !lockedModel) {
        lockedModel = returnedModel;
      }
      // Now that batch bi is ready (and lockedModel is known), prefetch the next batch while batch bi plays!
      if (isGoogleVoice && bi + 1 < batches.length) {
        const nextReq = this.loadBatch(r, batches[bi + 1].text, docLang, lockedModel);
        if (this.prepareClip) {
          void nextReq.then(res => {
            if (revision === this.revision && "clips" in res && res.clips[0]) {
              this.prepareClip?.(res.clips[0]);
            }
          });
        }
      }
      const fallbackClip = clips.find(c => c.fallback);
      const activeProvider = clips.find(c => c.provider)?.provider;
      if (this.current) {
        const fallbackMsg =
          fallbackClip?.fallbackReason || "Network unavailable — switched to Kokoro Offline voice.";
        let nextWarning = this.current.warning;
        if (fallbackClip) {
          nextWarning = fallbackMsg;
        } else if (nextWarning && !nextWarning.startsWith("Progress")) {
          nextWarning = undefined;
        }
        const nextProvider = fallbackClip ? "Fallback" : activeProvider;
        if (nextWarning !== this.current.warning || nextProvider !== this.current.provider) {
          this.set({ ...this.current, warning: nextWarning, provider: nextProvider });
        }
      }
      const duration = clips.reduce((sum, c) => sum + c.seconds, 0);
      const scale = (batch.end - batch.start) / duration;
      const seek = bi === 0 ? Math.max(0, (article.seconds * r.fraction - batch.start) / scale) : 0;
      let elapsed = 0;
      for (let ci = 0; ci < clips.length; ci++) {
        const clip = clips[ci];
        if (elapsed + clip.seconds <= seek) { elapsed += clip.seconds; continue; }
        if (this.prepareClip && ci + 1 < clips.length) this.prepareClip(clips[ci + 1]);
        if (this.pendingNative) await this.pendingNative;
        if (revision !== this.revision) return;
        const start = Date.now();
        const activeSpeed = this.current?.speed ?? r.speed;
        const playback = this.output ? this.output(clip, Math.max(0, seek - elapsed), activeSpeed) : {
          done: this.client.playAudio({ base64: clip.base64, mimeType: clip.mimeType || "audio/wav" }),
          position: () => (Date.now() - start) / 1000,
          stop: () => {}, // Native clip plays to end (short phrase).
        };
        this.clip = playback;
        if (!this.output) this.pendingNative = playback.done.then(() => {}, () => {});
        const tick = () => {
          if (revision !== this.revision || !this.current) return;
          const at = Math.max(seek, elapsed + Math.min(clip.seconds, playback.position()));
          this.set({ ...this.current, phase: "playing", fraction: clamp((batch.start + at * scale) / article.seconds) });
        };
        tick();
        const timer = setInterval(tick, 125);
        try {
          await playback.done;
        } finally {
          clearInterval(timer);
        }
        if (revision !== this.revision) return;
        this.clip = undefined;
        this.pendingNative = undefined;
        elapsed += clip.seconds;
      }
      if (revision !== this.revision || !this.current) return;
      const done = bi === batches.length - 1;
      if (done) {
        this.set({ ...this.current, fraction: 1, phase: "done" });
      } else {
        this.set({ ...this.current, fraction: batch.end / article.seconds });
      }
      if (done || Date.now() - this.lastSave > 10_000) this.save();
    }
  }
}
