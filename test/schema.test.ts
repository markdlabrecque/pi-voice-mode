// The test validator's `pattern`, `enum` and `maxBytes`, alone.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { schemaError } from "./schema.ts";

describe("schemaError", () => {
	it("checks a string against pattern", () => {
		const schema = { type: "string", pattern: "^[!-~]{1,64}$" };
		assert.equal(schemaError(schema, "s1:42"), undefined);
		assert.equal(schemaError(schema, "a".repeat(64)), undefined);
		for (const bad of ["a b", "a".repeat(65), "", "é"]) assert.notEqual(schemaError(schema, bad), undefined, bad);
	});

	it("checks a value against enum", () => {
		const schema = { enum: ["agent", "outside"] };
		assert.equal(schemaError(schema, "agent"), undefined);
		assert.equal(schemaError(schema, "outside"), undefined);
		for (const bad of ["other", "", 1, null]) assert.notEqual(schemaError(schema, bad), undefined, String(bad));
	});

	it("checks a string's UTF-8 length against maxBytes", () => {
		const schema = { type: "string", maxBytes: 16_384 };
		assert.equal(schemaError(schema, "a".repeat(16_384)), undefined);
		assert.equal(schemaError(schema, "é".repeat(8_192)), undefined);
		assert.notEqual(schemaError(schema, "é".repeat(8_193)), undefined);
		assert.notEqual(schemaError(schema, "a".repeat(16_385)), undefined);
	});

	it("checks a nested property's keywords", () => {
		const schema = {
			type: "object",
			properties: { source: { enum: ["agent"] }, id: { type: "string", pattern: "^x$" } },
		};
		assert.equal(schemaError(schema, { source: "agent", id: "x" }), undefined);
		assert.match(schemaError(schema, { source: "agent", id: "y" }) ?? "", /\$\.id/);
		assert.match(schemaError(schema, { source: "other" }) ?? "", /\$\.source/);
	});
});
