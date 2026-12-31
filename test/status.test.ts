// The status lines and the following, alone: which line a run's tools give, at most one line per interval, the run
// that holds the request's submission alone told, what is left of the answer at the stream's end, and the protocol's
// schemas against their fixtures.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ConversationView, SubmissionId } from "@earendil-works/pi-roam/v1/worker";
import { restOf, StatusLine, statusOf } from "../converse.ts";
import { Following } from "../following.ts";
import { protocolFile, schemaError } from "./schema.ts";

describe("the status lines", () => {
	it("name what the running tools do, never what they were given", () => {
		assert.equal(statusOf([]), "Working on it");
		for (const tool of ["read", "grep", "find", "ls"]) assert.equal(statusOf([tool]), "Reading files");
		assert.equal(statusOf(["bash"]), "Running a command");
		assert.equal(statusOf(["read", "bash"]), "Running a command");
		assert.equal(statusOf(["pi__agent_to_agent__messages__send"]), "Talking to another project");
		assert.equal(statusOf(["pi__sessions__session__make"]), "Talking to another project");
		assert.equal(statusOf(["pi__coding__project__things", "bash"]), "Talking to another project");
		assert.equal(statusOf(["edit"]), "Working on it");
	});

	it("come at most once per interval, the newest wanted one at its end, and none after close", async () => {
		const sent: string[] = [];
		const line = new StatusLine(200, (text) => sent.push(text));
		line.want("Working on it");
		line.want("Working on it");
		line.want("Reading files");
		line.want("Running a command");
		assert.deepEqual(sent, ["Working on it"]);
		await new Promise((resolve) => setTimeout(resolve, 100));
		assert.deepEqual(sent, ["Working on it"], "no second line inside the interval");
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.deepEqual(sent, ["Working on it", "Running a command"]);
		line.want("Reading files");
		line.close();
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.deepEqual(sent, ["Working on it", "Running a command"]);
	});

	it("drop a wanted line that is the last one sent again", async () => {
		const sent: string[] = [];
		const line = new StatusLine(100, (text) => sent.push(text));
		line.want("Working on it");
		line.want("Reading files");
		line.want("Working on it");
		await new Promise((resolve) => setTimeout(resolve, 200));
		assert.deepEqual(sent, ["Working on it"]);
	});
});

describe("the following of a request's run", () => {
	const ours = 7 as unknown as SubmissionId;
	let ids = 0;
	const entry = (kind: string, text: string, role = "assistant") => ({
		id: `e${String(++ids).padStart(4, "0")}`,
		kind,
		model: [{ role, content: [{ type: "text", text }] }],
	});
	const view = (entries: object[], live: object = {}) =>
		({ conversation: {}, entries, docs: { "pi.live": live } }) as unknown as ConversationView;
	const running = (inputs: unknown[], live: object = {}) => ({ run: { taskId: "t", inputs, turns: 0 }, ...live });
	const partial = (text: string) => ({
		generation: { attempt: 1, message: { role: "assistant", content: [{ type: "text", text }] } },
	});

	it("tells only the run holding the submission, and its running tools", () => {
		const following = new Following(ours);
		const theirs = entry("pi.assistant", "Theirs.");
		following.record(view([], running([8], partial("Their partial"))));
		following.record(view([theirs], {}));
		assert.deepEqual(following.take(), { text: "", current: "" });
		// Their answer and our input land with our run's start: their words stay out.
		const input = entry("pi.harness.input", "Ours?", "user");
		const later = entry("pi.assistant", "Late theirs.");
		following.record(view([later, input], running([ours], partial("Let me"))));
		assert.deepEqual(following.take(), { text: "Let me", current: "Let me" });
		const tools = { tools: [{ callId: "c", name: "bash", status: "running", output: "secret output" }] };
		following.record(view([input], running([ours], { ...partial("Let me check."), ...tools })));
		assert.deepEqual(following.tools, ["bash"]);
		assert.deepEqual(following.take(), { text: " check.", current: "Let me check." });
		following.record(view([input, entry("pi.assistant", "Let me check.")], running([ours], partial("All"))));
		assert.deepEqual(following.tools, []);
		assert.deepEqual(following.take(), { text: "\n\nAll", current: "All" });
		assert.equal(following.settled, false);
		following.record(view([entry("pi.assistant", "All done.")], {}));
		assert.equal(following.settled, true);
		assert.deepEqual(following.take(), { text: " done.", current: "All done." });
		following.record(view([entry("pi.assistant", "Next run.")], running([9], partial("Next"))));
		assert.deepEqual(following.take(), { text: "", current: "All done." });
	});

	it("waits out a retried generation that says otherwise", () => {
		const following = new Following(ours);
		following.record(view([], running([ours], partial("Hello th"))));
		assert.equal(following.take().text, "Hello th");
		following.record(view([], running([ours], partial("Hi"))));
		assert.deepEqual(following.take(), { text: "", current: "" });
	});

	it("leaves at the end what the stream has not told of the answer", () => {
		assert.equal(restOf("", "", "Hello there."), "Hello there.");
		assert.equal(restOf("Hello", "Hello", "Hello there."), " there.");
		assert.equal(restOf("Hello there.", "Hello there.", "Hello there."), "");
		assert.equal(restOf("Let me check.", "Let me check.", "Done."), "\n\nDone.");
		assert.equal(restOf("Hello th", "", "Hi."), "\n\nHi.");
	});
});

describe("the protocol's fixtures", () => {
	for (const name of ["status", "discovery", "chat-request"]) {
		it(`${name}: the valid examples pass its schema, the invalid ones fail it`, async () => {
			const schema = await protocolFile<object>(`schemas/${name}.schema.json`);
			for (const valid of await protocolFile<unknown[]>(`examples/${name}.valid.json`))
				assert.equal(schemaError(schema, valid), undefined, JSON.stringify(valid));
			for (const invalid of await protocolFile<unknown[]>(`examples/${name}.invalid.json`))
				assert.notEqual(schemaError(schema, invalid), undefined, JSON.stringify(invalid));
		});
	}

	it("a converse_choice naming a project passes the chat-request schema", async () => {
		const schema = await protocolFile<object>("schemas/chat-request.schema.json");
		const body = { model: "pi", messages: [], converse_choice: "01a2cc9c-1cec-74db-bcbf-f893f9069197" };
		assert.equal(schemaError(schema, body), undefined);
	});

	it("every status line passes the status schema", async () => {
		const schema = await protocolFile<object>("schemas/status.schema.json");
		for (const tools of [[], ["read"], ["bash"], ["pi__sessions__session__make"]])
			assert.equal(schemaError(schema, { text: statusOf(tools) }), undefined);
	});
});
