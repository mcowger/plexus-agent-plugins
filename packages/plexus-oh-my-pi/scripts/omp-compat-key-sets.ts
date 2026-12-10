/**
 * Dev-only: the compat keys the installed Oh My Pi's models.yml accepts,
 * mirroring `getUnknownCompatKeys` (pi-coding-agent config/models-config.ts):
 * schema keys, plus runtime wire axes at the top and `whenThinking` levels.
 */
import { AXES } from "@oh-my-pi/pi-catalog/compat/axes";
import { getModelsConfigSchemaBundle } from "@oh-my-pi/pi-coding-agent/config/models-config-schema-bundle";

interface SchemaProp {
	key: string;
	value: { props?: readonly SchemaProp[] };
}

export function getOmpCompatKeySets(): {
	compat: string[];
	whenThinking: string[];
} {
	const { ApiCompatSchema } = getModelsConfigSchemaBundle() as unknown as {
		ApiCompatSchema: { props: readonly SchemaProp[] };
	};
	// OMP never lets a runtime axis named `whenThinking` stand in for the schema's.
	const runtime = Object.values(AXES)
		.filter((axis) => axis.set === "wire")
		.map((axis) => axis.key as string)
		.filter((key) => key !== "whenThinking");
	const whenThinking =
		ApiCompatSchema.props.find((prop) => prop.key === "whenThinking")?.value
			.props ?? [];
	const sorted = (keys: Iterable<string>) => [...new Set(keys)].sort();
	return {
		compat: sorted([
			...ApiCompatSchema.props.map((prop) => prop.key),
			...runtime,
		]),
		whenThinking: sorted([...whenThinking.map((prop) => prop.key), ...runtime]),
	};
}
