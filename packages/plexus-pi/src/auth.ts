import type { ApiKeyAuth } from "@earendil-works/pi-ai";
import { resolvePlexusApiKey } from "../../plexus-models/src/index.ts";
import { getApiKeyEnvSetting, saveBaseUrl } from "./config.ts";

/**
 * Native api-key auth for the Plexus provider.
 *
 * `/login plexus` stores a plain `api_key` credential in pi's auth.json. A
 * plain credential (unlike an extension-defined OAuth one) also resolves when
 * the extension is not loaded (`--no-extensions`) against the `providers.plexus`
 * block in models.json, so the key survives into extension-less processes.
 *
 * The configured environment variable (`PLEXUS_API_KEY` by default) outranks
 * the stored key, and an explicit `apiKeyEnv` that is unset rejects instead of
 * falling back (see `resolvePlexusApiKey`).
 */
export function createPlexusApiKeyAuth(): ApiKeyAuth {
	return {
		name: "Plexus API key",
		async login(interaction) {
			const baseUrl = (
				await interaction.prompt({
					type: "text",
					message: "Plexus base URL",
					placeholder: "https://plexus.example.com",
				})
			).trim();
			if (!baseUrl) throw new Error("Plexus base URL is required.");

			const key = (
				await interaction.prompt({ type: "secret", message: "Plexus API key" })
			).trim();
			if (!key) throw new Error("Plexus API key is required.");

			// Saved before returning so the runtime's automatic post-login catalog
			// refresh can resolve the base URL.
			await saveBaseUrl(baseUrl);
			return { type: "api_key", key };
		},
		async resolve({ ctx, credential }) {
			const setting = getApiKeyEnvSetting();
			const envValue = await ctx.env(setting.name);
			const key = resolvePlexusApiKey(setting, envValue, credential?.key);
			if (!key) return undefined;
			return {
				auth: { apiKey: key, headers: { Authorization: `Bearer ${key}` } },
				source: envValue?.trim() ? setting.name : "stored credential",
			};
		},
	};
}
