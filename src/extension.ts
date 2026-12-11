import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PI_DIR = join(homedir(), ".pi");
const SETTINGS_FILE = join(PI_DIR, "olla", "settings.json");
export const DEFAULT_CONTEXT_WINDOW = 262_144;
export const DEFAULT_MAX_TOKENS = 32_768;

interface OllaSettings {
  baseUrl?: string;
  providerName?: string;
  apiKey?: string;
}

export interface OllaModel {
  id: string;
  object: string;
  created: number;
  owned_by: string;
}

export interface OllaModelStatus {
  id: string;
  model_alias?: string | null;
  reasoning_levels?: string[] | null;
  reasoning_efforts?: string[] | null;
  model_context_length?: number | null;
  max_tokens?: number | null;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

type RegisteredModel = {
  id: string;
  name: string;
  reasoning: boolean;
  thinkingLevelMap: Record<string, string | null>;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
};

function readSettings(): OllaSettings {
  try {
    const raw = readFileSync(SETTINGS_FILE, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as OllaSettings;
  } catch {
    // file doesn't exist or is invalid — use defaults
  }
  return {};
}

function resolveBaseUrl(settings: OllaSettings): string {
  return process.env["OLLA_BASE_URL"] ?? settings.baseUrl ?? "http://127.0.0.1:40114";
}

function resolveProviderName(settings: OllaSettings): string {
  return process.env["OLLA_PROVIDER_NAME"] ?? settings.providerName ?? "olla";
}

function resolveApiKey(settings: OllaSettings): string {
  return process.env["OLLA_API_KEY"] ?? settings.apiKey ?? "no-api-key-needed";
}

export function ensureV1Url(raw: string): string {
  const url = raw.replace(/\/+$/, "");
  return url.endsWith("/v1") ? url : `${url}/v1`;
}

function requestHeaders(apiKey?: string): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiKey && apiKey !== "no-api-key-needed") headers["Authorization"] = `Bearer ${apiKey}`;
  return headers;
}

export async function discoverModels(v1Url: string, apiKey?: string): Promise<OllaModel[]> {
  const url = `${v1Url}/models`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: requestHeaders(apiKey) });
    if (!response.ok) throw new Error(`Gateway models endpoint returned ${response.status}: ${response.statusText}`);
    const body = (await response.json()) as { data?: OllaModel[] };
    return body.data ?? [];
  } finally {
    clearTimeout(timeout);
  }
}

export async function discoverModelStatus(v1Url: string, apiKey?: string): Promise<OllaModelStatus[]> {
  const url = `${v1Url}/models/status`;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 2_000);
  try {
    const response = await fetch(url, { signal: controller.signal, headers: requestHeaders(apiKey) });
    if (!response.ok) throw new Error(`Gateway status endpoint returned ${response.status}: ${response.statusText}`);
    const body = (await response.json()) as { models?: OllaModelStatus[] };
    return body.models ?? [];
  } catch {
    return [];
  } finally {
    clearTimeout(timeout);
  }
}

function indexStatusById(statusModels: OllaModelStatus[]): Map<string, OllaModelStatus> {
  const byId = new Map<string, OllaModelStatus>();
  for (const status of statusModels) {
    const key = status.model_alias ?? status.id;
    if (key) byId.set(key, status);
  }
  return byId;
}

function thinkingLevels(status: OllaModelStatus): string[] {
  return status.reasoning_levels?.length ? status.reasoning_levels : status.reasoning_efforts ?? [];
}

function buildThinkingLevelMap(status: OllaModelStatus): Record<string, string | null> {
  const levels = thinkingLevels(status);
  const map: Record<string, string | null> = {};
  for (const level of THINKING_LEVELS) {
    if (levels.includes(level)) map[level] = level;
    else if (level === "low" && levels.includes("on")) map[level] = "on";
    else map[level] = null;
  }
  if (map.off === null) map.off = "none";
  return map;
}

function hasThinking(map: Record<string, string | null>): boolean {
  return Object.values(map).some((value) => value !== null && value !== "off" && value !== "none");
}

/** Build generic Pi model registrations from the gateway's public OpenAI catalog. */
export function buildRegisteredModels(models: OllaModel[], statusModels: OllaModelStatus[]): RegisteredModel[] {
  const statusById = indexStatusById(statusModels);
  return models.map((model) => {
    const status = statusById.get(model.id);
    const thinkingLevelMap = status ? buildThinkingLevelMap(status) : { off: "none" };
    return {
      id: model.id,
      name: model.id,
      reasoning: status ? hasThinking(thinkingLevelMap) : true,
      thinkingLevelMap,
      input: ["text", "image"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: status?.model_context_length ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: status?.max_tokens ?? DEFAULT_MAX_TOKENS,
    };
  });
}

export default async function (pi: ExtensionAPI) {
  const settings = readSettings();
  const v1Url = ensureV1Url(resolveBaseUrl(settings));
  const providerName = resolveProviderName(settings);
  const apiKey = resolveApiKey(settings);
  let models: OllaModel[] = [];
  let statusModels: OllaModelStatus[] = [];

  try {
    console.log(`[olla] Discovering models from ${v1Url}...`);
    models = await discoverModels(v1Url, apiKey);
    statusModels = await discoverModelStatus(v1Url, apiKey);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.warn(`[olla] Model discovery failed: ${detail}. Gateway models unavailable. Configure with OLLA_BASE_URL or ~/.pi/olla/settings.json.`);
  }

  pi.registerProvider(providerName, {
    name: "Olla Gateway",
    baseUrl: v1Url,
    api: "openai-completions",
    apiKey,
    models: buildRegisteredModels(models, statusModels),
  });
}
