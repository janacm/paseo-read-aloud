import type { PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { skipSeconds, speeds, voiceOrder, voices } from "../shared/reader";
import { clock, locate } from "./article";
import { isRunning, type Player, type Reading } from "./player";
import { captionSpan, type ReadingWord } from "./read-along";

type Theme = PluginHostProps["theme"];

function LoadingSpinner({ color, size }: { color: string; size: number }) {
  if (ActivityIndicator) return <ActivityIndicator size="small" color={color} />;
  return <Icon name="Loader" size={size} color={color} />;
}

export function Button({ theme, label, icon, iconAfter, caption, primary, active, disabled, loading, onPress, onHoverIn, onPressIn }: {
  theme: Theme;
  label: string;
  icon?: string;
  iconAfter?: boolean;
  caption?: string;
  primary?: boolean;
  active?: boolean;
  disabled?: boolean;
  loading?: boolean;
  onPress(): void;
  onHoverIn?(): void;
  onPressIn?(): void;
}) {
  const c = theme.colors;
  const color = primary ? c.accentForeground : active ? c.accent : c.foregroundMuted;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={loading ? { busy: true } : undefined} disabled={disabled}
      onPress={onPress} onHoverIn={onHoverIn} onPressIn={onPressIn} style={({ pressed }) => ({
        minHeight: primary ? 44 : 36, minWidth: primary ? 44 : 34, borderRadius: 22,
        flexDirection: iconAfter ? "row-reverse" : "row", alignItems: "center", justifyContent: "center", gap: 4,
        paddingHorizontal: caption ? 9 : 0, opacity: disabled ? 0.35 : pressed ? 0.6 : 1,
        backgroundColor: primary ? c.accent : active || pressed ? c.surface2 : undefined,
      })}>
      {loading ? <LoadingSpinner color={color} size={primary ? 20 : 16} /> : icon && <Icon name={icon} size={primary ? 22 : 17} color={color} />}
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
  const scroller = useRef<NativeScrollView>(null);
  const offset = useRef(0);
  const touch = useRef<number | null>(null);
  const [trackWidth, setTrackWidth] = useState(0);
  const native = Platform.OS === "ios" || Platform.OS === "android";
  const position = preview ?? reading.fraction;
  const pct = `${position * 100}%` as const;
  const c = theme.colors;
  const change = (pageX: number) => {
    const d = drag.current;
    if (!d || !d.width) return;
    const x = pageX - d.origin;
    if (!Number.isFinite(x)) return;
    d.at = x <= 2 ? 0 : x >= d.width - 2 ? 1 : x / d.width;
    setPreview(d.at);
  };
  const begin = (pageX: number, locationX: number) => {
    if (!width.current || !Number.isFinite(locationX) || player.snapshot()?.id !== reading.id) return;
    const grab = locationX - width.current * position;
    drag.current = {
      origin: pageX - locationX + (Math.abs(grab) <= 9 ? grab : 0),
      width: width.current, at: position, from: position, resume: isRunning(reading),
    };
    player.pause();
    change(pageX);
  };
  const end = (cancel: boolean) => {
    const d = drag.current;
    drag.current = null;
    setPreview(null);
    if (d && player.snapshot()?.id === reading.id) player.seek(cancel ? d.from : d.at, d.resume);
  };
  const center = () => {
    if (!drag.current) scroller.current?.scrollTo({ x: width.current, animated: false });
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
      style={track} onLayout={e => {
        width.current = e.nativeEvent.layout.width;
        if (native) {
          offset.current = width.current;
          setTrackWidth(width.current);
        }
      }}
      onStartShouldSetResponder={() => !native}
      onResponderTerminationRequest={() => false}
      onResponderGrant={e => begin(e.nativeEvent.pageX, e.nativeEvent.locationX)}
      onResponderMove={e => change(e.nativeEvent.pageX)}
      onResponderRelease={e => { change(e.nativeEvent.pageX); end(false); }}
      onResponderTerminate={() => end(true)}>
      <View pointerEvents="none" style={{ height: 5, borderRadius: 3, backgroundColor: c.border }}>
        <View style={{ width: pct, height: 5, backgroundColor: c.accent, borderRadius: 3 }} />
        <View style={{ position: "absolute", left: pct, top: -6, marginLeft: -8,
          width: 17, height: 17, borderRadius: 9, backgroundColor: c.accent,
          transform: [{ scale: preview === null ? 1 : 1.25 }] }} />
      </View>
      {native && (
        // Paseo reserves horizontal scroll gestures for their owner. Keep the track fixed
        // and center a transparent touch surface with one track of travel on either side.
        <ScrollView ref={scroller} horizontal bounces={false} directionalLockEnabled
          showsHorizontalScrollIndicator={false} overScrollMode="never" scrollEventThrottle={16}
          decelerationRate={0} contentOffset={{ x: trackWidth, y: 0 }}
          accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
          style={{ position: "absolute", left: 0, right: 0, height: 44 }}
          onContentSizeChange={center}
          onScrollBeginDrag={({ nativeEvent }) => {
            const x = -nativeEvent.contentOffset.x;
            begin(x, touch.current === null ? position * width.current : touch.current + x);
            touch.current = null;
          }}
          onScroll={({ nativeEvent }) => {
            offset.current = nativeEvent.contentOffset.x;
            change(-offset.current);
          }}
          onScrollEndDrag={({ nativeEvent }) => {
            change(-nativeEvent.contentOffset.x);
            end(false);
            center();
          }}
          onMomentumScrollEnd={center}>
          <Pressable accessible={false} style={{ width: trackWidth * 3, height: 44 }}
            onTouchStart={e => { touch.current = e.nativeEvent.locationX; }}
            onPress={() => {
              if (touch.current === null) return;
              begin(0, touch.current - offset.current);
              touch.current = null;
              end(false);
            }} />
        </ScrollView>
      )}
    </View>
  );
}

const status = {
  loading: "Preparing audio...", playing: "Playing", paused: "Paused", error: "Playback failed", done: "Finished",
};

function CurrentLine({ text, word, theme, width }: {
  text: string; word: ReadingWord; theme: Theme; width: number;
}) {
  const { start, end } = captionSpan(text, word, width);
  const c = theme.colors;
  return (
    <Text style={{ color: c.foreground }}>
      {text.slice(start, word.start)}
      <Text style={{ backgroundColor: c.accent, color: c.accentForeground }}>{text.slice(word.start, word.end)}</Text>
      {text.slice(word.end, end)}
    </Text>
  );
}

function Caption({ theme, player, reading, index, word, onLocated }: {
  theme: Theme; player: Player; reading: Reading; index: number; word?: ReadingWord; onLocated?(): void;
}) {
  const [width, setWidth] = useState(0);
  const [expanded, setExpanded] = useState(false);
  const c = theme.colors;
  const size = theme.fontSize?.base ?? 14;
  const { passages, chapters } = reading.article;
  const part = passages[index];
  const chapter = chapters[part.chapter];
  const title = chapter?.title === part.text ? `Chapter ${part.chapter + 1}` : chapter?.title ?? "Response";
  const canLocate = Platform.OS === "web";
  return (
    <>
      <Pressable accessibilityRole="button" disabled={!word}
        accessibilityLabel={canLocate ? "Go to current sentence" : "Read along"}
        onPress={() => {
          if (player.reveal()) onLocated?.();
          else setExpanded(true);
        }}
        style={({ pressed }) => ({ gap: 4, opacity: pressed ? 0.75 : 1 })}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text numberOfLines={1} style={{ flex: 1, color: c.foreground, fontSize: size, fontWeight: "600" }}>{title}</Text>
          {word && reading.detached && <Text style={{ fontSize: theme.fontSize?.sm ?? 13, color: c.foreground }}>Back to reading</Text>}
          {word && <Icon name={canLocate ? "LocateFixed" : "BookOpen"} color={c.foregroundMuted} size={15} />}
        </View>
        <View onLayout={e => setWidth(e.nativeEvent.layout.width)}
          style={{ minHeight: size * 3.1, justifyContent: "center" }}>
          {word && <View pointerEvents="none" style={{ position: "absolute", top: 0, bottom: 0, left: -6, right: -6,
            backgroundColor: c.accent, opacity: 0.1, borderRadius: 6 }} />}
          <Text numberOfLines={2} style={{ color: c.foregroundMuted, fontSize: size, lineHeight: size * 1.55 }}>
            {word ? <CurrentLine theme={theme} text={part.text} word={word} width={width / size} /> : part.text}
          </Text>
        </View>
      </Pressable>
      {expanded && word && (
        <Modal title="Read along" open onOpenChange={setExpanded}>
          <Modal.Content>
            <Text style={{ color: c.foregroundMuted, fontSize: size }}>{title}</Text>
            <Text numberOfLines={3} ellipsizeMode="head" style={{ color: c.foregroundMuted, fontSize: size }}>
              {part.text.slice(0, word.sentence.start) || passages[index - 1]?.text}
            </Text>
            <Text style={{ color: c.foreground, fontSize: size + 2, lineHeight: (size + 2) * 1.6 }}>
              <CurrentLine theme={theme} text={part.text} word={word} width={part.text.length + 8} />
            </Text>
            <Text numberOfLines={3} style={{ color: c.foregroundMuted, fontSize: size }}>
              {part.text.slice(word.sentence.end) || passages[index + 1]?.text}
            </Text>
            <Button theme={theme} primary icon={isRunning(reading) ? "Pause" : "Play"} label={isRunning(reading) ? "Pause" : "Resume"} onPress={player.toggle} />
          </Modal.Content>
        </Modal>
      )}
    </>
  );
}

export function Controls({ theme, player, reading: r, onOpenSettings, onLocated }: {
  theme: Theme; player: Player; reading: Reading; onOpenSettings?(): void; onLocated?(): void;
}) {
  const [preview, setPreview] = useState<number | null>(null);
  const [menu, setMenu] = useState<"chapters" | "voice" | "speed" | null>(null);
  const c = theme.colors;
  const small = { color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 };
  const body = { color: c.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const { article } = r;
  const position = preview ?? r.fraction;
  const word = preview === null ? r.word : undefined;
  const index = word?.passage ?? locate(article, position);
  const part = article.passages[index];
  const chapter = part?.chapter ?? -1;
  const byChapter = article.chapters.length > 1;
  const points = byChapter ? article.chapters : article.passages;
  const at = byChapter ? chapter : index;
  const running = isRunning(r);
  const loading = r.phase === "loading";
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
  const statusLine =
    preview !== null
      ? `Seek to ${Math.round(position * 100)}%`
      : loading
        ? `${r.statusText || status.loading}${position > 0 ? ` · ${Math.round(position * 100)}%` : ""}`
        : `${status[r.phase]} · ${Math.round(position * 100)}%${engineTag ? ` · ${engineTag}` : ""}`;
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 9, borderRadius: 14,
      borderWidth: 1, borderColor: c.border, backgroundColor: c.surface1 }}>
      <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
        {loading ? <LoadingSpinner color={c.accent} size={16} /> : <Icon name="AudioLines" color={c.accent} size={17} />}
        <Text numberOfLines={1} style={{ ...(loading ? { color: c.accent, fontSize: small.fontSize, fontWeight: "600" } : small), flex: 1 }}>
          {statusLine}
        </Text>
        <Button theme={theme} label="Stop reading and save progress" icon="X" caption="Stop" onPress={player.close} />
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, alignItems: "center", marginTop: 2 }}>
        {(r.preprocessed || player.canPreprocess?.()) && (
          <Button
            theme={theme}
            icon="Sparkles"
            caption={r.preprocessed ? "Spoken" : "Original"}
            label={r.preprocessed ? "Switch to original text" : "Rewrite reply for speech"}
            active={Boolean(r.preprocessed)}
            onPress={() => player.togglePreprocess?.()}
          />
        )}
        <Button theme={theme} label="Switch voice" caption={voices[r.voice]} active={menu === "voice"}
          onPress={() => setMenu(menu === "voice" ? null : "voice")} />
      </View>
      {part && <>
        <Caption {...{ theme, player, reading: r, index, word, onLocated }} />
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
          <Button theme={theme} primary loading={loading} icon={running ? "Pause" : r.phase === "done" ? "RotateCcw" : "Play"}
            label={loading ? "Loading audio — tap to cancel" : running ? "Pause" : r.phase === "error" ? "Retry" : r.phase === "done" ? "Replay" : "Resume"}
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
          <Button theme={theme} icon="Settings" label="Configure voice and pre-processing settings"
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
