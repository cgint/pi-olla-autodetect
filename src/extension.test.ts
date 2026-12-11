import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { readFileSyncMock } = vi.hoisted(() => ({ readFileSyncMock: vi.fn() }));
vi.mock("node:fs", () => ({ readFileSync: readFileSyncMock }));

import registerOllaProvider, { buildRegisteredModels, DEFAULT_CONTEXT_WINDOW, discoverModels, discoverModelStatus } from "./extension.js";

const discoveredModels = {
  object: "list",
  data: [
    { id: "qwen3.8-27b-6000pro", object: "model", created: 1, owned_by: "olla" },
    { id: "deepseek-v4-flash-dspark", object: "model", created: 2, owned_by: "olla" },
  ],
};

const modelStatus = {
  models: [
    { id: "MLX-Qwen4", model_alias: "qwen4-35b-a3b", model_context_length: 1_048_576, max_tokens: 65_536, reasoning_levels: ["off", "low", "high", "xhigh"], reasoning_efforts: ["low", "high", "xhigh"] },
    { id: "MLX-Bonsai", model_alias: "bonsai25-27b", reasoning_levels: [], reasoning_efforts: null },
    { id: "MLX-Qwen36", model_alias: "qwen36-35b-a3b", model_context_length: 262_144, max_tokens: 32_768, reasoning_levels: ["off", "on"], reasoning_efforts: null },
  ],
};

function response(json: unknown): Response {
  return { ok: true, status: 200, statusText: "OK", json: async () => json } as Response;
}

const OLLA_ENV_KEYS = ["OLLA_BASE_URL", "OLLA_PROVIDER_NAME", "OLLA_API_KEY"] as const;
type OllaEnvKey = typeof OLLA_ENV_KEYS[number];

function saveOllaEnvironment(): Map<OllaEnvKey, string | undefined> {
  return new Map(OLLA_ENV_KEYS.map((key) => [key, process.env[key]]));
}

function clearOllaEnvironment(): void {
  for (const key of OLLA_ENV_KEYS) delete process.env[key];
}

function restoreOllaEnvironment(saved: Map<OllaEnvKey, string | undefined>): void {
  for (const key of OLLA_ENV_KEYS) {
    const value = saved.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

describe("Olla registration", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  let savedEnvironment: Map<OllaEnvKey, string | undefined>;

  beforeEach(() => {
    savedEnvironment = saveOllaEnvironment();
    clearOllaEnvironment();
    readFileSyncMock.mockReset();
    readFileSyncMock.mockImplementation(() => { throw new Error("settings unavailable"); });
    fetchSpy = vi.spyOn(global, "fetch");
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    restoreOllaEnvironment(savedEnvironment);
  });

  it("requests the models catalog and its status, and registers the catalog with defaults", async () => {
    fetchSpy.mockImplementation(async (url: string) => response(url.endsWith("/models/status") ? modelStatus : discoveredModels));
    const registerProvider = vi.fn();

    await registerOllaProvider({ registerProvider } as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenCalledWith("http://127.0.0.1:40114/v1/models", expect.objectContaining({ signal: expect.any(AbortSignal), headers: { Accept: "application/json" } }));
    expect(fetchSpy).toHaveBeenCalledWith("http://127.0.0.1:40114/v1/models/status", expect.objectContaining({ signal: expect.any(AbortSignal), headers: { Accept: "application/json" } }));
    expect(registerProvider).toHaveBeenCalledWith("olla", expect.objectContaining({
      baseUrl: "http://127.0.0.1:40114/v1",
      apiKey: "no-api-key-needed",
      models: expect.arrayContaining([
        expect.objectContaining({ id: "qwen3.8-27b-6000pro" }),
        expect.objectContaining({ id: "deepseek-v4-flash-dspark" }),
      ]),
    }));
  });

  it("uses settings when OLLA environment variables are absent", async () => {
    readFileSyncMock.mockReturnValue(JSON.stringify({ baseUrl: "http://settings.example/gateway", providerName: "settings-olla", apiKey: "settings-key" }));
    fetchSpy.mockResolvedValue(response(discoveredModels));
    const registerProvider = vi.fn();

    await registerOllaProvider({ registerProvider } as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);

    expect(fetchSpy).toHaveBeenCalledWith("http://settings.example/gateway/v1/models", expect.objectContaining({ headers: { Accept: "application/json", Authorization: "Bearer settings-key" } }));
    expect(registerProvider).toHaveBeenCalledWith("settings-olla", expect.objectContaining({ baseUrl: "http://settings.example/gateway/v1", apiKey: "settings-key" }));
  });

  it("prefers OLLA environment variables over settings", async () => {
    readFileSyncMock.mockReturnValue(JSON.stringify({ baseUrl: "http://settings.example/gateway", providerName: "settings-olla", apiKey: "settings-key" }));
    process.env.OLLA_BASE_URL = "http://environment.example/gateway/v1";
    process.env.OLLA_PROVIDER_NAME = "environment-olla";
    process.env.OLLA_API_KEY = "environment-key";
    fetchSpy.mockResolvedValue(response(discoveredModels));
    const registerProvider = vi.fn();

    await registerOllaProvider({ registerProvider } as unknown as import("@earendil-works/pi-coding-agent").ExtensionAPI);

    expect(fetchSpy).toHaveBeenCalledWith("http://environment.example/gateway/v1/models", expect.objectContaining({ headers: { Accept: "application/json", Authorization: "Bearer environment-key" } }));
    expect(registerProvider).toHaveBeenCalledWith("environment-olla", expect.objectContaining({ baseUrl: "http://environment.example/gateway/v1", apiKey: "environment-key" }));
  });

  it("registers generic metadata with the conservative context fallback when status is unavailable", () => {
    const models = buildRegisteredModels(discoveredModels.data, []);

    expect(models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "qwen3.8-27b-6000pro", contextWindow: 262144 }),
      expect.objectContaining({ id: "deepseek-v4-flash-dspark", contextWindow: 262144 }),
    ]));
    for (const model of models) {
      expect(model.reasoning).toBe(true);
      expect(model.thinkingLevelMap).toEqual({ off: "none" });
      expect(model).not.toHaveProperty("compat");
    }
  });

  it("maps thinking levels from status aliases and hides unsupported levels", () => {
    const models = buildRegisteredModels(
      [{ id: "qwen4-35b-a3b", object: "model", created: 1, owned_by: "olla" }],
      modelStatus.models,
    );

    expect(models[0].reasoning).toBe(true);
    expect(models[0].thinkingLevelMap).toEqual({ off: "off", minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null });
  });

  it("falls back to reasoning false when status reports no thinking levels", () => {
    const models = buildRegisteredModels(
      [{ id: "bonsai25-27b", object: "model", created: 1, owned_by: "olla" }],
      modelStatus.models,
    );

    expect(models[0].reasoning).toBe(false);
    expect(models[0].thinkingLevelMap).toEqual({ off: "none", minimal: null, low: null, medium: null, high: null, xhigh: null, max: null });
  });

  it("maps binary on/off thinking to low", () => {
    const models = buildRegisteredModels(
      [{ id: "qwen36-35b-a3b", object: "model", created: 1, owned_by: "olla" }],
      modelStatus.models,
    );

    expect(models[0].reasoning).toBe(true);
    expect(models[0].thinkingLevelMap).toEqual({ off: "off", minimal: null, low: "on", medium: null, high: null, xhigh: null, max: null });
  });

  it("reports the real context window and max tokens from status", () => {
    const models = buildRegisteredModels(
      [{ id: "qwen4-35b-a3b", object: "model", created: 1, owned_by: "olla" }],
      modelStatus.models,
    );

    expect(models[0].contextWindow).toBe(1_048_576);
    expect(models[0].maxTokens).toBe(65_536);
  });

  it("falls back to the constant context window when status omits it", () => {
    const models = buildRegisteredModels(
      [{ id: "bonsai25-27b", object: "model", created: 1, owned_by: "olla" }],
      modelStatus.models,
    );

    expect(models[0].contextWindow).toBe(DEFAULT_CONTEXT_WINDOW);
    expect(models[0].maxTokens).toBe(32_768);
  });
});

describe("discoverModels", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  const okResponse = response({ object: "list", data: [{ id: "test-model", object: "model", created: 1, owned_by: "olla" }] });
  const unauthorizedResponse = { ok: false, status: 401, statusText: "Unauthorized", json: async () => ({}) } as Response;

  beforeEach(() => { fetchSpy = vi.spyOn(global, "fetch"); });
  afterEach(() => { fetchSpy.mockRestore(); });

  it("sends Authorization header when apiKey is provided", async () => {
    fetchSpy.mockResolvedValue(okResponse);
    await discoverModels("http://example.com/v1", "my-secret-key");
    expect(fetchSpy).toHaveBeenCalledWith("http://example.com/v1/models", expect.objectContaining({ headers: { Accept: "application/json", Authorization: "Bearer my-secret-key" } }));
  });

  it("does not send Authorization header for the default placeholder or undefined key", async () => {
    fetchSpy.mockResolvedValue(okResponse);
    await discoverModels("http://example.com/v1", "no-api-key-needed");
    await discoverModels("http://example.com/v1");
    expect(fetchSpy).toHaveBeenLastCalledWith("http://example.com/v1/models", expect.objectContaining({ headers: { Accept: "application/json" } }));
  });

  it("throws on non-2xx response", async () => {
    fetchSpy.mockResolvedValue(unauthorizedResponse);
    await expect(discoverModels("http://example.com/v1", "key")).rejects.toThrow("Gateway models endpoint returned 401: Unauthorized");
  });
});

describe("discoverModelStatus", () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => { fetchSpy = vi.spyOn(global, "fetch"); });
  afterEach(() => { fetchSpy.mockRestore(); });

  it("returns status models and sends Authorization when apiKey is provided", async () => {
    fetchSpy.mockResolvedValue(response(modelStatus));
    const status = await discoverModelStatus("http://example.com/v1", "my-secret-key");
    expect(status).toHaveLength(3);
    expect(fetchSpy).toHaveBeenCalledWith("http://example.com/v1/models/status", expect.objectContaining({ headers: { Accept: "application/json", Authorization: "Bearer my-secret-key" } }));
  });

  it("returns an empty array on non-2xx response instead of throwing", async () => {
    fetchSpy.mockResolvedValue({ ok: false, status: 404, statusText: "Not Found", json: async () => ({}) } as Response);
    expect(await discoverModelStatus("http://example.com/v1")).toEqual([]);
  });
});
