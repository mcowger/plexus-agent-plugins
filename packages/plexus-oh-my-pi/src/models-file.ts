/**
 * Materializes the Plexus catalog into OMP's native `models.yml` so models
 * exist even when the extension is not loaded (`--no-extensions`).
 *
 * The `providers.plexus` block written here is marked plugin-managed with a
 * YAML comment; an existing unmarked block is never overwritten. Writes
 * splice only the plexus block's source span so every other byte of the
 * user's file (comments, flow style, spacing) is preserved.
 *
 * Auth serialization: when `getProviderApiKeyConfig()` yields an env-var
 * `apiKey`, it is written verbatim. When it yields `{}` (the login-stored
 * credential case) we write `auth: oauth` instead of omitting auth:
 *  - models.yml validation rejects a provider with declared models and no
 *    `apiKey` unless `auth` is `"none"` or `"oauth"`
 *    (models-config.ts `validateDeclaredModelsRoute`).
 *  - `auth: none` registers the provider as keyless (model-registry.ts
 *    `#loadCustomModels`), which would serve the no-auth sentinel whenever
 *    no credential source resolves. `auth: oauth` is not keyless, so key
 *    resolution falls through the AuthStorage cascade to the api_key
 *    credential stored by `/login plexus`
 *    (pi-ai auth/oauth.ts `storeLoginApiKey`).
 * `readPlexusModelsBlock` maps the `oauth` marker back to `{}` so the
 * in-memory block round-trips exactly.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type {
	ProviderConfig,
	ProviderModelConfig,
} from "@oh-my-pi/pi-coding-agent";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import {
	type Document,
	parseDocument,
	type Pair,
	Scalar,
	stringify,
	YAMLMap,
} from "yaml";
import {
	OMP_COMPAT_KEYS,
	OMP_WHEN_THINKING_COMPAT_KEYS,
} from "./omp-compat-keys.ts";

export type PlexusModelsBlockAuth = Pick<
	ProviderConfig,
	"apiKey" | "authHeader"
>;

export interface PlexusModelsBlock {
	baseUrl: string;
	auth: PlexusModelsBlockAuth;
	models: readonly ProviderModelConfig[];
}

export class PlexusModelsFileConflictError extends Error {
	override name = "PlexusModelsFileConflictError";
}

const PROVIDER_NAME = "plexus";
const MANAGED_MARKER = "managed-by: @mcowger/oh-my-pi-plexus";
const MANAGED_COMMENT = `# ${MANAGED_MARKER} - do not edit`;

export function getModelsFilePath(): string {
	const dir = getAgentDir();
	const yml = join(dir, "models.yml");
	if (existsSync(yml)) return yml;
	const yaml = join(dir, "models.yaml");
	return existsSync(yaml) ? yaml : yml;
}

export function readPlexusModelsBlock(): PlexusModelsBlock | undefined {
	try {
		const text = readFileSync(getModelsFilePath(), "utf8");
		const doc = parseDocument(text);
		if (doc.errors.length > 0) return undefined;
		const pair = findPlexusPair(doc);
		if (!pair || !isManaged(pair)) return undefined;
		const parsed: unknown = doc.toJS();
		if (!parsed || typeof parsed !== "object" || !("providers" in parsed)) {
			return undefined;
		}
		const providersRaw: unknown = parsed.providers;
		if (!providersRaw || typeof providersRaw !== "object") return undefined;
		if (!(PROVIDER_NAME in providersRaw)) return undefined;
		const raw: unknown = providersRaw[PROVIDER_NAME];
		if (!raw || typeof raw !== "object" || !("baseUrl" in raw)) {
			return undefined;
		}
		if (typeof raw.baseUrl !== "string") return undefined;
		const auth: PlexusModelsBlockAuth = {};
		if (
			"apiKey" in raw &&
			typeof raw.apiKey === "string" &&
			raw.apiKey !== ""
		) {
			auth.apiKey = raw.apiKey;
		}
		if ("authHeader" in raw && typeof raw.authHeader === "boolean") {
			auth.authHeader = raw.authHeader;
		}
		return {
			baseUrl: raw.baseUrl,
			auth,
			models:
				"models" in raw && Array.isArray(raw.models)
					? (raw.models as ProviderModelConfig[])
					: [],
		};
	} catch {
		return undefined;
	}
}

/** Puts the models file back exactly as it was before a write. */
export type RestoreModelsFile = () => Promise<void>;

export async function writePlexusModelsBlock(
	block: PlexusModelsBlock,
): Promise<RestoreModelsFile> {
	const path = getModelsFilePath();
	const dir = dirname(path);
	await mkdir(dir, { recursive: true });

	let text = "";
	let existed = true;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		existed = false;
	}

	const doc = parseDocument(text);
	if (doc.errors.length > 0) {
		throw new PlexusModelsFileConflictError(
			`Refusing to write ${path}: existing file does not parse (${doc.errors[0]?.message ?? "unknown error"}), so its plexus block cannot be verified as plugin-managed.`,
		);
	}
	const existing = findPlexusPair(doc);
	if (existing && !isManaged(existing)) {
		throw new PlexusModelsFileConflictError(
			`Refusing to write ${path}: providers.${PROVIDER_NAME} already exists and is not plugin-managed (no "${MANAGED_MARKER}" comment). Remove it or mark it managed to let the Plexus extension own it.`,
		);
	}
	if (providersMap(doc) === "malformed") {
		throw new PlexusModelsFileConflictError(
			`Refusing to write ${path}: top-level "providers" is not a mapping, so the plexus block cannot be written without disturbing existing configuration.`,
		);
	}

	const providerBlock = toProviderBlock(block);
	const output =
		splicePlexusBlock(text, doc, providerBlock) ??
		renderViaDocument(doc, providerBlock);

	await writeFileAtomically(path, output);
	return existed
		? () => writeFileAtomically(path, text)
		: () => unlink(path).catch(() => undefined);
}

async function writeFileAtomically(path: string, text: string): Promise<void> {
	const tmp = join(dirname(path), `.models.tmp-${process.pid}-${randomUUID()}`);
	await writeFile(tmp, text, "utf8");
	try {
		await rename(tmp, path);
	} catch (error) {
		await unlink(tmp).catch(() => undefined);
		throw error;
	}
}

function toProviderBlock(block: PlexusModelsBlock): Record<string, unknown> {
	const { apiKey, authHeader } = block.auth ?? {};
	const providerBlock: Record<string, unknown> = { baseUrl: block.baseUrl };
	if (apiKey) providerBlock.apiKey = apiKey;
	else providerBlock.auth = "oauth";
	if (authHeader !== undefined) providerBlock.authHeader = authHeader;
	providerBlock.models = cleanUndefined(
		(block.models ?? []).map(toConfigModel),
	);
	return providerBlock;
}

/**
 * Compat as models.yml accepts it. Mapped rows carry pi-dialect and resolved
 * catalog fields OMP's runtime registration tolerates but the file schema
 * does not: unknown keys warn in every process that loads the file, and the
 * resolved `toolStrictMode: "mixed"` is a schema error that disables every
 * custom provider in it. OMP's own resolution fills in what is dropped.
 */
const CONFIG_TOOL_STRICT_MODES: Record<string, true> = {
	all_strict: true,
	none: true,
};

function toConfigModel(model: ProviderModelConfig): ProviderModelConfig {
	if (!model.compat) return model;
	return {
		...model,
		compat: toConfigCompat(model.compat, OMP_COMPAT_KEYS),
	} as ProviderModelConfig;
}

function toConfigCompat(
	compat: object,
	allowed: Record<string, true>,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(compat)) {
		if (allowed[key] !== true) continue;
		if (key === "toolStrictMode") {
			if (typeof value === "string" && CONFIG_TOOL_STRICT_MODES[value] === true)
				out[key] = value;
		} else if (
			key === "whenThinking" &&
			typeof value === "object" &&
			value !== null
		) {
			out[key] = toConfigCompat(value, OMP_WHEN_THINKING_COMPAT_KEYS);
		} else {
			out[key] = value;
		}
	}
	return out;
}

/**
 * Replaces/inserts only the plexus block's source span, leaving every other
 * byte untouched. Returns undefined for shapes a splice cannot express
 * (flow-style maps, missing node ranges); the caller falls back to a full
 * Document re-render for those.
 */
function splicePlexusBlock(
	text: string,
	doc: Document,
	providerBlock: Record<string, unknown>,
): string | undefined {
	const contents: unknown = doc.contents;
	const pair = findPlexusPair(doc);

	if (pair) {
		const key = pair.key instanceof Scalar ? pair.key : undefined;
		const keyRange = key?.range;
		const valueRange = rangeOf(pair.value);
		if (!keyRange || !valueRange) return undefined;
		if (pair.value instanceof YAMLMap && pair.value.flow) return undefined;
		const pad = " ".repeat(columnOf(text, keyRange[0]));
		const innerIndent = innerIndentOf(
			text,
			pair.value,
			columnOf(text, keyRange[0]),
		);
		const fragment = blockFragment(providerBlock, innerIndent, pad, false);
		const end = valueRange[1];
		const trailingNewline = text[end - 1] === "\n" ? "\n" : "";
		return (
			text.slice(0, keyRange[0]) + fragment + trailingNewline + text.slice(end)
		);
	}

	const providers = providersMap(doc);
	if (providers === undefined) {
		// No providers mapping yet: append a fresh one at EOF. A null-valued
		// `providers:` key is replaced in place via its pair span.
		const providersPair = rootPair(doc, "providers");
		if (providersPair) {
			const key =
				providersPair.key instanceof Scalar ? providersPair.key : undefined;
			const keyRange = key?.range;
			const valueRange = rangeOf(providersPair.value);
			if (keyRange && valueRange) {
				const fragment = blockFragment(providerBlock, 2, "  ", false);
				const end = valueRange[1];
				const trailingNewline =
					text[end - 1] === "\n" || end === text.length ? "\n" : "";
				return (
					text.slice(0, keyRange[0]) +
					`providers:\n${fragment}` +
					trailingNewline +
					text.slice(end)
				);
			}
			return undefined;
		}
		if (contents !== null && contents !== undefined) return undefined;
		const separator = text === "" || text.endsWith("\n") ? "" : "\n";
		const fragment = blockFragment(providerBlock, 2, "  ", true);
		return `${text}${separator}providers:\n${fragment}\n`;
	}
	if (providers === "malformed") return undefined;

	const range = providers.range;
	if (!range || providers.flow) return undefined;
	const first = providers.items[0];
	const firstKey = first?.key instanceof Scalar ? first.key : undefined;
	const padCols = firstKey?.range ? columnOf(text, firstKey.range[0]) : 2;
	const pad = " ".repeat(padCols);
	const innerIndent = innerIndentOf(text, first?.value, padCols);
	const fragment = blockFragment(providerBlock, innerIndent, pad, true);
	const at = range[1];
	const prefix = at > 0 && text[at - 1] !== "\n" ? "\n" : "";
	return text.slice(0, at) + prefix + fragment + "\n" + text.slice(at);
}

function renderViaDocument(
	doc: Document,
	providerBlock: Record<string, unknown>,
): string {
	const map = new YAMLMap();
	for (const [key, value] of Object.entries(providerBlock)) {
		map.set(key, value);
	}
	doc.setIn(["providers", PROVIDER_NAME], map);
	const pair = findPlexusPair(doc);
	if (pair && pair.value instanceof YAMLMap) {
		pair.value.commentBefore = ` ${MANAGED_MARKER} - do not edit`;
	}
	return doc.toString();
}

/** The rendered `plexus:` block lines, marker comment included. */
function blockFragment(
	providerBlock: Record<string, unknown>,
	innerIndent: number,
	pad: string,
	padFirstLine: boolean,
): string {
	const rendered = stringify(
		{ [PROVIDER_NAME]: providerBlock },
		{ indent: innerIndent, lineWidth: 0 },
	);
	const lines = rendered.replace(/\n$/, "").split("\n");
	lines.splice(1, 0, `${" ".repeat(innerIndent)}${MANAGED_COMMENT}`);
	return lines
		.map((line, index) =>
			index === 0 && !padFirstLine ? line : `${pad}${line}`,
		)
		.join("\n");
}

function rangeOf(node: unknown): [number, number, number] | undefined {
	if (!node || typeof node !== "object" || !("range" in node)) return undefined;
	const range: unknown = node.range;
	if (!Array.isArray(range) || typeof range[0] !== "number") return undefined;
	if (typeof range[1] !== "number") return undefined;
	return [range[0], range[1], 0];
}

function columnOf(text: string, index: number): number {
	return index - (text.lastIndexOf("\n", index - 1) + 1);
}

function innerIndentOf(
	text: string,
	value: unknown,
	parentColumn: number,
): number {
	if (value instanceof YAMLMap && value.items.length > 0) {
		const firstKey: unknown = value.items[0]?.key;
		if (firstKey instanceof Scalar && firstKey.range) {
			const indent = columnOf(text, firstKey.range[0]) - parentColumn;
			if (indent > 0) return indent;
		}
	}
	return 2;
}

function pairKey(pair: Pair): string | undefined {
	const key: unknown = pair.key;
	if (typeof key === "string") return key;
	if (key instanceof Scalar && typeof key.value === "string") {
		return key.value;
	}
	return undefined;
}

function rootPair(doc: Document, name: string): Pair | undefined {
	const contents: unknown = doc.contents;
	if (!(contents instanceof YAMLMap)) return undefined;
	return contents.items.find((item) => pairKey(item) === name);
}

function providersMap(doc: Document): YAMLMap | undefined | "malformed" {
	const contents: unknown = doc.contents;
	if (contents === null || contents === undefined) return undefined;
	if (!(contents instanceof YAMLMap)) return "malformed";
	const node: unknown = doc.getIn(["providers"], true);
	if (node === undefined || node === null) return undefined;
	if (node instanceof Scalar && node.value === null) return undefined;
	return node instanceof YAMLMap ? node : "malformed";
}

function findPlexusPair(doc: Document): Pair | undefined {
	const providers = providersMap(doc);
	if (!providers || providers === "malformed") return undefined;
	return providers.items.find((item) => pairKey(item) === PROVIDER_NAME);
}

function nodeComments(node: unknown): string[] {
	if (!node || typeof node !== "object") return [];
	const comments: string[] = [];
	if ("commentBefore" in node && typeof node.commentBefore === "string") {
		comments.push(node.commentBefore);
	}
	if ("comment" in node && typeof node.comment === "string") {
		comments.push(node.comment);
	}
	return comments;
}

function isManaged(pair: Pair): boolean {
	const candidates = [
		...nodeComments(pair),
		...nodeComments(pair.key),
		...nodeComments(pair.value),
	];
	// A marker written as the block's first inner comment may attach to the
	// first inner pair instead of the value node, depending on layout.
	if (pair.value instanceof YAMLMap) {
		for (const item of pair.value.items) {
			candidates.push(...nodeComments(item), ...nodeComments(item.key));
		}
	}
	return candidates.some((comment) => comment.includes(MANAGED_MARKER));
}

function cleanUndefined(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((entry) => cleanUndefined(entry));
	if (typeof value === "object" && value !== null) {
		const proto: unknown = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) return value;
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			if (entry !== undefined) out[key] = cleanUndefined(entry);
		}
		return out;
	}
	return value;
}
