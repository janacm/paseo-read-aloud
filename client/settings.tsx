import {
  useRpc,
  useSettings,
  type PluginSurfaceProps,
  type SettingsState,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  cacheStatusRpc,
  clearCacheRpc,
  DEFAULT_ELEVENLABS_TTS_MODEL,
  DEFAULT_ELEVENLABS_VOICE_ID,
  DEFAULT_FISH_TTS_MODEL,
  elevenLabsTtsModels,
  elevenLabsVoicePresets,
  fishTtsModels,
  paseoProvidersRpc,
  preprocessRpc,
  progressRpc,
  speakRpc,
  voiceSettings,
  type CacheStatus,
  type GeminiTtsModel,
  type PreprocessMode,
  type PreprocessProvider,
} from "../shared/reader";
import { stopAllWebAudio, webOutput } from "./web";

type VoiceSettingsState = Extract<SettingsState<typeof voiceSettings.schema>, { status: "ready" }>;

const DEFAULT_VALUE = "__default";
const CUSTOM_VALUE = "__custom";
const CHEAPER_INFERENCE_BASE_URL = "https://api.cheaperinference.com/v1";
const OPENAI_BASE_URL = "https://api.openai.com/v1";

type OpenAiTtsPreset = "none" | "cheaper-inference" | "openai" | "custom";

function inferOpenAiTtsPreset(baseUrl: string): OpenAiTtsPreset {
  const clean = baseUrl.trim().replace(/\/+$/, "");
  if (!clean) return "none";
  if (clean === CHEAPER_INFERENCE_BASE_URL) return "cheaper-inference";
  if (clean === OPENAI_BASE_URL) return "openai";
  return "custom";
}

const openaiTtsPresetOptions = [
  { label: "Not configured", value: "none" },
  { label: "Cheaper Inference (api.cheaperinference.com)", value: "cheaper-inference" },
  { label: "OpenAI (api.openai.com)", value: "openai" },
  { label: "Custom OpenAI-compatible endpoint", value: "custom" },
] as const satisfies ReadonlyArray<{ label: string; value: OpenAiTtsPreset }>;

const fishModelOptionsBase = fishTtsModels.map((model) => ({
  label:
    model === "s3-pro"
      ? "s3-pro (default)"
      : model === "s3-pro-free"
        ? "s3-pro-free (free tier)"
        : model,
  value: model,
}));

const elevenModelOptionsBase = elevenLabsTtsModels.map((model) => ({
  label: model === "eleven-v4-turbo" ? "eleven-v4-turbo (default)" : model,
  value: model,
}));

const elevenVoiceSelectOptions = [
  ...elevenLabsVoicePresets.map((p) => ({ label: p.label, value: p.value })),
  { label: "Custom voice ID...", value: CUSTOM_VALUE },
];

type AuditionVoice = "aoede" | "sulafat" | "leda" | "fish" | "eleven" | "openai";

const SAMPLE_PREPROCESS_TEXT = [
  "## Deployment summary",
  "",
  "Updated `server/auth/session.ts` and ran:",
  "```bash",
  "npm run build && npm test",
  "```",
  "",
  "| Service | Latency | Status |",
  "| --- | --- | --- |",
  "| API | 42ms | OK |",
  "| Worker | 118ms | OK |",
  "",
  "Docs: https://github.com/example/project/blob/main/docs/deploy.md",
].join("\n");

const geminiModelOptions = [
  { label: "Gemini 3.8 Flash TTS (recommended)", value: "gemini-3.8-flash-tts" },
  { label: "Gemini 3.8 Flash-Lite TTS (lower cost)", value: "gemini-3.8-flash-lite-tts" },
  { label: "Gemini 2.5 Flash Preview TTS", value: "gemini-2.5-flash-preview-tts" },
] as const satisfies ReadonlyArray<{ label: string; value: GeminiTtsModel }>;

const preprocessModeOptions = [
  { label: "Off (read cleaned Markdown)", value: "off" },
  { label: "Smart (code, tables, links, paths)", value: "smart" },
  { label: "Always (rewrite every reply)", value: "always" },
] as const satisfies ReadonlyArray<{ label: string; value: PreprocessMode }>;

const preprocessProviderOptions = [
  { label: "OpenAI-compatible endpoint", value: "openai" },
  { label: "Gemini API", value: "gemini" },
  { label: "Paseo Provider (no API key)", value: "paseo" },
] as const satisfies ReadonlyArray<{ label: string; value: PreprocessProvider }>;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatCacheBucket(bucket: { entries: number; bytes: number }): string {
  const label = bucket.entries === 1 ? "1 entry" : `${bucket.entries} entries`;
  return `${label} · ${formatBytes(bucket.bytes)}`;
}

function VoiceSettingsForm({
  settings,
  theme,
  playAudio,
  onSettingsSaved,
  onCacheCleared,
}: {
  settings: VoiceSettingsState;
  theme: PluginSurfaceProps["theme"];
  playAudio?: (clip: { base64: string; mimeType: string }) => Promise<void>;
  onSettingsSaved?: () => void;
  onCacheCleared?: () => void;
}) {
  const speak = useRpc(speakRpc);
  const saveProgress = useRpc(progressRpc);
  const testPreprocess = useRpc(preprocessRpc);
  const fetchPaseoProviders = useRpc(paseoProvidersRpc);
  const fetchCacheStatus = useRpc(cacheStatusRpc);
  const clearCache = useRpc(clearCacheRpc);
  const toast = useToast();

  const [googleCloudApiKey, setGoogleCloudApiKey] = useState(settings.values.googleCloudApiKey);
  const [geminiApiKey, setGeminiApiKey] = useState(settings.values.geminiApiKey);
  const [geminiModel, setGeminiModel] = useState<GeminiTtsModel>(settings.values.geminiModel);

  const [openaiTtsBaseUrl, setOpenaiTtsBaseUrl] = useState(settings.values.openaiTtsBaseUrl);
  const [openaiTtsApiKey, setOpenaiTtsApiKey] = useState(settings.values.openaiTtsApiKey);
  const [openaiTtsFishModel, setOpenaiTtsFishModel] = useState(settings.values.openaiTtsFishModel);
  const [openaiTtsFishVoice, setOpenaiTtsFishVoice] = useState(settings.values.openaiTtsFishVoice);
  const [openaiTtsElevenModel, setOpenaiTtsElevenModel] = useState(
    settings.values.openaiTtsElevenModel,
  );
  const [openaiTtsElevenVoice, setOpenaiTtsElevenVoice] = useState(
    settings.values.openaiTtsElevenVoice,
  );
  const [openaiTtsCustomModel, setOpenaiTtsCustomModel] = useState(
    settings.values.openaiTtsCustomModel,
  );
  const [openaiTtsCustomVoice, setOpenaiTtsCustomVoice] = useState(
    settings.values.openaiTtsCustomVoice,
  );
  const [elevenCustomVoiceMode, setElevenCustomVoiceMode] = useState(
    () =>
      Boolean(settings.values.openaiTtsElevenVoice) &&
      !elevenLabsVoicePresets.some((p) => p.value === settings.values.openaiTtsElevenVoice),
  );
  const [openaiTtsPresetChoice, setOpenaiTtsPresetChoice] = useState<OpenAiTtsPreset>(() =>
    inferOpenAiTtsPreset(settings.values.openaiTtsBaseUrl),
  );

  const [preprocessMode, setPreprocessMode] = useState<PreprocessMode>(settings.values.preprocessMode);
  const [preprocessProvider, setPreprocessProvider] = useState<PreprocessProvider>(
    settings.values.preprocessProvider,
  );
  const [preprocessBaseUrl, setPreprocessBaseUrl] = useState(settings.values.preprocessBaseUrl);
  const [preprocessApiKey, setPreprocessApiKey] = useState(settings.values.preprocessApiKey);
  const [preprocessModel, setPreprocessModel] = useState(settings.values.preprocessModel);
  const [preprocessDisableThinking, setPreprocessDisableThinking] = useState(
    settings.values.preprocessDisableThinking,
  );
  const [preprocessGeminiModel, setPreprocessGeminiModel] = useState(
    settings.values.preprocessGeminiModel,
  );
  const [preprocessGeminiApiKey, setPreprocessGeminiApiKey] = useState(
    settings.values.preprocessGeminiApiKey,
  );
  const [preprocessPaseoProvider, setPreprocessPaseoProvider] = useState(
    settings.values.preprocessPaseoProvider,
  );
  const [preprocessPaseoModel, setPreprocessPaseoModel] = useState(
    settings.values.preprocessPaseoModel,
  );
  const [preprocessPaseoThinking, setPreprocessPaseoThinking] = useState(
    settings.values.preprocessPaseoThinking,
  );
  const [preprocessPrompt, setPreprocessPrompt] = useState(settings.values.preprocessPrompt);

  const [testingVoice, setTestingVoice] = useState<AuditionVoice | null>(null);
  const [testStatus, setTestStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [openaiTestStatus, setOpenaiTestStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [testingRewrite, setTestingRewrite] = useState(false);
  const [rewriteStatus, setRewriteStatus] = useState<{
    tone: "ok" | "error";
    header: string;
    preview?: string;
  } | null>(null);
  const [clearingCache, setClearingCache] = useState(false);
  const [cacheOverride, setCacheOverride] = useState<CacheStatus | null>(null);
  const [cacheError, setCacheError] = useState<string | null>(null);

  useEffect(() => {
    setGoogleCloudApiKey(settings.values.googleCloudApiKey);
    setGeminiApiKey(settings.values.geminiApiKey);
    setGeminiModel(settings.values.geminiModel);
    setOpenaiTtsBaseUrl(settings.values.openaiTtsBaseUrl);
    setOpenaiTtsPresetChoice(inferOpenAiTtsPreset(settings.values.openaiTtsBaseUrl));
    setOpenaiTtsApiKey(settings.values.openaiTtsApiKey);
    setOpenaiTtsFishModel(settings.values.openaiTtsFishModel);
    setOpenaiTtsFishVoice(settings.values.openaiTtsFishVoice);
    setOpenaiTtsElevenModel(settings.values.openaiTtsElevenModel);
    setOpenaiTtsElevenVoice(settings.values.openaiTtsElevenVoice);
    setElevenCustomVoiceMode(
      Boolean(settings.values.openaiTtsElevenVoice) &&
        !elevenLabsVoicePresets.some((p) => p.value === settings.values.openaiTtsElevenVoice),
    );
    setOpenaiTtsCustomModel(settings.values.openaiTtsCustomModel);
    setOpenaiTtsCustomVoice(settings.values.openaiTtsCustomVoice);
    setPreprocessMode(settings.values.preprocessMode);
    setPreprocessProvider(settings.values.preprocessProvider);
    setPreprocessBaseUrl(settings.values.preprocessBaseUrl);
    setPreprocessApiKey(settings.values.preprocessApiKey);
    setPreprocessModel(settings.values.preprocessModel);
    setPreprocessDisableThinking(settings.values.preprocessDisableThinking);
    setPreprocessGeminiModel(settings.values.preprocessGeminiModel);
    setPreprocessGeminiApiKey(settings.values.preprocessGeminiApiKey);
    setPreprocessPaseoProvider(settings.values.preprocessPaseoProvider);
    setPreprocessPaseoModel(settings.values.preprocessPaseoModel);
    setPreprocessPaseoThinking(settings.values.preprocessPaseoThinking);
    setPreprocessPrompt(settings.values.preprocessPrompt);
  }, [settings.revision, settings.values]);

  const providersQuery = useQuery({
    queryKey: ["read-aloud", "paseo-providers"],
    queryFn: () => fetchPaseoProviders({}),
    enabled: preprocessProvider === "paseo",
    staleTime: 60_000,
    retry: false,
  });

  const cacheQuery = useQuery({
    queryKey: ["read-aloud", "cache-status"],
    queryFn: () => fetchCacheStatus({}),
    staleTime: 0,
    refetchOnMount: "always",
    retry: false,
  });
  const cacheData = cacheOverride ?? cacheQuery.data;

  const handleClearCache = useCallback(async () => {
    if (clearingCache) return;
    setClearingCache(true);
    setCacheError(null);
    try {
      const next = await clearCache({ target: "all" });
      onCacheCleared?.();
      setCacheOverride(next);
      toast.show("Read Aloud cache cleared.");
      void cacheQuery.refetch().then(
        () => setCacheOverride(null),
        () => {},
      );
    } catch (err) {
      setCacheError(err instanceof Error ? err.message : String(err));
    } finally {
      setClearingCache(false);
    }
  }, [clearingCache, clearCache, onCacheCleared, toast, cacheQuery]);

  const buildNextValues = useCallback(
    () => ({
      googleCloudApiKey: googleCloudApiKey.trim(),
      geminiApiKey: geminiApiKey.trim(),
      geminiModel,
      openaiTtsBaseUrl: openaiTtsBaseUrl.trim(),
      openaiTtsApiKey: openaiTtsApiKey.trim(),
      openaiTtsFishModel: openaiTtsFishModel.trim() || DEFAULT_FISH_TTS_MODEL,
      openaiTtsFishVoice: openaiTtsFishVoice.trim(),
      openaiTtsElevenModel: openaiTtsElevenModel.trim() || DEFAULT_ELEVENLABS_TTS_MODEL,
      openaiTtsElevenVoice: openaiTtsElevenVoice.trim() || DEFAULT_ELEVENLABS_VOICE_ID,
      openaiTtsCustomModel: openaiTtsCustomModel.trim(),
      openaiTtsCustomVoice: openaiTtsCustomVoice.trim(),
      preprocessMode,
      preprocessProvider,
      preprocessBaseUrl: preprocessBaseUrl.trim(),
      preprocessApiKey: preprocessApiKey.trim(),
      preprocessModel: preprocessModel.trim(),
      preprocessDisableThinking,
      preprocessGeminiModel: preprocessGeminiModel.trim() || "gemini-2.5-flash-lite",
      preprocessGeminiApiKey: preprocessGeminiApiKey.trim(),
      preprocessPaseoProvider: preprocessPaseoProvider.trim(),
      preprocessPaseoModel: preprocessPaseoModel.trim(),
      preprocessPaseoThinking: preprocessPaseoThinking.trim(),
      preprocessPrompt,
    }),
    [
      googleCloudApiKey,
      geminiApiKey,
      geminiModel,
      openaiTtsBaseUrl,
      openaiTtsApiKey,
      openaiTtsFishModel,
      openaiTtsFishVoice,
      openaiTtsElevenModel,
      openaiTtsElevenVoice,
      openaiTtsCustomModel,
      openaiTtsCustomVoice,
      preprocessMode,
      preprocessProvider,
      preprocessBaseUrl,
      preprocessApiKey,
      preprocessModel,
      preprocessDisableThinking,
      preprocessGeminiModel,
      preprocessGeminiApiKey,
      preprocessPaseoProvider,
      preprocessPaseoModel,
      preprocessPaseoThinking,
      preprocessPrompt,
    ],
  );

  const v = settings.values;
  const dirty =
    googleCloudApiKey.trim() !== v.googleCloudApiKey ||
    geminiApiKey.trim() !== v.geminiApiKey ||
    geminiModel !== v.geminiModel ||
    openaiTtsBaseUrl.trim() !== v.openaiTtsBaseUrl ||
    openaiTtsApiKey.trim() !== v.openaiTtsApiKey ||
    (openaiTtsFishModel.trim() || DEFAULT_FISH_TTS_MODEL) !== v.openaiTtsFishModel ||
    openaiTtsFishVoice.trim() !== v.openaiTtsFishVoice ||
    (openaiTtsElevenModel.trim() || DEFAULT_ELEVENLABS_TTS_MODEL) !== v.openaiTtsElevenModel ||
    (openaiTtsElevenVoice.trim() || DEFAULT_ELEVENLABS_VOICE_ID) !== v.openaiTtsElevenVoice ||
    openaiTtsCustomModel.trim() !== v.openaiTtsCustomModel ||
    openaiTtsCustomVoice.trim() !== v.openaiTtsCustomVoice ||
    preprocessMode !== v.preprocessMode ||
    preprocessProvider !== v.preprocessProvider ||
    preprocessBaseUrl.trim() !== v.preprocessBaseUrl ||
    preprocessApiKey.trim() !== v.preprocessApiKey ||
    preprocessModel.trim() !== v.preprocessModel ||
    preprocessDisableThinking !== v.preprocessDisableThinking ||
    (preprocessGeminiModel.trim() || "gemini-2.5-flash-lite") !== v.preprocessGeminiModel ||
    preprocessGeminiApiKey.trim() !== v.preprocessGeminiApiKey ||
    preprocessPaseoProvider.trim() !== v.preprocessPaseoProvider ||
    preprocessPaseoModel.trim() !== v.preprocessPaseoModel ||
    preprocessPaseoThinking.trim() !== v.preprocessPaseoThinking ||
    preprocessPrompt !== v.preprocessPrompt;

  const hasSavedGoogleKey = Boolean(
    settings.values.googleCloudApiKey.trim() || settings.values.geminiApiKey.trim(),
  );

  const handleSave = useCallback(async () => {
    const ok = await settings.save(buildNextValues(), settings.revision);
    if (ok) {
      setTestStatus(null);
      setOpenaiTestStatus(null);
      setRewriteStatus(null);
      onSettingsSaved?.();
      toast.show("Read Aloud settings saved.");
    }
    return ok;
  }, [settings, buildNextValues, onSettingsSaved, toast]);

  const handleTest = useCallback(
    async (voice: AuditionVoice) => {
      if (testingVoice) return;
      const isOpenAiVoice = voice === "fish" || voice === "eleven" || voice === "openai";
      const setStatus = isOpenAiVoice ? setOpenaiTestStatus : setTestStatus;
      setTestingVoice(voice);
      setStatus(null);
      try {
        if (dirty) {
          const saved = await settings.save(buildNextValues(), settings.revision);
          if (!saved) {
            setStatus({ tone: "error", text: "Save settings before testing." });
            return;
          }
          onSettingsSaved?.();
        }
        const sample =
          voice === "aoede"
            ? "Hi! This is Aoede, breezy and natural for your Paseo replies."
            : voice === "sulafat"
              ? "Hi! This is Sulafat, warm and gentle for your Paseo replies."
              : voice === "leda"
                ? "Hi! This is Leda, bright and clear for your Paseo replies."
                : voice === "fish"
                  ? "Hi! This is Fish Audio via your OpenAI-compatible TTS endpoint."
                  : voice === "eleven"
                    ? "Hi! This is ElevenLabs via your OpenAI-compatible TTS endpoint."
                    : "Hi! This is your custom OpenAI-compatible text-to-speech voice.";
        const clips = await speak({
          voice,
          speed: 1,
          text: sample,
          shortClips: false,
          strict: true,
        });
        const first = clips[0];
        if (!first) throw new Error("No audio returned.");
        stopAllWebAudio();
        const out = webOutput();
        if (out) {
          const pb = out(first, 0, 1);
          void pb.done.catch(() => {});
        } else if (playAudio) {
          void playAudio({ base64: first.base64, mimeType: first.mimeType });
        }
        // Make this voice the default for new replies once verified.
        void saveProgress({
          id: "__settings_default__",
          save: { fraction: 0, voice, speed: 1 },
        }).catch(() => {});
        setStatus({
          tone: "ok",
          text: `Playing via ${first.provider ?? (isOpenAiVoice ? "OpenAI TTS" : "Google HD")} — set as default voice.`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setStatus({ tone: "error", text: msg });
      } finally {
        setTestingVoice(null);
      }
    },
    [testingVoice, dirty, settings, buildNextValues, onSettingsSaved, speak, playAudio, saveProgress],
  );

  const handleTestRewrite = useCallback(async () => {
    if (testingRewrite) return;
    setTestingRewrite(true);
    setRewriteStatus(null);
    try {
      if (dirty) {
        const saved = await settings.save(buildNextValues(), settings.revision);
        if (!saved) {
          setRewriteStatus({ tone: "error", header: "Save settings before testing rewrite." });
          return;
        }
        onSettingsSaved?.();
      }
      const result = await testPreprocess({
        id: "__settings_test__",
        text: SAMPLE_PREPROCESS_TEXT,
        force: true,
        test: true,
      });
      const meta = [result.model || result.provider || "LLM", result.durationMs ? `${result.durationMs} ms` : null]
        .filter(Boolean)
        .join(" · ");
      setRewriteStatus({
        tone: "ok",
        header: `Rewritten via ${meta}`,
        preview: result.text.slice(0, 600),
      });
    } catch (err) {
      setRewriteStatus({
        tone: "error",
        header: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingRewrite(false);
    }
  }, [testingRewrite, dirty, settings, buildNextValues, onSettingsSaved, testPreprocess]);

  const c = theme.colors;
  const mutedStyle = useMemo(
    () => ({ color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }),
    [c.foregroundMuted, theme.fontSize?.sm],
  );
  const bodyStyle = useMemo(
    () => ({ color: c.foreground, fontSize: theme.fontSize?.sm ?? 13 }),
    [c.foreground, theme.fontSize?.sm],
  );
  const okStyle = useMemo(
    () => ({ color: c.accent, fontSize: theme.fontSize?.sm ?? 13 }),
    [c.accent, theme.fontSize?.sm],
  );
  const errStyle = useMemo(
    () => ({ color: c.statusDanger, fontSize: theme.fontSize?.sm ?? 13 }),
    [c.statusDanger, theme.fontSize?.sm],
  );

  const activeRoute = settings.values.googleCloudApiKey.trim()
    ? "Google Cloud Chirp 3: HD (1M free chars/month, private)"
    : settings.values.geminiApiKey.trim()
      ? `Gemini TTS (${settings.values.geminiModel})`
      : "Not configured yet (Umbriel / Gacrux will fall back to Edge)";

  const fishModelOptions = useMemo(() => {
    const trimmed = openaiTtsFishModel.trim();
    if (trimmed && !(fishTtsModels as readonly string[]).includes(trimmed)) {
      return [...fishModelOptionsBase, { label: `${trimmed} (saved)`, value: trimmed }];
    }
    return fishModelOptionsBase;
  }, [openaiTtsFishModel]);

  const elevenModelOptions = useMemo(() => {
    const trimmed = openaiTtsElevenModel.trim();
    if (trimmed && !(elevenLabsTtsModels as readonly string[]).includes(trimmed)) {
      return [...elevenModelOptionsBase, { label: `${trimmed} (saved)`, value: trimmed }];
    }
    return elevenModelOptionsBase;
  }, [openaiTtsElevenModel]);

  const selectedElevenVoicePreset = elevenCustomVoiceMode
    ? CUSTOM_VALUE
    : elevenLabsVoicePresets.some((p) => p.value === openaiTtsElevenVoice.trim())
      ? openaiTtsElevenVoice.trim()
      : CUSTOM_VALUE;

  const activeOpenAiTtsRoute = openaiTtsBaseUrl.trim()
    ? `${openaiTtsBaseUrl.trim()} · Fish: ${openaiTtsFishModel.trim() || DEFAULT_FISH_TTS_MODEL} · ElevenLabs: ${openaiTtsElevenModel.trim() || DEFAULT_ELEVENLABS_TTS_MODEL}`
    : "Not configured yet (Fish / ElevenLabs / Custom will fall back to Edge)";

  const paseoProviders = providersQuery.data?.providers ?? [];
  const selectedPaseoProvider = paseoProviders.find((p) => p.id === preprocessPaseoProvider);
  const paseoProviderOptions = useMemo(() => {
    const options = [{ label: "Select provider...", value: DEFAULT_VALUE }];
    for (const p of paseoProviders) {
      options.push({ label: p.label, value: p.id });
    }
    if (
      preprocessPaseoProvider &&
      !paseoProviders.some((p) => p.id === preprocessPaseoProvider)
    ) {
      options.push({ label: `${preprocessPaseoProvider} (saved)`, value: preprocessPaseoProvider });
    }
    return options;
  }, [paseoProviders, preprocessPaseoProvider]);

  const paseoModels = selectedPaseoProvider?.models ?? [];
  const paseoModelOptions = useMemo(() => {
    const options = [{ label: "Default model", value: DEFAULT_VALUE }];
    for (const m of paseoModels) {
      options.push({ label: m.label, value: m.id });
    }
    if (preprocessPaseoModel && !paseoModels.some((m) => m.id === preprocessPaseoModel)) {
      options.push({ label: `${preprocessPaseoModel} (saved)`, value: preprocessPaseoModel });
    }
    return options;
  }, [paseoModels, preprocessPaseoModel]);

  const chosenPaseoModel =
    (preprocessPaseoModel ? paseoModels.find((m) => m.id === preprocessPaseoModel) : undefined) ??
    paseoModels.find((m) => m.isDefault) ??
    paseoModels[0];
  const paseoThinkingLevels = chosenPaseoModel?.thinking ?? [];
  const paseoThinkingOptions = useMemo(() => {
    const options = [{ label: "Default", value: DEFAULT_VALUE }];
    for (const t of paseoThinkingLevels) {
      options.push({ label: t.label, value: t.id });
    }
    if (
      preprocessPaseoThinking &&
      !paseoThinkingLevels.some((t) => t.id === preprocessPaseoThinking)
    ) {
      options.push({ label: `${preprocessPaseoThinking} (saved)`, value: preprocessPaseoThinking });
    }
    return options;
  }, [paseoThinkingLevels, preprocessPaseoThinking]);

  return (
    <View style={{ gap: 20 }}>
      <SettingsSection title="Google HD Voices (Aoede · Sulafat · Leda · Umbriel)">
        <SettingsCard>
          <SettingsInput
            key={`gcp-${settings.revision}`}
            label="Google Cloud TTS API key"
            hint="Recommended: unlocks Chirp 3: HD voices (1M free chars/month, data not used for training). Enable Cloud Text-to-Speech API in GCP."
            placeholder="AIza..."
            initialValue={googleCloudApiKey}
            onChangeText={setGoogleCloudApiKey}
            secureTextEntry
            disabled={settings.saving}
          />
          <SettingsInput
            key={`gem-${settings.revision}`}
            label="Gemini API key (optional fallback)"
            hint="Alternative from aistudio.google.com (free tier has 10 req/day per model; resets daily at midnight PT). Used when Google Cloud TTS key is empty."
            placeholder="AIza..."
            initialValue={geminiApiKey}
            onChangeText={setGeminiApiKey}
            secureTextEntry
            disabled={settings.saving}
          />
          <SettingsSelect
            label="Gemini TTS model"
            hint="Only used when routing through the Gemini API key."
            value={geminiModel}
            options={geminiModelOptions}
            disabled={settings.saving}
            onValueChange={(value) => setGeminiModel(value as GeminiTtsModel)}
          />
          <SettingsAction
            label={dirty ? "Unsaved changes" : "Settings are up to date"}
            actionLabel={settings.saving ? "Saving..." : "Save"}
            disabled={settings.saving || !dirty}
            onPress={() => void handleSave()}
          />
        </SettingsCard>

        {settings.saveError ? (
          <Text accessibilityRole="alert" style={errStyle}>
            {settings.saveError}
          </Text>
        ) : null}

        <SettingsCard>
          <SettingsRow label="Active Google backend">
            <Text style={mutedStyle}>{activeRoute}</Text>
          </SettingsRow>
          <SettingsAction
            label="Audition Aoede (Female · Breezy & Natural)"
            hint="Saves pending key changes, plays a short clip, and sets Aoede as default."
            actionLabel={testingVoice === "aoede" ? "Synthesizing..." : "Test Aoede"}
            disabled={Boolean(testingVoice) || settings.saving || (!hasSavedGoogleKey && !dirty)}
            onPress={() => void handleTest("aoede")}
          />
          <SettingsAction
            label="Audition Sulafat (Female · Warm & Gentle)"
            hint="Saves pending key changes, plays a short clip, and sets Sulafat as default."
            actionLabel={testingVoice === "sulafat" ? "Synthesizing..." : "Test Sulafat"}
            disabled={Boolean(testingVoice) || settings.saving || (!hasSavedGoogleKey && !dirty)}
            onPress={() => void handleTest("sulafat")}
          />
          <SettingsAction
            label="Audition Leda (Female · Youthful & Bright)"
            hint="Saves pending key changes, plays a short clip, and sets Leda as default."
            actionLabel={testingVoice === "leda" ? "Synthesizing..." : "Test Leda"}
            disabled={Boolean(testingVoice) || settings.saving || (!hasSavedGoogleKey && !dirty)}
            onPress={() => void handleTest("leda")}
          />
        </SettingsCard>

        {testStatus ? (
          <View style={{ paddingHorizontal: 4 }}>
            <Text
              accessibilityRole={testStatus.tone === "error" ? "alert" : undefined}
              style={testStatus.tone === "error" ? errStyle : okStyle}
            >
              {testStatus.text}
            </Text>
          </View>
        ) : null}
      </SettingsSection>

      <SettingsSection title="OpenAI-Compatible TTS (Cheaper Inference · ElevenLabs · Fish)">
        <SettingsCard>
          <SettingsSelect
            label="Endpoint preset"
            hint="Use Cheaper Inference to access Fish Audio (s3-pro, drama-3) and ElevenLabs (eleven-v4-turbo) through one OpenAI-compatible key."
            value={openaiTtsPresetChoice}
            options={openaiTtsPresetOptions}
            disabled={settings.saving}
            onValueChange={(value) => {
              const preset = value as OpenAiTtsPreset;
              setOpenaiTtsPresetChoice(preset);
              if (preset === "none") setOpenaiTtsBaseUrl("");
              else if (preset === "cheaper-inference") setOpenaiTtsBaseUrl(CHEAPER_INFERENCE_BASE_URL);
              else if (preset === "openai") setOpenaiTtsBaseUrl(OPENAI_BASE_URL);
            }}
          />
          <SettingsInput
            key={`oatt-url-${settings.revision}-${openaiTtsPresetChoice}`}
            label="Base URL"
            hint="Remote endpoints must use https://. Plain http:// is allowed only for localhost/127.0.0.1/[::1]."
            placeholder={CHEAPER_INFERENCE_BASE_URL}
            initialValue={openaiTtsBaseUrl}
            onChangeText={(next) => {
              setOpenaiTtsBaseUrl(next);
              setOpenaiTtsPresetChoice(inferOpenAiTtsPreset(next));
            }}
            disabled={settings.saving}
          />
          <SettingsInput
            key={`oatt-key-${settings.revision}`}
            label="API key"
            hint="Optional when CHEAPER_INFERENCE_API_KEY (for api.cheaperinference.com) or OPENAI_API_KEY (for api.openai.com) is set in the daemon environment, or for loopback servers."
            placeholder="ci_... / sk-..."
            initialValue={openaiTtsApiKey}
            onChangeText={setOpenaiTtsApiKey}
            secureTextEntry
            disabled={settings.saving}
          />
          <SettingsSelect
            label="Fish Audio model"
            hint="Use s3-pro-free for zero-cost testing or s3-pro / drama-3 for Fish voices."
            value={openaiTtsFishModel.trim() || DEFAULT_FISH_TTS_MODEL}
            options={fishModelOptions}
            disabled={settings.saving}
            onValueChange={setOpenaiTtsFishModel}
          />
          <SettingsInput
            key={`oatt-fish-voice-${settings.revision}`}
            label="Fish voice ID (optional)"
            hint="Leave blank to use the model's default voice, or paste a Fish reference ID (e.g. Adrian: bf322df2096a46f18c579d0baa36f41d)."
            placeholder="Default model voice"
            initialValue={openaiTtsFishVoice}
            onChangeText={setOpenaiTtsFishVoice}
            disabled={settings.saving}
          />
          <SettingsSelect
            label="ElevenLabs model"
            hint="Default: eleven-v4-turbo."
            value={openaiTtsElevenModel.trim() || DEFAULT_ELEVENLABS_TTS_MODEL}
            options={elevenModelOptions}
            disabled={settings.saving}
            onValueChange={setOpenaiTtsElevenModel}
          />
          <SettingsSelect
            label="ElevenLabs voice"
            hint="Pick a preset or choose Custom voice ID to paste any 20-character ElevenLabs voice ID."
            value={selectedElevenVoicePreset}
            options={elevenVoiceSelectOptions}
            disabled={settings.saving}
            onValueChange={(value) => {
              if (value === CUSTOM_VALUE) {
                setElevenCustomVoiceMode(true);
              } else {
                setElevenCustomVoiceMode(false);
                setOpenaiTtsElevenVoice(value);
              }
            }}
          />
          {selectedElevenVoicePreset === CUSTOM_VALUE ? (
            <SettingsInput
              key={`oatt-eleven-voice-${settings.revision}`}
              label="Custom ElevenLabs voice ID"
              hint="Default Sarah ID: EXAVITQu4vr4xnSDxMaL."
              placeholder={DEFAULT_ELEVENLABS_VOICE_ID}
              initialValue={openaiTtsElevenVoice}
              onChangeText={setOpenaiTtsElevenVoice}
              disabled={settings.saving}
            />
          ) : null}
          <SettingsInput
            key={`oatt-custom-model-${settings.revision}`}
            label="Custom TTS model (optional)"
            hint="Used by the Custom · OpenAI TTS voice (e.g. inworld-tts-2-flash, tts-1, grok-tts)."
            placeholder="inworld-tts-2-flash"
            initialValue={openaiTtsCustomModel}
            onChangeText={setOpenaiTtsCustomModel}
            disabled={settings.saving}
          />
          <SettingsInput
            key={`oatt-custom-voice-${settings.revision}`}
            label="Custom TTS voice (optional)"
            hint="Leave blank to omit the voice field."
            placeholder="Ashley / alloy"
            initialValue={openaiTtsCustomVoice}
            onChangeText={setOpenaiTtsCustomVoice}
            disabled={settings.saving}
          />
          <SettingsAction
            label={dirty ? "Unsaved changes" : "Settings are up to date"}
            actionLabel={settings.saving ? "Saving..." : "Save"}
            disabled={settings.saving || !dirty}
            onPress={() => void handleSave()}
          />
        </SettingsCard>

        <SettingsCard>
          <SettingsRow label="Active OpenAI TTS">
            <Text numberOfLines={2} style={mutedStyle}>{activeOpenAiTtsRoute}</Text>
          </SettingsRow>
          <SettingsAction
            label="Audition Fish Audio"
            hint="Saves pending changes, plays a short clip via your Fish model, and sets Fish as default."
            actionLabel={testingVoice === "fish" ? "Synthesizing..." : "Test Fish"}
            disabled={Boolean(testingVoice) || settings.saving || !openaiTtsBaseUrl.trim()}
            onPress={() => void handleTest("fish")}
          />
          <SettingsAction
            label="Audition ElevenLabs"
            hint="Saves pending changes, plays a short clip via your ElevenLabs model, and sets ElevenLabs as default."
            actionLabel={testingVoice === "eleven" ? "Synthesizing..." : "Test ElevenLabs"}
            disabled={Boolean(testingVoice) || settings.saving || !openaiTtsBaseUrl.trim()}
            onPress={() => void handleTest("eleven")}
          />
          <SettingsAction
            label="Audition Custom OpenAI TTS"
            hint="Saves pending changes, plays a short clip via your custom model, and sets Custom as default."
            actionLabel={testingVoice === "openai" ? "Synthesizing..." : "Test Custom"}
            disabled={
              Boolean(testingVoice) ||
              settings.saving ||
              !openaiTtsBaseUrl.trim() ||
              !openaiTtsCustomModel.trim()
            }
            onPress={() => void handleTest("openai")}
          />
        </SettingsCard>

        {openaiTestStatus ? (
          <View style={{ paddingHorizontal: 4 }}>
            <Text
              accessibilityRole={openaiTestStatus.tone === "error" ? "alert" : undefined}
              style={openaiTestStatus.tone === "error" ? errStyle : okStyle}
            >
              {openaiTestStatus.text}
            </Text>
          </View>
        ) : null}
      </SettingsSection>

      <SettingsSection title="Speech Pre-processing (LLM)">
        <SettingsCard>
          <SettingsSelect
            label="Pre-process mode"
            hint="Smart rewrites replies that contain code blocks, tables, math, long URLs, or file paths. Rewritten playback highlights captions and keeps section headings."
            value={preprocessMode}
            options={preprocessModeOptions}
            disabled={settings.saving}
            onValueChange={(value) => setPreprocessMode(value as PreprocessMode)}
          />
          <SettingsSelect
            label="Rewrite provider"
            hint="Choose an OpenAI-compatible API (NVIDIA NIM, OpenRouter, Ollama, OpenAI), Gemini, or a configured Paseo provider."
            value={preprocessProvider}
            options={preprocessProviderOptions}
            disabled={settings.saving}
            onValueChange={(value) => setPreprocessProvider(value as PreprocessProvider)}
          />

          {preprocessProvider === "openai" ? (
            <>
              <SettingsInput
                key={`oa-url-${settings.revision}`}
                label="Base URL"
                hint="Remote endpoints must use https://. Plain http:// is allowed only for localhost/127.0.0.1/[::1]."
                placeholder="https://integrate.api.nvidia.com/v1"
                initialValue={preprocessBaseUrl}
                onChangeText={setPreprocessBaseUrl}
                disabled={settings.saving}
              />
              <SettingsInput
                key={`oa-model-${settings.revision}`}
                label="Model"
                hint="Example: nvidia/nemotron-3.5-super-vl-120b-a12b or gpt-4o-mini."
                placeholder="nvidia/nemotron-3.5-super-vl-120b-a12b"
                initialValue={preprocessModel}
                onChangeText={setPreprocessModel}
                disabled={settings.saving}
              />
              <SettingsInput
                key={`oa-key-${settings.revision}`}
                label="API key"
                hint="Optional when NVIDIA_API_KEY (for integrate.api.nvidia.com), CHEAPER_INFERENCE_API_KEY (for api.cheaperinference.com), or OPENAI_API_KEY (for api.openai.com) is set in the daemon environment, or for loopback servers."
                placeholder="nvapi-... / sk-..."
                initialValue={preprocessApiKey}
                onChangeText={setPreprocessApiKey}
                secureTextEntry
                disabled={settings.saving}
              />
              <SettingsSwitch
                label="Disable thinking / reasoning"
                hint="Sends chat_template_kwargs.enable_thinking=false on non-OpenAI hosts for faster rewrites; retries automatically if unsupported."
                value={preprocessDisableThinking}
                onValueChange={setPreprocessDisableThinking}
                disabled={settings.saving}
              />
            </>
          ) : null}

          {preprocessProvider === "gemini" ? (
            <>
              <SettingsInput
                key={`gm-model-${settings.revision}`}
                label="Gemini rewrite model"
                hint="Default: gemini-2.5-flash-lite."
                placeholder="gemini-2.5-flash-lite"
                initialValue={preprocessGeminiModel}
                onChangeText={setPreprocessGeminiModel}
                disabled={settings.saving}
              />
              <SettingsInput
                key={`gm-key-${settings.revision}`}
                label="API key override (optional)"
                hint="Leave blank to reuse the Gemini API key above, GEMINI_API_KEY, or GOOGLE_API_KEY from the daemon environment."
                placeholder="AIza..."
                initialValue={preprocessGeminiApiKey}
                onChangeText={setPreprocessGeminiApiKey}
                secureTextEntry
                disabled={settings.saving}
              />
              <SettingsSwitch
                label="Disable thinking / reasoning"
                hint="Sends thinkingBudget: 0 when supported; retries automatically if rejected."
                value={preprocessDisableThinking}
                onValueChange={setPreprocessDisableThinking}
                disabled={settings.saving}
              />
            </>
          ) : null}

          {preprocessProvider === "paseo" ? (
            <>
              <SettingsSelect
                label="Paseo provider"
                hint={
                  providersQuery.isLoading
                    ? "Loading available providers..."
                    : providersQuery.error
                      ? `Could not load providers: ${providersQuery.error.message}`
                      : "Runs a temporary background helper agent in an empty temp folder and archives it automatically."
                }
                value={preprocessPaseoProvider || DEFAULT_VALUE}
                options={paseoProviderOptions}
                disabled={settings.saving}
                onValueChange={(value) => {
                  const next = value === DEFAULT_VALUE ? "" : value;
                  setPreprocessPaseoProvider(next);
                  setPreprocessPaseoModel("");
                  setPreprocessPaseoThinking("");
                }}
              />
              {preprocessPaseoProvider ? (
                <SettingsSelect
                  label="Model"
                  hint="Choose Default to use the provider's configured default model."
                  value={preprocessPaseoModel || DEFAULT_VALUE}
                  options={paseoModelOptions}
                  disabled={settings.saving}
                  onValueChange={(value) => {
                    setPreprocessPaseoModel(value === DEFAULT_VALUE ? "" : value);
                    setPreprocessPaseoThinking("");
                  }}
                />
              ) : null}
              {preprocessPaseoProvider && paseoThinkingLevels.length > 0 ? (
                <SettingsSelect
                  label="Thinking level"
                  hint="Use a lower level for faster speech rewrites."
                  value={preprocessPaseoThinking || DEFAULT_VALUE}
                  options={paseoThinkingOptions}
                  disabled={settings.saving}
                  onValueChange={(value) =>
                    setPreprocessPaseoThinking(value === DEFAULT_VALUE ? "" : value)
                  }
                />
              ) : null}
            </>
          ) : null}

          <SettingsInput
            key={`prompt-${settings.revision}`}
            label="Custom rewrite prompt (optional)"
            hint="Leave blank to use the built-in spoken-script prompt that keeps section headings for chapters."
            placeholder="Use default spoken-script prompt"
            initialValue={preprocessPrompt}
            onChangeText={setPreprocessPrompt}
            disabled={settings.saving}
          />

          <SettingsAction
            label={dirty ? "Unsaved changes" : "Settings are up to date"}
            actionLabel={settings.saving ? "Saving..." : "Save"}
            disabled={settings.saving || !dirty}
            onPress={() => void handleSave()}
          />
          <SettingsAction
            label="Test rewrite"
            hint="Saves pending changes and rewrites a short sample containing a code block, table, and URL."
            actionLabel={testingRewrite ? "Rewriting..." : "Test rewrite"}
            disabled={testingRewrite || settings.saving}
            onPress={() => void handleTestRewrite()}
          />
        </SettingsCard>

        {rewriteStatus ? (
          <View
            style={{
              padding: 10,
              borderRadius: 10,
              borderWidth: 1,
              borderColor: c.border,
              backgroundColor: c.surface1,
              gap: 6,
            }}
          >
            <Text
              accessibilityRole={rewriteStatus.tone === "error" ? "alert" : undefined}
              style={rewriteStatus.tone === "error" ? errStyle : okStyle}
            >
              {rewriteStatus.header}
            </Text>
            {rewriteStatus.preview ? (
              <Text style={bodyStyle}>{rewriteStatus.preview}</Text>
            ) : null}
          </View>
        ) : null}
      </SettingsSection>

      <SettingsSection title="Cache">
        <SettingsCard>
          <SettingsRow
            label="Rewrite cache"
            hint="Rolling cache (rewrites.json) — auto-evicts oldest above 120 entries or 5 MB, and expires after 7 days unused."
          >
            <Text style={mutedStyle}>
              {cacheData
                ? formatCacheBucket(cacheData.rewrites)
                : cacheQuery.error
                  ? "Unavailable"
                  : "Loading..."}
            </Text>
          </SettingsRow>
          <SettingsRow
            label="Audio cache"
            hint="Rolling cache (audio-cache) — auto-evicts oldest above 500 entries or 100 MB, and expires after 7 days unused."
          >
            <Text style={mutedStyle}>
              {cacheData
                ? formatCacheBucket(cacheData.audio)
                : cacheQuery.error
                  ? "Unavailable"
                  : "Loading..."}
            </Text>
          </SettingsRow>
          <SettingsRow label="Total disk usage">
            <Text style={bodyStyle}>
              {cacheData
                ? formatCacheBucket({
                    entries: cacheData.rewrites.entries + cacheData.audio.entries,
                    bytes: cacheData.rewrites.bytes + cacheData.audio.bytes,
                  })
                : cacheQuery.error
                  ? "Unavailable"
                  : "Loading..."}
            </Text>
          </SettingsRow>
          <SettingsAction
            label="Clear cached rewrites and audio"
            hint="Old entries clear automatically; use this to wipe all cached rewrites and audio immediately. Saved playback progress is kept."
            actionLabel={clearingCache ? "Clearing..." : "Clear Cache"}
            disabled={
              clearingCache ||
              (cacheData != null &&
                cacheData.rewrites.entries === 0 &&
                cacheData.rewrites.bytes === 0 &&
                cacheData.audio.entries === 0 &&
                cacheData.audio.bytes === 0)
            }
            onPress={() => void handleClearCache()}
          />
        </SettingsCard>

        {cacheError || cacheQuery.error ? (
          <Text accessibilityRole="alert" style={errStyle}>
            {cacheError ||
              (cacheQuery.error instanceof Error
                ? cacheQuery.error.message
                : String(cacheQuery.error))}
          </Text>
        ) : null}
      </SettingsSection>
    </View>
  );
}

export function createVoiceSettingsScreen(
  playAudio?: (clip: { base64: string; mimeType: string }) => Promise<void>,
  onSettingsSaved?: () => void,
  onCacheCleared?: () => void,
) {
  return function VoiceSettingsScreen({ theme }: PluginSurfaceProps) {
    const settings = useSettings(voiceSettings);
    const style = useMemo(() => ({ color: theme.colors.foreground }), [theme.colors.foreground]);

    if (settings.status === "loading") {
      return <Text style={style}>Loading voice settings...</Text>;
    }
    if (settings.status !== "ready") {
      return (
        <SettingsSection title="Read Aloud Voices">
          <Text style={style}>{settings.error}</Text>
          <SettingsAction label="Reload settings" actionLabel="Reload" onPress={settings.reload} />
          {settings.status === "invalid" ? (
            <SettingsAction
              label="Reset invalid settings"
              actionLabel="Reset"
              onPress={settings.reset}
            />
          ) : null}
        </SettingsSection>
      );
    }
    return (
      <VoiceSettingsForm
        settings={settings}
        theme={theme}
        playAudio={playAudio}
        onSettingsSaved={onSettingsSaved}
        onCacheCleared={onCacheCleared}
      />
    );
  };
}
