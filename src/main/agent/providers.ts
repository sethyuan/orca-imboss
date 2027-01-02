import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from "@shared/constants/paged";
import {
  CURATED_PROVIDERS,
  DEFAULT_MODEL_INPUT_TYPES,
  isModelInputType,
  MODEL_INPUT_TYPES,
  PROVIDER_API_TYPES,
} from "@shared/constants/providers";
import {
  customThinkingLevelMap,
  isDefaultCustomThinkingLevelMap,
  sameThinkingLevelMap,
} from "@shared/constants/thinking";
import type {
  AuthFile,
  ModelInputSpec,
  ModelsFile,
  ModelSpec,
  PageQuery,
  PageResult,
  ProviderApiType,
  ProviderInfo,
  ProviderModelsQuery,
  ProviderUpsert,
} from "@shared/types";
import { getAuthPath, getModelsPath } from "../data-dir";

/**
 * Exclusive owner of the Pi environment's `auth.json` and `models.json` —
 * the source of truth for provider configuration (confirmed decision).
 *
 * All writes are atomic (temp file + rename) and credentials live only in
 * `auth.json` (chmod 0600). Renderer-facing reads return masked data.
 */

const MODELS_FETCH_TIMEOUT_MS = 10_000;

/** Provider ids remain strict: they are object keys, not display data. */
const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Model ids are opaque data (never file paths or shell arguments), and relay /
 * aggregator providers use wider ids — OpenRouter's `anthropic/claude-opus-4.5`,
 * Bedrock's `amazon.nova-2-lite-v1:0`, Cloudflare's `@cf/...`, `~`/`+` variants.
 * The allow-list covers every character seen in the SDK's bundled catalogs.
 */
const MODEL_ID_RE = /^[A-Za-z0-9._:/@~+-]+$/;

export async function listProviders(): Promise<ProviderInfo[]> {
  const [auth, models] = await Promise.all([
    readJson<AuthFile>(getAuthPath()),
    readJson<ModelsFile>(getModelsPath()),
  ]);
  const custom = models.providers ?? {};

  const infos: ProviderInfo[] = [];

  // Built-in (curated) providers appear only once configured (a key is set);
  // unconfigured built-ins are not shown ("no prefilled providers").
  for (const id of CURATED_PROVIDERS) {
    const stored = readStoredCredential(auth[id]);
    if (!stored) continue; // skip unconfigured built-ins
    infos.push({
      id,
      kind: "built-in",
      label: id,
      hasKey: true,
      authType: stored.authType,
      keyHint: stored.authType === "api_key" ? maskKey(stored.key) : null,
      modelIds: [],
      models: [],
    });
  }

  for (const [id, spec] of Object.entries(custom)) {
    if (!SAFE_ID_RE.test(id)) continue; // skip anything unreadable
    const stored = readStoredCredential(auth[id]);
    const models = toInfoModels(spec.models);
    infos.push({
      id,
      kind: "custom",
      label: id,
      baseUrl: spec.baseUrl,
      apiType:
        spec.api && PROVIDER_API_TYPES.includes(spec.api)
          ? spec.api
          : undefined,
      modelIds: models.map((model) => model.id),
      models,
      hasKey: stored !== null,
      authType: stored?.authType ?? null,
      keyHint: stored?.authType === "api_key" ? maskKey(stored.key) : null,
    });
  }

  return infos;
}

/**
 * One page of providers, ordered `id ASC` (the full list is curated-first;
 * the paged path uses the plain `id` order for a stable string keyset).
 * Optional `LIKE`-style filter on `id OR label` (the models module has no
 * search box today, but the endpoint stays symmetric with the others).
 * Source is `auth.json`/`models.json` (not SQLite), so the page is derived
 * from the in-memory array. Cursor = the last row's `id` (provider ids are
 * `[A-Za-z0-9._-]+`, so raw embedding is safe).
 */
export async function listProvidersPage(
  page: PageQuery = {},
): Promise<PageResult<ProviderInfo>> {
  const limit = Math.min(
    Math.max(Math.trunc(page.limit ?? DEFAULT_PAGE_SIZE), 1),
    MAX_PAGE_SIZE,
  );
  const needle = (page.query ?? "").trim().toLowerCase();
  const all = (await listProviders()).sort((a, b) =>
    a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
  );

  let start = 0;
  if (page.cursor) {
    const cursor = page.cursor;
    start = all.findIndex((provider) => provider.id.localeCompare(cursor) > 0);
    if (start < 0) start = all.length;
  }

  const selected =
    needle.length === 0
      ? all.slice(start)
      : all
          .slice(start)
          .filter(
            (provider) =>
              provider.id.toLowerCase().includes(needle) ||
              provider.label.toLowerCase().includes(needle),
          );

  const hasMore = selected.length > limit;
  const items = selected.slice(0, limit);
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: hasMore && last ? last.id : null,
    hasMore,
  };
}

/**
 * Add or update a provider:
 * - built-in → only the API key is stored (`auth.json[<id>]`).
 * - custom   → provider block written to `models.json`, key to `auth.json`.
 * Omitting `apiKey` keeps any existing key (update flows).
 */
export async function upsertProvider(input: ProviderUpsert): Promise<void> {
  const id = validateProviderId(input.id);
  const apiKey = validateApiKey(input.apiKey);

  const auth = (await readJson<AuthFile>(getAuthPath())) as AuthFile;
  const models = (await readJson<ModelsFile>(getModelsPath())) as ModelsFile;
  if (!models.providers) models.providers = {};

  if (input.kind === "built-in") {
    if (!CURATED_PROVIDERS.includes(id as (typeof CURATED_PROVIDERS)[number])) {
      throw new Error("Unknown built-in provider.");
    }
    if (apiKey !== undefined) {
      auth[id] = { type: "api_key", key: apiKey };
    }
    delete models.providers[id]; // keep curated list authoritative
  } else {
    if (apiKey === undefined && !auth[id]) {
      throw new Error("An API key is required for new providers.");
    }
    if (apiKey !== undefined) {
      auth[id] = { type: "api_key", key: apiKey };
    }
    const requestedApi = input.apiType ?? "openai-completions";
    const apiType = (PROVIDER_API_TYPES as readonly string[]).includes(
      requestedApi,
    )
      ? requestedApi
      : "openai-completions";
    // Fields the form does not manage (headers, compat, per-model cost, ...)
    // are hand-edited in `models.json`; keep them on save instead of resetting
    // the provider to the form's defaults.
    const existing = models.providers[id];
    models.providers[id] = {
      ...existing,
      baseUrl: validateBaseUrl(input.baseUrl),
      api: apiType,
      models: toModelSpecs(
        validateModels(input.models),
        existing?.models,
        apiType,
      ),
    };
  }

  await writeJson(getAuthPath(), auth);
  await writeJson(getModelsPath(), models);
}

/**
 * Make every thinking-enabled custom model carry the full-level
 * `thinkingLevelMap`: an older build's map (which hid `minimal` and named
 * neither `xhigh` nor `max`) or a missing map both leave the SDK on its default
 * `off..high` set. Runs before the model runtime is created, since the SDK
 * reads `models.json` there — a stored model without the map would otherwise
 * keep missing levels until the provider is saved again. A hand-written map
 * stays untouched; no-op on a clean file and never throws (a failed upgrade
 * must not block startup).
 */
export async function upgradeCustomThinkingLevelMaps(): Promise<void> {
  try {
    const models = (await readJson<ModelsFile>(getModelsPath())) as ModelsFile;
    let changed = false;
    for (const provider of Object.values(models.providers ?? {})) {
      if (!Array.isArray(provider?.models)) continue;
      const apiType: ProviderApiType = (
        PROVIDER_API_TYPES as readonly string[]
      ).includes(provider.api ?? "")
        ? (provider.api as ProviderApiType)
        : "openai-completions";
      const current = customThinkingLevelMap(apiType);
      for (const model of provider.models) {
        if (model?.reasoning !== true) continue;
        const map = model.thinkingLevelMap;
        const appGenerated =
          map === undefined || isDefaultCustomThinkingLevelMap(map);
        if (!appGenerated) continue;
        if (map !== undefined && sameThinkingLevelMap(map, current)) continue;
        model.thinkingLevelMap = { ...current };
        changed = true;
      }
    }
    if (changed) await writeJson(getModelsPath(), models);
  } catch (error) {
    console.warn(
      "[providers] thinking level map upgrade failed:",
      error instanceof Error ? error.message : error,
    );
  }
}

/**
 * Fetch the model list for a custom provider from its base URL + api type.
 * Used by the add-provider flow's "Fetch models" button. The API key is only
 * used for this request and is never persisted here.
 */
export async function listModels(
  input: ProviderModelsQuery,
): Promise<string[]> {
  const baseUrl = validateBaseUrl(input.baseUrl);
  const apiKey = (input.apiKey ?? "").trim();
  if (!apiKey) throw new Error("An API key is required.");
  if (!PROVIDER_API_TYPES.includes(input.apiType)) {
    throw new Error("Unsupported API type.");
  }
  const apiType = input.apiType;

  let url = modelsEndpoint(baseUrl, apiType);
  const headers: Record<string, string> = {};
  if (apiType === "google-generative-ai") {
    const parsed = new URL(url);
    parsed.searchParams.set("key", apiKey);
    url = parsed.toString();
  } else if (apiType === "anthropic-messages") {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODELS_FETCH_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(url, { headers, signal: controller.signal });
  } catch (err) {
    throw new Error(
      err instanceof Error && err.name === "AbortError"
        ? "Timed out fetching models."
        : "Could not reach the provider to fetch models.",
    );
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok) {
    throw new Error(`Models request failed (HTTP ${res.status}).`);
  }
  let data: unknown;
  try {
    data = await res.json();
  } catch {
    throw new Error("Provider returned a non-JSON response.");
  }
  return [...new Set(parseModelIds(apiType, data))];
}

/** Remove credentials for a provider, plus its models.json entry when custom. */
export async function removeProvider(id: string): Promise<void> {
  validateProviderId(id);
  const auth = (await readJson<AuthFile>(getAuthPath())) as AuthFile;
  const models = (await readJson<ModelsFile>(getModelsPath())) as ModelsFile;

  const existedAuth = delete auth[id];
  const existedModels = models.providers ? delete models.providers[id] : false;

  if (existedAuth || existedModels) {
    await writeJson(getAuthPath(), auth);
    await writeJson(getModelsPath(), models);
  }
}

/**
 * Return a provider's full API key for the explicit “显示” reveal action in
 * the UI. The key never leaves the main process unless the user asks for it;
 * all list/detail reads use the masked `keyHint` instead.
 */
export async function revealProviderKey(id: string): Promise<string | null> {
  validateProviderId(id);
  const auth = (await readJson<AuthFile>(getAuthPath())) as AuthFile;
  const credential = auth[id];
  return credential && typeof credential.key === "string"
    ? credential.key
    : null;
}

// --- safe JSON file plumbing -------------------------------------------------

async function readJson<T>(filePath: string): Promise<Partial<T>> {
  const { readFile, stat } = await import("fs/promises");
  try {
    await stat(filePath);
  } catch {
    return {};
  }
  try {
    return JSON.parse(await readFile(filePath, "utf8")) as Partial<T>;
  } catch {
    // A corrupt config file must not brick the app; treat as empty and let
    // the next write recreate it. (Defensive, per project guidelines.)
    return {};
  }
}

/**
 * A credential the provider list can describe without revealing secrets.
 * OAuth entries (`type: "oauth"`, `access`/`refresh`) count as configured
 * even though they have no API key. Anything else with a `key` is an API key.
 */
function readStoredCredential(
  credential: AuthFile[string] | undefined,
): { authType: "api_key"; key: string } | { authType: "oauth" } | null {
  if (!credential || typeof credential !== "object") return null;
  if (
    credential.type === "oauth" &&
    typeof credential["access"] === "string" &&
    credential["access"].length > 0
  ) {
    return { authType: "oauth" };
  }
  if (typeof credential.key === "string" && credential.key.length > 0) {
    return { authType: "api_key", key: credential.key };
  }
  return null;
}

/** Write atomically and restrict perms on POSIX (both files may embed keys). */
async function writeJson(filePath: string, value: unknown): Promise<void> {
  const { writeFile, rename, chmod } = await import("fs/promises");
  const tmp = `${filePath}.tmp`;
  await writeFile(tmp, JSON.stringify(value, null, 2), "utf8");
  await rename(tmp, filePath);
  if (process.platform !== "win32") {
    try {
      await chmod(filePath, 0o600);
    } catch {
      // Best-effort hardening only.
    }
  }
}

// --- validation helpers ------------------------------------------------------

function validateProviderId(id: unknown): string {
  if (
    typeof id !== "string" ||
    !SAFE_ID_RE.test(id) ||
    id.length === 0 ||
    id.length > 64
  ) {
    throw new Error('Invalid provider id. Use letters, digits, ".", "_", "-".');
  }
  return id;
}

/** Cap on the models accepted in one custom provider (defensive limit). */
const MAX_MODELS_PER_PROVIDER = 256;

/**
 * Validate + normalize the model list of a custom provider.
 *
 * Rejects (throws) rather than coercing: an invalid `input` value would make
 * Pi reject the WHOLE `models.json` schema and hide every custom provider's
 * models, so a dirty value must never reach the file.
 */
function validateModels(models: unknown): ModelInputSpec[] {
  if (!Array.isArray(models) || models.length === 0) {
    throw new Error("At least one model id is required.");
  }
  if (models.length > MAX_MODELS_PER_PROVIDER) {
    throw new Error("Too many model ids.");
  }
  const specs: ModelInputSpec[] = [];
  const seen = new Set<string>();
  for (const raw of models as unknown[]) {
    const id = validateModelId((raw as { id?: unknown } | null)?.id);
    // De-duplicate defensively (the form already rejects duplicates); the
    // first declaration wins so a repeated id can never flip its input types.
    if (seen.has(id)) continue;
    seen.add(id);
    specs.push({
      id,
      input: validateModelInputs(
        (raw as { input?: unknown } | null)?.input,
        id,
      ),
      reasoning: (raw as { reasoning?: unknown } | null)?.reasoning === true,
    });
  }
  return specs;
}

function validateModelId(id: unknown): string {
  if (typeof id !== "string" || !MODEL_ID_RE.test(id) || id.length > 256) {
    throw new Error(`Invalid model id: ${String(id).slice(0, 32)}`);
  }
  return id;
}

/**
 * `input` is a closed set owned by Pi's schema. Missing/empty means the default
 * (text only); anything outside `MODEL_INPUT_TYPES` is an error.
 */
function validateModelInputs(
  input: unknown,
  modelId: string,
): ModelInputSpec["input"] {
  if (input === undefined || input === null) {
    return [...DEFAULT_MODEL_INPUT_TYPES];
  }
  if (!Array.isArray(input)) {
    throw new Error(`Invalid input types for model ${modelId}.`);
  }
  const allowed = new Set<ModelInputSpec["input"][number]>();
  for (const raw of input as unknown[]) {
    if (!isModelInputType(raw)) {
      throw new Error(
        `Unsupported input type for model ${modelId}: ${String(raw).slice(0, 24)}. Allowed: ${MODEL_INPUT_TYPES.join(", ")}.`,
      );
    }
    allowed.add(raw);
  }
  if (allowed.size === 0) {
    throw new Error(
      `At least one input type is required for model ${modelId}.`,
    );
  }
  // Canonical order keeps the persisted file stable across selection orders.
  return MODEL_INPUT_TYPES.filter((type) => allowed.has(type));
}

function validateApiKey(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  if (typeof key !== "string" || key.length > 4096) {
    throw new Error("API key looks invalid.");
  }
  return key.trim();
}

function validateBaseUrl(url: string | undefined): string {
  if (typeof url !== "string" || url.length === 0 || url.length > 2048) {
    throw new Error("A base URL is required.");
  }
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error("bad protocol");
    }
    return url;
  } catch {
    throw new Error("Base URL must be a valid http(s) URL.");
  }
}

function toModelSpecs(
  models: ModelInputSpec[],
  previous: ModelSpec[] | undefined,
  apiType: ProviderApiType,
): ModelSpec[] {
  const byId = new Map<string, ModelSpec>();
  for (const model of previous ?? []) {
    if (typeof model?.id === "string") byId.set(model.id, model);
  }
  // Only `input` and `reasoning` are owned by the form. An existing entry keeps
  // every field the form does not manage (hand-edited name, cost, compat, ...),
  // while a new one starts from the generic defaults. A hand-written
  // `thinkingLevelMap` stays; an app-generated one follows the API type.
  return models.map(({ id, input, reasoning }) => {
    const base: ModelSpec = byId.get(id) ?? {
      id,
      name: id,
      reasoning: false,
      input: [],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 128_000,
      maxTokens: 8192,
    };
    const supportsThinking = reasoning === true;
    const spec: ModelSpec = {
      ...base,
      id,
      input: [...input],
      reasoning: supportsThinking,
      name:
        typeof base.name === "string" && base.name.length > 0 ? base.name : id,
    };
    if (
      supportsThinking &&
      (spec.thinkingLevelMap === undefined ||
        isDefaultCustomThinkingLevelMap(spec.thinkingLevelMap))
    ) {
      spec.thinkingLevelMap = customThinkingLevelMap(apiType);
    }
    return spec;
  });
}

/**
 * Read side: expose every stored model with its declared input types, falling
 * back to the default when the entry is missing/unreadable. Pure projection —
 * a bad value is never written back to `models.json`.
 */
function toInfoModels(models: ModelSpec[] | undefined): ModelInputSpec[] {
  if (!Array.isArray(models)) return [];
  const infos: ModelInputSpec[] = [];
  const seen = new Set<string>();
  for (const model of models) {
    const id = typeof model?.id === "string" ? model.id : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const declared = Array.isArray(model.input)
      ? MODEL_INPUT_TYPES.filter((type) =>
          (model.input as readonly unknown[]).includes(type),
        )
      : [];
    infos.push({
      id,
      input: declared.length > 0 ? declared : [...DEFAULT_MODEL_INPUT_TYPES],
      reasoning: model.reasoning === true,
    });
  }
  return infos;
}

function maskKey(key: string | undefined): string | null {
  if (!key || key.length < 4) return null;
  return `…${key.slice(-4)}`;
}

/** Model-list endpoint for a custom provider, derived from its base URL + api type. */
function modelsEndpoint(baseUrl: string, apiType: ProviderApiType): string {
  const base = baseUrl.replace(/\/+$/, "");
  switch (apiType) {
    case "google-generative-ai":
      return `${base}/models`;
    case "anthropic-messages": {
      const v1 = base.endsWith("/v1") ? base : `${base}/v1`;
      return `${v1}/models`;
    }
    default:
      // OpenAI-compatible: assume the base already includes the API root (e.g. /v1).
      return `${base}/models`;
  }
}

/** Map a models response payload to a list of model ids, per api type. */
function parseModelIds(apiType: ProviderApiType, data: unknown): string[] {
  const obj = data as Record<string, unknown>;
  if (apiType === "google-generative-ai") {
    const models = (obj.models ?? []) as Array<{ name?: string }>;
    return models
      .map((m) =>
        typeof m.name === "string" ? m.name.replace(/^models\//, "") : "",
      )
      .filter(Boolean);
  }
  const dataList = (obj.data ?? []) as Array<{ id?: string }>;
  return dataList
    .map((m) => (typeof m.id === "string" ? m.id : ""))
    .filter(Boolean);
}
