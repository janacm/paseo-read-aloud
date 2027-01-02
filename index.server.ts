import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Preprocessor } from "./server/preprocess";
import { Speech, validateOpenAiSpeechUrl } from "./server/speech";
import {
  bookmark,
  cacheStatusRpc,
  clearCacheRpc,
  DEFAULT_ELEVENLABS_TTS_MODEL,
  DEFAULT_ELEVENLABS_VOICE_ID,
  DEFAULT_FISH_TTS_MODEL,
  initialBookmark,
  normalizeSpeed,
  normalizeVoice,
  paseoProvidersRpc,
  preprocessRpc,
  preprocessStatusRpc,
  progressRpc,
  speakRpc,
  speechStream,
  voiceSettings,
  type Bookmark,
  type PaseoProvidersCatalog,
  type PreprocessMode,
  type PreprocessProvider,
} from "./shared/reader";

const DEFAULTS_KEY = "_defaults";

function readBookmarks(file: string): Record<string, Bookmark> {
  if (!existsSync(file)) return {};
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
    const result: Record<string, Bookmark> = {};
    for (const [key, value] of Object.entries(raw)) {
      if (!value || typeof value !== "object") continue;
      const item = value as Record<string, unknown>;
      const fraction = typeof item.fraction === "number" && Number.isFinite(item.fraction)
        ? Math.max(0, Math.min(1, item.fraction)) : 0;
      const parsed = bookmark.safeParse({
        voice: normalizeVoice(item.voice),
        speed: normalizeSpeed(item.speed),
        fraction,
      });
      if (parsed.success) result[key] = parsed.data;
    }
    return result;
  } catch {
    return {};
  }
}

type VoiceSettingsValues = {
  googleCloudApiKey?: string;
  geminiApiKey?: string;
  geminiModel?: string;
  openaiTtsBaseUrl?: string;
  openaiTtsApiKey?: string;
  openaiTtsFishModel?: string;
  openaiTtsFishVoice?: string;
  openaiTtsElevenModel?: string;
  openaiTtsElevenVoice?: string;
  openaiTtsCustomModel?: string;
  openaiTtsCustomVoice?: string;
  preprocessMode?: PreprocessMode;
  preprocessProvider?: PreprocessProvider;
  preprocessBaseUrl?: string;
  preprocessApiKey?: string;
  preprocessModel?: string;
  preprocessDisableThinking?: boolean;
  preprocessGeminiModel?: string;
  preprocessGeminiApiKey?: string;
  preprocessPaseoProvider?: string;
  preprocessPaseoModel?: string;
  preprocessPaseoThinking?: string;
  preprocessPrompt?: string;
};

type SnapshotModelLike = {
  id: string;
  label: string;
  isDefault?: boolean;
  thinkingOptions?: Array<{ id: string; label: string }>;
  thinkingSet?: number;
};

async function listAvailablePaseoProviders(
  paseo: PluginHandlerContext["paseo"],
): Promise<PaseoProvidersCatalog> {
  const snapshot = await paseo.providers.snapshot().catch(() => null);
  const thinkingSets = snapshot?.compactSnapshot?.thinkingSets ?? [];
  const rawEntries: Array<{ id: string; label: string; models?: SnapshotModelLike[] }> = [];

  if (snapshot?.entries?.length) {
    for (const entry of snapshot.entries) {
      if (entry.enabled === false || entry.status !== "ready") continue;
      rawEntries.push({
        id: entry.provider,
        label: entry.label || entry.provider,
        models: entry.models as SnapshotModelLike[] | undefined,
      });
    }
  } else {
    const available = await paseo.providers.listAvailable().catch(() => null);
    for (const item of available?.providers ?? []) {
      if (!item.available) continue;
      rawEntries.push({ id: item.provider, label: item.provider });
    }
  }

  const compactByProvider = new Map<string, SnapshotModelLike[]>();
  for (const entry of snapshot?.compactSnapshot?.entries ?? []) {
    if (entry.models?.length) {
      compactByProvider.set(entry.provider, entry.models as SnapshotModelLike[]);
    }
  }

  const providers: PaseoProvidersCatalog["providers"] = [];
  for (const entry of rawEntries) {
    let sourceModels = entry.models?.length ? entry.models : compactByProvider.get(entry.id);
    if (!sourceModels?.length) {
      const listed = await paseo.providers.listModels(entry.id).catch(() => null);
      sourceModels = listed?.models as SnapshotModelLike[] | undefined;
    }
    const models = (sourceModels ?? []).map((model) => {
      const resolvedThinking =
        model.thinkingOptions ??
        (typeof model.thinkingSet === "number" ? thinkingSets[model.thinkingSet]?.options : undefined);
      return {
        id: model.id,
        label: model.label || model.id,
        ...(model.isDefault ? { isDefault: true } : {}),
        ...(resolvedThinking?.length
          ? { thinking: resolvedThinking.map((t) => ({ id: t.id, label: t.label || t.id })) }
          : {}),
      };
    });
    providers.push({ id: entry.id, label: entry.label, models });
  }
  return { providers };
}

function resolveOpenAiTtsApiKey(
  explicitKey: string,
  baseUrl: string,
  env: NodeJS.ProcessEnv,
): string {
  const direct = explicitKey.trim();
  if (direct) return direct;
  try {
    const { hostname } = validateOpenAiSpeechUrl(baseUrl);
    if (hostname === "api.cheaperinference.com") return env.CHEAPER_INFERENCE_API_KEY?.trim() || "";
    if (hostname === "api.openai.com") return env.OPENAI_API_KEY?.trim() || "";
  } catch {
    return "";
  }
  return "";
}

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const dir = join(home, "read-aloud");
  const file = join(dir, "progress.json");
  const speech = new Speech(join(home, "models", "local-speech"), {
    cacheDir: join(dir, "audio-cache"),
  });
  const preprocessor = new Preprocessor(join(dir, "rewrites.json"), {
    helperDir: join(dir, "helper-workdir"),
  });

  const applyEnvAndSettings = (values?: VoiceSettingsValues) => {
    const geminiApiKey = values?.geminiApiKey?.trim() || process.env.GEMINI_API_KEY?.trim() || "";
    const openaiTtsBaseUrl = values?.openaiTtsBaseUrl?.trim() || "";
    const openaiTtsApiKey = resolveOpenAiTtsApiKey(
      values?.openaiTtsApiKey ?? "",
      openaiTtsBaseUrl,
      process.env,
    );
    speech.configure({
      googleCloudApiKey:
        values?.googleCloudApiKey?.trim() || process.env.GOOGLE_CLOUD_TTS_API_KEY?.trim() || "",
      geminiApiKey,
      geminiModel: values?.geminiModel?.trim() || "gemini-3.8-flash-tts",
      openaiTtsBaseUrl,
      openaiTtsApiKey,
      openaiTtsFishModel: values?.openaiTtsFishModel?.trim() || DEFAULT_FISH_TTS_MODEL,
      openaiTtsFishVoice: values?.openaiTtsFishVoice?.trim() || "",
      openaiTtsElevenModel: values?.openaiTtsElevenModel?.trim() || DEFAULT_ELEVENLABS_TTS_MODEL,
      openaiTtsElevenVoice: values?.openaiTtsElevenVoice?.trim() || DEFAULT_ELEVENLABS_VOICE_ID,
      openaiTtsCustomModel: values?.openaiTtsCustomModel?.trim() || "",
      openaiTtsCustomVoice: values?.openaiTtsCustomVoice?.trim() || "",
    });
    preprocessor.configure({
      mode: values?.preprocessMode ?? "off",
      provider: values?.preprocessProvider ?? "openai",
      baseUrl: values?.preprocessBaseUrl ?? "",
      apiKey: values?.preprocessApiKey ?? "",
      geminiApiKey,
      preprocessGeminiApiKey: values?.preprocessGeminiApiKey ?? "",
      model: values?.preprocessModel ?? "",
      disableThinking: values?.preprocessDisableThinking ?? true,
      geminiModel: values?.preprocessGeminiModel ?? "gemini-2.5-flash-lite",
      paseoProvider: values?.preprocessPaseoProvider ?? "",
      paseoModel: values?.preprocessPaseoModel ?? "",
      paseoThinking: values?.preprocessPaseoThinking ?? "",
      prompt: values?.preprocessPrompt ?? "",
    });
  };
  applyEnvAndSettings();

  let stopSettings: (() => void) | undefined;
  if (typeof server.registerSettings === "function") {
    const settings = server.registerSettings(voiceSettings);
    void settings.read().then((state) => {
      if (state.status === "ready") applyEnvAndSettings(state.values);
    }).catch(() => {});
    stopSettings = settings.subscribe((state) => {
      if (state.status === "ready") applyEnvAndSettings(state.values);
    });
  }

  speech.warmup();
  const CACHE_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;
  const pruneCaches = () => {
    preprocessor.pruneCache();
    speech.pruneCache();
  };
  pruneCaches();
  const pruneTimer = setInterval(pruneCaches, CACHE_PRUNE_INTERVAL_MS);
  pruneTimer.unref?.();
  server.handle(speakRpc, (input) => speech.speak(input));
  server.handle(speechStream, async (input, { push, signal }) => {
    const buffer = speech.request(input, signal);
    for (let index = 0; !signal.aborted; index++) {
      await buffer.wait(index);
      if (signal.aborted) return;
      if (buffer.error) throw buffer.error;
      const clip = buffer.clips[index];
      if (!clip) return;
      await push({ ...clip, index });
    }
  });
  server.handle(preprocessRpc, (input, { paseo }) => preprocessor.preprocess(input, { paseo }));
  server.handle(preprocessStatusRpc, () => preprocessor.status());
  server.handle(cacheStatusRpc, () => ({
    rewrites: preprocessor.cacheStats(),
    audio: speech.cacheStats(),
  }));
  server.handle(clearCacheRpc, ({ target }) => ({
    rewrites:
      target === "all" || target === "rewrites"
        ? preprocessor.clearCache()
        : preprocessor.cacheStats(),
    audio:
      target === "all" || target === "audio"
        ? speech.clearCache()
        : speech.cacheStats(),
  }));
  server.handle(paseoProvidersRpc, (_input, { paseo }) => listAvailablePaseoProviders(paseo));
  server.handle(progressRpc, ({ id, save }) => {
    const key = createHash("sha256").update(id).digest("hex");
    const entries = readBookmarks(file);
    const defaults = entries[DEFAULTS_KEY];
    if (!save) {
      if (entries[key]) return entries[key];
      return defaults ? { fraction: 0, voice: defaults.voice, speed: defaults.speed } : initialBookmark;
    }
    delete entries[key];
    entries[key] = save;
    delete entries[DEFAULTS_KEY];
    entries[DEFAULTS_KEY] = { fraction: 0, voice: save.voice, speed: save.speed };
    mkdirSync(dir, { recursive: true });
    writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(Object.entries(entries).slice(-251))));
    renameSync(`${file}.tmp`, file);
    return save;
  });
  return () => {
    clearInterval(pruneTimer);
    stopSettings?.();
    speech.close();
  };
}
