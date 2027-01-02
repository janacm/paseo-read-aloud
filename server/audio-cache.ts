import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { audio, type AudioParts } from "../shared/reader";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const CACHE_FILE_RE = /^([0-9a-f]{64})\.json$/;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface AudioDiskCacheOptions {
  maxBytes?: number;
  maxEntries?: number;
  maxEntryBytes?: number;
  ttlMs?: number;
  now?: () => number;
}

interface CacheIndexEntry {
  size: number;
  mtimeMs: number;
}

/** Content-addressed disk cache for synthesized non-fallback TTS clips. */
export class AudioDiskCache {
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly maxEntryBytes: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly index = new Map<string, CacheIndexEntry>();
  private totalBytes = 0;
  private indexed = false;
  private writeSeq = 0;

  constructor(
    private readonly dir: string,
    options: AudioDiskCacheOptions = {},
  ) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxEntryBytes = options.maxEntryBytes ?? DEFAULT_MAX_ENTRY_BYTES;
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.now = options.now ?? Date.now;
  }

  private filePath(key: string): string | undefined {
    if (!SHA256_HEX_RE.test(key)) return undefined;
    return join(this.dir, `${key}.json`);
  }

  private removeEntry(key: string, filePath?: string) {
    const target = filePath ?? join(this.dir, `${key}.json`);
    try {
      unlinkSync(target);
    } catch {
      // Best-effort cleanup.
    }
    const existing = this.index.get(key);
    if (existing) {
      this.totalBytes = Math.max(0, this.totalBytes - existing.size);
      this.index.delete(key);
    }
  }

  private scan(now: number): { entries: number; bytes: number } {
    this.indexed = true;
    this.index.clear();
    this.totalBytes = 0;
    if (!existsSync(this.dir)) {
      return { entries: 0, bytes: 0 };
    }
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return { entries: 0, bytes: 0 };
    }
    for (const name of names) {
      const fullPath = join(this.dir, name);
      if (name.endsWith(".tmp")) {
        try {
          unlinkSync(fullPath);
        } catch {
          // Ignore stray temp files that cannot be removed.
        }
        continue;
      }
      const match = CACHE_FILE_RE.exec(name);
      if (!match) continue;
      const key = match[1];
      try {
        const stat = statSync(fullPath);
        if (!stat.isFile()) continue;
        if (now - stat.mtimeMs > this.ttlMs) {
          unlinkSync(fullPath);
          continue;
        }
        this.index.set(key, { size: stat.size, mtimeMs: stat.mtimeMs });
        this.totalBytes += stat.size;
      } catch {
        // Ignore files disappearing during scan.
      }
    }
    return { entries: this.index.size, bytes: this.totalBytes };
  }

  private ensureIndexed(now: number) {
    if (!this.indexed) this.scan(now);
  }

  prune(): { entries: number; bytes: number } {
    const now = this.now();
    this.scan(now);
    this.evictIfNeeded(now);
    return { entries: this.index.size, bytes: this.totalBytes };
  }

  stats(): { entries: number; bytes: number } {
    return this.prune();
  }

  clear(): { entries: number; bytes: number } {
    if (existsSync(this.dir)) {
      try {
        for (const name of readdirSync(this.dir)) {
          if (CACHE_FILE_RE.test(name) || name.endsWith(".tmp")) {
            try {
              unlinkSync(join(this.dir, name));
            } catch {
              // Best-effort cleanup.
            }
          }
        }
      } catch {
        // Ignore directory read errors during clear.
      }
    }
    this.index.clear();
    this.totalBytes = 0;
    this.indexed = true;
    return this.stats();
  }

  private evictIfNeeded(now: number, protectedKey?: string) {
    for (const [key, entry] of Array.from(this.index.entries())) {
      if (key === protectedKey) continue;
      if (now - entry.mtimeMs > this.ttlMs) {
        this.removeEntry(key);
      }
    }
    while (this.index.size > this.maxEntries || this.totalBytes > this.maxBytes) {
      let oldestKey: string | undefined;
      let oldestMtime = Infinity;
      for (const [key, entry] of this.index.entries()) {
        if (key === protectedKey && this.index.size > 1) continue;
        if (entry.mtimeMs < oldestMtime) {
          oldestMtime = entry.mtimeMs;
          oldestKey = key;
        }
      }
      if (!oldestKey) break;
      this.removeEntry(oldestKey);
    }
  }

  get(key: string): AudioParts | undefined {
    const filePath = this.filePath(key);
    if (!filePath) return undefined;
    try {
      if (!existsSync(filePath)) return undefined;
      const now = this.now();
      const stat = statSync(filePath);
      if (!stat.isFile() || now - stat.mtimeMs > this.ttlMs) {
        this.removeEntry(key, filePath);
        return undefined;
      }
      const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
      const result = audio.safeParse(parsed);
      if (!result.success || result.data.some((clip) => clip.fallback)) {
        this.removeEntry(key, filePath);
        return undefined;
      }
      try {
        const touch = new Date(now);
        utimesSync(filePath, touch, touch);
      } catch {
        // Best-effort LRU recency update.
      }
      const indexed = this.index.get(key);
      if (indexed) indexed.mtimeMs = now;
      return result.data;
    } catch {
      this.removeEntry(key, filePath);
      return undefined;
    }
  }

  set(key: string, clips: AudioParts): void {
    const filePath = this.filePath(key);
    if (!filePath || !clips.length || clips.some((clip) => clip.fallback)) return;
    let tmpPath: string | undefined;
    try {
      const buf = Buffer.from(JSON.stringify(clips), "utf8");
      if (buf.byteLength > this.maxEntryBytes || buf.byteLength > this.maxBytes) return;
      const now = this.now();
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      this.ensureIndexed(now);
      tmpPath = join(this.dir, `${key}.${process.pid}.${this.writeSeq++}.tmp`);
      writeFileSync(tmpPath, buf, { mode: 0o600 });
      renameSync(tmpPath, filePath);
      tmpPath = undefined;
      try {
        const touch = new Date(now);
        utimesSync(filePath, touch, touch);
      } catch {
        // Keep mtimeMs consistent in memory even if utimes fails.
      }
      const prev = this.index.get(key);
      if (prev) this.totalBytes = Math.max(0, this.totalBytes - prev.size);
      this.index.set(key, { size: buf.byteLength, mtimeMs: now });
      this.totalBytes += buf.byteLength;
      this.evictIfNeeded(now, key);
    } catch {
      if (tmpPath) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Best-effort temp cleanup.
        }
      }
    }
  }
}
