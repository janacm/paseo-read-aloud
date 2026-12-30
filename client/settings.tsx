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
  paseoProvidersRpc,
  preprocessRpc,
  progressRpc,
  speakRpc,
  voiceSettings,
  type GeminiTtsModel,
  type PreprocessMode,
  type PreprocessProvider,
} from "../shared/reader";
import { stopAllWebAudio, webOutput } from "./web";

type VoiceSettingsState = Extract<SettingsState<typeof voiceSettings.schema>, { status: "ready" }>;

const DEFAULT_VALUE = "__default";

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

function VoiceSettingsForm({
  settings,
  theme,
  playAudio,
  onSettingsSaved,
}: {
  settings: VoiceSettingsState;
  theme: PluginSurfaceProps["theme"];
  playAudio?: (clip: { base64: string; mimeType: string }) => Promise<void>;
  onSettingsSaved?: () => void;
}) {
  const speak = useRpc(speakRpc);
  const saveProgress = useRpc(progressRpc);
  const testPreprocess = useRpc(preprocessRpc);
  const fetchPaseoProviders = useRpc(paseoProvidersRpc);
  const toast = useToast();

  const [googleCloudApiKey, setGoogleCloudApiKey] = useState(settings.values.googleCloudApiKey);
  const [geminiApiKey, setGeminiApiKey] = useState(settings.values.geminiApiKey);
  const [geminiModel, setGeminiModel] = useState<GeminiTtsModel>(settings.values.geminiModel);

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

  const [testingVoice, setTestingVoice] = useState<"aoede" | "sulafat" | "leda" | null>(null);
  const [testStatus, setTestStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
  const [testingRewrite, setTestingRewrite] = useState(false);
  const [rewriteStatus, setRewriteStatus] = useState<{
    tone: "ok" | "error";
    header: string;
    preview?: string;
  } | null>(null);

  useEffect(() => {
    setGoogleCloudApiKey(settings.values.googleCloudApiKey);
    setGeminiApiKey(settings.values.geminiApiKey);
    setGeminiModel(settings.values.geminiModel);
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

  const buildNextValues = useCallback(
    () => ({
      googleCloudApiKey: googleCloudApiKey.trim(),
      geminiApiKey: geminiApiKey.trim(),
      geminiModel,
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
      setRewriteStatus(null);
      onSettingsSaved?.();
      toast.show("Read Aloud settings saved.");
    }
    return ok;
  }, [settings, buildNextValues, onSettingsSaved, toast]);

  const handleTest = useCallback(
    async (voice: "aoede" | "sulafat" | "leda") => {
      if (testingVoice) return;
      setTestingVoice(voice);
      setTestStatus(null);
      try {
        if (dirty) {
          const saved = await settings.save(buildNextValues(), settings.revision);
          if (!saved) {
            setTestStatus({ tone: "error", text: "Save settings before testing." });
            return;
          }
          onSettingsSaved?.();
        }
        const sample =
          voice === "aoede"
            ? "Hi! This is Aoede, breezy and natural for your Paseo replies."
            : voice === "sulafat"
              ? "Hi! This is Sulafat, warm and gentle for your Paseo replies."
              : "Hi! This is Leda, bright and clear for your Paseo replies.";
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
        // Make this Google HD voice the default for new replies once verified.
        void saveProgress({
          id: "__settings_default__",
          save: { fraction: 0, voice, speed: 1 },
        }).catch(() => {});
        setTestStatus({
          tone: "ok",
          text: `Playing via ${first.provider ?? "Google HD"} — set as default voice.`,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setTestStatus({ tone: "error", text: msg });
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
                hint="Optional when NVIDIA_API_KEY (for integrate.api.nvidia.com) or OPENAI_API_KEY (for api.openai.com) is set in the daemon environment, or for loopback servers."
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
    </View>
  );
}

export function createVoiceSettingsScreen(
  playAudio?: (clip: { base64: string; mimeType: string }) => Promise<void>,
  onSettingsSaved?: () => void,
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
      />
    );
  };
}
