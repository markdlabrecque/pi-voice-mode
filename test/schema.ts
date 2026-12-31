// A check of a value against the few JSON Schema keywords the Converse protocol's schemas use (`type`, `required`,
// `properties`, `additionalProperties: false`, `minLength`, `maxLength`, `pattern`, `const`, `enum`, `items`,
// `maxItems`, `minimum`) and the protocol's own `maxBytes` (a string's UTF-8 length): no validator package is installed.
import { readFile } from "node:fs/promises";

type Schema = {
	type?: string;
	required?: string[];
	properties?: Record<string, Schema>;
	additionalProperties?: boolean;
	minLength?: number;
	maxLength?: number;
	pattern?: string;
	maxBytes?: number;
	const?: unknown;
	enum?: unknown[];
	items?: Schema;
	maxItems?: number;
	minimum?: number;
};

const PROTOCOL = new URL("./protocol/", import.meta.url);

/** A file of `test/protocol/`, parsed. */
export async function protocolFile<T = unknown>(path: string): Promise<T> {
	return JSON.parse(await readFile(new URL(path, PROTOCOL), "utf8")) as T;
}

/** Why `value` fails `schema`; `undefined` when it passes. */
export function schemaError(schema: Schema, value: unknown, at = "$"): string | undefined {
	if ("const" in schema && value !== schema.const) return `${at}: not ${JSON.stringify(schema.const)}`;
	if (schema.enum !== undefined && !schema.enum.includes(value))
		return `${at}: not one of ${JSON.stringify(schema.enum)}`;
	const type = typeOf(value);
	if (schema.type !== undefined && type !== schema.type && !(schema.type === "number" && type === "integer"))
		return `${at}: not of type ${schema.type}`;
	if (typeof value === "string") {
		const length = [...value].length;
		if (schema.minLength !== undefined && length < schema.minLength) return `${at}: shorter than ${schema.minLength}`;
		if (schema.maxLength !== undefined && length > schema.maxLength) return `${at}: longer than ${schema.maxLength}`;
		if (schema.pattern !== undefined && !new RegExp(schema.pattern, "u").test(value))
			return `${at}: does not match ${schema.pattern}`;
		if (schema.maxBytes !== undefined && Buffer.byteLength(value, "utf8") > schema.maxBytes)
			return `${at}: over ${schema.maxBytes} bytes`;
	}
	if (typeof value === "number" && schema.minimum !== undefined && value < schema.minimum)
		return `${at}: less than ${schema.minimum}`;
	if (Array.isArray(value)) {
		if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${at}: more than ${schema.maxItems}`;
		for (const [index, item] of value.entries()) {
			const error = schema.items === undefined ? undefined : schemaError(schema.items, item, `${at}[${index}]`);
			if (error !== undefined) return error;
		}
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
