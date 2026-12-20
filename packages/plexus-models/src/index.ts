export {
	resolveApiKeyEnvSetting,
	resolveApiKeyEnvValue,
	resolvePlexusApiKey,
} from "./auth.ts";
// Types

export type { OpenAICompletionsThinkingFormat } from "./convert.ts";
export {
	adjustBaseUrl,
	convertDescriptors,
	convertToDescriptor,
	DEFAULT_MODELS_FETCH_TIMEOUT_MS,
	detectOpenAICompletionsCompat,
	fetchPlexusModels,
	inferReasoning,
	isChatModel,
	mapInputModalities,
	mapPreferredApi,
} from "./convert.ts";

// Session identity
export {
	PLEXUS_AGENT_HEADER_NAME,
	PLEXUS_SESSION_HEADER_NAME,
	resolvePlexusIdentityFromChain,
	setPlexusIdentityHeaders,
} from "./session-identity.ts";
export type { PlexusSessionIdentity } from "./session-identity.ts";

// Model suppression
export {
	getEnvSuppressedModels,
	isModelSuppressed,
	parseSuppressionPatterns,
} from "./suppress.ts";
export type {
	ModelCache,
	PlexusApiModel,
	PlexusApiResponse,
	PlexusModelArchitecture,
	PlexusModelDescriptor,
	PlexusModelPricing,
	PlexusModelPricingTier,
	PlexusReasoningOption,
	PlexusTopProvider,
} from "./types.ts";
