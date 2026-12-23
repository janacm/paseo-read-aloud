const { test } = require("node:test");
const assert = require("node:assert/strict");
const { prepare, locate, isReply } = require("../.test-build/client/article.js");
const {
  Player, pillPresentation, sidebarPresentation, initialPopupMode, agentDeepLink,
  buildSpeechBatches, detectArticleLang,
} = require("../.test-build/client/player.js");
const { progressRpc, initialBookmark, normalizeVoice, normalizeSpeed, speeds, skipSeconds } = require("../.test-build/shared/reader.js");

const next = () => new Promise(resolve => setImmediate(resolve));
const answer = { id: "a", agent: "one", text: "First paragraph.\nSecond paragraph.\nThird paragraph.\nFourth paragraph." };
const clips = [
  { base64: "one", seconds: 1, mimeType: "audio/mpeg" },
  { base64: "two", seconds: 1, mimeType: "audio/mpeg" },
];

function fakeHost() {
  const saved = new Map();
  const plays = [];
  const host = {
    async rpc(contract, input) {
      if (contract !== progressRpc) return clips;
      if (input.save) saved.set(input.id, input.save);
      return saved.get(input.id) ?? initialBookmark;
    },
    playAudio({ base64, mimeType }) {
      const { promise, resolve } = Promise.withResolvers();
      plays.push({ base64, mimeType, resolve });
      return promise;
    },
  };
  return { host, plays, saved };
}

test("long Markdown keeps sections, reads tables by header and strips paths, code and URLs", () => {
  const chapter = n => `## ${n}. Forecast and Analysis\nBody [News](https://example.com/a) grew 15%.\n`;
  const a = prepare(
    Array.from({ length: 42 }, (_, i) => chapter(i + 1)).join("") +
    "|Company|Revenue|\n|---|---:|\n|Acme|$10B|\n\n~~~python\nprivate()\n~~~\n`C:\\private\\file.txt`"
  );
  const text = a.passages.map(p => p.text).join(" ");
  assert.match(text, /News.*15%/);
  assert.match(text, /Acme, Revenue: \$10B\./);
  assert.doesNotMatch(text, /private|https:|\|/);
  assert.equal(a.chapters.length, 42);
  for (const chapter of a.chapters) {
    assert.equal(a.passages[locate(a, chapter.start / a.seconds)].text, chapter.title);
  }
});

test("timeline markers and cancellation notices are not read, and natural sentences stay intact", () => {
  assert.equal(isReply("Info: Operation cancelled by user"), false);
  const text = "Before shipping a feature, review every scenario carefully and write a concise verification checklist.";
  for (const sentence of [text, "Additionally, " + text]) {
    const article = prepare("`00:10:49, 00:31:51–00:33:06, 03:14:13`\n" + sentence);
    assert.equal(article.passages.map(p => p.text).join(" "), sentence);
    // Natural sentences must NOT be shredded into choppy fragments
    assert.equal(article.passages.length, 1);
  }
});

test("legacy voice IDs migrate seamlessly and Google HD voices normalize cleanly", () => {
  assert.equal(normalizeVoice("aoede"), "aoede");
  assert.equal(normalizeVoice("sulafat"), "sulafat");
  assert.equal(normalizeVoice("leda"), "leda");
  assert.equal(normalizeVoice("umbriel"), "umbriel");
  assert.equal(normalizeVoice("gacrux"), "aoede");
  assert.equal(normalizeVoice("fast"), "ava");
  assert.equal(normalizeVoice("soft"), "emma");
  assert.equal(normalizeVoice("male"), "andrew");
  assert.equal(normalizeVoice("xiaoxiao"), "ava");
  assert.equal(normalizeVoice("xiaoyi"), "emma");
  assert.equal(normalizeVoice("yunxi"), "andrew");
  assert.equal(normalizeVoice("yunjian"), "brian");
  assert.equal(normalizeVoice("brian"), "brian");
  assert.equal(normalizeVoice("local"), "local");
  assert.equal(normalizeVoice("unknown"), "ava");
});

test("pausing during synthesis rejects late audio; a paused seek resumes inside the selected passage", async () => {
  const { host, plays, saved } = fakeHost();
  const pending = Promise.withResolvers();
  const original = host.rpc;
  host.rpc = (c, i) => i.text === "First paragraph." ? pending.promise : original(c, i);
  const p = new Player(host);
  await p.select(answer);
  p.pause();
  p.seek(0.9, false);
  pending.resolve(clips);
  await next();
  assert.equal(plays.length, 0);
  assert.equal(p.snapshot().phase, "paused");
  assert.equal(saved.get("a").fraction, 0.9);
  p.toggle();
  await next();
  assert.equal(plays[0].base64, "two");
  assert.equal(plays[0].mimeType, "audio/mpeg");
  plays[0].resolve();
  await next();
  assert.equal(p.snapshot().phase, "done");
  assert.equal(saved.get("a").fraction, 0);
  p.close();
});

test("rapid seeks and switching conversations never queue stale native audio", async () => {
  const { host, plays, saved } = fakeHost();
  const p = new Player(host);
  await p.select(answer);
  await next();
  p.seek(0.3, true);
  await next();
  p.seek(0.7, true);
  await next();
  await p.select({ ...answer, id: "b", agent: "two", text: "New reply." });
  await next();
  assert.equal(plays.length, 1);
  plays[0].resolve();
  await next();
  assert.equal(plays.length, 2);
  assert.equal(plays[1].base64, "one");
  assert.equal(p.snapshot().agent, "two");
  assert.equal(saved.get("a").fraction, 0.7);
  p.close();
  plays[1].resolve();
  await next();
  assert.equal(plays.length, 2);
});

test("desktop resumes at saved offset, releases old playback, and recovers from a speech error", async () => {
  const { host, saved } = fakeHost();
  saved.set("a", { ...initialBookmark, fraction: 0.6 });
  const output = [];
  let stopped = 0;
  let fail = true;
  const original = host.rpc;
  host.rpc = (c, i) => {
    if (c === progressRpc) return original(c, i);
    if (fail) return Promise.reject(new Error("Host offline"));
    return Promise.resolve([{ base64: i.text, seconds: 10, mimeType: "audio/mpeg" }]);
  };
  const p = new Player(host, (clip, offset) => {
    const { promise, resolve } = Promise.withResolvers();
    output.push([clip.base64, Math.round(offset), clip.mimeType]);
    return { done: promise, position: () => offset, stop() { stopped++; resolve(); } };
  });
  await p.select(answer);
  await next();
  assert.equal(p.snapshot().error, "Host offline");
  fail = false;
  p.toggle();
  await next();
  assert.equal(output[0][0], "Third paragraph.");
  assert.equal(output[0][2], "audio/mpeg");
  p.seek(0.26, true);
  await next();
  assert.equal(stopped, 1);
  assert.equal(output[1][0], "Second paragraph.");
  assert.equal(output[1][2], "audio/mpeg");
  p.close();
  assert.equal(stopped, 2);
});

test("fallback clips surface custom fallbackReason or offline warning while continuing playback", async () => {
  const { host, plays } = fakeHost();
  const original = host.rpc;
  host.rpc = (c, i) => c === progressRpc
    ? original(c, i)
    : Promise.resolve([{
        base64: "wavdata",
        seconds: 1,
        mimeType: "audio/wav",
        fallback: true,
        fallbackReason: "Add a Google Cloud or Gemini API key in Settings → Plugins → Read Aloud.",
      }]);
  const p = new Player(host);
  await p.select({ id: "fb", agent: "one", text: "Offline fallback test." });
  await next();
  assert.equal(plays.length, 1);
  assert.equal(plays[0].mimeType, "audio/wav");
  assert.match(p.snapshot().warning || "", /Settings → Plugins → Read Aloud/);
  plays[0].resolve();
  await next();
  assert.equal(p.snapshot().phase, "done");
  p.close();
});

test("speed presets cover 1.5x/2x/2.5x/3x, live desktop speed switch needs zero re-synthesis, and hover prewarm hits cache", async () => {
  for (const s of [1.5, 2, 2.5, 3]) assert.ok(speeds.includes(s));
  assert.equal(normalizeSpeed(1.75), 1.5);
  assert.equal(normalizeSpeed(2.5), 2.5);
  assert.equal(normalizeSpeed(3), 3);

  const { host, saved } = fakeHost();
  const speakCalls = [];
  const original = host.rpc;
  host.rpc = (c, i) => {
    if (c === progressRpc) return original(c, i);
    speakCalls.push(i);
    return Promise.resolve([{ base64: i.text, seconds: 5, mimeType: "audio/mpeg" }]);
  };
  let stopped = 0;
  const appliedSpeeds = [];
  const p = new Player(host, (clip, _offset, speed) => {
    const { promise, resolve } = Promise.withResolvers();
    appliedSpeeds.push(speed);
    return {
      done: promise,
      position: () => 0,
      setSpeed(nextSpeed) { appliedSpeeds.push(nextSpeed); },
      stop() { stopped++; resolve(); },
    };
  });

  const reply = { id: "fast-start", agent: "one", text: "First passage starts immediately." };
  // Default voice is free Edge ("ava") -> hover prewarm warms passage 0 silently and hits cache on Play!
  p.prewarm(reply);
  await next();
  assert.equal(speakCalls.length, 1);
  assert.equal(appliedSpeeds.length, 0);

  // Clicking Play reuses the prewarmed passage 0 without calling speakRpc again.
  await p.select(reply);
  await next();
  assert.equal(speakCalls.length, 1);
  assert.deepEqual(appliedSpeeds, [1]);

  // Live speed switches to 1.5x, 2x, 2.5x, 3x happen in-place with ZERO stops and ZERO re-synthesis!
  p.configure({ speed: 1.5 });
  p.configure({ speed: 2.5 });
  p.configure({ speed: 3 });
  assert.equal(stopped, 0);
  assert.equal(speakCalls.length, 1);
  assert.deepEqual(appliedSpeeds, [1, 1.5, 2.5, 3]);
  assert.equal(p.snapshot().speed, 3);

  // Switching to metered Google HD voice ("aoede") disables hover prewarm to protect API quota!
  p.configure({ voice: "aoede" });
  p.close();
  const reply2 = { id: "fast-start-google", agent: "one", text: "Google HD skips hover prewarm." };
  saved.set(reply2.id, { fraction: 0, voice: "aoede", speed: 1 });
  const callsBefore = speakCalls.length;
  p.prewarm(reply2);
  await next();
  assert.equal(speakCalls.length, callsBefore);
  await p.select(reply2);
  await next();
  assert.equal(speakCalls.length, callsBefore + 1);
  p.close();
});

test("skip jumps by 15s of listening time scaled by playback speed, clamps bounds, and stays silent when paused or done", async () => {
  assert.equal(skipSeconds, 15);
  const { host, saved } = fakeHost();
  const longText = Array.from({ length: 16 }, (_, i) =>
    `Paragraph ${i + 1}: This is a longer audiobook section designed to test fifteen-second skip accuracy across playback speeds and ensure total estimated duration exceeds two minutes.`
  ).join("\n");
  const starts = [];
  let stopped = 0;
  const original = host.rpc;
  host.rpc = (c, i) => c === progressRpc
    ? original(c, i)
    : Promise.resolve([{ base64: i.text, seconds: 10, mimeType: "audio/mpeg" }]);
  const p = new Player(host, (clip, offset, speed) => {
    const { promise, resolve } = Promise.withResolvers();
    starts.push({ text: clip.base64, offset, speed });
    return {
      done: promise,
      position: () => offset,
      setSpeed() {},
      stop() { stopped++; resolve(); },
    };
  });

  await p.select({ id: "skip-test", agent: "one", text: longText });
  await next();
  const total1x = p.snapshot().article.seconds;
  assert.ok(total1x > 100, `expected >100s article, got ${total1x}`);
  const displayed = () => p.snapshot().fraction * total1x / p.snapshot().speed;

  // Forward 15s twice rapidly at 1x -> displayed time jumps to exact 30s and keeps playing.
  p.skip(skipSeconds);
  p.skip(skipSeconds);
  await next();
  assert.ok(Math.abs(displayed() - 30) < 1e-6);
  assert.equal(p.snapshot().phase, "playing");

  // Back 15s at 1x -> exact 15s.
  p.skip(-skipSeconds);
  await next();
  assert.ok(Math.abs(displayed() - 15) < 1e-6);
  assert.equal(p.snapshot().phase, "playing");

  // At 2x speed, +15s shifts displayed listening time by exact +15s (= +30s in 1x timeline).
  p.configure({ speed: 2 });
  const before2x = displayed();
  p.skip(skipSeconds);
  await next();
  assert.ok(Math.abs((displayed() - before2x) - 15) < 1e-6);
  assert.equal(p.snapshot().phase, "playing");

  // Rewinding past 0 while playing clamps cleanly to 0 and keeps playing.
  p.skip(-999);
  await next();
  assert.equal(p.snapshot().fraction, 0);
  assert.equal(p.snapshot().phase, "playing");

  // Skipping while paused moves position & saves bookmark without starting audio.
  p.pause();
  const startsBeforePauseSkip = starts.length;
  p.skip(skipSeconds);
  await next();
  assert.equal(starts.length, startsBeforePauseSkip);
  assert.equal(p.snapshot().phase, "paused");
  assert.ok(Math.abs(displayed() - 15) < 1e-6);
  assert.ok(Math.abs(saved.get("skip-test").fraction - p.snapshot().fraction) < 1e-6);

  // Fast-forwarding past end lands on done (fraction 1) and persists 0 for next open.
  p.skip(9999);
  await next();
  assert.equal(p.snapshot().fraction, 1);
  assert.equal(p.snapshot().phase, "done");
  assert.equal(saved.get("skip-test").fraction, 0);

  // Rewinding from done steps back 15s into paused state without unexpectedly playing audio.
  p.skip(-skipSeconds);
  await next();
  assert.equal(starts.length, startsBeforePauseSkip);
  assert.equal(p.snapshot().phase, "paused");
  const expectedFromEnd = (total1x / 2) - 15;
  assert.ok(Math.abs(displayed() - expectedFromEnd) < 1e-6);
  assert.ok(stopped > 0);
  p.close();
});

test("cross-agent playback hides idle pill, stays visible while playing, and is stoppable from any pill, popup, or global sidebar", async () => {
  assert.equal(pillPresentation(null, "agent-b"), null);
  assert.equal(sidebarPresentation(null), null);
  assert.equal(initialPopupMode(null, "agent-b"), "history");

  const { host } = fakeHost();
  let stopAllCount = 0;
  let clipStopped = 0;
  const p = new Player(
    host,
    () => {
      const { promise, resolve } = Promise.withResolvers();
      return { done: promise, position: () => 0.4, stop() { clipStopped++; resolve(); } };
    },
    () => { stopAllCount++; },
  );

  await p.select({ id: "book-1", agent: "agent-a", text: "First longer section.\nSecond longer section.\nThird longer section." });
  await next();
  const playing = p.snapshot();
  assert.equal(playing.phase, "playing");

  // Viewing from ANOTHER agent B must show active playback status and open directly to player!
  const otherPill = pillPresentation(playing, "agent-b");
  assert.ok(otherPill);
  assert.equal(otherPill.icon, "Volume2");
  assert.equal(otherPill.active, true);
  assert.match(otherPill.label, /^Playing \d+%$/);
  assert.equal(initialPopupMode(playing, "agent-b"), "player");

  // Global sidebar row appears while playing.
  const bar = sidebarPresentation(playing);
  assert.ok(bar);
  assert.equal(bar.icon, "Volume2");
  assert.equal(bar.running, true);
  assert.match(bar.label, /^Reading · \d+%$/);

  // Pausing hides the pill on unrelated agent-b while keeping it on agent-a and in the global sidebar.
  p.pause();
  const paused = p.snapshot();
  assert.equal(pillPresentation(paused, "agent-b"), null);
  const pausedHere = pillPresentation(paused, "agent-a");
  assert.ok(pausedHere);
  assert.equal(pausedHere.active, false);
  assert.match(pausedHere.label, /^Read Aloud \d+%$/);
  assert.equal(initialPopupMode(paused, "agent-b"), "history");
  assert.equal(initialPopupMode(paused, "agent-a"), "player");
  assert.equal(sidebarPresentation(paused).running, false);
  assert.match(sidebarPresentation(paused).label, /^Paused · \d+%$/);

  // Closing from global sidebar/command stops everything and hides both pill and sidebar row.
  const stopAllBeforeClose = stopAllCount;
  p.close();
  assert.equal(p.snapshot(), null);
  assert.equal(pillPresentation(p.snapshot(), "agent-a"), null);
  assert.equal(sidebarPresentation(p.snapshot()), null);
  assert.ok(clipStopped >= 1);
  assert.ok(stopAllCount > stopAllBeforeClose);

  // Deep link builds valid Paseo internal route and rejects blank IDs.
  assert.equal(agentDeepLink("srv_abc", "agent-a"), "paseo://h/srv_abc/agent/agent-a");
  assert.equal(agentDeepLink("srv/1", "ag 2"), "paseo://h/srv%2F1/agent/ag%202");
  assert.equal(agentDeepLink("", "agent-a"), null);
  assert.equal(agentDeepLink("srv_abc", "  "), null);
});

test("rendered reply keeps testID=assistant-message around Markdown for quote plugins and native copy", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "..", "index.client.tsx"), "utf8");
  assert.match(src, /<View\s+testID="assistant-message">\s*<Markdown>\{text\}<\/Markdown>\s*<\/View>/);
});

test("webOutput enforces single active audio element and clears src/load on stopAllWebAudio", async () => {
  const Module = require("node:module");
  const origLoad = Module._load;
  const instances = [];
  let revoked = 0;
  class FakeAudio {
    constructor() {
      this.src = "";
      this.preload = "";
      this.readyState = 1;
      this.currentTime = 0;
      this.playbackRate = 1;
      this.defaultPlaybackRate = 1;
      this.onended = null;
      this.onerror = null;
      this.onloadedmetadata = null;
      this.paused = false;
      this.loaded = 0;
      this.playCalls = 0;
      instances.push(this);
    }
    play() {
      this.playCalls++;
      return new Promise((_, reject) => { this._rejectPlay = reject; });
    }
    pause() {
      this.paused = true;
      this._rejectPlay?.(new Error("AbortError"));
    }
    load() {
      this.loaded++;
    }
  }
  globalThis.window = {
    Audio: FakeAudio,
    atob: (b64) => Buffer.from(b64, "base64").toString("binary"),
    Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    URL: {
      createObjectURL: () => `blob:fake-${instances.length}`,
      revokeObjectURL: () => { revoked++; },
    },
  };
  Module._load = function (request, parent, isMain) {
    if (request === "react-native") return { Platform: { OS: "web" } };
    return origLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[require.resolve("../.test-build/client/web.js")];
    const { webOutput, stopAllWebAudio } = require("../.test-build/client/web.js");
    const out = webOutput();
    assert.equal(typeof out, "function");

    const clip1 = out({ base64: Buffer.from("abc").toString("base64"), seconds: 5, mimeType: "audio/mpeg" }, 0, 1);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].playCalls, 1);

    // Starting clip2 automatically tears down clip1 even if caller forgot to stop clip1!
    const clip2 = out({ base64: Buffer.from("def").toString("base64"), seconds: 5, mimeType: "audio/mpeg" }, 0, 1.5);
    await clip1.done;
    assert.equal(instances[0].paused, true);
    assert.equal(instances[0].src, "");
    assert.equal(instances[0].loaded, 1);
    assert.equal(instances.length, 2);

    // Global emergency stopAllWebAudio silences clip2 cleanly without throwing AbortError.
    stopAllWebAudio();
    await clip2.done;
    assert.equal(instances[1].paused, true);
    assert.equal(instances[1].src, "");
    assert.equal(instances[1].loaded, 1);
    assert.equal(revoked, 2);
  } finally {
    Module._load = origLoad;
    delete globalThis.window;
  }
});

test("Player deep-prefetches 5 passages ahead for Edge, 1 ahead for Google HD, and prepareWebClip reuses pre-decoded Audio element", async () => {
  const { host, saved } = fakeHost();
  saved.set("deep-prefetch-google", { voice: "aoede", speed: 1, fraction: 0 });
  saved.set("deep-prefetch-edge", { voice: "ava", speed: 1, fraction: 0 });
  const requested = [];
  const original = host.rpc;
  host.rpc = (c, i) => {
    if (c === progressRpc) return original(c, i);
    requested.push(i.text);
    return Promise.resolve([{ base64: Buffer.from(i.text).toString("base64"), seconds: 4, mimeType: "audio/mpeg" }]);
  };
  const prepared = [];
  const p = new Player(
    host,
    () => {
      const { promise, resolve } = Promise.withResolvers();
      return { done: promise, position: () => 0, stop() { resolve(); } };
    },
    undefined,
    (clip) => prepared.push(clip.base64),
  );
  const lines = Array.from({ length: 8 }, (_, i) => `Line ${i + 1} content.`).join("\n");
  // Google HD voice (aoede) starts with passage 0 alone, locks model, then prefetches 1 merged batch (lines 2..6)!
  const googleInputs = [];
  host.rpc = (c, i) => {
    if (c === progressRpc) return original(c, i);
    if (i.voice === "aoede") googleInputs.push(i);
    requested.push(i.text);
    return Promise.resolve([{
      base64: Buffer.from(i.text).toString("base64"),
      seconds: 4,
      mimeType: "audio/mpeg",
      model: "gemini-3.1-flash-tts-preview",
    }]);
  };
  try {
    await p.select({ id: "deep-prefetch-google", agent: "one", text: lines });
    await next();
    await next();
    assert.equal(googleInputs.length, 2);
    assert.equal(googleInputs[0].text, "Line 1 content.");
    assert.match(googleInputs[1].text, /Line 2 content\..*Line 6 content\./);
    assert.equal(googleInputs[1].preferredModel, "gemini-3.1-flash-tts-preview");
    assert.equal(googleInputs[0].docLang, "en");
  } finally {
    p.close();
  }

  // Verify buildSpeechBatches never crosses chapter boundaries and detectArticleLang locks Chinese replies with English snippets to "zh".
  const mixedDoc = prepare("## 第一章\n你好世界。\nPlaying 10% Gemini TTS.\n第二句内容。\n## 第二章\n新章节开始。");
  assert.equal(detectArticleLang(mixedDoc), "zh");
  const batches = buildSpeechBatches(mixedDoc, 0, true);
  assert.equal(batches[0].text, "第一章");
  assert.ok(batches.some((b) => b.text.includes("你好世界") && !b.text.includes("第二章")));

  // Free Edge voice (ava) on a fresh player prefetches 5 passages ahead (passage 0 + next 5 = 6).
  requested.length = 0;
  prepared.length = 0;
  const edgeInputs = [];
  host.rpc = (c, i) => {
    if (c === progressRpc) return original(c, i);
    if (i.voice === "ava") edgeInputs.push(i);
    requested.push(i.text);
    return Promise.resolve([{
      base64: Buffer.from(i.text).toString("base64"),
      seconds: 4,
      mimeType: "audio/mpeg",
    }]);
  };
  const p2 = new Player(
    host,
    () => {
      const { promise, resolve } = Promise.withResolvers();
      return { done: promise, position: () => 0, stop() { resolve(); } };
    },
    undefined,
    (clip) => prepared.push(clip.base64),
  );
  try {
    await p2.select({ id: "deep-prefetch-edge", agent: "one", text: lines });
    await next();
    await next();
    assert.equal(edgeInputs.length, 6);
    assert.ok(prepared.includes(Buffer.from("Line 2 content.").toString("base64")));
  } finally {
    p2.close();
  }

  // Verify prepareWebClip reuses the pre-buffered Audio element instead of constructing a new one.
  const Module = require("node:module");
  const origLoad = Module._load;
  const instances = [];
  let revoked = 0;
  class FakeAudio {
    constructor() {
      this.src = ""; this.preload = ""; this.readyState = 1; this.currentTime = 0;
      this.playbackRate = 1; this.defaultPlaybackRate = 1;
      this.onended = null; this.onerror = null; this.onloadedmetadata = null;
      this.paused = false; this.loaded = 0; this.playCalls = 0;
      instances.push(this);
    }
    play() { this.playCalls++; return new Promise((_, reject) => { this._rejectPlay = reject; }); }
    pause() { this.paused = true; this._rejectPlay?.(new Error("AbortError")); }
    load() { this.loaded++; }
  }
  globalThis.window = {
    Audio: FakeAudio,
    atob: (b64) => Buffer.from(b64, "base64").toString("binary"),
    Blob: class FakeBlob { constructor(parts, opts) { this.parts = parts; this.opts = opts; } },
    URL: { createObjectURL: () => `blob:pre-${instances.length}`, revokeObjectURL: () => { revoked++; } },
  };
  Module._load = (req, parent, isMain) => req === "react-native" ? { Platform: { OS: "web" } } : origLoad.call(Module, req, parent, isMain);
  try {
    delete require.cache[require.resolve("../.test-build/client/web.js")];
    const { webOutput, prepareWebClip, stopAllWebAudio } = require("../.test-build/client/web.js");
    const out = webOutput();
    const nextClip = { base64: Buffer.from("next-line").toString("base64"), seconds: 4, mimeType: "audio/mpeg" };
    prepareWebClip(nextClip);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].preload, "auto");
    assert.equal(instances[0].playCalls, 0);

    // Playing nextClip reuses the already-decoded instance[0] (still only 1 Audio instance!).
    const playing = out(nextClip, 0, 1.5);
    assert.equal(instances.length, 1);
    assert.equal(instances[0].playCalls, 1);
    assert.equal(instances[0].playbackRate, 1.5);

    stopAllWebAudio();
    await playing.done;
    assert.equal(revoked, 1);
  } finally {
    Module._load = origLoad;
    delete globalThis.window;
  }
});

test("English markdown preserves comparisons (<5ms / >100), abbreviations, curly apostrophes, and multi-sentence prosody", () => {
  const md = [
    "Good afternoon! Dr. Miller noted that U.S. markets don’t react well when latency isn’t under <5ms or >100 req/s (e.g. during peak traffic).",
    "Real <b>HTML tags</b> and <br/> still vanish, while “quoted sentences.” stay intact with natural flow.",
  ].join(" ");
  const article = prepare(md);
  const joined = article.passages.map((p) => p.text).join(" ");
  // Comparisons must NOT be swallowed by HTML stripping.
  assert.match(joined, /under <5ms or >100 req\/s/);
  // Real HTML tags must still be removed.
  assert.doesNotMatch(joined, /<b>|<\/b>|<br\/>/);
  // Abbreviations, curly apostrophes, and closing quotes stay intact without garbled splits.
  assert.match(joined, /Dr\. Miller/);
  assert.match(joined, /don’t/);
  assert.match(joined, /“quoted sentences\.”/);
  // Multi-sentence English paragraph (~240 chars) stays as one smooth passage for natural intonation.
  assert.equal(article.passages.length, 1);
});

test("Python speech worker routes native Conversation en-US voices, handles mixed text, fixes mobile splitting, and normalizes Kokoro English", () => {
  const { execFileSync } = require("node:child_process");
  const { worker } = require("../.test-build/server/worker.js");
  const py = process.platform === "win32" ? "python.exe" : "python3";
  // Load only the pure functions from worker without running asyncio.run(main()).
  const workerLib = worker.replace(/\nasyncio\.run\(main\(\)\)\s*$/, "\n");
  const probe = [
    workerLib,
    `import json`,
    `results = {`,
    `  "en_ava": resolve_edge_voices("ava", "Good afternoon! How does the pacing feel today?"),`,
    `  "en_andrew": resolve_edge_voices("andrew", "Warm native American voice check."),`,
    `  "en_emma": resolve_edge_voices("emma", "Clear conversational American English."),`,
    `  "en_brian": resolve_edge_voices("brian", "Approachable and casual tone."),`,
    `  "en_mixed": resolve_edge_voices("ava", "This entire paragraph is written in natural English, except for one tiny tag (朗读) in the middle."),`,
    `  "zh_short": resolve_edge_voices("ava", "测试 API latency 问题"),`,
    `  "zh_full": resolve_edge_voices("andrew", "今天我们来测试语音朗读效果。"),`,
    `  "mobile_en": split_mobile_phrases("Good afternoon! Dr. Miller noted that U.S. markets don't react well when API latency exceeds 5ms, e.g. during busy trading hours, so smooth phrasing really matters."),`,
    `  "mobile_zh": split_mobile_phrases("今天我们来测试手机端长句子的朗读分段效果，确保不会触发正则表达式异常，也不会意外退回到本地离线中文模型。"),`,
    `  "speech_norm": prepare_speech_text("Latency under <5ms or >100 req/s -- plus <10ms at 1.5× speed!", "en"),`,
    `  "kokoro_norm": normalize_english_for_kokoro("In 2026, Dr. Miller saw 99.8% uptime and $4.25 million across U.S. API servers at 1.5× speed."),`,
    `  "pcm_wav_dur": round(wav_from_pcm_or_wav(bytes(48000), "audio/L16;codec=pcm;rate=24000")[1], 3),`,
    `  "zh_doc_en_bullet": resolve_edge_voices("ava", "Playing 25% Gemini TTS", "zh"),`,
    `  "retry_sec": parse_retry_delay_seconds('{"retryDelay": "10044s"}'),`,
    `}`,
    `print(json.dumps(results, ensure_ascii=False))`,
  ].join("\n");
  const out = execFileSync(py, ["-I", "-u", "-X", "utf8", "-", "."], { input: probe, encoding: "utf8" });
  const r = JSON.parse(out.trim());

  assert.deepEqual(r.en_ava, ["en-US-AvaNeural", null]);
  assert.deepEqual(r.en_andrew, ["en-US-AndrewNeural", null]);
  assert.deepEqual(r.en_emma, ["en-US-EmmaNeural", null]);
  assert.deepEqual(r.en_brian, ["en-US-BrianNeural", null]);
  assert.deepEqual(r.en_mixed, ["en-US-AvaMultilingualNeural", "en-US-AvaNeural"]);
  assert.deepEqual(r.zh_short, ["zh-CN-XiaoxiaoNeural", null]);
  assert.deepEqual(r.zh_full, ["zh-CN-YunxiNeural", null]);

  assert.ok(Array.isArray(r.mobile_en) && r.mobile_en.length >= 2);
  assert.ok(!r.mobile_en.some((p) => /\bDr\.$|\bU\.S\.$|\be\.g\.$/.test(p)));
  assert.ok(Array.isArray(r.mobile_zh) && r.mobile_zh.length >= 2);

  assert.equal(r.speech_norm, "Latency under 5ms or more than 100 requests per second — plus less than 10ms at 1.5x speed!");
  assert.match(r.kokoro_norm, /twenty twenty six/);
  assert.match(r.kokoro_norm, /Doctor Miller/);
  assert.match(r.kokoro_norm, /ninety nine point eight percent/);
  assert.match(r.kokoro_norm, /four point two five million dollars/);
  assert.match(r.kokoro_norm, /u s/);
  assert.match(r.kokoro_norm, /a p i/);
  assert.match(r.kokoro_norm, /one point five x/);
  assert.equal(r.pcm_wav_dur, 1.0);
  assert.deepEqual(r.zh_doc_en_bullet, ["zh-CN-XiaoxiaoNeural", null]);
  assert.equal(r.retry_sec, 10044);
});
