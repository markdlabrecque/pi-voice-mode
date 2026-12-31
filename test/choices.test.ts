// The choices Converse offers, without a server: at most 12, none named over 40 code points, the rest counted; the
// added line's place in the message; and the protocol fixtures against their schema.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { WorkspaceId } from "@earendil-works/pi-roam/v1";
import { CHOICE_MAX, type Choice, pickChoices } from "../choices.ts";
import { SPOKEN, textOf } from "../converse.ts";
import { protocolFile, schemaError } from "./schema.ts";

const project = (name: string, at = 0): Choice => ({ id: `w-${at}-${name}` as WorkspaceId, name });

describe("Converse's choices", () => {
	it("keeps the first 12 in order and counts the rest", () => {
		const projects = Array.from({ length: 15 }, (_, at) => project(`Project ${String(at + 1).padStart(2, "0")}`, at));
		const { choices, omitted } = pickChoices(projects);
		assert.equal(choices.length, CHOICE_MAX);
		assert.deepEqual(choices, projects.slice(0, 12));
		assert.equal(omitted, 3);
	});

	it("leaves out a name over 40 code points, keeps one of 40, and counts the one left out", () => {
		const forty = `${"a".repeat(39)}é`;
		const long = "b".repeat(41);
		const emoji = "🙂".repeat(40);
		const { choices, omitted } = pickChoices([project(forty), project(long), project(emoji)]);
		assert.deepEqual(
			choices.map((choice) => choice.name),
			[forty, emoji],
		);
		assert.equal(omitted, 1);
	});

	it("counts both a long name and the overflow, in a body the schema takes", async () => {
		const projects = [project("x".repeat(41)), ...Array.from({ length: 13 }, (_, at) => project(`P${at}`, at))];
		const { choices, omitted } = pickChoices(projects);
		assert.equal(choices.length, 12);
		assert.equal(omitted, 2);
		assert.equal(
			schemaError(await protocolFile<object>("schemas/choices.schema.json"), { choices, omitted }),
			undefined,
		);
	});

	it("puts the picked project's line between SPOKEN and what was said", () => {
		const line = 'The user picked the project "Garden".';
		assert.equal(textOf("Hi", line), `${SPOKEN}\n${line}\n\nHi`);
		assert.equal(textOf("Hi", undefined), `${SPOKEN}\n\nHi`);
		assert.equal(textOf("Hi", undefined, undefined), `${SPOKEN}\n\nHi`);
	});

	it("puts the outside news block after SPOKEN and the line, before what was said", () => {
		const line = 'The user picked the project "Garden".';
		assert.equal(textOf("Hi", line, "BLOCK"), `${SPOKEN}\n${line}\n\nBLOCK\n\nHi`);
		assert.equal(textOf("Hi", undefined, "BLOCK"), `${SPOKEN}\n\nBLOCK\n\nHi`);
	});

	it("takes the valid examples and refuses the invalid ones", async () => {
		const schema = await protocolFile<object>("schemas/choices.schema.json");
		for (const value of await protocolFile<unknown[]>("examples/choices.valid.json"))
			assert.equal(schemaError(schema, value), undefined, JSON.stringify(value));
		for (const value of await protocolFile<unknown[]>("examples/choices.invalid.json"))
			assert.notEqual(schemaError(schema, value), undefined, JSON.stringify(value));
	});
});
