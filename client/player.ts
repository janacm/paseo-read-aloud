import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  initialBookmark,
  isGoogleVoice,
  isMeteredVoice,
  needsPreprocess,
  preprocessRpc,
  progressRpc,
  speakRpc,
  speechStream,
  SpeechBuffer,
  voices,
  type AudioParts,
  type Bookmark,
  type PreprocessStatus,
} from "../shared/reader";
import { locate, prepare, type Article } from "./article";
import { alignWords, estimatedWord, timedWord, type ReadingWord } from "./read-along";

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
  word?: ReadingWord;
  detached?: boolean;
  provider?: string;
  error?: string;
  warning?: string;
  rawText?: string;
  preprocessed?: boolean;
  preprocessLabel?: string;
  statusText?: string;
}

export type ClipOutput = (clip: AudioParts[number], offset: number, speed: number) => {
  done: Promise<void>;
  position(): number;
  setSpeed?(speed: number): void;
  stop(): void;
};

export const isRunning = (r: Reading) => r.phase === "playing" || r.phase === "loading";
const clamp = (x: number) => Math.max(0, Math.min(1, x));
const streamIdleMs = 18_000;
const nativeStallWarnAfterSeconds = 5;
const nativeStallWarning =
  "Device audio stalled — iOS may have interrupted playback (such as dictation or audio focus). Wait a moment or tap Stop and Play again.";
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

// A stream can include the rest of the paragraph without delaying its first sound.
export function buildSpeechBatches(article: Article, first: number, group: boolean, stream = false): SpeechBatch[] {
  const batches: SpeechBatch[] = [];
  const list = article.passages;
  let i = first;
  while (i < list.length) {
    const startPart = list[i];
    if (!group || (!stream && i === first)) {
      batches.push({ text: startPart.text, start: startPart.start, end: startPart.end, lastIndex: i });
      i++;
      continue;
    }
    let endIdx = i;
    let combined = startPart.text;
    while (endIdx + 1 < list.length && endIdx - i + 1 < 5) {
      const nextPart = list[endIdx + 1];
      if (nextPart.chapter !== startPart.chapter) break;
      if (stream && nextPart.end - startPart.start > 36) break;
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

function loadingLabel(reading: Reading): string {
  if (reading.statusText?.startsWith("Rewriting")) return "Rewriting...";
  if (reading.statusText?.startsWith("Waiting")) return "Waiting...";
  if (reading.fraction > 0) return `Buffering ${Math.round(reading.fraction * 100)}%`;
  return "Loading...";
}

export function pillPresentation(reading: Reading | null, agentId: string): PillPresentation | null {
  if (!reading) return null;
  const running = isRunning(reading);
  const loading = reading.phase === "loading";
  const pct = Math.round(reading.fraction * 100);
  if (reading.agent === agentId) {
    return {
      icon: running ? "Volume2" : "Headphones",
      label: loading
        ? loadingLabel(reading)
        : running
          ? `Reading ${pct}%`
          : reading.phase === "done"
            ? "Finished"
            : `Read Aloud ${pct}%`,
      title: loading
        ? reading.statusText || "Read Aloud: preparing audio..."
        : "Read Aloud: control playback or pick another reply",
      active: running,
    };
  }
  if (running) {
    return {
      icon: "Volume2",
      label: loading ? loadingLabel(reading) : `Playing ${pct}%`,
      title: loading
        ? reading.statusText || "Read Aloud: preparing audio..."
        : "Read Aloud: playing from another chat — click to pause, stop, or jump back",
      active: true,
    };
  }
  return null;
}

export function sidebarPresentation(reading: Reading | null): SidebarPresentation | null {
  if (!reading) return null;
  const running = isRunning(reading);
  const pct = Math.round(reading.fraction * 100);
  const label =
    reading.phase === "loading"
      ? reading.statusText?.startsWith("Rewriting")
        ? "Rewriting..."
        : reading.statusText?.startsWith("Waiting")
          ? "Waiting for audio..."
          : reading.fraction > 0
            ? `Buffering · ${pct}%`
            : "Loading audio..."
      : running
        ? `Reading · ${pct}%`
        : reading.phase === "done"
          ? "Read Aloud · Done"
          : `Paused · ${pct}%`;
  return {
    icon: running ? "Volume2" : "Headphones",
    label,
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
  private sources = new Set<() => boolean>();
  private revision = 0;
  private clip?: ReturnType<ClipOutput>;
  private progressTimer?: ReturnType<typeof setInterval>;
  private pendingNative?: Promise<void>;
  private cache = new Map<string, SpeechBuffer>();
  private streams = new Map<SpeechBuffer, () => void>();
  private prewarmed = new Set<string>();
  private defaults: Pick<Bookmark, "voice" | "speed"> = {
    voice: initialBookmark.voice,
    speed: initialBookmark.speed,
  };
  private lastSave = 0;
  private loadingBookmark = false;
  private activeBatches?: SpeechBatch[];
  private preprocessStatus: PreprocessStatus = {
    mode: "off",
    provider: "openai",
    configured: false,
    label: "",
  };

  constructor(private client: Pick<PluginClientContext, "playAudio" | "rpc" | "subscribe">,
              private output?: ClipOutput,
              private onStopAll?: () => void,
              private prepareClip?: (clip: AudioParts[number]) => void) {}

  setPreprocessStatus = (status: PreprocessStatus) => {
    this.preprocessStatus = status;
    for (const notify of this.listeners) notify();
  };
  clearCache = () => {
    this.cache.clear();
    this.prewarmed.clear();
  };
  canPreprocess = () => this.preprocessStatus.configured;
  private shouldAutoPreprocess(text: string): boolean {
    if (!this.preprocessStatus.configured) return false;
    return (
      this.preprocessStatus.mode === "always" ||
      (this.preprocessStatus.mode === "smart" && needsPreprocess(text))
    );
  }

  snapshot = () => this.current;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  registerSource = (reveal: () => boolean) => {
    this.sources.add(reveal);
    return () => { this.sources.delete(reveal); };
  };
  detach = () => {
    if (this.current && !this.current.detached) this.set({ ...this.current, detached: true });
  };
  follow = () => {
    if (this.current?.detached) this.set({ ...this.current, detached: false });
  };
  reveal = () => {
    for (const show of this.sources) {
      if (show()) {
        this.follow();
        return true;
      }
    }
    return false;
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
    clearInterval(this.progressTimer);
    this.progressTimer = undefined;
    this.clip?.stop();
    this.clip = undefined;
    this.onStopAll?.();
  }

  private canStream(voice: Bookmark["voice"]) {
    return isGoogleVoice(voice) && typeof this.client.subscribe === "function";
  }

  private audioKey(text: string, voice: Bookmark["voice"], speed: Bookmark["speed"], docLang: DocLang) {
    return `${this.output ? 1 : speed}:${voice}:${docLang}:${text}`;
  }

  private fetchAudio(
    text: string,
    voice: Bookmark["voice"],
    speed: Bookmark["speed"],
    docLang: DocLang,
    preferredModel?: string,
  ) {
    // Desktop adjusts playbackRate natively (supports 0.8x-3x live at 0ms), so synthesize canonical 1x audio.
    const synthSpeed: Bookmark["speed"] = this.output ? 1 : speed;
    const key = this.audioKey(text, voice, speed, docLang);
    const hit = this.cache.get(key);
    if (hit) {
      this.cache.delete(key);
      this.cache.set(key, hit);
      return hit;
    }
    const input = {
      text,
      speed: synthSpeed,
      voice,
      shortClips: !this.output,
      docLang,
      ...(preferredModel ? { preferredModel } : {}),
    };
    const buffer = new SpeechBuffer();
    this.cache.set(key, buffer);
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown) => {
      clearTimeout(timer);
      buffer.finish(error);
      this.streams.delete(buffer);
      if (buffer.error && this.cache.get(key) === buffer) this.cache.delete(key);
    };
    if (this.canStream(voice)) {
      try {
        const expire = () => {
          handle();
          finish(new Error("Audio stopped arriving. Check your connection and retry."));
        };
        const handle = this.client.subscribe(speechStream, input, clip => {
          // Paseo re-subscribes after a mobile reconnect and replays from index zero.
          if (buffer.finished || clip.index < buffer.clips.length) return;
          if (clip.index !== buffer.clips.length) {
            handle();
            finish(new Error("Missing audio. Please retry this passage."));
            return;
          }
          clearTimeout(timer);
          timer = setTimeout(expire, streamIdleMs);
          buffer.append([clip]);
        }, {
          onClosed: ({ error }) => finish(error),
        });
        if (!buffer.finished) {
          timer ??= setTimeout(expire, streamIdleMs);
          this.streams.set(buffer, () => {
            handle();
            finish(new Error("Reading stopped."));
          });
        }
        void handle.ready.catch(finish);
      } catch (error) {
        finish(error);
      }
    } else {
      void this.client.rpc(speakRpc, input).then(clips => {
        buffer.append(clips);
        finish();
      }, finish);
    }
    return buffer;
  }

  private prepareAhead(buffer: SpeechBuffer, index: number, revision: number) {
    if (!this.prepareClip || (!buffer.clips[index] && buffer.finished)) return;
    void buffer.wait(index).then(() => {
      if (revision === this.revision && buffer.clips[index]) this.prepareClip?.(buffer.clips[index]);
    });
  }

  /** Silently warm up passages 0 & 1 on hover/press-in for free Edge/Local voices (skip metered voices). */
  prewarm = (reply: Reply) => {
    if (isMeteredVoice(this.defaults.voice)) return;
    if (this.shouldAutoPreprocess(reply.text)) return;
    if (this.current?.id === reply.id || this.prewarmed.has(reply.id)) return;
    const article = prepare(reply.text);
    const docLang = detectArticleLang(article);
    const first = article.passages[0]?.text;
    if (!first) return;
    this.prewarmed.add(reply.id);
    if (this.prewarmed.size > 24) this.prewarmed.delete(this.prewarmed.values().next().value!);
    this.prepareAhead(this.fetchAudio(first, this.defaults.voice, this.defaults.speed, docLang), 0, this.revision);
    const second = article.passages[1]?.text;
    if (second) void this.fetchAudio(second, this.defaults.voice, this.defaults.speed, docLang);
  };

  close = () => {
    this.save();
    this.interrupt();
    this.activeBatches = undefined;
    for (const cancel of this.streams.values()) cancel();
    for (const [key, buffer] of this.cache) {
      if (buffer.clips.some(clip => clip.fallback)) this.cache.delete(key);
    }
    this.set(null);
  };

  select = async (
    { agent, id, text }: Reply,
    options?: { preprocess?: "auto" | "force" | "original"; resetFraction?: boolean },
  ) => {
    this.close();
    const preprocessMode = options?.preprocess ?? "auto";
    const runPreprocess =
      preprocessMode === "force" ||
      (preprocessMode === "auto" && this.shouldAutoPreprocess(text));
    const initialArticle = prepare(text);
    const base = {
      fraction: 0,
      ...this.defaults,
      id,
      agent,
      article: initialArticle,
      rawText: text,
      preprocessed: false,
    };
    if (!runPreprocess && !initialArticle.seconds) {
      this.set({ ...base, phase: "error", error: "No readable text found (links and code blocks were skipped)." });
      return;
    }
    const revision = this.revision;
    this.loadingBookmark = true;
    this.set({
      ...base,
      phase: "loading",
      statusText: runPreprocess ? "Rewriting for speech..." : `Loading ${voices[base.voice]}...`,
    });
    let saved: Bookmark = { fraction: 0, ...this.defaults };
    let warning: string | undefined;
    let article = initialArticle;
    let preprocessed = false;
    let preprocessLabel: string | undefined;

    if (runPreprocess) {
      const [progressRes, preprocessRes] = await Promise.allSettled([
        this.client.rpc(progressRpc, { id }),
        this.client.rpc(preprocessRpc, { id, text, force: preprocessMode === "force" }),
      ]);
      if (revision !== this.revision) return;
      if (progressRes.status === "fulfilled") {
        saved = progressRes.value;
      } else {
        warning = "Couldn't restore previous progress; starting from the beginning.";
      }
      if (preprocessRes.status === "fulfilled") {
        const result = preprocessRes.value;
        if (result.rewritten) {
          const rewrittenArticle = prepare(result.text);
          if (rewrittenArticle.seconds > 0) {
            article = rewrittenArticle;
            preprocessed = true;
            preprocessLabel = result.model || result.provider;
          }
        } else if (result.fallbackReason) {
          warning = result.fallbackReason;
        }
      } else {
        const reason = preprocessRes.reason instanceof Error
          ? preprocessRes.reason.message
          : String(preprocessRes.reason);
        warning = `Pre-processing failed (${reason}) — playing original text.`;
      }
      if (!article.seconds) {
        this.loadingBookmark = false;
        this.set({
          ...base,
          article,
          phase: "error",
          statusText: undefined,
          warning,
          error: "No readable text found (links and code blocks were skipped).",
        });
        return;
      }
    } else {
      try {
        saved = await this.client.rpc(progressRpc, { id });
      } catch {
        warning = "Couldn't restore previous progress; starting from the beginning.";
      }
      if (revision !== this.revision) return;
    }

    if (options?.resetFraction) {
      saved = { ...saved, fraction: 0 };
    }
    this.defaults = { voice: saved.voice, speed: saved.speed };
    this.loadingBookmark = false;
    this.play({
      ...base,
      article,
      preprocessed,
      preprocessLabel,
      ...saved,
      phase: "loading",
      warning,
      statusText: undefined,
      detached: this.current?.detached,
    });
  };

  togglePreprocess = () => {
    const r = this.current;
    if (!r?.rawText) return;
    void this.select(
      { id: r.id, agent: r.agent, text: r.rawText },
      { preprocess: r.preprocessed ? "original" : "force", resetFraction: true },
    );
  };

  pause = () => {
    if (!this.current || !isRunning(this.current)) return;
    this.save();
    this.interrupt();
    const r = this.current;
    this.set({ ...r, phase: "paused", statusText: undefined, word: r.word ?? estimatedWord(r.article, r.fraction) });
  };

  toggle = () => {
    const r = this.current;
    if (!r || !r.article.seconds) return;
    if (isRunning(r)) this.pause();
    else this.play({ ...r, fraction: r.fraction >= 1 ? 0 : r.fraction, detached: false });
  };

  seek = (fraction: number, resume: boolean) => {
    if (!this.current || !this.current.article.seconds || !Number.isFinite(fraction)) return;
    this.interrupt();
    const next = { ...this.current, fraction: clamp(fraction), detached: false, error: undefined };
    next.word = next.fraction < 1 ? estimatedWord(next.article, next.fraction) : undefined;
    this.set({ ...next, phase: next.fraction === 1 ? "done" : "paused", statusText: undefined });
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
    else {
      for (const cancel of this.streams.values()) cancel();
      this.set(next);
    }
    this.save();
  };

  private play(r: Reading) {
    this.interrupt();
    const revision = this.revision;
    this.set({ ...r, phase: "loading", statusText: `Loading ${voices[r.voice]}...`, error: undefined });
    void this.read(r, revision).catch(error => {
      if (revision !== this.revision || !this.current) return;
      for (const cancel of this.streams.values()) cancel();
      this.set({ ...this.current, phase: "error", statusText: undefined, word: undefined,
        error: error instanceof Error ? error.message : "Playback failed. Please try again." });
    });
  }

  private async waitForClip(buffer: SpeechBuffer, index: number, revision: number) {
    if (!buffer.clips[index] && !buffer.finished) {
      if (this.current && this.current.phase !== "loading") {
        this.set({ ...this.current, phase: "loading", statusText: "Buffering audio..." });
      }
      await buffer.wait(index);
    }
    if (revision !== this.revision) return;
    if (buffer.error) throw buffer.error;
    return buffer.clips[index];
  }

  private async read(r: Reading, revision: number) {
    const { article } = r;
    const docLang = detectArticleLang(article);
    const first = locate(article, r.fraction);
    const metered = isMeteredVoice(r.voice);
    const streaming = this.canStream(r.voice);
    // Reuse a buffered group on drag. For a cold seek, begin at the requested
    // paragraph rather than synthesizing the earlier paragraphs in its group.
    const previous = streaming ? this.activeBatches?.filter(batch => batch.lastIndex >= first) : undefined;
    const keyOf = (batch: SpeechBatch) => this.audioKey(batch.text, r.voice, r.speed, docLang);
    const reusable = previous?.[0] && previous[0].start <= article.passages[first].start &&
      this.cache.has(keyOf(previous[0]));
    const batches = reusable ? previous : buildSpeechBatches(article, first, metered, streaming);
    if (streaming && !reusable) this.activeBatches = batches;
    let lockedModel: string | undefined;
    const load = (index: number) => this.fetchAudio(batches[index].text, r.voice, r.speed, docLang, lockedModel);
    const keep = batches.slice(0, 2).map(batch => this.cache.get(keyOf(batch)));
    for (const [buffer, cancel] of this.streams) if (!keep.includes(buffer)) cancel();
    let next = load(0);

    for (let bi = 0; bi < batches.length; bi++) {
      const batch = batches[bi];
      const buffer = next;
      if (!metered) {
        for (let j = bi + 1; j < Math.min(bi + 6, batches.length); j++) load(j);
      }
      const head = await this.waitForClip(buffer, 0, revision);
      if (!head || revision !== this.revision) return;
      lockedModel ??= head.model;
      if (bi + 1 < batches.length) {
        next = load(bi + 1);
        this.prepareAhead(next, 0, revision);
      }
      const fallbackClip = head.fallback ? head : undefined;
      const activeProvider = head.provider;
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
      const span = batch.end - batch.start;
      const align = head.words?.length
        ? alignWords(article, locate(article, batch.start / article.seconds), batch.lastIndex)
        : undefined;
      const target = bi === 0 ? clamp((article.seconds * r.fraction - batch.start) / span) : 0;
      // Wait for the target, not for the whole passage. If the voice finishes
      // earlier than estimated, use the measured duration before discarding clips.
      while (!buffer.finished && buffer.seconds <= target * span) {
        await this.waitForClip(buffer, buffer.clips.length, revision);
        if (revision !== this.revision) return;
      }
      const seek = target * (buffer.finished ? buffer.seconds : span);
      let elapsed = 0;
      for (let ci = 0; ; ci++) {
        const clip = ci === 0 ? head : await this.waitForClip(buffer, ci, revision);
        if (revision !== this.revision) return;
        if (!clip) break;
        const cues = clip.words && align?.(clip.words);
        if (elapsed + clip.seconds <= seek) { elapsed += clip.seconds; continue; }
        this.prepareAhead(buffer, ci + 1, revision);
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
        let lastTick = -Infinity;
        let stallWarned = false;
        const tick = () => {
          if (revision !== this.revision || !this.current) return;
          const rawPosition = playback.position();
          if (!this.output && !stallWarned && rawPosition > clip.seconds + nativeStallWarnAfterSeconds) {
            stallWarned = true;
            this.set({
              ...this.current,
              phase: "loading",
              statusText: "Waiting for device audio...",
              warning: nativeStallWarning,
            });
            return;
          }
          if (stallWarned) return;
          const position = Math.min(clip.seconds, rawPosition);
          const at = Math.max(seek, elapsed + position);
          const duration = buffer.finished ? buffer.seconds : Math.max(span, buffer.seconds + 1);
          const fraction = Math.max(this.current.fraction, clamp((batch.start + span * at / duration) / article.seconds));
          const word = (cues && timedWord(cues, position)) ?? estimatedWord(article, fraction);
          if (word === this.current.word && position - lastTick < 0.12) return;
          lastTick = position;
          this.set({ ...this.current, phase: "playing", statusText: undefined, fraction, word });
        };
        tick();
        const timer = this.progressTimer = setInterval(tick, 40);
        try {
          await playback.done;
        } finally {
          if (this.progressTimer === timer) {
            clearInterval(timer);
            this.progressTimer = undefined;
          }
        }
        if (revision !== this.revision) return;
        if (stallWarned && this.current?.warning === nativeStallWarning) {
          this.set({ ...this.current, warning: undefined });
        }
        this.clip = undefined;
        this.pendingNative = undefined;
        elapsed += clip.seconds;
      }
      if (revision !== this.revision || !this.current) return;
      const done = bi === batches.length - 1;
      if (done) {
        this.set({ ...this.current, fraction: 1, phase: "done", statusText: undefined, word: undefined, detached: false });
      } else {
        this.set({ ...this.current, fraction: batch.end / article.seconds });
      }
      if (done || Date.now() - this.lastSave > 10_000) this.save();
    }
  }
}
