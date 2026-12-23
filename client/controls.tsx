import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Pressable, Text, View, type GestureResponderEvent } from "react-native";
import { skipSeconds, speeds, voiceOrder, voices } from "../shared/reader";
import { clock, locate } from "./article";
import { isRunning, type Player, type Reading } from "./player";

type Theme = PluginHostProps["theme"];

export function Button({ theme, label, icon, iconAfter, caption, primary, active, disabled, onPress, onHoverIn, onPressIn }: {
  theme: Theme;
  label: string;
  icon?: string;
  iconAfter?: boolean;
  caption?: string;
  primary?: boolean;
  active?: boolean;
  disabled?: boolean;
  onPress(): void;
  onHoverIn?(): void;
  onPressIn?(): void;
}) {
  const c = theme.colors;
  const color = primary ? c.accentForeground : active ? c.accent : c.foregroundMuted;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} disabled={disabled}
      onPress={onPress} onHoverIn={onHoverIn} onPressIn={onPressIn} style={({ pressed }) => ({
        minHeight: primary ? 44 : 36, minWidth: primary ? 44 : 34, borderRadius: 22,
        flexDirection: iconAfter ? "row-reverse" : "row", alignItems: "center", justifyContent: "center", gap: 4,
        paddingHorizontal: caption ? 9 : 0, opacity: disabled ? 0.35 : pressed ? 0.6 : 1,
        backgroundColor: primary ? c.accent : active || pressed ? c.surface2 : undefined,
      })}>
      {icon && <Icon name={icon} size={primary ? 22 : 17} color={color} />}
      {caption && <Text style={{ fontSize: theme.fontSize?.sm ?? 13, color, fontWeight: active ? "600" : "500" }}>{caption}</Text>}
    </Pressable>
  );
}

function SeekBar({ theme, player, reading, preview, setPreview }: {
  theme: Theme; player: Player; reading: Reading;
  preview: number | null; setPreview(n: number | null): void;
}) {
  const width = useRef(0);
  const drag = useRef<{ origin: number; width: number; from: number; resume: boolean; at: number } | null>(null);
  const position = preview ?? reading.fraction;
  const pct = `${position * 100}%` as const;
  const c = theme.colors;
  const change = (e: GestureResponderEvent) => {
    const d = drag.current;
    if (!d || !d.width) return;
    const x = e.nativeEvent.pageX - d.origin;
    if (!Number.isFinite(x)) return;
    d.at = x <= 2 ? 0 : x >= d.width - 2 ? 1 : x / d.width;
    setPreview(d.at);
  };
  const end = (cancel: boolean) => {
    const d = drag.current;
    drag.current = null;
    setPreview(null);
    if (d && player.snapshot()?.id === reading.id) player.seek(cancel ? d.from : d.at, d.resume);
  };
  const track = { height: 44, justifyContent: "center", cursor: "pointer", touchAction: "none" } as const;
  return (
    <View accessible accessibilityRole="adjustable" accessibilityLabel="Reading progress"
      accessibilityValue={{ min: 0, max: 100, now: Math.round(position * 100) }}
      aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(position * 100)}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={({ nativeEvent }) => {
        const delta = nativeEvent.actionName === "increment" ? 1 : -1;
        player.skip(delta * skipSeconds);
      }}
      style={track} onLayout={e => { width.current = e.nativeEvent.layout.width; }}
      onStartShouldSetResponder={() => true}
      onResponderTerminationRequest={() => false}
      onResponderGrant={e => {
        const { pageX, locationX } = e.nativeEvent;
        const resume = isRunning(reading);
        const offset = locationX - width.current * position;
        drag.current = {
          origin: pageX - locationX + (Math.abs(offset) <= 9 ? offset : 0),
          width: width.current, at: position, from: position, resume,
        };
        player.pause();
        change(e);
      }}
      onResponderMove={change}
      onResponderRelease={e => { change(e); end(false); }}
      onResponderTerminate={() => end(true)}>
      <View pointerEvents="none" style={{ height: 5, borderRadius: 3, backgroundColor: c.border }}>
        <View style={{ width: pct, height: 5, backgroundColor: c.accent, borderRadius: 3 }} />
        <View style={{ position: "absolute", left: pct, top: -6, marginLeft: -8,
          width: 17, height: 17, borderRadius: 9, backgroundColor: c.accent,
          transform: [{ scale: preview === null ? 1 : 1.25 }] }} />
      </View>
    </View>
  );
}

const status = {
  loading: "Preparing audio...", playing: "Playing", paused: "Paused", error: "Playback failed", done: "Finished",
};

export function Controls({ theme, player, reading: r, onOpenSettings }: {
  theme: Theme; player: Player; reading: Reading; onOpenSettings?(): void;
}) {
  const [preview, setPreview] = useState<number | null>(null);
  const [menu, setMenu] = useState<"chapters" | "voice" | "speed" | null>(null);
  const c = theme.colors;
  const small = { color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 };
  const body = { color: c.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const { article } = r;
  const position = preview ?? r.fraction;
  const index = locate(article, position);
  const part = article.passages[index];
  const chapter = part?.chapter ?? -1;
  const heading = article.chapters[chapter]?.title;
  const next = article.passages[index + 1];
  const byChapter = article.chapters.length > 1;
  const points = byChapter ? article.chapters : article.passages;
  const at = byChapter ? chapter : index;
  const running = isRunning(r);
  const seekTo = (seconds: number) => player.seek(seconds / article.seconds, running);
  const engineTag = r.provider
    ? r.provider.includes("Vertex")
      ? "Vertex Gemini"
      : r.provider.includes("Gemini")
        ? "Gemini TTS"
        : r.provider.includes("Chirp")
          ? "Chirp 3 HD"
          : r.provider
    : null;
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 9, borderRadius: 14,
      borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
      <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
        <Icon name="AudioLines" color={c.accent} size={17} />
        <Text numberOfLines={1} style={{ ...small, flex: 1 }}>
          {preview === null ? status[r.phase] : "Release to seek"} · {Math.round(position * 100)}%{engineTag ? ` · ${engineTag}` : ""}
        </Text>
        <Button theme={theme} label="Switch voice" caption={voices[r.voice]}
          onPress={() => setMenu(menu === "voice" ? null : "voice")} />
        <Button theme={theme} label="Stop reading and save progress" icon="X" caption="Stop" onPress={player.close} />
      </View>
      {part && <>
        <Text numberOfLines={1} style={{ ...body, fontWeight: "600", marginBottom: 4 }}>
          {heading ?? "Response"}
        </Text>
        <Text numberOfLines={2} style={{ ...small, minHeight: small.fontSize * 3, lineHeight: small.fontSize * 1.5 }}>
          {heading === part.text && next?.chapter === chapter ? next.text : part.text}
        </Text>
        <View style={{ paddingHorizontal: 8 }}>
          <SeekBar {...{ theme, player, reading: r, preview, setPreview }} />
        </View>
        <View style={{ flexDirection: "row", justifyContent: "space-between", marginTop: -5 }}>
          <Text style={small}>{clock(position * article.seconds / r.speed)}</Text>
          <Text style={small}>~{clock(article.seconds / r.speed)}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 6 }}>
          <Button theme={theme} label="Playback speed" caption={`${r.speed}×`} active={menu === "speed"}
            onPress={() => setMenu(menu === "speed" ? null : "speed")} />
          <Button theme={theme} icon="RotateCcw" caption={`${skipSeconds}s`} label={`Back ${skipSeconds} seconds`}
            disabled={position <= 0} onPress={() => player.skip(-skipSeconds)} />
          <Button theme={theme} primary icon={running ? "Pause" : r.phase === "done" ? "RotateCcw" : "Play"}
            label={running ? "Pause" : r.phase === "error" ? "Retry" : r.phase === "done" ? "Replay" : "Resume"}
            onPress={player.toggle} />
          <Button theme={theme} icon="RotateCw" iconAfter caption={`${skipSeconds}s`} label={`Forward ${skipSeconds} seconds`}
            disabled={position >= 1} onPress={() => player.skip(skipSeconds)} />
          <Button theme={theme} label={byChapter ? "Chapters" : "Sections"} caption={byChapter ? "Chapters" : "Sections"} active={menu === "chapters"}
            onPress={() => setMenu(menu === "chapters" ? null : "chapters")} />
        </View>
      </>}
      {menu === "speed" && <View style={{ flexDirection: "row", justifyContent: "space-around", flexWrap: "wrap", gap: 4, marginTop: 6 }}>
        {speeds.map(speed =>
          <Button key={speed} theme={theme} label={`${speed}x speed`} caption={`${speed}×`}
            active={r.speed === speed}
            icon={r.speed === speed ? "Check" : undefined}
            onPress={() => { setMenu(null); player.configure({ speed }); }} />)}
      </View>}
      {menu === "voice" && <View style={{ flexDirection: "row", justifyContent: "space-around", flexWrap: "wrap", gap: 4, marginTop: 6 }}>
        {voiceOrder.map(voice =>
          <Button key={voice} theme={theme} label={voices[voice]} caption={voices[voice]}
            active={r.voice === voice}
            icon={r.voice === voice ? "Check" : undefined}
            onPress={() => { setMenu(null); player.configure({ voice }); }} />)}
        {onOpenSettings && (
          <Button theme={theme} icon="Settings" label="Configure Google HD voice API keys"
            caption="API keys" onPress={() => { setMenu(null); onOpenSettings(); }} />
        )}
      </View>}
      {menu === "chapters" && <ScrollView style={{ maxHeight: 144, marginTop: 6 }} nestedScrollEnabled>
        {points.map((p, i) => {
          const title = "title" in p ? p.title : p.text;
          return <Pressable key={i} accessibilityRole="button" accessibilityLabel={`Jump to ${title}`}
            onPress={() => { setMenu(null); seekTo(p.start); }}
            style={{ paddingVertical: 10, paddingHorizontal: 6, borderRadius: 6,
              backgroundColor: i === at ? c.surface2 : undefined }}>
            <Text numberOfLines={2} style={{ ...body, fontWeight: i === at ? "600" : "400" }}>{title}</Text>
          </Pressable>;
        })}
      </ScrollView>}
      {r.error && <Text accessibilityRole="alert" style={{ ...small, color: c.statusDanger }}>{r.error}</Text>}
      {r.warning && <Text style={{ ...small, color: c.statusWarning }}>{r.warning}</Text>}
    </View>
  );
}
