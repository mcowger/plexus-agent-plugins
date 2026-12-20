import type {
	PlexusApiModel,
	PlexusModelDescriptor,
	PlexusReasoningOption,
} from "./types.ts";

const REASONING_PARAMS = new Set([
	"reasoning",
	"include_reasoning",
	"reasoning_effort",
]);

// Identifiers and API hints commonly used for endpoint-specific models that
// cannot be used by chat-oriented agent hosts. A bare `image` token covers the
// trailing `-image`/`_image` suffix convention used for image-generation
// models (e.g. gemini-3.1-flash-image) when architecture metadata is absent.
const NON_CHAT_PATTERN =
	/(?:^|[\W_])(?:embed(?:ding|dings)?|transcri(?:be[ds]?|ptions?)|whisper|speech[\W_]*to[\W_]*text|stt|text[\W_]*to[\W_]*speech|tts|image(?:[\W_]*(?:gen(?:eration)?|\d+))?|diffusion|dall[\W_]*e|stable[\W_]*diffusion|sdxl|dream)(?:$|[\W_])/i;

export type OpenAICompletionsThinkingFormat =
	| "openai"
	| "openrouter"
	| "deepseek"
	| "together"
	| "zai"
	| "qwen"
	| "chat-template"
	| "qwen-chat-template"
	| "string-thinking"
	| "ant-ling";

const API_DIALECT_MAP: Record<string, string> = {
	chat_completions: "openai-completions",
	"openai-completions": "openai-completions",
	messages: "anthropic-messages",
	"anthropic-messages": "anthropic-messages",
	gemini: "google-generative-ai",
	"google-generative-ai": "google-generative-ai",
	responses: "openai-responses",
	"openai-responses": "openai-responses",
};

/**
 * Maps the raw preferred_api value (string or string[]) to one of four
 * canonical dialect strings. Unknown values fall back to "openai-completions".
 */
export function mapPreferredApi(raw: string | string[] | undefined): string {
	if (raw === undefined) return "openai-completions";
	const candidates = Array.isArray(raw) ? raw : [raw];
	for (const candidate of candidates) {
		const mapped = API_DIALECT_MAP[candidate];
		if (mapped !== undefined) return mapped;
	}
	return "openai-completions";
}

/**
 * Adjusts the Plexus base URL (which normally ends in /v1) for the selected
 * API dialect:
 * - anthropic-messages: pi clients use the root because they add /v1/messages;
 *   AI SDK clients use the versioned base because they add only /messages
 * - google-generative-ai: replace /v1 with /v1beta
 * - all others: pass through unchanged
 */
export function adjustBaseUrl(
	baseUrl: string,
	preferredApi: string,
	anthropicBaseStyle: "root" | "versioned" = "root",
): string {
	const stripped = baseUrl.replace(/\/+$/, "");
	switch (preferredApi) {
		case "anthropic-messages":
			return anthropicBaseStyle === "root" && stripped.endsWith("/v1")
				? stripped.slice(0, -3)
				: stripped;
		case "google-generative-ai":
			return stripped.endsWith("/v1")
				? `${stripped.slice(0, -3)}/v1beta`
				: stripped;
		default:
			return stripped;
	}
}

/**
 * Normalizes the input_modalities array to only "text" and "image".
 * Defaults to ["text"] when the field is absent or the result would be empty.
 */
export function mapInputModalities(
	model: PlexusApiModel,
): ("text" | "image")[] {
	const raw = model.architecture?.input_modalities;
	if (!raw || raw.length === 0) return ["text"];
	const result: ("text" | "image")[] = [];
	for (const m of raw) {
		if (m === "text" || m === "image") result.push(m);
	}
	return result.length > 0 ? result : ["text"];
}

/**
 * Returns true when supported_parameters contains any known reasoning parameter.
 */
export function inferReasoning(model: PlexusApiModel): boolean {
	const params = model.supported_parameters;
	if (!params) return false;
	return params.some((p) => REASONING_PARAMS.has(p));
}

function parsePrice(raw: string | undefined): number {
	if (raw === undefined) return 0;
	const n = parseFloat(raw);
	return Number.isFinite(n) && n >= 0 ? n : 0;
}

function resolveContextWindow(model: PlexusApiModel): number {
	const v = model.context_length ?? model.top_provider?.context_length ?? null;
	return v != null && v > 0 ? v : 8192;
}

function resolveMaxTokens(model: PlexusApiModel): number {
	const v = model.top_provider?.max_completion_tokens ?? null;
	// Use 32K as a safe default for modern chat models if top_provider value is missing or too low
	if (v == null || v < 100) {
		return 32768;
	}
	return v;
}

function resolvePricingTiers(
	model: PlexusApiModel,
): PlexusModelDescriptor["cost"]["tiers"] {
	const pricing = model.pricing;
	if (!pricing?.tiers) return undefined;

	const tiers = pricing.tiers.flatMap((tier) => {
		if (
			!Number.isFinite(tier.input_tokens_above) ||
			tier.input_tokens_above < 0
		)
			return [];
		return [
			{
				inputTokensAbove: tier.input_tokens_above,
				input: parsePrice(tier.prompt ?? pricing.prompt),
				output: parsePrice(tier.completion ?? pricing.completion),
				cacheRead: parsePrice(
					tier.input_cache_read ?? pricing.input_cache_read,
				),
				cacheWrite: parsePrice(
					tier.input_cache_write ?? pricing.input_cache_write,
				),
			},
		];
	});

	return tiers.length > 0 ? tiers : undefined;
}

/**
 * Converts a single PlexusApiModel into a PlexusModelDescriptor.
 * Does NOT populate compat or thinkingLevelMap — those are reserved for host packages.
 */
export function convertToDescriptor(
	raw: PlexusApiModel,
	baseUrl: string,
): PlexusModelDescriptor {
	const preferredApi = mapPreferredApi(raw.preferred_api);
	const adjustedBaseUrl = adjustBaseUrl(baseUrl, preferredApi);
	const shortName =
		typeof raw.short_name === "string" ? raw.short_name.trim() : "";
	const contextWindow = resolveContextWindow(raw);
	const maxTokens = resolveMaxTokens(raw);
	const tiers = resolvePricingTiers(raw);

	const descriptor: PlexusModelDescriptor = {
		id: raw.id,
		name: raw.name ?? raw.id,
		preferredApi,
		provider: "plexus",
		baseUrl: adjustedBaseUrl,
		reasoning: inferReasoning(raw),
		input: mapInputModalities(raw),
		cost: {
			input: parsePrice(raw.pricing?.prompt),
			output: parsePrice(raw.pricing?.completion),
			cacheRead: parsePrice(raw.pricing?.input_cache_read),
			cacheWrite: parsePrice(raw.pricing?.input_cache_write),
			...(tiers !== undefined ? { tiers } : {}),
		},
		contextWindow,
		maxTokens,
	};

	if (shortName) descriptor.shortName = shortName;
	if (raw.pi_provider) descriptor.piProvider = raw.pi_provider;
	if (raw.pi_model) descriptor.piModel = raw.pi_model;
	if (raw.pi_options && Object.keys(raw.pi_options).length > 0)
		descriptor.piOptions = raw.pi_options;
	const effortOption = raw.reasoning_options?.find(
		(option): option is Extract<PlexusReasoningOption, { type: "effort" }> =>
			option.type === "effort",
	);
	if (effortOption !== undefined) {
		const values = effortOption.values.filter(
			(value): value is string => typeof value === "string" && value.length > 0,
		);
		if (values.length > 0) descriptor.effortValues = values;
	}

	return descriptor;
}

/**
 * Returns whether a Plexus model can be presented as a chat model. Explicit
 * non-text output metadata wins (image/audio/video output means a generation
 * model, not a chat model); endpoint API hints and identifiers provide a
 * fallback for embedding, transcription, speech, and image-generation models.
 */
export function isChatModel(model: PlexusApiModel): boolean {
	if (!model.id) return false;

	// Server-advertised capability type wins when present. Only `text`
	// models are chat-capable; `embeddings`, `transcriptions`, `speech`,
	// `image`, and `decisions` aliases are endpoint-specific. Absent on
	// responses from older servers, which fall through to the heuristics below.
	if (model.type !== undefined && model.type !== "text") return false;

	const inputModalities = model.architecture?.input_modalities;
	if (
		inputModalities !== undefined &&
		inputModalities.length > 0 &&
		!inputModalities.includes("text")
	) {
		return false;
	}

	// Chat models are text-output-only; empty or non-text output lists mean the
	// model generates images/audio/video (e.g. gemini-*-image) and cannot be
	// driven as a chat model by agent hosts.
	const outputModalities = model.architecture?.output_modalities;
	if (
		outputModalities !== undefined &&
		(outputModalities.length === 0 ||
			outputModalities.some((m) => m !== "text"))
	) {
		return false;
	}

	const modality = model.architecture?.modality;
	if (modality?.includes("->")) {
		const input = modality.split("->")[0] ?? "";
		if (!input.toLowerCase().includes("text")) return false;

		const output = modality.split("->").at(-1) ?? "";
		const outputTokens = output
			.toLowerCase()
			.split(/[+,]/)
			.map((t) => t.trim())
			.filter((t) => t.length > 0);
		if (outputTokens.length === 0 || outputTokens.some((t) => t !== "text"))
			return false;
	}

	const apiHints = Array.isArray(model.preferred_api)
		? model.preferred_api.join(" ")
		: (model.preferred_api ?? "");
	return !NON_CHAT_PATTERN.test(`${model.id} ${model.name ?? ""} ${apiHints}`);
}

/**
 * Normalizes suppression criteria into an array of trimmed, non-empty pattern strings.
 * Supports comma-separated strings, newline-separated strings, or arrays of strings.
 */
export function parseSuppressionPatterns(
	input?: string | (string | undefined | null)[] | null,
): string[] {
	if (!input) return [];
	const rawItems = Array.isArray(input) ? input : [input];
	const patterns: string[] = [];

	for (const item of rawItems) {
		if (!item || typeof item !== "string") continue;
		const parts = item.split(/[\n,]/);
		for (const part of parts) {
			const trimmed = part.trim();
			if (trimmed.length > 0) {
				patterns.push(trimmed);
			}
		}
	}

	return patterns;
}

/**
 * Returns whether a model matches any suppression pattern by its ID or display name.
 * Supports exact case-insensitive matches, wildcard patterns (* and ?), and regexes (/pattern/i).
 */
export function isSuppressedModel(
	model: { id: string; name?: string },
	suppress?: string | (string | undefined | null)[] | null,
): boolean {
	if (!model?.id) return false;
	const patterns = parseSuppressionPatterns(suppress);
	if (patterns.length === 0) return false;

	const idLower = model.id.toLowerCase();
	const nameLower = (model.name ?? "").toLowerCase();

	for (const pattern of patterns) {
		const patternLower = pattern.toLowerCase();

		// Exact match (case-insensitive) against id or display name
		if (idLower === patternLower || (nameLower && nameLower === patternLower)) {
			return true;
		}

		// Regex pattern: /regex/flags
		if (pattern.startsWith("/") && pattern.lastIndexOf("/") > 0) {
			const lastSlash = pattern.lastIndexOf("/");
			const regexBody = pattern.slice(1, lastSlash);
			const regexFlags = pattern.slice(lastSlash + 1) || "i";
			try {
				const re = new RegExp(regexBody, regexFlags);
				if (re.test(model.id) || (model.name && re.test(model.name))) {
					return true;
				}
			} catch {
				// Ignore invalid regex
			}
		}

		// Wildcard glob pattern (* and ?)
		if (pattern.includes("*") || pattern.includes("?")) {
			try {
				const escaped = patternLower.replace(/[.+^$()|[{}]\\]/g, "\\$&");
				const regexStr = `^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`;
				const globRe = new RegExp(regexStr, "i");
				if (globRe.test(model.id) || (model.name && globRe.test(model.name))) {
					return true;
				}
			} catch {
				// Fallback if regex generation fails
			}
		}
	}

	return false;
}

/**
 * Filters out models matching any suppression pattern.
 */
export function filterSuppressedModels<T extends { id: string; name?: string }>(
	models: T[],
	suppress?: string | (string | undefined | null)[] | null,
): T[] {
	if (!suppress) return models;
	const patterns = parseSuppressionPatterns(suppress);
	if (patterns.length === 0) return models;
	return models.filter((m) => !isSuppressedModel(m, patterns));
}

/**
 * Batch-converts chat-capable PlexusApiModel entries, silently skipping entries
 * with falsy ids, endpoint-specific non-chat models, or suppressed models.
 * Output order matches input order minus skipped entries.
 */
export function convertDescriptors(
	models: PlexusApiModel[],
	baseUrl: string,
	suppress?: string | (string | undefined | null)[] | null,
): PlexusModelDescriptor[] {
	const result: PlexusModelDescriptor[] = [];
	for (const m of models) {
		if (!isChatModel(m)) continue;
		if (isSuppressedModel(m, suppress)) continue;
		result.push(convertToDescriptor(m, baseUrl));
	}
	return result;
}

// ---------------------------------------------------------------------------
// Compat detection
// ---------------------------------------------------------------------------

/**
 * Detects the upstream provider from a provider-name string and base URL, then
 * returns the full set of OpenAI Completions compatibility flags needed to
 * correctly format requests.
 *
 * This function exists because all Plexus-proxied models present "plexus" as
 * their provider, so the host agent cannot auto-detect settings from provider
 * identity alone. Call this from host packages, NOT from convertToDescriptor.
 */
export function detectOpenAICompletionsCompat(
	providerName: string,
	baseUrl: string,
): Record<string, unknown> {
	const name = providerName.toLowerCase();
	let host = "";
	try {
		host = new URL(baseUrl).hostname.toLowerCase();
	} catch {
		// ignore malformed URLs
	}

	// Detect known non-standard providers
	const isCerebras = name === "cerebras" || host.includes("cerebras");
	const isChutes = name === "chutes.ai" || host.includes("chutes.ai");
	const isXai = name === "xai" || host === "api.x.ai";
	const isZai =
		name === "zai" || host === "api.zai.com" || host.includes("z.ai");
	const isMoonshot =
		name === "moonshotai" ||
		name === "moonshotai-cn" ||
		host.includes("moonshot") ||
		host.includes("kimi");
	const isOpencode = name === "opencode" || host.includes("opencode");
	const isCloudflareWorkers =
		host.includes("workers.cloudflare.com") ||
		host.includes("ai.cloudflare.com");
	const isCloudflareGateway = host.includes("gateway.ai.cloudflare.com");
	const isCloudflare = isCloudflareWorkers || isCloudflareGateway;
	const isDeepSeek = name === "deepseek" || host.includes("deepseek");
	const isOpenRouter = name === "openrouter" || host.includes("openrouter.ai");

	const isNonStandard =
		isCerebras ||
		isChutes ||
		isXai ||
		isZai ||
		isMoonshot ||
		isOpencode ||
		isCloudflare ||
		isDeepSeek;

	const supportsStore = !isNonStandard;
	const supportsDeveloperRole = !isNonStandard;
	const supportsReasoningEffort =
		!isXai && !isZai && !isMoonshot && !isCloudflareGateway;

	let maxTokensField: "max_tokens" | "max_completion_tokens" =
		"max_completion_tokens";
	if (isChutes || isMoonshot || isCloudflareGateway) {
		maxTokensField = "max_tokens";
	}

	let thinkingFormat: OpenAICompletionsThinkingFormat = "openai";
	if (isDeepSeek) thinkingFormat = "deepseek";
	else if (isZai) thinkingFormat = "zai";
	else if (isOpenRouter) thinkingFormat = "openrouter";

	const requiresReasoningContentOnAssistantMessages = isDeepSeek;

	const cacheControlFormat: "anthropic" | undefined = isOpenRouter
		? "anthropic"
		: undefined;

	const supportsStrictMode = !isMoonshot && !isCloudflareGateway;

	const supportsLongCacheRetention = !isCloudflare;

	const compat: Record<string, unknown> = {
		supportsStore,
		supportsDeveloperRole,
		supportsReasoningEffort,
		supportsUsageInStreaming: true,
		maxTokensField,
		requiresToolResultName: false,
		requiresAssistantAfterToolResult: false,
		requiresThinkingAsText: false,
		requiresReasoningContentOnAssistantMessages,
		thinkingFormat,
		zaiToolStream: false,
		supportsStrictMode,
		sendSessionAffinityHeaders: false,
		supportsLongCacheRetention,
	};

	if (cacheControlFormat !== undefined) {
		compat.cacheControlFormat = cacheControlFormat;
	}

	return compat;
}

/** Default request timeout for fetchPlexusModels, in milliseconds. */
export const DEFAULT_MODELS_FETCH_TIMEOUT_MS = 10_000;

/**
 * Issues a GET to the Plexus /v1/models endpoint and returns the parsed model list
 * plus the raw response envelope.
 *
 * Bounded by an AbortController-based timeout (default 10s) so a slow or
 * unreachable server cannot hang the caller indefinitely — plugin startup
 * paths depend on this call resolving (or rejecting) promptly. An optional
 * caller `signal` is honored alongside the timeout; caller cancellation
 * propagates the raw AbortError rather than the timeout error.
 */
export async function fetchPlexusModels(
	apiKey: string,
	modelsUrl: string,
	timeoutMs: number = DEFAULT_MODELS_FETCH_TIMEOUT_MS,
	etag?: string,
	signal?: AbortSignal,
): Promise<{
	models: PlexusApiModel[];
	raw?: import("./types.ts").PlexusApiResponse;
	etag?: string;
	notModified?: boolean;
}> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const requestSignal = signal
		? AbortSignal.any([signal, controller.signal])
		: controller.signal;
	try {
		const headers: Record<string, string> = { Accept: "application/json" };
		if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
		if (etag) headers["If-None-Match"] = etag;

		const res = await fetch(modelsUrl, {
			headers,
			signal: requestSignal,
		});

		if (res.status === 304) {
			return { models: [], notModified: true };
		}

		if (!res.ok) {
			throw new Error(
				`Plexus models fetch failed: ${res.status} ${res.statusText}`,
			);
		}
		const raw = (await res.json()) as import("./types.ts").PlexusApiResponse;
		const responseEtag = res.headers.get("etag") ?? undefined;
		return { models: raw.data ?? [], raw, etag: responseEtag };
	} catch (err) {
		// Caller cancellation propagates unchanged so hosts can detect their own abort.
		if (signal?.aborted) throw err;
		if (err instanceof Error && err.name === "AbortError") {
			throw new Error(`Plexus models fetch timed out after ${timeoutMs}ms`, {
				cause: err,
			});
		}
		throw err;
	} finally {
		clearTimeout(timer);
	}
}
