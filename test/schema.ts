// A check of a value against the few JSON Schema keywords the Converse protocol's fixtures use (`type`, `required`,
// `properties`, `additionalProperties: false`, `minLength`, `maxLength`, `const`): no validator package is installed.
import { readFile } from "node:fs/promises";

type Schema = {
	type?: string;
	required?: string[];
	properties?: Record<string, Schema>;
	additionalProperties?: boolean;
	minLength?: number;
	maxLength?: number;
	const?: unknown;
};

const PROTOCOL = new URL("./protocol/", import.meta.url);

/** A file of `test/protocol/`, parsed. */
export async function protocolFile<T = unknown>(path: string): Promise<T> {
	return JSON.parse(await readFile(new URL(path, PROTOCOL), "utf8")) as T;
}

/** Why `value` fails `schema`; `undefined` when it passes. */
export function schemaError(schema: Schema, value: unknown, at = "$"): string | undefined {
	if ("const" in schema && value !== schema.const) return `${at}: not ${JSON.stringify(schema.const)}`;
	const type = typeOf(value);
	if (schema.type !== undefined && type !== schema.type && !(schema.type === "number" && type === "integer"))
		return `${at}: not of type ${schema.type}`;
	if (typeof value === "string") {
		const length = [...value].length;
		if (schema.minLength !== undefined && length < schema.minLength) return `${at}: shorter than ${schema.minLength}`;
		if (schema.maxLength !== undefined && length > schema.maxLength) return `${at}: longer than ${schema.maxLength}`;
	}
	if (typeOf(value) === "object") {
		const object = value as Record<string, unknown>;
		for (const name of schema.required ?? []) if (!(name in object)) return `${at}: no ${name}`;
		for (const [name, field] of Object.entries(object)) {
			const inner = schema.properties?.[name];
			if (inner === undefined) {
				if (schema.additionalProperties === false) return `${at}: ${name} is not allowed`;
				continue;
			}
			const error = schemaError(inner, field, `${at}.${name}`);
			if (error !== undefined) return error;
		}
	}
	return undefined;
}

function typeOf(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
	return typeof value;
}
