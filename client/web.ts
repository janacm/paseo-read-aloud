import { Platform } from "react-native";
import type { ClipOutput } from "./player";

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
declare const window: {
  Audio?: new () => AudioElement;
  atob?: (data: string) => string;
  Blob?: new (parts: Uint8Array[], options: { type: string }) => unknown;
  URL?: { createObjectURL(blob: unknown): string; revokeObjectURL(url: string): void };
  __paseoYueduStop?: () => void;
};

interface PreparedAudio {
  sound: AudioElement;
  revoke: () => void;
}
const preparedPool = new Map<string, PreparedAudio>();

function clipCacheKey(clip: { base64: string; mimeType?: string }) {
  const b = clip.base64;
  return `${clip.mimeType || "audio/wav"}:${b.length}:${b.slice(0, 32)}:${b.slice(-32)}`;
}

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
export function prepareWebClip(clip: { base64: string; mimeType?: string }) {
  if (Platform.OS !== "web" || typeof window === "undefined" || !window.Audio) return;
  const key = clipCacheKey(clip);
  if (preparedPool.has(key)) return;
  const sound = new window.Audio();
  const mimeType = clip.mimeType || "audio/wav";
  const { url, revoke } = makeUrl(clip.base64, mimeType);
  sound.preload = "auto";
  sound.src = url;
  sound.load?.();
  preparedPool.set(key, { sound, revoke });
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
    const key = clipCacheKey(clip);
    const pre = preparedPool.get(key);
    if (pre) preparedPool.delete(key);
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
