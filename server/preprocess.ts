import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_PREPROCESS_PROMPT,
  needsPreprocess,
  type PreprocessMode,
  type PreprocessProvider,
  type PreprocessResult,
  type PreprocessStatus,
} from "../shared/reader";

const REQUEST_TIMEOUT_MS = 24_000;
const MAX_CACHE_ENTRIES = 120;
const MAX_CACHE_TEXT_BYTES = 100_000;
const DEFAULT_GEMINI_MODEL = "gemini-2.5-flash-lite";
const PASEO_NO_TOOLS_DIRECTIVE =
  "Do not use tools, read or write files, or run commands. Reply directly with the rewritten script only.";
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export interface PreprocessConfig {
  mode: PreprocessMode;
  provider: PreprocessProvider;
  baseUrl: string;
  apiKey: string;
  geminiApiKey: string;
  preprocessGeminiApiKey: string;
  model: string;
  disableThinking: boolean;
  geminiModel: string;
  paseoProvider: string;
  paseoModel: string;
  paseoThinking: string;
  prompt: string;
}

export type PaseoAgentCreator = Pick<PluginHandlerContext["paseo"], "agents"> & {
  workspaces?: Pick<PluginHandlerContext["paseo"]["workspaces"], "archive">;
};

export interface PreprocessDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  paseo?: PaseoAgentCreator;
  timeoutMs?: number;
  helperDir?: string;
}

export const defaultPreprocessConfig: PreprocessConfig = {
  mode: "off",
  provider: "openai",
  baseUrl: "",
  apiKey: "",
  geminiApiKey: "",
  preprocessGeminiApiKey: "",
  model: "",
  disableThinking: true,
  geminiModel: DEFAULT_GEMINI_MODEL,
  paseoProvider: "",
  paseoModel: "",
  paseoThinking: "",
  prompt: "",
};

export function validateOpenAiBaseUrl(rawUrl: string): {
  endpoint: string;
  hostname: string;
  isLoopback: boolean;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("OpenAI-compatible base URL is not configured.");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid OpenAI-compatible base URL.");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Base URL must use https:// (or http:// for loopback addresses).");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Base URL must not contain embedded credentials.");
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback = LOOPBACK_HOSTS.has(hostname);
  if (parsed.protocol === "http:" && !isLoopback) {
    throw new Error("Remote endpoints must use https://. Plain http:// is allowed only for localhost/127.0.0.1/[::1].");
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = cleanPath.endsWith("/chat/completions")
    ? cleanPath
    : `${cleanPath}/chat/completions`;
  return {
    endpoint: parsed.toString(),
    hostname,
    isLoopback,
  };
}

export function stripThinkTags(text: string): string {
  let out = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const fenced = out.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/);
  if (fenced) out = fenced[1].trim();
  return out;
}

function effectivePrompt(custom: string): string {
  const trimmed = custom.trim();
  return trimmed || DEFAULT_PREPROCESS_PROMPT;
}

function resolveOpenAiApiKey(
  config: PreprocessConfig,
  hostname: string,
  env: NodeJS.ProcessEnv,
): string {
  const direct = config.apiKey.trim();
  if (direct) return direct;
  if (hostname === "integrate.api.nvidia.com") return env.NVIDIA_API_KEY?.trim() || "";
  if (hostname === "api.cheaperinference.com") return env.CHEAPER_INFERENCE_API_KEY?.trim() || "";
  if (hostname === "api.openai.com") return env.OPENAI_API_KEY?.trim() || "";
  return "";
}

function resolveGeminiApiKey(config: PreprocessConfig, env: NodeJS.ProcessEnv): string {
  return (
    config.preprocessGeminiApiKey.trim() ||
    config.geminiApiKey.trim() ||
    env.GEMINI_API_KEY?.trim() ||
    env.GOOGLE_API_KEY?.trim() ||
    ""
  );
}

function sanitizeHttpDetail(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, 200);
}

function fetchWithTimeout(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  return fetcher(url, {
    ...init,
    redirect: "error",
    signal: controller.signal,
  }).finally(() => clearTimeout(timer));
}

export async function rewriteWithOpenAi(
  text: string,
  config: PreprocessConfig,
  deps: PreprocessDeps = {},
): Promise<{ text: string; model: string }> {
  const { endpoint, hostname, isLoopback } = validateOpenAiBaseUrl(config.baseUrl);
  const model = config.model.trim();
  if (!model) {
    throw new Error("OpenAI-compatible model name is not configured.");
  }
  const env = deps.env ?? process.env;
  const apiKey = resolveOpenAiApiKey(config, hostname, env);
  if (!apiKey && !isLoopback) {
    throw new Error(`API key is required for ${hostname}.`);
  }
  const fetcher = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const send = async (includeThinkingKwarg: boolean) => {
    const body: Record<string, unknown> = {
      model,
      temperature: 0.2,
      messages: [
        { role: "system", content: effectivePrompt(config.prompt) },
        { role: "user", content: text },
      ],
    };
    if (includeThinkingKwarg) {
      body.chat_template_kwargs = { enable_thinking: false };
    }
    return fetchWithTimeout(
      fetcher,
      endpoint,
      { method: "POST", headers, body: JSON.stringify(body) },
      timeoutMs,
    );
  };

  const sendThinkingKwarg = config.disableThinking && hostname !== "api.openai.com";
  let response = await send(sendThinkingKwarg);
  if (!response.ok) {
    const firstDetail = sanitizeHttpDetail(await response.text().catch(() => ""));
    if (
      sendThinkingKwarg &&
      response.status === 400 &&
      /chat_template_kwargs|unrecognized|unknown|extra_forbidden/i.test(firstDetail)
    ) {
      response = await send(false);
      if (!response.ok) {
        const retryDetail = sanitizeHttpDetail(await response.text().catch(() => ""));
        throw new Error(
          `Rewrite request failed (${response.status})${retryDetail ? `: ${retryDetail}` : ""}`,
        );
      }
    } else {
      throw new Error(
        `Rewrite request failed (${response.status})${firstDetail ? `: ${firstDetail}` : ""}`,
      );
    }
  }

  const payload = (await response.json()) as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const rawContent = payload.choices?.[0]?.message?.content;
  if (typeof rawContent !== "string") {
    throw new Error("Rewrite provider returned empty content.");
  }
  const cleaned = stripThinkTags(rawContent);
  if (!cleaned) {
    throw new Error("Rewrite provider returned blank text.");
  }
  return { text: cleaned, model };
}

export async function rewriteWithGemini(
  text: string,
  config: PreprocessConfig,
  deps: PreprocessDeps = {},
): Promise<{ text: string; model: string }> {
  const env = deps.env ?? process.env;
  const apiKey = resolveGeminiApiKey(config, env);
  if (!apiKey) {
    throw new Error("Gemini API key is not configured.");
  }
  const model = config.geminiModel.trim() || DEFAULT_GEMINI_MODEL;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const fetcher = deps.fetch ?? fetch;
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;

  const send = async (includeThinkingConfig: boolean) => {
    const generationConfig: Record<string, unknown> = { temperature: 0.2 };
    if (includeThinkingConfig) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 };
    }
    const body = {
      systemInstruction: { parts: [{ text: effectivePrompt(config.prompt) }] },
      contents: [{ role: "user", parts: [{ text }] }],
      generationConfig,
    };
    return fetchWithTimeout(
      fetcher,
      endpoint,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        body: JSON.stringify(body),
      },
      timeoutMs,
    );
  };

  let response = await send(config.disableThinking);
  if (!response.ok) {
    const firstDetail = sanitizeHttpDetail(await response.text().catch(() => ""));
    if (
      config.disableThinking &&
      response.status === 400 &&
      /thinking[_-]?config|thinking[_-]?budget|Unknown name/i.test(firstDetail)
    ) {
      response = await send(false);
      if (!response.ok) {
        const retryDetail = sanitizeHttpDetail(await response.text().catch(() => ""));
        throw new Error(
          `Gemini rewrite failed (${response.status})${retryDetail ? `: ${retryDetail}` : ""}`,
        );
      }
    } else {
      throw new Error(
        `Gemini rewrite failed (${response.status})${firstDetail ? `: ${firstDetail}` : ""}`,
      );
    }
  }

  const payload = (await response.json()) as {
    candidates?: Array<{
      content?: { parts?: Array<{ text?: unknown; thought?: unknown }> };
    }>;
  };
  const parts = payload.candidates?.[0]?.content?.parts ?? [];
  const rawContent = parts
    .filter((part) => !part?.thought && typeof part?.text === "string")
    .map((part) => part.text as string)
    .join("");
  const cleaned = stripThinkTags(rawContent);
  if (!cleaned) {
    throw new Error("Gemini rewrite returned blank text.");
  }
  return { text: cleaned, model };
}

export async function rewriteWithPaseoProvider(
  text: string,
  config: PreprocessConfig,
  deps: PreprocessDeps = {},
): Promise<{ text: string; model: string }> {
  const provider = config.paseoProvider.trim();
  if (!provider) {
    throw new Error("No Paseo provider selected for speech pre-processing.");
  }
  const paseo = deps.paseo;
  if (!paseo) {
    throw new Error("Paseo client is unavailable for provider pre-processing.");
  }
  const timeoutMs = deps.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const model = config.paseoModel.trim();
  const thinking = config.paseoThinking.trim();
  const providerSpec = model ? `${provider}/${model}` : provider;
  // Reuse one stable empty directory so Paseo does not create a new dead project entry per rewrite.
  const cwd = deps.helperDir || join(tmpdir(), "paseo-read-aloud-preprocess");
  await mkdir(cwd, { recursive: true });
  let handle: Awaited<ReturnType<PaseoAgentCreator["agents"]["create"]>> | null = null;

  try {
    handle = await paseo.agents.create({
      background: true,
      autoArchive: true,
      cwd,
      title: "Read Aloud preprocessor",
      metadata: { "paseo-read-aloud.preprocessor": true },
      config: {
        provider: providerSpec,
        systemPrompt: `${effectivePrompt(config.prompt)}\n\n${PASEO_NO_TOOLS_DIRECTIVE}`,
        toolPolicy: {
          preapproved: [],
          unmatched: "deny",
          denyMessage:
            "Tools are disabled for speech rewriting. Reply directly with the rewritten spoken text only.",
        },
        ...(thinking ? { thinkingOptionId: thinking } : {}),
      },
      prompt: text,
    });
    const result = await handle.waitForFinish(timeoutMs);
    if (result.status !== "idle") {
      throw new Error(result.error || `Paseo preprocessor ended with status ${result.status}.`);
    }
    const cleaned = stripThinkTags(result.lastMessage ?? "");
    if (!cleaned) {
      throw new Error("Paseo preprocessor returned blank text.");
    }
    return { text: cleaned, model: providerSpec };
  } finally {
    if (handle) {
      await handle.archive().catch(() => {});
      const workspaceId = handle.workspaceId;
      if (workspaceId && paseo.workspaces) {
        await paseo.workspaces.archive(workspaceId).catch(() => {});
      }
    }
  }
}

interface CacheEntry {
  text: string;
  provider: string;
  model: string;
}

export class Preprocessor {
  private config: PreprocessConfig = { ...defaultPreprocessConfig };
  private cache = new Map<string, CacheEntry>();
  private inflight = new Map<string, Promise<PreprocessResult>>();
  private loaded = false;
  private cacheGeneration = 0;

  constructor(
    private readonly cacheFile: string,
    private readonly deps: {
      fetch?: typeof fetch;
      env?: NodeJS.ProcessEnv;
      timeoutMs?: number;
      helperDir?: string;
    } = {},
  ) {}

  configure(next: Partial<PreprocessConfig>) {
    this.config = {
      mode: next.mode ?? this.config.mode,
      provider: next.provider ?? this.config.provider,
      baseUrl: (next.baseUrl ?? this.config.baseUrl).trim(),
      apiKey: (next.apiKey ?? this.config.apiKey).trim(),
      geminiApiKey: (next.geminiApiKey ?? this.config.geminiApiKey).trim(),
      preprocessGeminiApiKey: (
        next.preprocessGeminiApiKey ?? this.config.preprocessGeminiApiKey
      ).trim(),
      model: (next.model ?? this.config.model).trim(),
      disableThinking: next.disableThinking ?? this.config.disableThinking,
      geminiModel: (next.geminiModel ?? this.config.geminiModel).trim() || DEFAULT_GEMINI_MODEL,
      paseoProvider: (next.paseoProvider ?? this.config.paseoProvider).trim(),
      paseoModel: (next.paseoModel ?? this.config.paseoModel).trim(),
      paseoThinking: (next.paseoThinking ?? this.config.paseoThinking).trim(),
      prompt: next.prompt ?? this.config.prompt,
    };
  }

  status(): PreprocessStatus {
    const env = this.deps.env ?? process.env;
    const { mode, provider } = this.config;
    if (provider === "openai") {
      let configured = false;
      try {
        const { hostname, isLoopback } = validateOpenAiBaseUrl(this.config.baseUrl);
        const key = resolveOpenAiApiKey(this.config, hostname, env);
        configured = Boolean(this.config.model && (isLoopback || key));
      } catch {
        configured = false;
      }
      return {
        mode,
        provider,
        configured,
        label: this.config.model || "OpenAI-compatible",
      };
    }
    if (provider === "gemini") {
      return {
        mode,
        provider,
        configured: Boolean(resolveGeminiApiKey(this.config, env)),
        label: this.config.geminiModel || DEFAULT_GEMINI_MODEL,
      };
    }
    const spec = this.config.paseoModel
      ? `${this.config.paseoProvider}/${this.config.paseoModel}`
      : this.config.paseoProvider;
    return {
      mode,
      provider,
      configured: Boolean(this.config.paseoProvider),
      label: spec || "Paseo Provider",
    };
  }

  private loadCache() {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.cacheFile)) return;
    try {
      const raw: unknown = JSON.parse(readFileSync(this.cacheFile, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
      for (const [k, v] of Object.entries(raw)) {
        if (!v || typeof v !== "object") continue;
        const entry = v as Record<string, unknown>;
        if (
          typeof entry.text === "string" &&
          typeof entry.provider === "string" &&
          typeof entry.model === "string"
        ) {
          this.cache.set(k, {
            text: entry.text,
            provider: entry.provider,
            model: entry.model,
          });
        }
      }
      while (this.cache.size > MAX_CACHE_ENTRIES) {
        const oldest = this.cache.keys().next().value;
        if (oldest === undefined) break;
        this.cache.delete(oldest);
      }
    } catch {
      // Ignore corrupt cache files and start fresh.
    }
  }

  cacheStats(): { entries: number; bytes: number } {
    if (!existsSync(this.cacheFile)) return { entries: 0, bytes: 0 };
    try {
      const stat = statSync(this.cacheFile);
      if (!stat.isFile()) return { entries: 0, bytes: 0 };
      const raw: unknown = JSON.parse(readFileSync(this.cacheFile, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return { entries: 0, bytes: stat.size };
      }
      let entries = 0;
      for (const v of Object.values(raw)) {
        if (!v || typeof v !== "object") continue;
        const entry = v as Record<string, unknown>;
        if (
          typeof entry.text === "string" &&
          typeof entry.provider === "string" &&
          typeof entry.model === "string"
        ) {
          entries++;
        }
      }
      return { entries, bytes: stat.size };
    } catch {
      return { entries: 0, bytes: 0 };
    }
  }

  clearCache(): { entries: number; bytes: number } {
    this.cacheGeneration++;
    this.cache.clear();
    this.loaded = true;
    for (const target of [this.cacheFile, `${this.cacheFile}.tmp`]) {
      try {
        unlinkSync(target);
      } catch {
        // Best-effort cleanup.
      }
    }
    return this.cacheStats();
  }

  private saveCache() {
    try {
      mkdirSync(dirname(this.cacheFile), { recursive: true });
      const data = Object.fromEntries(Array.from(this.cache.entries()).slice(-MAX_CACHE_ENTRIES));
      const tmp = `${this.cacheFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(data), "utf8");
      renameSync(tmp, this.cacheFile);
    } catch {
      // Cache persistence is best-effort.
    }
  }

  private cacheKey(text: string): string {
    const { provider, baseUrl, model, disableThinking, geminiModel, paseoProvider, paseoModel, paseoThinking } =
      this.config;
    const identity =
      provider === "openai"
        ? { baseUrl, model, disableThinking }
        : provider === "gemini"
          ? { model: geminiModel, disableThinking }
          : { paseoProvider, paseoModel, paseoThinking };
    return createHash("sha256")
      .update(
        JSON.stringify({
          v: 1,
          text,
          provider,
          ...identity,
          prompt: effectivePrompt(this.config.prompt),
        }),
      )
      .digest("hex");
  }

  async preprocess(
    input: { id: string; text: string; force?: boolean; test?: boolean },
    context: { paseo?: PaseoAgentCreator } = {},
  ): Promise<PreprocessResult> {
    const config = { ...this.config };
    const { mode, provider } = config;
    if (!input.force && !input.test) {
      if (mode === "off") {
        return { text: input.text, rewritten: false, mode };
      }
      if (mode === "smart" && !needsPreprocess(input.text)) {
        return { text: input.text, rewritten: false, mode };
      }
    }

    const key = this.cacheKey(input.text);
    if (!input.test) {
      this.loadCache();
      const hit = this.cache.get(key);
      if (hit) {
        this.cache.delete(key);
        this.cache.set(key, hit);
        return {
          text: hit.text,
          rewritten: true,
          mode,
          provider: hit.provider,
          model: hit.model,
          cached: true,
          durationMs: 0,
        };
      }
      const existing = this.inflight.get(key);
      if (existing) return existing;
    }

    const generation = this.cacheGeneration;
    const run = async (): Promise<PreprocessResult> => {
      const started = Date.now();
      const deps: PreprocessDeps = {
        fetch: this.deps.fetch,
        env: this.deps.env,
        timeoutMs: this.deps.timeoutMs,
        helperDir: this.deps.helperDir ?? join(dirname(this.cacheFile), "helper-workdir"),
        paseo: context.paseo,
      };
      try {
        const result =
          provider === "openai"
            ? await rewriteWithOpenAi(input.text, config, deps)
            : provider === "gemini"
              ? await rewriteWithGemini(input.text, config, deps)
              : await rewriteWithPaseoProvider(input.text, config, deps);
        const durationMs = Math.max(0, Date.now() - started);
        if (
          !input.test &&
          generation === this.cacheGeneration &&
          Buffer.byteLength(result.text, "utf8") <= MAX_CACHE_TEXT_BYTES
        ) {
          this.loadCache();
          this.cache.delete(key);
          this.cache.set(key, {
            text: result.text,
            provider,
            model: result.model,
          });
          while (this.cache.size > MAX_CACHE_ENTRIES) {
            const oldest = this.cache.keys().next().value;
            if (oldest === undefined) break;
            this.cache.delete(oldest);
          }
          this.saveCache();
        }
        return {
          text: result.text,
          rewritten: true,
          mode,
          provider,
          model: result.model,
          cached: false,
          durationMs,
        };
      } catch (err) {
        if (input.test) throw err;
        const reason = err instanceof Error ? err.message : String(err);
        return {
          text: input.text,
          rewritten: false,
          mode,
          fallbackReason: `Pre-processing failed (${reason}) — playing original text.`,
        };
      }
    };

    if (input.test) return run();
    const promise = run().finally(() => {
      if (this.inflight.get(key) === promise) this.inflight.delete(key);
    });
    this.inflight.set(key, promise);
    return promise;
  }
}
