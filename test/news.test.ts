// News without a server: the headline rule, the size limit, which runs give news, and the store (dedupe, the 20-item
// limit logged by size alone, acks, another session's file); the protocol fixtures against their schema.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it, mock } from "node:test";
import { INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import { isNews, NEWS_LINE, NewsStore, newsEvent, newsOf, PENDING_MAX, TOO_LONG } from "../news.ts";
import { protocolFile, schemaError } from "./schema.ts";

const input = (author: object) => ({ kind: INPUT_ENTRY, data: { author } });
const item = (id: string, result = "r") => ({ id, headline: "h", result, urgent: false });

describe("newsOf", () => {
	it("takes the first line as the headline and the rest as the result", () => {
		assert.deepEqual(newsOf("a", "Build finished\n\nAll 12 tests pass.\n"), {
			id: "a",
			headline: "Build finished",
			result: "All 12 tests pass.",
			urgent: false,
		});
		assert.deepEqual(newsOf("b", "Done."), { id: "b", headline: "Done.", result: "Done.", urgent: false });
	});

	it("takes URGENT: off as urgent, not counted in the 80 characters", () => {
		const eighty = "é".repeat(80);
		assert.deepEqual(newsOf("a", `URGENT: ${eighty}\nDisk full.`), {
			id: "a",
			headline: eighty,
			result: "Disk full.",
			urgent: true,
		});
		const long = newsOf("b", `URGENT: ${eighty}x\nDisk full.`);
		assert.equal(long.headline, "Work finished");
		assert.equal(long.urgent, false);
		assert.equal(long.result, `URGENT: ${eighty}x\nDisk full.`);
	});

	it("gives Work finished and the whole answer for a missing or long first line", () => {
		assert.deepEqual(newsOf("a", "\n\nThe rest."), {
			id: "a",
			headline: "Work finished",
			result: "The rest.",
			urgent: false,
		});
		const missing = newsOf("b", "URGENT:\nThe rest.");
		assert.deepEqual(missing, { id: "b", headline: "Work finished", result: "URGENT:\nThe rest.", urgent: false });
		const line = "a".repeat(81);
		assert.deepEqual(newsOf("c", `${line}\nMore.`), {
			id: "c",
			headline: "Work finished",
			result: `${line}\nMore.`,
			urgent: false,
		});
	});

	it("replaces a result over 16384 bytes, counting multi-byte characters in bytes", () => {
		assert.equal(newsOf("a", `Head\n${"a".repeat(16_384)}`).result, "a".repeat(16_384));
		assert.equal(newsOf("b", `Head\n${"é".repeat(8_192)}`).result, "é".repeat(8_192));
		assert.equal(newsOf("c", `Head\n${"é".repeat(8_193)}`).result, TOO_LONG);
	});

	it("makes news events the schema takes, and the fixtures pass or fail it", async () => {
		const schema = await protocolFile<object>("schemas/news.schema.json");
		const answers = ["URGENT: Build finished\n\nAll 12 tests pass.", "x".repeat(200), "One line."];
		for (const answer of [...answers, `Head\n${"é".repeat(8_192)}`, `Head\n${"é".repeat(8_193)}`])
			assert.equal(schemaError(schema, newsEvent(newsOf("s1:1", answer))), undefined, answer);
		assert.equal(newsEvent(newsOf("s1:1", "One line.")).source, "agent");
		assert.notEqual(schemaError(schema, newsOf("s1:1", "One line.")), undefined);
		for (const value of await protocolFile<unknown[]>("examples/news.valid.json"))
			assert.equal(schemaError(schema, value), undefined, JSON.stringify(value));
		for (const value of await protocolFile<unknown[]>("examples/news.invalid.json"))
			assert.notEqual(schemaError(schema, value), undefined, JSON.stringify(value));
	});

	it("says what to begin a report with", () => {
		assert.match(NEWS_LINE, /headline line of at most 80 characters, prefixed URGENT:/);
	});
});

describe("isNews", () => {
	it("is no news for a person's input or Converse's own", () => {
		assert.equal(isNews([input({ kind: "person", person: "p1", name: "Ann" })]), false);
		assert.equal(isNews([input({ kind: "plugin", plugin: "mark.voice", name: "Converse" })]), false);
		const report = input({ kind: "subagent", conversation: "2", name: "Helper", outcome: "answered" });
		assert.equal(isNews([report, input({ kind: "person", person: "p1", name: "Ann" })]), false);
	});

	it("is news for a subagent's report, another session's agent or another plugin", () => {
		assert.equal(isNews([input({ kind: "subagent", conversation: "2", name: "Helper", outcome: "answered" })]), true);
		assert.equal(isNews([input({ kind: "agent", session: "s2", name: "Other" })]), true);
		assert.equal(isNews([input({ kind: "plugin", plugin: "test", name: "Reports" })]), true);
	});
});

describe("NewsStore", () => {
	let dir: string;
	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "voice-news-"));
	});
	after(() => rm(dir, { recursive: true, force: true }));

	it("adds once, refuses the 21st with its size logged and not its text, and acks", async () => {
		const store = new NewsStore("s1", dir);
		assert.equal(await store.load(), undefined);
		await store.start(7);
		assert.deepEqual(await store.load(), { session: "s1", last: 7, items: [] });
		assert.equal(await store.add(item("a")), true);
		assert.equal(await store.add(item("a")), false);
		for (let at = 1; at < PENDING_MAX; at++) assert.equal(await store.add(item(`n${at}`)), true);
		const logged = mock.method(console, "error", () => {});
		try {
			const refused = item("late", "SECRET-RESULT");
			assert.equal(await store.add(refused), false);
			const lines = logged.mock.calls.map((call) => String(call.arguments[0]));
			const size = Buffer.byteLength(JSON.stringify(refused));
			assert.ok(
				lines.some((line) => line.includes(`voice: news refused, ${size} bytes`)),
				lines.join("\n"),
			);
			assert.ok(!lines.some((line) => line.includes("SECRET")), lines.join("\n"));
		} finally {
			logged.mock.restore();
		}
		assert.equal((await store.load())?.items.length, PENDING_MAX);
		assert.equal(await store.ack("a"), true);
		assert.equal(await store.ack("a"), false);
		await store.setLast(9);
		await store.setLast(8);
		assert.equal((await store.load())?.last, 9);
		assert.ok(!(await readFile(join(dir, "news.json"), "utf8")).includes('"a"'));
	});

	it("counts another session's file as none", async () => {
		await writeFile(join(dir, "news.json"), JSON.stringify({ session: "s2", last: 3, items: [item("x")] }));
		const store = new NewsStore("s1", dir);
		assert.equal(await store.load(), undefined);
		await store.start(5);
		assert.deepEqual(await store.load(), { session: "s1", last: 5, items: [] });
	});
});
