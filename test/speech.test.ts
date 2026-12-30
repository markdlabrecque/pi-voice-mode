import assert from "node:assert/strict";
import { it } from "node:test";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { heard, ReplyReader, sentences, speakable } from "../speech.ts";

const message = (timestamp: number, text: string) => ({
	role: "assistant",
	timestamp,
	content: [{ type: "text", text }],
});
const view = (done: object[], live?: object) =>
	({
		entries: done.map((each) => ({ kind: "pi.assistant", model: [each] })),
		docs: live === undefined ? {} : { "pi.live": { generation: { message: live } } },
	}) as unknown as ConversationView;
const texts = (found: { text: string }[]) => found.map((each) => each.text);

it("leaves out code, tables, addresses and formatting", () => {
	const markdown =
		"## Done\nSee **[the file](a.ts)** at https://x.dev/a.\n```sh\nrm -rf x\n```\n| a | b |\n- `my_var` set.";
	assert.deepEqual(sentences(speakable(markdown), true), ["Done", "See the file at a link.", "my_var set."]);
	assert.equal(speakable("Run:\n```\nsecret").trim(), "Run:", "an open fence hides what follows");
});

it("says each new sentence once, as it is finished, and never the history", () => {
	const reader = new ReplyReader(view([message(1, "Old.")]));
	assert.deepEqual(texts(reader.next(view([message(1, "Old.")], message(2, "One. Tw")))), ["One."]);
	assert.deepEqual(texts(reader.next(view([message(1, "Old.")], message(2, "One. Two. ")))), ["Two."]);
	assert.deepEqual(texts(reader.next(view([message(1, "Old."), message(2, "One. Two. Three")]))), ["Three"]);
});

it("drops the rest of an answer talked over, and reads the next", () => {
	const reader = new ReplyReader(view([]));
	reader.next(view([], message(2, "One. ")));
	reader.interrupt();
	assert.deepEqual(reader.next(view([message(2, "One. Two.")])), []);
	assert.deepEqual(texts(reader.next(view([message(2, "One. Two."), message(3, "Sure.")]))), ["Sure."]);
});

it("takes only a short utterance with stop in it to talk over the agent", () => {
	assert.equal(heard("Uh, hmm."), "noise");
	assert.equal(heard("Stop!"), "stop");
	assert.equal(heard("um, please stop"), "stop");
	assert.equal(heard("hold on, wait"), "words");
	assert.equal(heard("It would stop talking when it hears two words."), "words");
});
