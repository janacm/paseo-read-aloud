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
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import {
  progressRpc,
  speakRpc,
  voiceSettings,
  type GeminiTtsModel,
} from "../shared/reader";
import { stopAllWebAudio, webOutput } from "./web";

type VoiceSettingsState = Extract<SettingsState<typeof voiceSettings.schema>, { status: "ready" }>;

const geminiModelOptions = [
  { label: "Gemini 3.8 Flash TTS (recommended)", value: "gemini-3.8-flash-tts" },
  { label: "Gemini 3.8 Flash-Lite TTS (lower cost)", value: "gemini-3.8-flash-lite-tts" },
  { label: "Gemini 2.5 Flash Preview TTS", value: "gemini-2.5-flash-preview-tts" },
] as const satisfies ReadonlyArray<{ label: string; value: GeminiTtsModel }>;

function VoiceSettingsForm({
  settings,
  theme,
  playAudio,
}: {
  settings: VoiceSettingsState;
  theme: PluginSurfaceProps["theme"];
  playAudio?: (clip: { base64: string; mimeType: string }) => Promise<void>;
}) {
  const speak = useRpc(speakRpc);
  const saveProgress = useRpc(progressRpc);
  const toast = useToast();

  const [googleCloudApiKey, setGoogleCloudApiKey] = useState(settings.values.googleCloudApiKey);
  const [geminiApiKey, setGeminiApiKey] = useState(settings.values.geminiApiKey);
  const [geminiModel, setGeminiModel] = useState<GeminiTtsModel>(settings.values.geminiModel);
  const [testingVoice, setTestingVoice] = useState<"aoede" | "sulafat" | "leda" | null>(null);
  const [testStatus, setTestStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  useEffect(() => {
    setGoogleCloudApiKey(settings.values.googleCloudApiKey);
    setGeminiApiKey(settings.values.geminiApiKey);
    setGeminiModel(settings.values.geminiModel);
  }, [settings.revision, settings.values.googleCloudApiKey, settings.values.geminiApiKey, settings.values.geminiModel]);

  const dirty =
    googleCloudApiKey.trim() !== settings.values.googleCloudApiKey ||
    geminiApiKey.trim() !== settings.values.geminiApiKey ||
    geminiModel !== settings.values.geminiModel;

  const hasSavedGoogleKey = Boolean(
    settings.values.googleCloudApiKey.trim() || settings.values.geminiApiKey.trim(),
  );

  const handleSave = useCallback(async () => {
    const ok = await settings.save(
      {
        googleCloudApiKey: googleCloudApiKey.trim(),
        geminiApiKey: geminiApiKey.trim(),
        geminiModel,
      },
      settings.revision,
    );
    if (ok) {
      setTestStatus(null);
      toast.show("Read Aloud voice settings saved.");
    }
  }, [settings, googleCloudApiKey, geminiApiKey, geminiModel, toast]);

  const handleTest = useCallback(
    async (voice: "aoede" | "sulafat" | "leda") => {
      if (testingVoice) return;
      setTestingVoice(voice);
      setTestStatus(null);
      try {
        if (dirty) {
          const saved = await settings.save(
            {
              googleCloudApiKey: googleCloudApiKey.trim(),
              geminiApiKey: geminiApiKey.trim(),
              geminiModel,
            },
            settings.revision,
          );
          if (!saved) {
            setTestStatus({ tone: "error", text: "Save settings before testing." });
            return;
          }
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
    [
      testingVoice,
      dirty,
      settings,
      googleCloudApiKey,
      geminiApiKey,
      geminiModel,
      speak,
      playAudio,
      saveProgress,
    ],
  );

  const c = theme.colors;
  const mutedStyle = useMemo(
    () => ({ color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }),
    [c.foregroundMuted, theme.fontSize?.sm],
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

  return (
    <SettingsSection title="Google HD Voices (Aoede · Sulafat · Leda · Umbriel)">
      <SettingsCard>
        <SettingsInput
          label="Google Cloud TTS API key"
          hint="Recommended: unlocks Chirp 3: HD voices (1M free chars/month, data not used for training). Enable Cloud Text-to-Speech API in GCP."
          placeholder="AIza..."
          initialValue={googleCloudApiKey}
          onChangeText={setGoogleCloudApiKey}
          secureTextEntry
          disabled={settings.saving}
        />
        <SettingsInput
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
  );
}

export function createVoiceSettingsScreen(
  playAudio?: (clip: { base64: string; mimeType: string }) => Promise<void>,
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
    return <VoiceSettingsForm settings={settings} theme={theme} playAudio={playAudio} />;
  };
}
