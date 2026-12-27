import type { PluginTheme } from "@getpaseo/plugin";
import { Platform } from "react-native";
import type { Article } from "./article";
import type { ClipOutput, Player } from "./player";
import { indexReply, type ReadingWord, type Span } from "./read-along";

interface AudioElement {
  src: string;
  preload: string;
  readyState: number;
  currentTime: number;
  playbackRate: number;
  defaultPlaybackRate: number;
  preservesPitch?: boolean;
  webkitPreservesPitch?: boolean;
  mozPreservesPitch?: boolean;
  onended: (() => void) | null;
  onerror: (() => void) | null;
  onloadedmetadata: (() => void) | null;
  play(): Promise<void>;
  pause(): void;
  load?(): void;
}
declare const window: EventTarget & {
  Audio?: new () => AudioElement;
  atob?: (data: string) => string;
  Blob?: new (parts: Uint8Array[], options: { type: string }) => unknown;
  URL?: { createObjectURL(blob: unknown): string; revokeObjectURL(url: string): void };
  __paseoYueduStop?: () => void;
  matchMedia(query: string): { matches: boolean };
};

interface PreparedAudio {
  sound: AudioElement;
  revoke: () => void;
}
const preparedPool = new Map<Parameters<ClipOutput>[0], PreparedAudio>();

function clearPreparedPool() {
  for (const [, entry] of preparedPool) {
    try {
      entry.sound.pause();
      entry.sound.src = "";
      entry.sound.load?.();
    } catch {
      // Ignore cleanup errors.
    }
    entry.revoke();
  }
  preparedPool.clear();
}

/** Pre-decode an upcoming audio clip into an offscreen HTMLAudioElement for <5ms gapless transitions. */
export function prepareWebClip(clip: Parameters<ClipOutput>[0]) {
  if (Platform.OS !== "web" || typeof window === "undefined" || !window.Audio) return;
  if (preparedPool.has(clip)) return;
  const sound = new window.Audio();
  const mimeType = clip.mimeType || "audio/wav";
  const { url, revoke } = makeUrl(clip.base64, mimeType);
  sound.preload = "auto";
  sound.src = url;
  sound.load?.();
  preparedPool.set(clip, { sound, revoke });
  if (preparedPool.size > 6) {
    const oldestKey = preparedPool.keys().next().value;
    if (oldestKey !== undefined) {
      const oldest = preparedPool.get(oldestKey);
      preparedPool.delete(oldestKey);
      try {
        oldest?.sound.pause();
        if (oldest) oldest.sound.src = "";
        oldest?.sound.load?.();
      } catch {}
      oldest?.revoke();
    }
  }
}

/** Stop any active web/desktop audio element owned by this plugin, even across hot reloads. */
export function stopAllWebAudio() {
  if (Platform.OS !== "web" || typeof window === "undefined") return;
  const active = window.__paseoYueduStop;
  window.__paseoYueduStop = undefined;
  active?.();
  clearPreparedPool();
}

function makeUrl(base64: string, mimeType: string): { url: string; revoke: () => void } {
  if (window.atob && window.Blob && window.URL?.createObjectURL) {
    const raw = window.atob(base64);
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    const url = window.URL.createObjectURL(new window.Blob([bytes], { type: mimeType }));
    let revoked = false;
    return {
      url,
      revoke: () => {
        if (!revoked) {
          revoked = true;
          window.URL?.revokeObjectURL(url);
        }
      },
    };
  }
  return { url: `data:${mimeType};base64,${base64}`, revoke: () => {} };
}

export function webOutput(): ClipOutput | undefined {
  if (Platform.OS !== "web" || typeof window === "undefined" || !window.Audio) return;
  const AudioCtor = window.Audio;
  return (clip, offset, speed) => {
    const active = window.__paseoYueduStop;
    window.__paseoYueduStop = undefined;
    active?.();
    const pre = preparedPool.get(clip);
    if (pre) preparedPool.delete(clip);
    const sound = pre ? pre.sound : new AudioCtor();
    const mimeType = clip.mimeType || "audio/wav";
    const { url, revoke } = pre ? { url: "", revoke: pre.revoke } : makeUrl(clip.base64, mimeType);
    let stopped = false;
    let finish: () => void = () => {};
    const applySpeed = (rate: number) => {
      const clamped = Math.max(0.5, Math.min(4, rate));
      sound.defaultPlaybackRate = clamped;
      sound.playbackRate = clamped;
      if ("preservesPitch" in sound) sound.preservesPitch = true;
      if ("webkitPreservesPitch" in sound) sound.webkitPreservesPitch = true;
      if ("mozPreservesPitch" in sound) sound.mozPreservesPitch = true;
    };
    const cleanup = () => {
      sound.onloadedmetadata = sound.onerror = sound.onended = null;
      revoke();
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (window.__paseoYueduStop === stop) window.__paseoYueduStop = undefined;
      cleanup();
      try {
        sound.pause();
        sound.src = "";
        sound.load?.();
      } catch {
        // Ignore teardown errors when the host window is closing.
      }
      finish();
    };
    window.__paseoYueduStop = stop;
    const done = new Promise<void>((resolve, reject) => {
      finish = resolve;
      sound.preload = "auto";
      applySpeed(speed);
      sound.onended = () => {
        if (window.__paseoYueduStop === stop) window.__paseoYueduStop = undefined;
        cleanup();
        resolve();
      };
      sound.onerror = () => {
        if (stopped) return;
        if (window.__paseoYueduStop === stop) window.__paseoYueduStop = undefined;
        cleanup();
        reject(new Error("Unable to play audio. Check audio permissions."));
      };
      const startPlay = () => {
        sound.onloadedmetadata = null;
        if (stopped) return;
        applySpeed(sound.playbackRate || speed);
        if (offset > 0) {
          try {
            sound.currentTime = offset;
          } catch {
            // Ignore range errors near end of short clips.
          }
        }
        sound.play().catch((err) => {
          if (stopped) return;
          if (window.__paseoYueduStop === stop) window.__paseoYueduStop = undefined;
          cleanup();
          reject(err);
        });
      };
      if (pre) {
        if (offset > 0 && sound.readyState < 1) {
          sound.onloadedmetadata = startPlay;
        } else {
          startPlay();
        }
      } else if (offset > 0) {
        sound.onloadedmetadata = startPlay;
        sound.src = url;
        if (sound.readyState >= 1) {
          startPlay();
        }
      } else {
        sound.src = url;
        startPlay();
      }
    });
    return {
      done,
      position: () => Math.max(offset, sound.currentTime || 0),
      setSpeed: (nextSpeed: number) => {
        if (!stopped) applySpeed(nextSpeed);
      },
      stop,
    };
  };
}

interface WebElement extends EventTarget {
  parentElement: WebElement | null;
  closest(selector: string): WebElement | null;
  querySelector(selector: string): WebElement | null;
  getBoundingClientRect(): DOMRectReadOnly;
  clientHeight: number;
  clientWidth: number;
  scrollHeight: number;
  scrollTop: number;
  scrollTo(options: { top: number; behavior: "smooth" | "instant" }): void;
}
interface WebText {
  parentElement: WebElement;
  data: string;
}
interface WebRange {
  setStart(node: WebText, offset: number): void;
  setEnd(node: WebText, offset: number): void;
  getBoundingClientRect(): DOMRectReadOnly;
}
interface Mark extends Set<WebRange> {
  priority: number;
}
declare const document: EventTarget & {
  hidden: boolean;
  createRange(): WebRange;
  createTreeWalker(root: WebElement, whatToShow: number): { nextNode(): WebText | null };
  createElement(tag: "style"): { textContent: string; remove(): void };
  head: { appendChild(node: { textContent: string }): void };
};
declare const CSS: { highlights?: Map<string, Mark> };
declare const Highlight: new () => Mark;
declare const WheelEvent: new (type: string, options: { deltaY: number }) => Event;
declare const MutationObserver: new (update: () => void) => {
  observe(el: WebElement, options: { childList: boolean; subtree: boolean; characterData: boolean }): void;
  disconnect(): void;
};
declare const ResizeObserver: new (update: () => void) => {
  observe(el: WebElement): void;
  disconnect(): void;
};

function rangesFor(root: WebElement, article: Article) {
  const walker = document.createTreeWalker(root, 4); // SHOW_TEXT
  const points: { node: WebText; from: number }[] = [];
  let text = "";
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.parentElement.closest('pre, thead, button, [role="button"], [aria-hidden="true"], svg, style, script')) continue;
    const point = { node, from: text.length };
    for (let i = 0; i < node.data.length; i++) points.push(point);
    text += node.data;
  }
  const spans = indexReply(article, text);
  return (span: Span) => {
    const pos = spans.get(span);
    if (!pos) return;
    const a = points[pos.start], b = points[pos.end - 1];
    const range = document.createRange();
    range.setStart(a.node, pos.start - a.from);
    range.setEnd(b.node, pos.end - b.from);
    return range;
  };
}

function isWebView(value: unknown): value is WebElement {
  return typeof value === "object" && value !== null && "querySelector" in value;
}

// Paint the host's Markdown in place without replacing links or disturbing Copy/Quote.
export function followWebReply(container: unknown, article: Article, player: Player, colors: PluginTheme["colors"]) {
  if (Platform.OS !== "web" || typeof document === "undefined" || typeof CSS === "undefined" ||
      !CSS.highlights || typeof Highlight === "undefined" || !isWebView(container)) return;
  const root = container.querySelector('[data-testid="assistant-message"]');
  const scroll = root?.closest('[data-testid="agent-chat-scroll"]');
  if (!root || !scroll) return;
  const chat = scroll.parentElement?.parentElement;
  const registry = CSS.highlights;
  const name = `paseo-read-aloud-${Math.random().toString(36).slice(2)}`;
  const sentence = new Highlight(), active = new Highlight();
  active.priority = 1;
  const style = document.createElement("style");
  style.textContent = `
    ::highlight(${name}-sentence) { background-color: color-mix(in srgb, ${colors.accent} 16%, transparent); }
    ::highlight(${name}-word) { background-color: ${colors.accent}; color: ${colors.accentForeground}; }
  `;
  document.head.appendChild(style);
  registry.set(`${name}-sentence`, sentence);
  registry.set(`${name}-word`, active);

  let previous: ReadingWord | undefined;
  let wasDetached = false;
  let rangeFor: ReturnType<typeof rangesFor> | undefined;
  let focus: WebRange | undefined;
  let lastTop = scroll.scrollTop;
  let gestureStart: number | undefined;
  let settle: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  let destination: number | undefined;
  let checkGlide: ReturnType<typeof setTimeout> | undefined;
  const endGlide = () => {
    clearTimeout(checkGlide);
    destination = undefined;
  };
  const cancelGesture = () => {
    clearTimeout(settle);
    gestureStart = undefined;
  };
  const position = () => {
    if (!focus || document.hidden || !scroll.clientHeight) return;
    const box = focus.getBoundingClientRect();
    if (!box.height) return;
    const viewport = scroll.getBoundingClientRect();
    const height = scroll.clientHeight;
    const scale = (viewport.height || height) / height;
    const y = (box.top - viewport.top) / scale;
    return { y, height, comfortable: y >= height * 0.16 && y + box.height / scale <= height * 0.66 };
  };
  // Paseo pins the feed until it sees an upward gesture and a changed scrollTop.
  // Notify it before the caption's text mutation can snap the viewport back.
  const upward = new WheelEvent("wheel", { deltaY: -1 });
  const reveal = (force = false, instant = false) => {
    const reading = player.snapshot();
    if (reading?.article !== article || (!force && gestureStart !== undefined)) return false;
    const pos = position();
    if (!pos) return false;
    if (!force && reading.detached) {
      if (pos.comfortable && reading.phase === "playing") player.follow();
      return false;
    }
    const { y, height } = pos;
    if (force) cancelGesture();
    // Move a few lines at a time. Keep room for the next sentence and the composer.
    if (!force && pos.comfortable) return true;
    const top = Math.max(0, Math.min(scroll.scrollHeight - height, scroll.scrollTop + y - height * 0.38));
    const distance = Math.abs(top - scroll.scrollTop);
    if (distance <= 2) return true;
    if (!instant && destination !== undefined && Math.abs(destination - top) <= 2) return true;
    endGlide();
    if (top < scroll.scrollTop) {
      scroll.dispatchEvent(upward);
      scroll.scrollTop = top;
      scroll.dispatchEvent(new Event("scroll"));
    } else {
      const smooth = !instant && y < height && distance < height * 0.6 &&
        !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      if (smooth) {
        destination = top;
        // Layout anchoring can cancel a browser glide without a scrollend.
        checkGlide = setTimeout(() => {
          endGlide();
          reveal(false, true);
        }, 520);
      }
      scroll.scrollTo({ top, behavior: smooth ? "smooth" : "instant" });
    }
    return true;
  };
  const update = () => {
    const reading = player.snapshot();
    const word = reading?.article === article ? reading.word : undefined;
    const reattached = wasDetached && !reading?.detached;
    wasDetached = !!reading?.detached;
    if (word === previous) {
      if (reattached) reveal(false, true);
      return;
    }
    if (word?.sentence !== previous?.sentence) {
      sentence.clear();
      if (word) {
        rangeFor ??= rangesFor(root, article);
        const whole = rangeFor(word.sentence);
        if (whole) sentence.add(whole);
      }
    }
    previous = word;
    active.clear();
    focus = word && rangeFor?.(word);
    if (focus) active.add(focus);
    else focus = sentence.values().next().value;
    if (word) reveal();
  };
  const realign = () => {
    if (document.hidden || frame !== undefined) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      reveal(false, true);
    });
  };
  const resize = new ResizeObserver(realign);
  resize.observe(scroll);
  resize.observe(root);
  document.addEventListener("visibilitychange", realign);
  window.addEventListener("focus", realign);
  window.addEventListener("pageshow", realign);
  const change = new MutationObserver(() => {
    rangeFor = undefined;
    previous = undefined;
    update();
  });
  change.observe(root, { subtree: true, characterData: true, childList: true });
  // A wheel event can be a trackpad nudge, an overscroll, or a nested list.
  // Only let an actual move away from the reading line suspend following.
  const finishGesture = () => {
    const from = gestureStart;
    cancelGesture();
    if (from === undefined) return;
    const pos = position();
    if (pos && !pos.comfortable && Math.abs(scroll.scrollTop - from) >= 12) {
      player.detach();
    } else {
      reveal();
    }
  };
  const waitForRest = () => {
    clearTimeout(settle);
    settle = setTimeout(finishGesture, 450);
  };
  const onScroll = () => {
    lastTop = scroll.scrollTop;
    if (gestureStart !== undefined) waitForRest();
    if (destination !== undefined && Math.abs(lastTop - destination) <= 2) endGlide();
  };
  const stopFollowing = (event: Event) => {
    if (event === upward) return;
    if (event.type === "wheel" && (("ctrlKey" in event && event.ctrlKey) ||
        ("deltaY" in event && !event.deltaY))) return;
    const reading = player.snapshot();
    if (reading?.article !== article || reading.phase === "done") return;
    if (gestureStart === undefined) {
      // A passive wheel listener may run after the browser has moved the viewport.
      gestureStart = lastTop;
      if (destination !== undefined) {
        endGlide();
        scroll.scrollTo({ top: scroll.scrollTop, behavior: "instant" });
      }
    }
    waitForRest();
  };
  const keyDown = (e: Event) => {
    if ("key" in e && ["PageUp", "PageDown", "Home", "End", "ArrowUp", "ArrowDown", " "].includes(String(e.key)) &&
        !(e.key === " " && e.target !== scroll)) {
      stopFollowing(e);
    }
  };
  const navigate = (e: Event) => {
    if (e.target === scroll && "offsetX" in e && Number(e.offsetX) >= scroll.clientWidth - 14) {
      stopFollowing(e);
    } else if (isWebView(e.target) && e.target.closest(
      '[data-testid="workspace-overlay-scrollbar"], [data-testid="scroll-to-bottom-button"], [data-testid="chat-outline-rail"]',
    )) {
      stopFollowing(e);
    }
  };
  chat?.addEventListener("pointerdown", navigate, true);
  scroll.addEventListener("scroll", onScroll, { passive: true });
  scroll.addEventListener("wheel", stopFollowing, { passive: true });
  scroll.addEventListener("touchmove", stopFollowing, { passive: true });
  scroll.addEventListener("keydown", keyDown);
  const unregister = player.registerSource(() => reveal(true, true));
  const unsubscribe = player.subscribe(update);
  update();
  return () => {
    unsubscribe();
    unregister();
    cancelGesture();
    endGlide();
    if (frame !== undefined) cancelAnimationFrame(frame);
    resize.disconnect();
    document.removeEventListener("visibilitychange", realign);
    window.removeEventListener("focus", realign);
    window.removeEventListener("pageshow", realign);
    chat?.removeEventListener("pointerdown", navigate, true);
    scroll.removeEventListener("scroll", onScroll);
    scroll.removeEventListener("wheel", stopFollowing);
    scroll.removeEventListener("touchmove", stopFollowing);
    scroll.removeEventListener("keydown", keyDown);
    change.disconnect();
    registry.delete(`${name}-sentence`);
    registry.delete(`${name}-word`);
    style.remove();
  };
}
