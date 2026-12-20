/**
 * Materializes the Plexus catalog into pi's native `models.json` so models
 * exist even when the extension is not loaded (`--no-extensions`).
 *
 * The `providers.plexus` entry written here is marked plugin-managed with a
 * `//` comment line above its key; an existing unmarked entry is never
 * overwritten. Edits are made in place with `jsonc-parser`, so every other
 * byte of the user's file (comments, other providers, spacing) is preserved.
 *
 * Auth: the entry carries the configured environment variable as an `apiKey`
 * template. A key stored by `/login plexus` is a plain `api_key` credential,
 * which pi resolves for any provider id without the extension; pi consults
 * stored credentials before a models.json `apiKey`.
 *
 * pi drops every custom provider in the file when one value fails its schema,
 * so rows are reduced to the documented model fields before writing.
 */
import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
	applyEdits,
	findNodeAtLocation,
	modify,
	parse,
	parseTree,
	type ParseError,
} from "jsonc-parser";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export interface PlexusModelsBlock {
	baseUrl: string;
	/** Environment variable name templated into `apiKey`. */
	apiKeyEnv: string;
	models: readonly ProviderModelConfig[];
}

export class PlexusModelsFileConflictError extends Error {
	override name = "PlexusModelsFileConflictError";
}

const PROVIDER_NAME = "plexus";
const MANAGED_MARKER = "managed-by: @mcowger/pi-plexus";
const MANAGED_COMMENT = `// ${MANAGED_MARKER} - do not edit`;

/** Model fields pi's models.json schema documents; everything else is dropped. */
const MODEL_FIELDS = [
	"id",
	"name",
	"api",
	"baseUrl",
	"reasoning",
	"thinkingLevelMap",
	"input",
	"cost",
	"contextWindow",
	"maxTokens",
	"headers",
	"compat",
] as const;

const PARSE_OPTIONS = { allowTrailingComma: true } as const;
const FORMATTING = { insertSpaces: true, tabSize: 2, eol: "\n" } as const;

export function getModelsFilePath(): string {
	return join(getAgentDir(), "models.json");
}

export function toProviderBlock(
	block: PlexusModelsBlock,
): Record<string, unknown> {
	return {
		name: "Plexus",
		baseUrl: block.baseUrl,
		apiKey: `\${${block.apiKeyEnv}}`,
		authHeader: true,
		models: block.models.map(toConfigModel),
	};
}

function toConfigModel(model: ProviderModelConfig): Record<string, unknown> {
	const source = model as unknown as Record<string, unknown>;
	const out: Record<string, unknown> = {};
	for (const field of MODEL_FIELDS) {
		const value = source[field];
		if (value !== undefined) out[field] = cleanUndefined(value);
	}
	return out;
}

function cleanUndefined(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((entry) => cleanUndefined(entry));
	if (typeof value === "object" && value !== null) {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value)) {
			if (entry !== undefined) out[key] = cleanUndefined(entry);
		}
		return out;
	}
	return value;
}

function readText(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Whether the property whose key starts at `offset` carries the marker line. */
function isManagedAt(text: string, offset: number): boolean {
	const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
	const previous = text
		.slice(0, lineStart)
		.split("\n")
		.reverse()
		.find((line) => line.trim() !== "");
	return previous?.includes(MANAGED_MARKER) ?? false;
}

function plexusPropertyOffset(text: string): number | undefined {
	const tree = parseTree(text, [], PARSE_OPTIONS);
	if (!tree) return undefined;
	const value = findNodeAtLocation(tree, ["providers", PROVIDER_NAME]);
	return value?.parent?.offset;
}

/** The plugin-managed block currently in the file, if any. */
export function readPlexusModelsBlock(): Record<string, unknown> | undefined {
	try {
		const text = readText(getModelsFilePath());
		if (!text) return undefined;
		const errors: ParseError[] = [];
		const root: unknown = parse(text, errors, PARSE_OPTIONS);
		if (errors.length > 0 || !isRecord(root) || !isRecord(root.providers)) {
			return undefined;
		}
		const entry = root.providers[PROVIDER_NAME];
		const offset = plexusPropertyOffset(text);
		if (!isRecord(entry) || offset === undefined) return undefined;
		return isManagedAt(text, offset) ? entry : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Writes the managed `providers.plexus` entry. Resolves `"unchanged"` when the
 * file already holds an identical block, so repeated refreshes do not touch it.
 */
export async function writePlexusModelsBlock(
	block: PlexusModelsBlock,
): Promise<"written" | "unchanged"> {
	const path = getModelsFilePath();
	const original = readText(path);
	const text = original?.trim() ? original : "{}\n";

	const errors: ParseError[] = [];
	const root: unknown = parse(text, errors, PARSE_OPTIONS);
	if (errors.length > 0) {
		throw new PlexusModelsFileConflictError(
			`Refusing to write ${path}: existing file does not parse, so its plexus entry cannot be verified as plugin-managed.`,
		);
	}
	if (!isRecord(root)) {
		throw new PlexusModelsFileConflictError(
			`Refusing to write ${path}: the top level is not an object.`,
		);
	}
	if (root.providers !== undefined && !isRecord(root.providers)) {
		throw new PlexusModelsFileConflictError(
			`Refusing to write ${path}: "providers" is not an object.`,
		);
	}

	const providerBlock = toProviderBlock(block);
	const existing = isRecord(root.providers)
		? root.providers[PROVIDER_NAME]
		: undefined;
	const existingOffset =
		existing !== undefined ? plexusPropertyOffset(text) : undefined;
	if (existing !== undefined) {
		if (existingOffset === undefined || !isManagedAt(text, existingOffset)) {
			throw new PlexusModelsFileConflictError(
				`Refusing to write ${path}: providers.${PROVIDER_NAME} already exists and is not plugin-managed (no "${MANAGED_MARKER}" comment above it). Remove it or add the comment to let the Plexus extension own it.`,
			);
		}
		if (JSON.stringify(existing) === JSON.stringify(providerBlock)) {
			return "unchanged";
		}
	}

	let output = applyEdits(
		text,
		modify(text, ["providers", PROVIDER_NAME], providerBlock, {
			formattingOptions: FORMATTING,
		}),
	);
	if (existing === undefined) output = addMarker(output);

	await mkdir(dirname(path), { recursive: true });
	await writeFileAtomically(path, output);
	return "written";
}

/** Inserts the marker line above the freshly written plexus property. */
function addMarker(text: string): string {
	const offset = plexusPropertyOffset(text);
	if (offset === undefined) return text;
	const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
	const indent = text.slice(lineStart, offset);
	return `${text.slice(0, offset)}${MANAGED_COMMENT}\n${indent}${text.slice(offset)}`;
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

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
