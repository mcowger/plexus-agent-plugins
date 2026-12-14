// Oh My Pi's built-in model registry lives in @oh-my-pi/pi-catalog rather than
// @earendil-works/pi-ai/compat (upstream pi). The lookup function was also
// renamed getModel -> getBundledModel, and the per-model metadata shape
// dropped `thinkingLevelMap` in favor of a structured `thinking` config.

import type { Api } from "@oh-my-pi/pi-ai";
import {
	type Effort,
	type GeneratedProvider,
	getBundledModel,
	THINKING_EFFORTS,
} from "@oh-my-pi/pi-catalog";
import {
	convertDescriptors,
	detectOpenAICompletionsCompat,
	type PlexusApiModel,
	type PlexusModelDescriptor,
} from "../../plexus-models/src/index.ts";

interface PiCompatTarget {
	/** OMP compat key that receives the pi-ai value. */
	to: string;
	/** API dialects where the pi-ai key has this OMP equivalent. */
	apis: readonly string[];
	/** Value transform; identity when omitted. */
	mapValue?: (value: unknown) => unknown;
}

/**
 * pi-ai compat keys that OMP spells differently, keyed by the pi-ai name.
 * Scoped to the API dialect where the pi-ai key is defined: outside that
 * scope the key is left alone and the models.yml allowlist filters it.
 *
 * Deliberately not mapped:
 * - supportsOpenAIGrammarTools: pi-ai uses it for custom grammar-tool
 *   emission; OMP's toolSchemaFlavor "grammar" only sanitizes JSON schemas
 *   for local GBNF backends. Different behavior.
 * - supportsMidConvoToolAdditions: pi-ai also uses it for OpenAI, while OMP's
 *   supportsMidConversationToolChanges is Anthropic-only and covers
 *   tool_addition/tool_removal blocks.
 */
const PI_TO_OMP_COMPAT_MAPPINGS: Readonly<
	Record<string, readonly PiCompatTarget[]>
> = {
	requiresReasoningContentOnAssistantMessages: [
		{
			to: "requiresReasoningContentForAllAssistantTurns",
			apis: ["openai-completions"],
		},
	],
	supportsMidConvoSystemMessages: [
		{ to: "supportsMidConversationSystem", apis: ["anthropic-messages"] },
	],
	supportsMidConvoToolChanges: [
		{
			to: "supportsMidConversationToolChanges",
			apis: ["anthropic-messages"],
		},
	],
	supportsMidConvoEffort: [
		{ to: "supportsPerMessageEffort", apis: ["anthropic-messages"] },
	],
	supportsStrictTools: [
		{ to: "supportsStrictMode", apis: ["anthropic-messages"] },
		{
			// OMP's Anthropic runtime reads disableStrictTools (inverse), not
			// supportsStrictMode; set both so the value is preserved and honored.
			to: "disableStrictTools",
			apis: ["anthropic-messages"],
			mapValue: (value) => (typeof value === "boolean" ? !value : value),
		},
	],
	supportsTemperature: [
		{
			to: "supportsSamplingParams",
			apis: [
				"anthropic-messages",
				"google-generative-ai",
				"google-vertex",
				"bedrock-converse-stream",
			],
		},
	],
};

const PI_TO_OMP_COMPAT_ENTRIES = Object.entries(PI_TO_OMP_COMPAT_MAPPINGS);

/** APIs where pi-ai defines supportsMaxOutputTokens (a model-level OMP field). */
const SUPPORTS_MAX_OUTPUT_TOKENS_APIS: readonly string[] = [
	"openai-responses",
	"azure-openai-responses",
	"openai-codex-responses",
];

/**
 * Translates the pi-ai compat keys Plexus sends (and the pi-dialect heuristic
 * produces) into their OMP equivalents for `api`. Keys without a confirmed
 * OMP equivalent are left untouched so the models.yml allowlist filters them.
 */
function mapPiCompatToOmp(
	compat: Record<string, unknown>,
	api: string,
): Record<string, unknown> {
	let mapped: Record<string, unknown> | undefined;
	for (const [from, targets] of PI_TO_OMP_COMPAT_ENTRIES) {
		if (!(from in compat)) continue;
		let applies = false;
		for (const target of targets) {
			if (target.apis.includes(api)) {
				applies = true;
				break;
			}
		}
		if (!applies) continue;
		mapped ??= { ...compat };
		const value = compat[from];
		delete mapped[from];
		for (const { to, apis, mapValue } of targets) {
			if (!apis.includes(api) || to in mapped) continue;
			mapped[to] = mapValue ? mapValue(value) : value;
		}
	}
	// supportsMaxOutputTokens maps to a model-level OMP field, not compat.
	if (
		SUPPORTS_MAX_OUTPUT_TOKENS_APIS.includes(api) &&
		"supportsMaxOutputTokens" in compat
	) {
		mapped ??= { ...compat };
		delete mapped.supportsMaxOutputTokens;
	}
	return mapped ?? compat;
}

function piOmitMaxOutputTokens(
	piOptions: Record<string, unknown> | undefined,
	api: string,
): boolean | undefined {
	if (
		!SUPPORTS_MAX_OUTPUT_TOKENS_APIS.includes(api) ||
		typeof piOptions?.supportsMaxOutputTokens !== "boolean"
	) {
		return undefined;
	}
	return !piOptions.supportsMaxOutputTokens;
}

/**
 * Maps a PlexusModelDescriptor to an Oh My Pi ProviderModelConfig entry
 * suitable for use in pi.registerProvider({ models: [...] }).
 *
 * Cost scaling: Plexus API returns cost per-token; Oh My Pi uses $/million tokens.
 *
 * Compat resolution (openai-completions only):
 *   1. Start with heuristically-detected flags from detectOpenAICompletionsCompat
 *   2. Merge in compat from pi_provider/pi_model when present (looked up in
 *      Oh My Pi's bundled catalog, which is a superset of upstream pi's)
 *   3. Merge in pi_options from the Plexus server (server wins on any overlap)
 * Other API dialects leave compat undefined so the host auto-detects.
 * Thinking resolution:
 *   1. Server-advertised effort dial (`descriptor.effortValues`) as an
 *      explicit thinking config for the OpenAI dialects (see
 *      serverEffortThinking). Wins over the catalog: the server is
 *      authoritative for the plexus deployment.
 *   2. Bundled catalog entry for pi_provider/pi_model, when present.
 * Otherwise OMP derives a generic ladder (minimal..xhigh for
 * openai-responses) that can cap below the server tier.
 * Headers are copied from the catalog entry when present.
 */

/**
 * Explicit thinking config from the server-advertised effort dial.
 * Wins over the bundled catalog entry when both exist: the server is
 * authoritative for the plexus deployment (e.g. muse-spark-1.3 caps at
 * xhigh on the server while the catalog offers max). Effort mode is
 * the host default transport for the OpenAI dialects, so only those
 * dialects map here; other dialects keep the host derivation.
 */
function serverEffortThinking(
	descriptor: PlexusModelDescriptor,
	builtinThinking?: { effortMap?: Partial<Record<Effort, string>> },
):
	| {
			mode: "effort";
			efforts: Effort[];
			effortMap?: Partial<Record<Effort, string>>;
	  }
	| undefined {
	if (
		descriptor.preferredApi !== "openai-completions" &&
		descriptor.preferredApi !== "openai-responses"
	) {
		return undefined;
	}
	const values = descriptor.effortValues;
	if (values === undefined) return undefined;
	const efforts = THINKING_EFFORTS.filter((effort) => values.includes(effort));
	if (efforts.length === 0) return undefined;
	const effortMapEntries = builtinThinking?.effortMap
		? Object.entries(builtinThinking.effortMap).filter(
				([key, value]) =>
					value !== undefined && efforts.includes(key as Effort),
			)
		: [];
	return {
		mode: "effort",
		efforts,
		...(effortMapEntries.length > 0
			? {
					effortMap: Object.fromEntries(effortMapEntries) as Partial<
						Record<Effort, string>
					>,
				}
			: {}),
	};
}
export function descriptorToOhMyPiModel(
	descriptor: PlexusModelDescriptor,
	options: { useShortNames?: boolean } = {},
) {
	let builtinModel: ReturnType<typeof getBundledModel> | undefined;
	if (descriptor.piProvider && descriptor.piModel) {
		try {
			builtinModel = getBundledModel(
				descriptor.piProvider as GeneratedProvider,
				descriptor.piModel,
			);
		} catch {
			builtinModel = undefined;
		}
	}

	// OMP's window policy and cost estimator consume longContext, not tiers.
	// Keep all tiers as supplied; OMP currently estimates only the first one.
	const firstTier = descriptor.cost.tiers?.reduce<
		NonNullable<typeof descriptor.cost.tiers>[number] | undefined
	>(
		(first, tier) =>
			tier.inputTokensAbove > 0 &&
			(!first || tier.inputTokensAbove < first.inputTokensAbove)
				? tier
				: first,
		undefined,
	);
	const cost = {
		input: descriptor.cost.input * 1_000_000,
		output: descriptor.cost.output * 1_000_000,
		cacheRead: descriptor.cost.cacheRead * 1_000_000,
		cacheWrite: descriptor.cost.cacheWrite * 1_000_000,
		...(firstTier
			? {
					longContext: {
						inputThreshold: firstTier.inputTokensAbove,
						input: firstTier.input * 1_000_000,
						output: firstTier.output * 1_000_000,
						cacheRead: firstTier.cacheRead * 1_000_000,
						cacheWrite: firstTier.cacheWrite * 1_000_000,
					},
				}
			: {}),
		...(descriptor.cost.tiers
			? {
					tiers: descriptor.cost.tiers.map((tier) => ({
						inputTokensAbove: tier.inputTokensAbove,
						input: tier.input * 1_000_000,
						output: tier.output * 1_000_000,
						cacheRead: tier.cacheRead * 1_000_000,
						cacheWrite: tier.cacheWrite * 1_000_000,
					})),
				}
			: {}),
	};

	const api = descriptor.preferredApi;
	// Map each pi-dialect source before merging so server values keep their
	// precedence over the heuristic and bundled catalog.
	const piOptions = descriptor.piOptions
		? mapPiCompatToOmp(descriptor.piOptions, api)
		: undefined;
	const omitMaxOutputTokens = piOmitMaxOutputTokens(descriptor.piOptions, api);
	// Derive Chat Completions defaults from the upstream, not the Plexus URL.
	let compat: Record<string, unknown> | undefined;
	if (api === "openai-completions") {
		const heuristic = mapPiCompatToOmp(
			detectOpenAICompletionsCompat(
				descriptor.piProvider ?? descriptor.provider,
				descriptor.baseUrl,
			),
			api,
		);
		// pi_options override heuristics — the Plexus server knows best
		const builtinCompat = builtinModel?.compat as
			Record<string, unknown> | undefined;
		compat = {
			...heuristic,
			...(builtinCompat ?? {}),
			...(piOptions ?? {}),
		};
	} else if (piOptions) {
		// For non-openai-completions dialects that still carry pi_options, pass them through
		compat = piOptions;
	} else if (builtinModel?.compat) {
		compat = builtinModel.compat as Record<string, unknown>;
	}
	// pi's `deepseek` thinking format is OMP's `openai` format reading
	// `reasoning_content` (how OMP's bundled DeepSeek rows are shaped); OMP
	// rejects `deepseek` outright.
	if (compat?.thinkingFormat === "deepseek") {
		compat = {
			...compat,
			thinkingFormat: "openai",
			reasoningContentField:
				compat.reasoningContentField ?? "reasoning_content",
		};
	}
	const serverThinking = serverEffortThinking(
		descriptor,
		builtinModel?.thinking,
	);
	// Plexus can advertise effort levels without supported_parameters.
	const reasoning =
		descriptor.reasoning ||
		serverThinking !== undefined ||
		THINKING_EFFORTS.some((effort) =>
			descriptor.effortValues?.includes(effort),
		);
	// Off is a separate control, not an effort. Use the explicit OpenAI
	// sentinel instead of OMP's generic lowest-effort fallback. Keep native
	// dialects (e.g. OpenRouter and Qwen) and their own disable controls.
	const advertisedOff = reasoning && descriptor.effortValues?.includes("off");
	const chatFormat = compat?.thinkingFormat;
	if (
		advertisedOff &&
		descriptor.piOptions?.reasoningDisableMode === undefined &&
		(descriptor.preferredApi === "openai-responses" ||
			(descriptor.preferredApi === "openai-completions" &&
				(chatFormat === undefined || chatFormat === "openai") &&
				(compat?.reasoningDisableMode === undefined ||
					compat.reasoningDisableMode === "lowest-effort") &&
				compat?.supportsReasoningEffort !== false))
	) {
		compat = { ...compat, reasoningDisableMode: "none-effort" };
	}
	return {
		id: descriptor.id,
		name:
			options.useShortNames && descriptor.shortName
				? descriptor.shortName
				: descriptor.name,
		api: descriptor.preferredApi as Api,
		provider: descriptor.provider,
		baseUrl: descriptor.baseUrl,
		reasoning,
		input: descriptor.input,
		cost,
		contextWindow: descriptor.contextWindow,
		maxTokens: descriptor.maxTokens,
		...(omitMaxOutputTokens !== undefined ? { omitMaxOutputTokens } : {}),
		...(serverThinking !== undefined
			? { thinking: serverThinking }
			: builtinModel?.thinking !== undefined
				? { thinking: builtinModel.thinking }
				: {}),
		...(builtinModel?.headers !== undefined
			? { headers: builtinModel.headers }
			: {}),
		...(compat !== undefined ? { compat } : {}),
	} as const;
}

/**
 * Converts a raw Plexus API model array into Oh My Pi-compatible model entries.
 * Convenience wrapper over convertDescriptors + descriptorToOhMyPiModel.
 */
export function convertToOhMyPiModels(
	rawModels: PlexusApiModel[],
	baseUrl: string,
): ReturnType<typeof descriptorToOhMyPiModel>[] {
	const descriptors = convertDescriptors(rawModels, baseUrl);
	return descriptors.map((descriptor) => descriptorToOhMyPiModel(descriptor));
}
