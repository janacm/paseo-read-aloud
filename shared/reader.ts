import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const voices = {
  aoede: "Aoede · Google HD",
  sulafat: "Sulafat · Google HD",
  leda: "Leda · Google HD",
  umbriel: "Umbriel · Google HD",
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
  "ava",
  "emma",
  "andrew",
  "brian",
  "local",
];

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

export const voiceSettings = defineSettings({
  id: "voices",
  scope: "host",
  version: 1,
  schema: z.object({
    googleCloudApiKey: z.string().trim().default(""),
    geminiApiKey: z.string().trim().default(""),
    geminiModel: z.enum(geminiTtsModels).default("gemini-3.8-flash-tts"),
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
  voice: z.enum(["aoede", "sulafat", "leda", "umbriel", "ava", "emma", "andrew", "brian", "local"]),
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

export const audio = z.array(z.object({
  base64: z.string().min(1),
  seconds: z.number().positive(),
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
