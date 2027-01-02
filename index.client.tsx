import {
  openExternalUrl, type PluginClientContext, type PluginComposerPillItemProps,
  type PluginComposerPillPopoverProps, type PluginHostProps, type PluginPopoverProps,
  type PluginSidebarItemProps, type PluginTimelineItemProps,
  useAgent, usePaseo, useWorkspace,
} from "@getpaseo/plugin/client";
import {
  ComposerPill, copyText, Icon, Markdown, ScrollView, SidebarRow, useToast,
} from "@getpaseo/plugin/client/ui";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Pressable, Text, View } from "react-native";
import { z } from "zod";
import { isReply, plain } from "./client/article";
import { Button, Controls } from "./client/controls";
import { createVoiceSettingsScreen } from "./client/settings";
import {
  agentDeepLink, initialPopupMode, isRunning, pillPresentation,
  Player, sidebarPresentation, type Reading, type Reply,
} from "./client/player";
import { followWebReply, prepareWebClip, stopAllWebAudio, webOutput } from "./client/web";
import { preprocessStatusRpc } from "./shared/reader";

const schema = z.object({ text: z.string(), messageId: z.string() });
const replyId = (agent: string, messageId: string | undefined, time: Date | string, text: string) =>
  `${agent}:${messageId || new Date(time).getTime()}:${text.length}`;

function openPlayingAgent(hostId: string, agentId: string, close?: () => void) {
  if (typeof openExternalUrl !== "function") return;
  const url = agentDeepLink(hostId, agentId);
  if (!url) return;
  close?.();
  void openExternalUrl(url).catch(() => {});
}

function SourceTitle({ workspaceId, title, style }: {
  workspaceId: string;
  title: string;
  style: { fontSize: number; fontWeight: "600"; color: string };
}) {
  const workspaceName = useWorkspace(workspaceId, (w) => w.title || w.name);
  const full = workspaceName && workspaceName !== title ? `${workspaceName} · ${title}` : title;
  return <Text numberOfLines={1} style={style}>{full}</Text>;
}

function SourceBanner({ reading, hostId, theme, currentAgentId, compact, onClosePopover }: {
  reading: Reading;
  hostId: string;
  theme: PluginHostProps["theme"];
  currentAgentId?: string;
  compact?: boolean;
  onClosePopover?: () => void;
}) {
  const agent = useAgent(reading.agent, (a) => ({
    title: a.title,
    workspaceId: a.workspaceId,
    hostId: a.hostId,
  }));
  const c = theme.colors;
  const small = { fontSize: theme.fontSize?.sm ?? 13, color: c.foregroundMuted };
  const titleStyle = { fontSize: theme.fontSize?.sm ?? 13, fontWeight: "600" as const, color: c.foreground };
  const title = agent?.title?.trim() || "Another chat";
  const targetHostId = agent?.hostId || hostId;
  const canJump = typeof openExternalUrl === "function" && Boolean(agentDeepLink(targetHostId, reading.agent));
  const running = isRunning(reading);
  const heading = currentAgentId
    ? running ? "Playing from another chat" : "Last played (another chat)"
    : running ? "Now playing" : "Current playback";

  return (
    <View style={{
      flexDirection: "row", alignItems: "center", gap: 8,
      paddingHorizontal: 10, paddingVertical: 8, borderRadius: 10,
      backgroundColor: c.surface2, borderWidth: 1, borderColor: c.border,
    }}>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={small}>{heading}</Text>
        {agent?.workspaceId ? (
          <SourceTitle workspaceId={agent.workspaceId} title={title} style={titleStyle} />
        ) : (
          <Text numberOfLines={1} style={titleStyle}>{title}</Text>
        )}
      </View>
      {canJump && (
        <Button theme={theme} icon="ArrowUpRight" caption={compact ? "Open" : "Go to chat"}
          label={`Open playing chat: ${title}`}
          onPress={() => openPlayingAgent(targetHostId, reading.agent, onClosePopover)} />
      )}
    </View>
  );
}

function PausedNotice({ reading, theme, onOpenPlayer, onClose }: {
  reading: Reading;
  theme: PluginHostProps["theme"];
  onOpenPlayer(): void;
  onClose(): void;
}) {
  const agent = useAgent(reading.agent, (a) => ({ title: a.title, workspaceId: a.workspaceId }));
  const c = theme.colors;
  const pct = Math.round(reading.fraction * 100);
  const title = agent?.title?.trim() || "Another chat";
  const titleStyle = { fontSize: theme.fontSize?.sm ?? 13, fontWeight: "600" as const, color: c.foreground };
  return (
    <View style={{
      flexDirection: "row", alignItems: "center", gap: 6,
      paddingHorizontal: 10, paddingVertical: 7, borderRadius: 10,
      backgroundColor: c.surface2, borderWidth: 1, borderColor: c.border,
    }}>
      <View style={{ flex: 1, gap: 2 }}>
        <Text style={{ fontSize: theme.fontSize?.sm ?? 13, color: c.foregroundMuted }}>
          {reading.phase === "done" ? "Finished" : `Paused · ${pct}%`}
        </Text>
        {agent?.workspaceId ? (
          <SourceTitle workspaceId={agent.workspaceId} title={title} style={titleStyle} />
        ) : (
          <Text numberOfLines={1} style={titleStyle}>{title}</Text>
        )}
      </View>
      <Button theme={theme} caption="Player" label="Open previous player" onPress={onOpenPlayer} />
      <Button theme={theme} icon="X" label="Dismiss saved playback" onPress={onClose} />
    </View>
  );
}

export default function contribute(client: PluginClientContext) {
  const player = new Player(client, webOutput(), stopAllWebAudio, prepareWebClip);
  const refreshPreprocessStatus = () => {
    if (typeof client.rpc !== "function") return;
    void client.rpc(preprocessStatusRpc, {}).then(
      (status) => player.setPreprocessStatus(status),
      () => {},
    );
  };
  refreshPreprocessStatus();
  const openVoiceSettings =
    typeof client.openSettings === "function" ? () => client.openSettings("voices") : undefined;

  function ReplyActions({ reply, theme }: { reply: Reply; theme: PluginTimelineItemProps["theme"] }) {
    const toast = useToast();
    const reading = useSyncExternalStore(player.subscribe, () => {
      const r = player.snapshot();
      return r?.id === reply.id ? r : null;
    });
    if (reading) return <Controls {...{ theme, reading, player }} onOpenSettings={openVoiceSettings} />;
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
        <Button theme={theme} icon="Volume2" label="Read this reply aloud" caption="Read aloud"
          onHoverIn={() => player.prewarm(reply)}
          onPressIn={() => player.prewarm(reply)}
          onPress={() => void player.select(reply)} />
        <Button theme={theme} icon="Copy" label="Copy full reply" onPress={() => {
          void copyText(reply.text).then(() => toast.show("Copied"), () => toast.error("Copy failed. Please try again."));
        }} />
      </View>
    );
  }

  function Message({ agentId, item, theme, timestamp }: PluginTimelineItemProps<z.infer<typeof schema>>) {
    const { text, messageId } = item.data;
    const id = replyId(agentId, messageId, timestamp, text);
    const container = useRef<View>(null);
    const article = useSyncExternalStore(player.subscribe, () => {
      const r = player.snapshot();
      return r?.id === id && r.phase !== "done" && r.phase !== "error" && !r.preprocessed ? r.article : null;
    });
    useEffect(() => {
      if (article) return followWebReply(container.current, article, player, theme.colors);
    }, [article, theme.colors]);
    return (
      <View ref={container} style={{ gap: 6 }}>
        <View testID="assistant-message">
          <Markdown>{text}</Markdown>
        </View>
        <ReplyActions theme={theme} reply={{ id, agent: agentId, text }} />
      </View>
    );
  }

  function History({ agentId, theme, host, onChoose }: PluginComposerPillPopoverProps & { onChoose(): void }) {
    const paseo = usePaseo();
    const c = theme.colors;
    const query = useInfiniteQuery({
      queryKey: ["read-aloud", host.id, agentId],
      initialPageParam: null as { epoch: string; seq: number } | null,
      queryFn: async ({ pageParam }) => {
        const page = await paseo.agents.ref(agentId).timeline.refetch({
          projection: "projected", limit: 120,
          direction: pageParam ? "before" : "tail", cursor: pageParam ?? undefined,
        });
        if (page.error) throw new Error(String(page.error));
        const replies: (Reply & { turn: string })[] = [];
        for (const entry of [...page.entries].reverse()) {
          const item = entry.item;
          if (item.type !== "assistant_message" || !item.text.trim() ||
              (entry.turnId && entry.turnId === page.agent?.activeTurn?.turnId)) continue;
          const id = replyId(agentId, item.messageId, entry.timestamp, item.text);
          replies.push({ id, text: item.text, agent: agentId, turn: entry.turnId || id });
        }
        return { replies, older: page.hasOlder ? page.startCursor : null };
      },
      getNextPageParam: page => page.older,
      gcTime: 0, retry: false,
    });
    const seen = new Set<string>();
    const replies = (query.data?.pages.flatMap(page => page.replies) ?? []).filter(reply => {
      if (seen.has(reply.turn)) return false;
      seen.add(reply.turn);
      return isReply(reply.text);
    });
    const body = { fontSize: theme.fontSize?.base ?? 14, color: c.foreground };
    return (
      <ScrollView style={{ maxHeight: 300 }} contentContainerStyle={{ gap: 4 }}>
        {replies.map((reply, index) =>
          <Pressable key={reply.id} accessibilityRole="button"
            onHoverIn={() => player.prewarm(reply)}
            onPressIn={() => player.prewarm(reply)}
            onPress={() => {
              void player.select(reply);
              onChoose();
            }} style={({ pressed }) => ({ backgroundColor: pressed ? c.surface2 : c.surface1,
            borderRadius: 9, padding: 12, gap: 5 })}>
            <Text numberOfLines={2} style={body}>{plain(reply.text.split("\n", 1)[0].slice(0, 160)) || "Assistant reply"}</Text>
            <Text style={{ color: c.foregroundMuted, fontSize: theme.fontSize?.sm ?? 13 }}>
              {index === 0 ? "Latest · " : ""}{reply.text.length} chars · Tap to listen
            </Text>
          </Pressable>)}
        {query.isFetching && <Text style={body}>Loading replies...</Text>}
        {query.error ? <>
          <Text style={{ ...body, color: c.statusDanger }}>Couldn't load replies: {query.error.message}</Text>
          <Button theme={theme} label="Reload replies" caption="Retry" onPress={() => void query.refetch()} />
        </> : query.hasNextPage ? <Button theme={theme} label="Load older replies" caption="Older replies"
          disabled={query.isFetching} onPress={() => void query.fetchNextPage()} /> :
          !replies.length && !query.isFetching && <Text style={body}>No completed replies yet.</Text>}
      </ScrollView>
    );
  }

  function Popup(props: PluginComposerPillPopoverProps) {
    const { theme, agentId, host, close } = props;
    const [mode, setMode] = useState<"player" | "history">(() => initialPopupMode(player.snapshot(), agentId));
    const reading = useSyncExternalStore(player.subscribe, player.snapshot);
    const isHere = reading?.agent === agentId;
    const showPlayer = Boolean(reading && mode === "player");
    return (
      <View style={{ width: props.layout.compact ? "100%" : 400, padding: 12, gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Text style={{ flex: 1, color: theme.colors.foreground, fontWeight: "600",
            fontSize: theme.fontSize?.base ?? 14 }}>
            {showPlayer && !isHere ? "Read Aloud · Other Chat" : "Read Aloud"}
          </Text>
          {reading && (
            <Button theme={theme}
              label={showPlayer ? (isHere ? "Pick another reply" : "View replies in this chat") : "Back to player"}
              caption={showPlayer ? (isHere ? "Switch" : "This chat") : "Player"}
              onPress={() => setMode(showPlayer ? "history" : "player")} />
          )}
        </View>
        {showPlayer && reading ? (
          <View style={{ gap: 6 }}>
            {!isHere && (
              <SourceBanner reading={reading} hostId={host.id} theme={theme}
                currentAgentId={agentId} compact={props.layout.compact} onClosePopover={close} />
            )}
            <Controls key={reading.id} theme={theme} reading={reading} player={player} onLocated={close}
              onOpenSettings={openVoiceSettings ? () => { close(); openVoiceSettings(); } : undefined} />
          </View>
        ) : (
          <View style={{ gap: 6 }}>
            {reading && !isHere && (
              <PausedNotice reading={reading} theme={theme}
                onOpenPlayer={() => setMode("player")} onClose={player.close} />
            )}
            <History {...props} onChoose={() => setMode("player")} />
          </View>
        )}
      </View>
    );
  }

  function GlobalPopup(props: PluginPopoverProps) {
    const { theme, host, close, layout } = props;
    const reading = useSyncExternalStore(player.subscribe, player.snapshot);
    return (
      <View style={{ width: layout.compact ? "100%" : 400, padding: 12, gap: 6 }}>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600",
          fontSize: theme.fontSize?.base ?? 14 }}>Read Aloud · Now Playing</Text>
        {reading ? (
          <View style={{ gap: 6 }}>
            <SourceBanner reading={reading} hostId={host.id} theme={theme}
              compact={layout.compact} onClosePopover={close} />
            <Controls key={reading.id} theme={theme} reading={reading} player={player} onLocated={close}
              onOpenSettings={openVoiceSettings ? () => { close(); openVoiceSettings(); } : undefined} />
          </View>
        ) : (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: theme.fontSize?.base ?? 14 }}>
            Nothing is currently playing.
          </Text>
        )}
      </View>
    );
  }

  function SidebarPlayer({ theme, openPopover }: PluginSidebarItemProps) {
    const key = useSyncExternalStore(player.subscribe, () => {
      const s = sidebarPresentation(player.snapshot());
      return s ? `${s.icon}\0${s.running ? "1" : "0"}\0${s.label}` : "";
    });
    if (!key) return null;
    const [icon, runFlag, label] = key.split("\0");
    const running = runFlag === "1";
    return (
      <SidebarRow
        icon={icon}
        label={label}
        active={running}
        onPress={() => openPopover(GlobalPopup)}
        trailing={
          <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
            <Pressable accessibilityRole="button" accessibilityLabel={running ? "Pause reading" : "Resume reading"}
              onPress={player.toggle}
              style={({ pressed }) => ({ padding: 6, borderRadius: 6, opacity: pressed ? 0.6 : 1 })}>
              <Icon name={running ? "Pause" : "Play"} size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel="Stop and close Read Aloud"
              onPress={player.close}
              style={({ pressed }) => ({ padding: 6, borderRadius: 6, opacity: pressed ? 0.6 : 1 })}>
              <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          </View>
        }
      />
    );
  }

  function ReaderPill({ agentId, openPopover, theme }: PluginComposerPillItemProps) {
    const key = useSyncExternalStore(player.subscribe, () => {
      const reading = player.snapshot();
      const s = pillPresentation(reading, agentId);
      return s && reading ? `${s.icon}\0${s.label}\0${s.title}\0${Math.round(reading.fraction * 100)}` : "";
    });
    if (!key) return null;
    const [icon, label, title, percent] = key.split("\0");
    return (
      <View>
        <ComposerPill icon={icon} label={label} title={title} onPress={() => openPopover(Popup)} />
        <View pointerEvents="none" style={{ position: "absolute", left: 14, right: 14, bottom: 2,
          height: 2, borderRadius: 1, backgroundColor: theme.colors.border }}>
          <View style={{ height: 2, borderRadius: 1, backgroundColor: theme.colors.accent, width: `${Number(percent)}%` }} />
        </View>
      </View>
    );
  }

  function FollowPill({ agentId, openPopover }: PluginComposerPillItemProps) {
    const detached = useSyncExternalStore(player.subscribe, () => {
      const r = player.snapshot();
      return r?.agent === agentId && !!r.word && !!r.detached;
    });
    if (!detached) return null;
    return <ComposerPill icon="LocateFixed" label="Back to reading" onPress={() => {
      if (!player.reveal()) openPopover(Popup);
    }} />;
  }

  const cleanups: (() => void)[] = [];
  if (typeof client.addSettingsScreen === "function") {
    cleanups.push(
      client.addSettingsScreen({
        id: "voices",
        title: "Read Aloud",
        icon: "Volume2",
        Component: createVoiceSettingsScreen(client.playAudio, refreshPreprocessStatus, () => player.clearCache()),
      }),
    );
  }
  cleanups.push(client.addComposerPillItem({ id: "listen", title: "Read Aloud", Component: ReaderPill }));
  cleanups.push(client.addComposerPillItem({ id: "follow", title: "Back to reading", Component: FollowPill }));
  if (typeof client.addSidebarFooterItem === "function") {
    cleanups.push(client.addSidebarFooterItem({ id: "now-playing", title: "Read Aloud", Component: SidebarPlayer }));
  }
  if (typeof client.addCommandCenterItem === "function") {
    cleanups.push(client.addCommandCenterItem({
      id: "configure-voices",
      title: "Configure Read Aloud Voices & Pre-processing",
      icon: "Settings",
      context: "global",
      keywords: ["read aloud", "tts", "voice", "google", "umbriel", "gacrux", "chirp", "gemini", "cheaper inference", "elevenlabs", "fish", "openai", "api key", "settings", "preprocess", "rewrite", "nemotron", "llm"],
      onSelect({ openSettings }) {
        openSettings("voices");
      },
    }));
    cleanups.push(client.addCommandCenterItem({
      id: "stop-reading",
      title: "Stop Read Aloud",
      icon: "VolumeX",
      context: "global",
      keywords: ["read aloud", "tts", "audio", "stop", "mute", "close", "reader", "speech"],
      onSelect() {
        player.close();
      },
    }));
    cleanups.push(client.addCommandCenterItem({
      id: "toggle-reading",
      title: "Pause / Resume Read Aloud",
      icon: "Headphones",
      context: "global",
      keywords: ["read aloud", "tts", "audio", "pause", "play", "resume", "reader", "speech"],
      onSelect() {
        player.toggle();
      },
    }));
  }
  cleanups.push(client.addTimelineRenderer({ kind: "reply", version: 1, schema, Component: Message }));
  cleanups.push(client.addTimelineTransformer({
    id: "read-reply", query: { itemType: "assistant_message" },
    transform({ item, phase }) {
      if (phase !== "complete" || !isReply(item.text) || typeof Markdown !== "function") return;
      return { items: [{ type: "plugin", kind: "reply", version: 1,
        data: { text: item.text, messageId: item.messageId ?? "" } }] };
    },
  }));
  return () => {
    player.close();
    stopAllWebAudio();
    for (const stop of cleanups) stop();
  };
}
