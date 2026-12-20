import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ApiKeyCredential,
	createModels,
	InMemoryCredentialStore,
	type Provider,
	type ProviderAuthInteraction,
	type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	getApiKeyEnvName,
	getBaseUrl,
	getEnvApiKey,
	resetConfigCache,
	resolveApiKey,
} from "./config.ts";
import plexusExtension from "./extension.ts";

const CUSTOM_ENV = "AIHOME_PI_API_KEY";
const MANAGED_ENV = [CUSTOM_ENV, "PLEXUS_API_KEY", "PLEXUS_API_URL"];

let agentDir: string;

beforeEach(() => {
	for (const key of MANAGED_ENV) delete process.env[key];
	agentDir = mkdtempSync(join(tmpdir(), "plexus-pi-apikey-"));
	process.env.PI_CODING_AGENT_DIR = agentDir;
	resetConfigCache();
});

afterEach(() => {
	for (const key of MANAGED_ENV) delete process.env[key];
	delete process.env.PI_CODING_AGENT_DIR;
	resetConfigCache();
	rmSync(agentDir, { recursive: true, force: true });
});

function writeConfig(config: Record<string, unknown>): void {
	const dir = join(agentDir, "extensions", "plexus");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "config.json"), JSON.stringify(config), "utf8");
	resetConfigCache();
}

function fakePi(): { pi: ExtensionAPI; providers: Provider[] } {
	const providers: Provider[] = [];
	const noop = () => {};
	const pi = {
		events: { on: () => () => undefined, emit: noop },
		on: noop,
		registerCommand: noop,
		registerProvider: (provider: Provider) => {
			providers.push(provider);
		},
	};
	return { pi: pi as unknown as ExtensionAPI, providers };
}

async function captureProvider(): Promise<Provider> {
	const { pi, providers } = fakePi();
	await plexusExtension(pi);
	const provider = providers[0];
	if (!provider) throw new Error("plexus provider was not registered");
	return provider;
}

async function resolveAuth(
	provider: Provider,
	stored?: ApiKeyCredential,
): Promise<{ apiKey?: string; headers?: Record<string, string> } | undefined> {
	const credentials = new InMemoryCredentialStore();
	if (stored) await credentials.modify("plexus", async () => stored);
	const models = createModels({ credentials });
	models.setProvider(provider);
	return (await models.getAuth("plexus"))?.auth as never;
}

describe("apiKeyEnv default behavior", () => {
	test("omitted apiKeyEnv uses PLEXUS_API_KEY", () => {
		process.env.PLEXUS_API_KEY = "default-key";
		expect(getApiKeyEnvName()).toBe("PLEXUS_API_KEY");
		expect(resolveApiKey(undefined)).toBe("default-key");
		expect(getEnvApiKey()).toBe("default-key");
	});

	test("omitted apiKeyEnv leaves PLEXUS_API_KEY optional", () => {
		delete process.env.PLEXUS_API_KEY;
		expect(getEnvApiKey()).toBeNull();
		expect(resolveApiKey("stored-key")).toBe("stored-key");
		expect(resolveApiKey(undefined)).toBeUndefined();
	});
});

describe("apiKeyEnv custom variable", () => {
	test("selects the named environment variable", () => {
		writeConfig({ apiKeyEnv: CUSTOM_ENV });
		process.env[CUSTOM_ENV] = "custom-key";

		expect(getApiKeyEnvName()).toBe(CUSTOM_ENV);
		expect(resolveApiKey("stored-key")).toBe("custom-key");
	});

	test("trims whitespace from the named variable", () => {
		writeConfig({ apiKeyEnv: `  ${CUSTOM_ENV}  ` });
		process.env[CUSTOM_ENV] = "  custom-key  ";
		expect(resolveApiKey(undefined)).toBe("custom-key");
	});
});

describe("apiKeyEnv missing and empty", () => {
	test("missing variable throws without falling back", () => {
		writeConfig({ apiKeyEnv: CUSTOM_ENV });
		process.env.PLEXUS_API_KEY = "default-key";

		expect(() => resolveApiKey("stored-key")).toThrow(/is missing or empty/);
	});

	test("empty and whitespace-only variable throw without falling back", () => {
		writeConfig({ apiKeyEnv: CUSTOM_ENV });
		process.env.PLEXUS_API_KEY = "default-key";

		for (const value of ["", "   "]) {
			process.env[CUSTOM_ENV] = value;
			expect(() => resolveApiKey("stored-key")).toThrow(/is missing or empty/);
		}
	});

	test("error names the variable without including a value", () => {
		writeConfig({ apiKeyEnv: CUSTOM_ENV });
		try {
			resolveApiKey(undefined);
			throw new Error("expected missing environment key to throw");
		} catch (error) {
			expect(String(error)).toContain(CUSTOM_ENV);
		}
	});
});

describe("apiKeyEnv validation", () => {
	test("invalid name throws a generic error that does not echo the input", () => {
		const invalid = "not a var!";
		writeConfig({ apiKeyEnv: invalid });

		expect(() => getApiKeyEnvName()).toThrow(/Invalid apiKeyEnv/);
		try {
			getApiKeyEnvName();
		} catch (error) {
			expect(String(error)).not.toContain(invalid);
		}
	});

	test("empty and non-string names are invalid", () => {
		writeConfig({ apiKeyEnv: "" });
		expect(() => getApiKeyEnvName()).toThrow(/Invalid apiKeyEnv/);

		writeConfig({ apiKeyEnv: 42 });
		expect(() => getApiKeyEnvName()).toThrow(/Invalid apiKeyEnv/);
	});
});

describe("apiKeyEnv precedence", () => {
	test("default environment key overrides the stored credential", () => {
		process.env.PLEXUS_API_KEY = "default-key";
		expect(resolveApiKey("stored-key")).toBe("default-key");
	});

	test("explicit apiKeyEnv outranks the stored credential", () => {
		writeConfig({ apiKeyEnv: CUSTOM_ENV });
		process.env[CUSTOM_ENV] = "custom-key";
		process.env.PLEXUS_API_KEY = "default-key";
		expect(resolveApiKey("stored-key")).toBe("custom-key");
	});

	test("explicit apiKeyEnv is authoritative even when it names PLEXUS_API_KEY", () => {
		writeConfig({ apiKeyEnv: "PLEXUS_API_KEY" });
		process.env.PLEXUS_API_KEY = "explicit-key";
		expect(resolveApiKey("stored-key")).toBe("explicit-key");
	});
});

describe("native provider registration", () => {
	test("registers a native provider with api-key auth and no OAuth", async () => {
		const provider = await captureProvider();
		expect(provider.id).toBe("plexus");
		expect(typeof provider.auth.apiKey?.login).toBe("function");
		expect(provider.auth.oauth).toBeUndefined();
		expect(typeof provider.refreshModels).toBe("function");
	});

	test("aborts registration when an explicit apiKeyEnv is missing", async () => {
		writeConfig({ apiKeyEnv: CUSTOM_ENV });
		process.env.PLEXUS_API_KEY = "default-key";
		await expect(plexusExtension(fakePi().pi)).rejects.toThrow(
			/is missing or empty/,
		);
	});
});

describe("api-key auth resolution", () => {
	test("is unconfigured with no stored key and no env key", async () => {
		expect(await resolveAuth(await captureProvider())).toBeUndefined();
	});

	test("uses the stored credential and sends it as a bearer header", async () => {
		const auth = await resolveAuth(await captureProvider(), {
			type: "api_key",
			key: "stored-key",
		});
		expect(auth?.apiKey).toBe("stored-key");
		expect(auth?.headers?.Authorization).toBe("Bearer stored-key");
	});

	test("PLEXUS_API_KEY works without a stored credential", async () => {
		process.env.PLEXUS_API_KEY = "env-key";
		const auth = await resolveAuth(await captureProvider());
		expect(auth?.apiKey).toBe("env-key");
	});

	test("the default environment key overrides the stored credential", async () => {
		process.env.PLEXUS_API_KEY = "env-key";
		const auth = await resolveAuth(await captureProvider(), {
			type: "api_key",
			key: "stored-key",
		});
		expect(auth?.apiKey).toBe("env-key");
	});

	test("an explicit apiKeyEnv is authoritative over the stored credential", async () => {
		writeConfig({ apiKeyEnv: CUSTOM_ENV });
		process.env[CUSTOM_ENV] = "custom-key";
		process.env.PLEXUS_API_KEY = "default-key";
		const auth = await resolveAuth(await captureProvider(), {
			type: "api_key",
			key: "stored-key",
		});
		expect(auth?.apiKey).toBe("custom-key");
	});

	test("an explicit apiKeyEnv that is unset rejects instead of falling back", async () => {
		writeConfig({ apiKeyEnv: CUSTOM_ENV });
		process.env[CUSTOM_ENV] = "custom-key";
		const provider = await captureProvider();
		delete process.env[CUSTOM_ENV];
		await expect(
			resolveAuth(provider, { type: "api_key", key: "stored-key" }),
		).rejects.toThrow(/is missing or empty/);
	});
});

describe("/login plexus", () => {
	function interaction(answers: string[]): ProviderAuthInteraction {
		return {
			signal: new AbortController().signal,
			prompt: async () => answers.shift() ?? "",
			notify: () => undefined,
		};
	}

	test("stores a plain api_key credential and the base URL", async () => {
		const auth = (await captureProvider()).auth.apiKey;
		if (!auth?.login) throw new Error("expected a login flow");
		const credential = await auth.login(
			interaction(["https://plexus.example.com/v1/", "  secret  "]),
		);
		expect(credential).toEqual({ type: "api_key", key: "secret" });
		expect(getBaseUrl()).toBe("https://plexus.example.com/v1");
	});

	test("rejects an empty key without saving the base URL", async () => {
		const auth = (await captureProvider()).auth.apiKey;
		if (!auth?.login) throw new Error("expected a login flow");
		await expect(
			auth.login(interaction(["https://plexus.example.com", "  "])),
		).rejects.toThrow(/API key is required/);
		expect(getBaseUrl()).toBeNull();
	});
});

describe("models.json fallback and refresh", () => {
	const realFetch = globalThis.fetch;
	const apiModel = {
		id: "glm-5",
		name: "GLM 5",
		context_length: 200_000,
		architecture: { input_modalities: ["text"] },
		pricing: { prompt: "0.000001", completion: "0.000002" },
		top_provider: { max_completion_tokens: 16_000 },
	};

	beforeEach(() => {
		process.env.PLEXUS_API_URL = "https://plexus.test";
		process.env.PLEXUS_API_KEY = "env-key";
	});
	afterEach(() => {
		globalThis.fetch = realFetch;
	});

	function refreshContext(): RefreshModelsContext & {
		published: unknown[];
	} {
		const published: unknown[] = [];
		return {
			allowNetwork: true,
			signal: new AbortController().signal,
			credential: undefined,
			stored: undefined,
			published,
			publish: async (publication: {
				persist?: unknown;
				update?: () => void;
			}) => {
				published.push(publication.persist);
				publication.update?.();
				return true;
			},
		} as unknown as RefreshModelsContext & { published: unknown[] };
	}

	test("a live refresh publishes the catalog and mirrors it into models.json", async () => {
		globalThis.fetch = (async () =>
			Response.json({ data: [apiModel] })) as unknown as typeof fetch;
		const provider = await captureProvider();
		// The startup bootstrap already wrote the file; reset to prove refresh does.
		rmSync(join(agentDir, "models.json"));
		const context = refreshContext();
		await provider.refreshModels?.(context);

		expect(provider.getModels().map((model) => model.id)).toEqual(["glm-5"]);
		expect(context.published).toHaveLength(1);
		const written = JSON.parse(
			readFileSync(join(agentDir, "models.json"), "utf8").replace(
				/^\s*\/\/.*$/gm,
				"",
			),
		);
		expect(written.providers.plexus.apiKey).toBe("${PLEXUS_API_KEY}");
		expect(
			written.providers.plexus.models.map((m: { id: string }) => m.id),
		).toEqual(["glm-5"]);
	});

	test("a failed refresh keeps the previous catalog and file", async () => {
		globalThis.fetch = (async () =>
			Response.json({ data: [apiModel] })) as unknown as typeof fetch;
		const provider = await captureProvider();
		const before = readFileSync(join(agentDir, "models.json"), "utf8");
		globalThis.fetch = (async () =>
			new Response("nope", { status: 500 })) as unknown as typeof fetch;
		await expect(provider.refreshModels?.(refreshContext())).rejects.toThrow(
			/500/,
		);
		expect(provider.getModels().map((model) => model.id)).toEqual(["glm-5"]);
		expect(readFileSync(join(agentDir, "models.json"), "utf8")).toBe(before);
	});

	test("a hand-written providers.plexus entry is never overwritten", async () => {
		const handWritten =
			'{ "providers": { "plexus": { "baseUrl": "http://x" } } }';
		writeFileSync(join(agentDir, "models.json"), handWritten, "utf8");
		globalThis.fetch = (async () =>
			Response.json({ data: [apiModel] })) as unknown as typeof fetch;
		const provider = await captureProvider();
		await provider.refreshModels?.(refreshContext());
		expect(provider.getModels()).toHaveLength(1);
		expect(readFileSync(join(agentDir, "models.json"), "utf8")).toBe(
			handWritten,
		);
	});
});

describe("startup catalog bootstrap", () => {
	const realFetch = globalThis.fetch;
	let requested: Array<{ url: string; authorization: string | null }>;

	function stubFetch(handler: () => Response): void {
		requested = [];
		globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
			requested.push({
				url: String(input),
				authorization: new Headers(init?.headers).get("authorization"),
			});
			return handler();
		}) as typeof fetch;
	}

	beforeEach(() => {
		process.env.PLEXUS_API_URL = "https://plexus.test";
	});

	afterEach(() => {
		globalThis.fetch = realFetch;
		delete process.env.PLEXUS_API_URL;
	});

	const catalog = () =>
		Response.json({
			data: [
				{
					id: "glm-5",
					name: "GLM 5",
					context_length: 200_000,
					architecture: { input_modalities: ["text"] },
					pricing: { prompt: "0.000001", completion: "0.000002" },
					top_provider: { max_completion_tokens: 16_000 },
				},
			],
		});

	test("registers fetched models when no catalog is stored and an env key resolves", async () => {
		process.env.PLEXUS_API_KEY = "env-key";
		stubFetch(catalog);
		const provider = await captureProvider();
		expect(requested).toEqual([
			{ url: "https://plexus.test/v1/models", authorization: "Bearer env-key" },
		]);
		expect(provider.getModels().map((model) => model.id)).toEqual(["glm-5"]);
	});

	test("skips the fetch without an env key", async () => {
		stubFetch(catalog);
		const provider = await captureProvider();
		expect(requested).toEqual([]);
		expect(provider.getModels()).toEqual([]);
	});

	test("a failed fetch still registers the provider with no models", async () => {
		process.env.PLEXUS_API_KEY = "env-key";
		stubFetch(() => new Response("nope", { status: 500 }));
		const provider = await captureProvider();
		expect(requested).toHaveLength(1);
		expect(provider.getModels()).toEqual([]);
	});
});
