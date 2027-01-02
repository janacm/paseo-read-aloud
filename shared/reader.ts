import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const voices = {
  aoede: "Aoede · Google HD",
  sulafat: "Sulafat · Google HD",
  leda: "Leda · Google HD",
  umbriel: "Umbriel · Google HD",
  fish: "Fish · OpenAI TTS",
  eleven: "ElevenLabs · OpenAI TTS",
  openai: "Custom · OpenAI TTS",
  ava: "Ava · Edge",
  emma: "Emma · Edge",
  andrew: "Andrew · Edge",
  brian: "Brian · Edge",
  local: "Kokoro · Offline",
} as const;
export type VoiceId = keyof typeof voices;
export const voiceOrder: readonly VoiceId[] = [
  "aoede",
  "sulafat",
  "leda",
  "umbriel",
  "fish",
  "eleven",
  "openai",
  "ava",
  "emma",
  "andrew",
  "brian",
  "local",
];

export const isGoogleVoice = (voice: string): boolean =>
  voice === "aoede" || voice === "sulafat" || voice === "leda" || voice === "umbriel";
export const isOpenAiTtsVoice = (voice: string): boolean =>
  voice === "fish" || voice === "eleven" || voice === "openai";
export const isMeteredVoice = (voice: string): boolean =>
  isGoogleVoice(voice) || isOpenAiTtsVoice(voice);

const legacyVoiceMap: Record<string, VoiceId> = {
  fast: "ava",
  soft: "emma",
  male: "andrew",
  xiaoxiao: "ava",
  xiaoyi: "emma",
  yunxi: "andrew",
  yunjian: "brian",
  gacrux: "aoede",
};

export function normalizeVoice(voice: unknown): VoiceId {
  if (typeof voice === "string") {
    if (voice in voices) return voice as VoiceId;
    if (voice in legacyVoiceMap) return legacyVoiceMap[voice];
  }
  return "ava";
}

export const geminiTtsModels = [
  "gemini-3.8-flash-tts",
  "gemini-3.8-flash-lite-tts",
  "gemini-2.5-flash-preview-tts",
] as const;
export type GeminiTtsModel = (typeof geminiTtsModels)[number];

export const DEFAULT_FISH_TTS_MODEL = "s3-pro";
export const DEFAULT_ELEVENLABS_TTS_MODEL = "eleven-v4-turbo";
export const DEFAULT_ELEVENLABS_VOICE_ID = "EXAVITQu4vr4xnSDxMaL";

export const fishTtsModels = [
  "s3-pro",
  "s3-pro-free",
  "s2.1-pro",
  "s2-pro",
  "drama-3",
] as const;
export type FishTtsModel = (typeof fishTtsModels)[number];

export const elevenLabsTtsModels = [
  "eleven-v4-turbo",
  "eleven-v4",
  "eleven-v3",
  "eleven-v3-conversational",
  "eleven-flash-v2.5",
  "eleven-flash-v2",
  "eleven-multilingual-v2",
] as const;
export type ElevenLabsTtsModel = (typeof elevenLabsTtsModels)[number];

export const elevenLabsVoicePresets = [
  { label: "Sarah (default · female)", value: "EXAVITQu4vr4xnSDxMaL" },
  { label: "Brian (male)", value: "nPczCjzI2devNBz1zQrb" },
  { label: "Rachel (female)", value: "21m00Tcm4TlvDq8ikWAM" },
  { label: "Adam (male)", value: "pNInz6obpgDQGcFmaJgB" },
  { label: "Aria (female)", value: "9BWtsMINqrJLrRacOk9x" },
] as const;

export const preprocessModes = ["off", "smart", "always"] as const;
export type PreprocessMode = (typeof preprocessModes)[number];

export const preprocessProviders = ["openai", "gemini", "paseo"] as const;
export type PreprocessProvider = (typeof preprocessProviders)[number];

export const DEFAULT_PREPROCESS_PROMPT = [
  "Rewrite the text below into a natural spoken script so it sounds clear and effortless when read aloud by a text-to-speech voice.",
  "Keep the full meaning, key facts, and original language without padding. Follow these rules:",
  "- Keep Markdown section headings (#, ##, ###) on their own lines so chapter navigation still works, and remove all other Markdown (# in prose, *, |, backticks, bullets) and emoji.",
  "- Never read URLs, long file paths, or hashes verbatim: replace every URL with its site name (for example, 'a GitHub link') and shorten file paths to the filename.",
  "- Turn tables into short prose comparisons and describe code blocks or shell commands by what they do rather than reading syntax.",
  "- Write numbers, symbols, and unfamiliar acronyms in a natural spoken form.",
  "- Return only the rewritten script, with no preface.",
].join("\n");

const FENCED_CODE_RE = /```/;
const TABLE_RE = /^\s*\|?.+\|.+\r?\n\s*\|?\s*:?-{3,}:?\s*\|/m;
const URL_RE = /https?:\/\/\S+/gi;
const MULTI_SEG_PATH_RE =
  /(?:^|[\s(`])(?:~\/|[A-Za-z]:\\|\/(?:[A-Za-z0-9._-]+\/)+[A-Za-z0-9._-]+|[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+){2,})/g;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const LATEX_MATH_RE = /\$\$[\s\S]+?\$\$|\\(?:frac|sum|int|sqrt|begin)\b/;

export function needsPreprocess(markdown: string): boolean {
  if (!markdown) return false;
  if (FENCED_CODE_RE.test(markdown)) return true;
  if (TABLE_RE.test(markdown)) return true;
  if (LATEX_MATH_RE.test(markdown)) return true;
  const urls = markdown.match(URL_RE) ?? [];
  if (urls.length >= 2 || urls.some((u) => u.length >= 50)) return true;
  const paths = markdown.match(MULTI_SEG_PATH_RE) ?? [];
  if (paths.length >= 2) return true;
  const inlineCodes = markdown.match(INLINE_CODE_RE) ?? [];
  if (inlineCodes.length >= 3) return true;
  return false;
}

export const voiceSettings = defineSettings({
  id: "voices",
  scope: "host",
  version: 1,
  schema: z.object({
    googleCloudApiKey: z.string().trim().default(""),
    geminiApiKey: z.string().trim().default(""),
    geminiModel: z.enum(geminiTtsModels).default("gemini-3.8-flash-tts"),
    openaiTtsBaseUrl: z.string().trim().default(""),
    openaiTtsApiKey: z.string().trim().default(""),
    openaiTtsFishModel: z.string().trim().default(DEFAULT_FISH_TTS_MODEL),
    openaiTtsFishVoice: z.string().trim().default(""),
    openaiTtsElevenModel: z.string().trim().default(DEFAULT_ELEVENLABS_TTS_MODEL),
    openaiTtsElevenVoice: z.string().trim().default(DEFAULT_ELEVENLABS_VOICE_ID),
    openaiTtsCustomModel: z.string().trim().default(""),
    openaiTtsCustomVoice: z.string().trim().default(""),
    preprocessMode: z.enum(preprocessModes).default("off"),
    preprocessProvider: z.enum(preprocessProviders).default("openai"),
    preprocessBaseUrl: z.string().trim().default(""),
    preprocessApiKey: z.string().trim().default(""),
    preprocessModel: z.string().trim().default(""),
    preprocessDisableThinking: z.boolean().default(true),
    preprocessGeminiModel: z.string().trim().default("gemini-2.5-flash-lite"),
    preprocessGeminiApiKey: z.string().trim().default(""),
    preprocessPaseoProvider: z.string().trim().default(""),
    preprocessPaseoModel: z.string().trim().default(""),
    preprocessPaseoThinking: z.string().trim().default(""),
    preprocessPrompt: z.string().default(""),
  }),
});

export const speeds = [0.8, 1, 1.25, 1.5, 2, 2.5, 3] as const;
export type Speed = (typeof speeds)[number];
export const skipSeconds = 15;

export function normalizeSpeed(speed: unknown): Speed {
  if (typeof speed === "number" && Number.isFinite(speed)) {
    if ((speeds as readonly number[]).includes(speed)) return speed as Speed;
    // Map legacy 1.75 or any custom value to the nearest supported preset.
    let best: Speed = 1;
    let diff = Infinity;
    for (const candidate of speeds) {
      const d = Math.abs(candidate - speed);
      if (d < diff) {
        diff = d;
        best = candidate;
      }
    }
    return best;
  }
  return 1;
}

const preferences = z.object({
  voice: z.enum([
    "aoede",
    "sulafat",
    "leda",
    "umbriel",
    "fish",
    "eleven",
    "openai",
    "ava",
    "emma",
    "andrew",
    "brian",
    "local",
  ]),
  speed: z.literal(speeds),
});

export const bookmark = preferences.extend({ fraction: z.number().min(0).max(1) });
export type Bookmark = z.infer<typeof bookmark>;
export const initialBookmark: Bookmark = { fraction: 0, voice: "ava", speed: 1 };
export const progressRpc = defineRpc({
  name: "reader.progress",
  input: z.object({ id: z.string().min(1).max(512), save: bookmark.optional() }),
  output: bookmark,
});

export const preprocessRpc = defineRpc({
  name: "reader.preprocess",
  input: z.object({
    id: z.string().min(1).max(512),
    text: z.string().min(1).max(200_000),
    force: z.boolean().optional(),
    test: z.boolean().optional(),
  }),
  output: z.object({
    text: z.string(),
    rewritten: z.boolean(),
    mode: z.enum(preprocessModes),
    provider: z.string().optional(),
    model: z.string().optional(),
    cached: z.boolean().optional(),
    durationMs: z.number().nonnegative().optional(),
    fallbackReason: z.string().optional(),
  }),
});
export type PreprocessResult = z.infer<typeof preprocessRpc.output>;

export const preprocessStatusRpc = defineRpc({
  name: "reader.preprocess-status",
  input: z.object({}),
  output: z.object({
    mode: z.enum(preprocessModes),
    provider: z.enum(preprocessProviders),
    configured: z.boolean(),
    label: z.string(),
  }),
});
export type PreprocessStatus = z.infer<typeof preprocessStatusRpc.output>;

const cacheBucketStats = z.object({
  entries: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
const cacheStatusSchema = z.object({
  rewrites: cacheBucketStats,
  audio: cacheBucketStats,
});

export const cacheStatusRpc = defineRpc({
  name: "reader.cache-status",
  input: z.object({}),
  output: cacheStatusSchema,
});
export type CacheStatus = z.infer<typeof cacheStatusRpc.output>;

export const clearCacheRpc = defineRpc({
  name: "reader.cache-clear",
  input: z.object({
    target: z.enum(["all", "rewrites", "audio"]).default("all"),
  }),
  output: cacheStatusSchema,
});

export const paseoProvidersRpc = defineRpc({
  name: "reader.paseo-providers",
  input: z.object({}),
  output: z.object({
    providers: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        models: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            isDefault: z.boolean().optional(),
            thinking: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
          }),
        ),
      }),
    ),
  }),
});
export type PaseoProvidersCatalog = z.infer<typeof paseoProvidersRpc.output>;

export const audio = z.array(z.object({
  base64: z.string().min(1),
  seconds: z.number().positive(),
  words: z.array(z.object({
    text: z.string().min(1),
    start: z.number().nonnegative(),
    duration: z.number().nonnegative(),
  })).optional(),
  mimeType: z.enum(["audio/mpeg", "audio/wav"]).default("audio/wav"),
  fallback: z.boolean().optional(),
  fallbackReason: z.string().optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
})).min(1);
export type AudioParts = z.infer<typeof audio>;
export const speakRpc = defineRpc({
  name: "reader.speak",
  input: preferences.extend({
    text: z.string().trim().min(1).max(900),
    shortClips: z.boolean(),
    strict: z.boolean().optional(),
    docLang: z.enum(["zh", "en"]).optional(),
    preferredModel: z.string().max(80).optional(),
  }),
  output: audio,
});

export const speechStream = defineSubscription({
  name: "reader.speech-stream",
  input: speakRpc.input,
  event: audio.element.extend({ index: z.number().int().nonnegative() }),
});

// A reader can join mid-synthesis, replay a buffered clip, or wait for the next one.
export class SpeechBuffer {
  readonly clips: AudioParts = [];
  seconds = 0;
  finished = false;
  error?: Error;
  private listeners = new Set<() => void>();

  append(parts: AudioParts) {
    if (this.finished) return;
    for (const part of parts) {
      this.clips.push(part);
      this.seconds += part.seconds;
    }
    this.notify();
  }

  finish(error?: unknown) {
    if (this.finished) return;
    this.finished = true;
    if (error || !this.clips.length) {
      this.error = error instanceof Error ? error : new Error("Speech service returned no audio.");
    }
    this.notify();
  }

  private notify() {
    for (const resolve of this.listeners) resolve();
    this.listeners.clear();
  }

  async wait(index = Infinity) {
    while (!this.finished && !this.clips[index]) {
      await new Promise<void>(resolve => this.listeners.add(resolve));
    }
  }
}
