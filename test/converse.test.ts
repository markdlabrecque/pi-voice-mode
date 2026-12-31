// Converse's chat endpoint on Pi Roam's testing server, with real session workers and the test model: the key, the
// settings, the answer to that very request, one request at a time, and a closed request cancelled (a running one
// stopped, a queued one withdrawn while the run under way goes on), a request queued behind a run that is stopped or
// fails dropped and answered unanswered at once, one behind a run that answers normally answered; and, with `stream: true`, the answer as server-sent
// events with status lines, checked against the Converse protocol's schemas, the discovery route, the choices route
// and the line a picked choice adds.
import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
	type Ctx,
	BACKGROUND_CONTEXT as context,
	idOf,
	type PiRoamPrincipal,
	type SessionId,
	sessionOf,
	ThingsList,
	until,
	uuidv7,
	type WorkspaceId,
	withTicks,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { AgentConversation, AgentKind, SessionControl, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner as machineOwner,
	type PagePerson,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView, EntryRecord } from "@earendil-works/pi-roam/v1/web";
import { SPOKEN } from "../converse.ts";
import { protocolFile, schemaError } from "./schema.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const KEY = "test-key-0123456789";
/** A bash call that holds a run far longer than any case waits. */
const HOLD = callAnswer("bash", { command: "sleep 60" });

/** One server-sent event: its name (absent for a plain `data:` one) and its data. */
type Sse = { event?: string; data: string };

/** The events of `response`'s body as they come. */
async function* events(response: Response): AsyncGenerator<Sse> {
	const decoder = new TextDecoder();
	let buffer = "";
	for await (const piece of response.body!) {
		buffer += decoder.decode(piece, { stream: true });
		for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
			const block = buffer.slice(0, end);
			buffer = buffer.slice(end + 2);
			const event = /^event: (.*)$/m.exec(block)?.[1];
			const data = /^data: (.*)$/m.exec(block)?.[1] ?? "";
			yield event === undefined ? { data } : { event, data };
		}
	}
}

/** A stream read whole: its events, its content deltas joined, its status lines. */
async function streamOf(response: Response) {
	const all: Sse[] = [];
	for await (const event of events(response)) all.push(event);
	const chunks = all
		.filter((event) => event.event === undefined && event.data.startsWith("{"))
		.map(
			(event) =>
				JSON.parse(event.data) as { choices?: { delta: { content?: string }; finish_reason: string | null }[] },
		);
	const content = chunks.map((chunk) => chunk.choices?.[0]?.delta.content ?? "").join("");
	const statuses = all.filter((event) => event.event === "converse.status").map((event) => event.data);
	return { all, chunks, content, statuses };
}

/** Asks `probe` again until it is so, for what can't be watched. */
async function eventually(probe: () => boolean | Promise<boolean>, what: string): Promise<void> {
	for (let tries = 0; tries < 400; tries++) {
		if (await probe()) return;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.fail(`never: ${what}`);
}

describe("Converse's chat endpoint", () => {
	let t: TestServer;
	let owner: PagePerson;
	let home: WorkspaceId;
	let dir: string;
	let url: string;
	const writeEnv = (text: string) => writeFile(join(dir, ".env"), text);
	const choose = (session: SessionId) => writeEnv(`CONVERSE_KEY=${KEY}\nCONVERSE_SESSION=${session}\n`);
	const post = (
		text: string,
		headers: Record<string, string> = { authorization: `Bearer ${KEY}` },
		signal?: AbortSignal,
		stream?: true,
		choice?: string,
	) =>
		fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify({
				model: "pi",
				messages: [{ role: "user", content: text }],
				...(stream ? { stream } : {}),
				...(choice === undefined ? {} : { converse_choice: choice }),
			}),
			...(signal === undefined ? {} : { signal }),
		});
	const stream = (text: string, signal?: AbortSignal) => post(text, undefined, signal, true);
	const asServer = <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) => t.host.root(fn, context);
	const asOwner = async <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) =>
		(await t.client(owner, context)).root(fn, context);

	/** A session in Home whose model answers `script` in turn (the last repeating). */
	async function session(script: string[]): Promise<SessionId> {
		const provider = await testModelProvider(t, { workspace: home, by: owner, script }, context);
		const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;
		return asServer(async (ctx) => {
			const things = await ctx.get(Things, {});
			const by = { kind: "person", person: owner.person } as const;
			const input = { workspace: home, name: "Converse", input: { model }, by };
			return sessionOf((await makeWorkspace(things, SessionWorkspace, input, ctx)).workspace);
		});
	}

	/** `session`'s main conversation, as the owner holds it. */
	async function mainOf(of: SessionId, ctx: Ctx<PiRoamPrincipal>) {
		const things = await ctx.get(ThingsList, { workspace: of, kind: AgentKind.name, from: "" });
		const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent's row", ctx))).rows;
		const agent = await ctx.get(AgentKind.contract, { workspace: of, thing: idOf(AgentKind, row!)! });
		const main = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
		return ctx.get(AgentConversation, { session: of, conversation: main });
	}

	/** `session`'s main conversation's window once `done` holds for it. */
	function viewOf(of: SessionId, done: (view: ConversationView) => boolean): Promise<ConversationView> {
		return asOwner(async (ctx) => {
			const read = withTicks(await mainOf(of, ctx), "read")!;
			const holds = (view: unknown) => view !== null && done(view as ConversationView);
			return (await until(read.view, holds, within("the conversation", ctx))) as ConversationView;
		});
	}

	/** A new project named `name` under `parent` (Pi by default). */
	function project(name: string, parent?: WorkspaceId, isPrivate = false): Promise<WorkspaceId> {
		return asServer(async (ctx) => {
			const things = await ctx.get(Things, {});
			const by = { kind: "person", person: owner.person } as const;
			const workspace = parent ?? (await things.pi({}, ctx));
			const input = { folder: ids.folder(dir), ...(isPrivate ? { private: true } : {}) };
			return (await makeWorkspace(things, Project, { workspace, name, input, by }, ctx)).workspace;
		});
	}

	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "voice-converse-"));
		process.env.PI_VOICE_MODE_DIR = dir;
		// Status lines without the 15 s spacing (the spacing itself: status.test.ts).
		process.env.PI_VOICE_MODE_STATUS_MS = "0";
		// The plugin's own files, out of the repository: its build refuses Pi Roam's files inside the plugin's folder.
		const plugin = join(dir, "mark-voice");
		const skip = new Set(["node_modules", ".git", "test"]);
		await cp(ROOT, plugin, { recursive: true, filter: (from) => !skip.has(from.slice(ROOT.length).split("/")[0]!) });
		t = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
		owner = await machineOwner(t, context);
		url = `http://127.0.0.1:${t.port}/x/mark.voice/v1/chat/completions`;
		home = await project("Home");
	});
	after(async () => {
		try {
			await t?.close(context);
		} finally {
			await rm(dir, { recursive: true, force: true });
			delete process.env.PI_VOICE_MODE_DIR;
			delete process.env.PI_VOICE_MODE_STATUS_MS;
		}
	});

	it("answers the right key with that request's answer, from the newest user message only", async () => {
		const chosen = await session(["Hello there."]);
		await choose(chosen);
		const response = await fetch(url, {
			method: "POST",
			headers: { authorization: `Bearer ${KEY}`, "content-type": "application/json" },
			body: JSON.stringify({
				model: "pi",
				messages: [
					{ role: "system", content: "Be nice." },
					{ role: "user", content: "An old question." },
					{ role: "assistant", content: "An old answer." },
					{ role: "user", content: [{ type: "text", text: "What is new?" }] },
				],
			}),
		});
		assert.equal(response.status, 200);
		const body = (await response.json()) as {
			object: string;
			choices: { message: { role: string; content: string }; finish_reason: string }[];
		};
		assert.equal(body.object, "chat.completion");
		assert.deepEqual(body.choices[0]?.message, { role: "assistant", content: "Hello there." });
		assert.equal(body.choices[0]?.finish_reason, "stop");
		const view = await viewOf(chosen, (now) => now.entries.some((entry) => entry.kind === "pi.harness.input"));
		const inputs = view.entries.filter((entry) => entry.kind === "pi.harness.input").map(textOf);
		assert.equal(inputs.length, 1);
		assert.ok(inputs[0]!.includes(SPOKEN), inputs[0]);
		assert.ok(inputs[0]!.includes("What is new?"), inputs[0]);
		assert.ok(!inputs[0]!.includes("An old question."), inputs[0]);
	});

	it("ignores a leftover NEWS_KEY and outside.json: the message goes alone, the file stays, the old route is gone", async () => {
		const chosen = await session(["Noted."]);
		const newsKey = "news-key-0123456789";
		await writeEnv(`CONVERSE_KEY=${KEY}\nCONVERSE_SESSION=${chosen}\nNEWS_KEY=${newsKey}\n`);
		const leftover = join(dir, "outside.json");
		const stored = `${JSON.stringify({ items: [{ id: "outside/1", headline: "Red", result: "x", urgent: true }] })}\n`;
		await writeFile(leftover, stored);
		try {
			const response = await post("Anything new?");
			assert.equal(response.status, 200);
			await response.json();
			const view = await viewOf(chosen, (now) => now.entries.some((entry) => entry.kind === "pi.harness.input"));
			const inputs = view.entries.filter((entry) => entry.kind === "pi.harness.input").map(textOf);
			assert.equal(inputs.length, 1);
			// The harness puts its sender tag first; what this plugin sent follows it whole.
			assert.equal(inputs[0]!.replace(/^<sender [^>]*\/>/, ""), `${SPOKEN}\n\nAnything new?`);
			assert.equal(await readFile(leftover, "utf8"), stored);
			const old = await fetch(`http://127.0.0.1:${t.port}/x/mark.voice/converse/news`, {
				method: "POST",
				headers: { authorization: `Bearer ${newsKey}`, "content-type": "application/json" },
				body: JSON.stringify({ headline: "Red", result: "x", urgent: true }),
			});
			await old.arrayBuffer();
			assert.notEqual(old.status, 202);
			assert.equal(await readFile(leftover, "utf8"), stored);
		} finally {
			await rm(leftover, { force: true });
		}
	});

	it("refuses a wrong key and no key with 401", async () => {
		await choose(await session(["Never."]));
		for (const headers of [{ authorization: "Bearer wrong" }, {}] as Record<string, string>[]) {
			const response = await post("Hi", headers);
			assert.equal(response.status, 401);
			const body = (await response.json()) as { error: { code: string; message: string } };
			assert.equal(body.error.code, "invalid_api_key");
			assert.ok(!body.error.message.includes(KEY));
		}
	});

	it("refuses every request while the key or the session is missing", async () => {
		await rm(join(dir, ".env"), { force: true });
		assert.equal((await post("Hi")).status, 503);
		await writeEnv(`CONVERSE_KEY=${KEY}\n`);
		const response = await post("Hi");
		assert.equal(response.status, 503);
		assert.equal(((await response.json()) as { error: { code: string } }).error.code, "not_configured");
	});

	it("refuses a body without a user message", async () => {
		await choose(await session(["Never."]));
		const body = JSON.stringify({ messages: [{ role: "system", content: "x" }] });
		const headers = { authorization: `Bearer ${KEY}`, "content-type": "application/json" };
		assert.equal((await fetch(url, { method: "POST", headers, body })).status, 400);
	});

	it("takes one request at a time, and stops the run when the request is closed", async () => {
		const chosen = await session([HOLD, "Ready again."]);
		await choose(chosen);
		const closing = new AbortController();
		const first = post("Work on it.", undefined, closing.signal);
		first.catch(() => {});
		await viewOf(chosen, (view) => view.entries.some((entry) => entry.kind === "pi.assistant"));
		assert.equal((await post("And this?")).status, 409);
		closing.abort();
		// The held run was stopped: the next request is answered long before its `sleep 60` would end.
		const closed = Date.now();
		let again: Response | undefined;
		await eventually(async () => {
			again = await post("Again?");
			return again.status !== 409;
		}, "the first request let go");
		assert.equal(again?.status, 200);
		assert.ok(Date.now() - closed < 30_000, "the held run was stopped");
		assert.equal(
			((await again!.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content,
			"Ready again.",
		);
	});

	it("withdraws a queued request when it is closed, and leaves the run under way alone", async () => {
		const chosen = await session([callAnswer("bash", { command: "sleep 3" }), "Done."]);
		await choose(chosen);
		await asOwner(async (ctx) => {
			const send = withTicks(await mainOf(chosen, ctx), "send")!;
			await send.submit({ parts: ["A long task."], whenBusy: "followUp", requestId: uuidv7() }, ctx);
		});
		await viewOf(chosen, (view) => view.entries.some((entry) => entry.kind === "pi.assistant"));
		const closing = new AbortController();
		const queued = post("Queued?", undefined, closing.signal);
		queued.catch(() => {});
		await new Promise((resolve) => setTimeout(resolve, 500));
		closing.abort();
		await viewOf(chosen, (now) => now.entries.some((entry) => textOf(entry) === "Done."));
		// Follow-ups run in order: had the closed request stayed queued, it would have run before this one.
		assert.equal((await post("After?")).status, 200);
		const view = await viewOf(chosen, (now) => now.entries.some((entry) => textOf(entry)?.includes("After?")));
		assert.ok(!view.entries.some((entry) => textOf(entry)?.includes("Queued?")), "the queued request never ran");
	});

	/**
	 * The owner starts a run in a session answering `script`; a Converse request (`streamed` or not) is queued behind
	 * it; `end` ends that run. The request must be answered `unanswered` at once, never appear, and free the next one.
	 */
	async function dropsQueued(script: string[], streamed: boolean, end?: (chosen: SessionId) => Promise<unknown>) {
		const chosen = await session(script);
		await choose(chosen);
		await asOwner(async (ctx) => {
			const send = withTicks(await mainOf(chosen, ctx), "send")!;
			await send.submit({ parts: ["A long task."], whenBusy: "followUp", requestId: uuidv7() }, ctx);
		});
		await viewOf(chosen, (view) => view.entries.some((entry) => entry.kind === "pi.assistant"));
		const queued = streamed ? stream("Queued?") : post("Queued?");
		await new Promise((resolve) => setTimeout(resolve, 500));
		const ended = Date.now();
		await end?.(chosen);
		const response = await queued;
		let error: { code: string };
		if (streamed) {
			assert.equal(response.status, 200);
			const { all } = await streamOf(response);
			assert.ok(!all.some((event) => event.data === "[DONE]"), "no [DONE]");
			({ error } = JSON.parse(all.at(-1)!.data) as { error: { code: string } });
		} else {
			assert.equal(response.status, 502);
			({ error } = (await response.json()) as { error: { code: string } });
		}
		assert.equal(error.code, "unanswered");
		assert.ok(Date.now() - ended < 30_000, "answered long before the timeout");
		const again = await post("Again?");
		assert.notEqual(again.status, 409);
		const view = await viewOf(chosen, (now) => now.entries.some((entry) => textOf(entry)?.includes("Again?")));
		assert.ok(!view.entries.some((entry) => textOf(entry)?.includes("Queued?")), "the queued request never ran");
		return { again, chosen };
	}
	const stop = (chosen: SessionId) =>
		asServer(async (ctx) => (await ctx.get(SessionControl, { session: chosen })).stop({}, ctx));
	const answerOf = async (response: Response) =>
		((await response.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content;

	it("drops a request queued behind a stopped run, answers unanswered at once, and takes the next", async () => {
		const { again } = await dropsQueued([HOLD, "Ready again."], false, stop);
		assert.equal(again.status, 200);
		assert.equal(await answerOf(again), "Ready again.");
	});

	it("drops a streamed request queued behind a stopped run: the error event, no [DONE]", async () => {
		const { again } = await dropsQueued([HOLD, "Ready again."], true, stop);
		assert.equal(again.status, 200);
		assert.equal(await answerOf(again), "Ready again.");
	});

	// The second generation's tool call is malformed: the test model throws on it, and the run fails.
	const FAILING = [callAnswer("bash", { command: "sleep 3" }), "\u0001call bash {not json", "Fine."];

	it("drops a request queued behind a run that fails", async () => {
		await dropsQueued(FAILING, false);
	});

	it("drops a streamed request queued behind a run that fails", async () => {
		await dropsQueued(FAILING, true);
	});

	it("answers a request queued behind a run that answers normally", async () => {
		const chosen = await session([callAnswer("bash", { command: "sleep 2" }), "Theirs.", "Ours."]);
		await choose(chosen);
		await asOwner(async (ctx) => {
			const send = withTicks(await mainOf(chosen, ctx), "send")!;
			await send.submit({ parts: ["Another task."], whenBusy: "followUp", requestId: uuidv7() }, ctx);
		});
		await viewOf(chosen, (view) => view.entries.some((entry) => entry.kind === "pi.assistant"));
		const response = await post("And mine?");
		assert.equal(response.status, 200);
		assert.equal(await answerOf(response), "Ours.");
	});

	it("streams the answer: a role chunk, deltas that join to it, a stop chunk and [DONE]", async () => {
		await choose(await session(["Hello there, streamed."]));
		const response = await stream("Hi?");
		assert.equal(response.status, 200);
		assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
		const { all, chunks, content } = await streamOf(response);
		assert.equal(content, "Hello there, streamed.");
		assert.deepEqual(chunks[0]?.choices?.[0]?.delta, { role: "assistant", content: "" });
		for (const chunk of chunks) assert.equal((chunk as { object?: string }).object, "chat.completion.chunk");
		assert.equal(chunks.at(-1)?.choices?.[0]?.finish_reason, "stop");
		assert.equal(all.at(-1)?.data, "[DONE]");
	});

	it("says a command runs, never its arguments or output, in lines the status schema takes", async () => {
		await choose(await session([callAnswer("bash", { command: "sleep 2; echo HIDDEN-OUTPUT" }), "Finished."]));
		const { all, content, statuses } = await streamOf(await stream("Run it."));
		assert.equal(content, "Finished.");
		const schema = await protocolFile<object>("schemas/status.schema.json");
		for (const data of statuses) assert.equal(schemaError(schema, JSON.parse(data)), undefined, data);
		assert.ok(statuses.includes(JSON.stringify({ text: "Running a command" })), statuses.join());
		for (const event of all) assert.ok(!/sleep|HIDDEN/.test(event.data), event.data);
	});

	it("streams nothing of another run's answer", async () => {
		const chosen = await session([callAnswer("bash", { command: "sleep 2" }), "Theirs.", "Ours."]);
		await choose(chosen);
		await asOwner(async (ctx) => {
			const send = withTicks(await mainOf(chosen, ctx), "send")!;
			await send.submit({ parts: ["Another task."], whenBusy: "followUp", requestId: uuidv7() }, ctx);
		});
		await viewOf(chosen, (view) => view.entries.some((entry) => entry.kind === "pi.assistant"));
		const { content, all } = await streamOf(await stream("And mine?"));
		assert.equal(content, "Ours.");
		assert.equal(all.at(-1)?.data, "[DONE]");
	});

	it("ends a stream whose run was stopped with the error body and no [DONE]", async () => {
		const chosen = await session([HOLD, "Ready again."]);
		await choose(chosen);
		const response = await stream("Hold on.");
		assert.equal(response.status, 200);
		await viewOf(chosen, (view) => view.entries.some((entry) => entry.kind === "pi.assistant"));
		await asServer(async (ctx) => (await ctx.get(SessionControl, { session: chosen })).stop({}, ctx));
		const { all } = await streamOf(response);
		assert.notEqual(all.at(-1)?.data, "[DONE]");
		const last = JSON.parse(all.at(-1)!.data) as { error: { message: string; type: string; code: string } };
		assert.deepEqual(Object.keys(last.error).sort(), ["code", "message", "type"]);
		assert.equal(last.error.code, "unanswered");
		assert.equal((await post("Again?")).status, 200);
	});

	it("stops the run and lets go when a stream is closed", async () => {
		const chosen = await session([HOLD, "Ready again."]);
		await choose(chosen);
		const closing = new AbortController();
		const response = await stream("Work on it.", closing.signal);
		for await (const event of events(response)) if (event.data.includes("Running a command")) break;
		closing.abort();
		const closed = Date.now();
		let again: Response | undefined;
		await eventually(async () => {
			again = await post("Again?");
			return again.status !== 409;
		}, "the stream let go");
		assert.equal(again?.status, 200);
		assert.ok(Date.now() - closed < 30_000, "the held run was stopped");
	});

	it("refuses a stream as a request: a wrong key 401, a busy one 409, before any event", async () => {
		const chosen = await session([HOLD, "Ready again."]);
		await choose(chosen);
		const wrong = await post("Hi", { authorization: "Bearer wrong" }, undefined, true);
		assert.equal(wrong.status, 401);
		assert.equal(((await wrong.json()) as { error: { code: string } }).error.code, "invalid_api_key");
		const closing = new AbortController();
		const first = stream("Hold on.", closing.signal);
		first.catch(() => {});
		await viewOf(chosen, (view) => view.entries.some((entry) => entry.kind === "pi.assistant"));
		const busy = await stream("And this?");
		assert.equal(busy.status, 409);
		assert.equal(((await busy.json()) as { error: { code: string } }).error.code, "busy");
		closing.abort();
		await eventually(async () => (await post("Again?")).status === 200, "the first stream let go");
	});

	it("answers discovery with the protocol version for the key alone", async () => {
		await choose(await session(["Never."]));
		const at = url.replace(/chat\/completions$/, "converse");
		const response = await fetch(at, { headers: { authorization: `Bearer ${KEY}` } });
		assert.equal(response.status, 200);
		const body = await response.json();
		assert.deepEqual(body, { version: 1 });
		assert.equal(schemaError(await protocolFile<object>("schemas/discovery.schema.json"), body), undefined);
		assert.equal((await fetch(at, { headers: { authorization: "Bearer wrong" } })).status, 401);
		assert.equal((await fetch(at)).status, 401);
	});

	describe("choices", () => {
		const choicesUrl = () => url.replace(/chat\/completions$/, "converse/choices");
		const made = new Map<string, WorkspaceId>();
		let hidden: WorkspaceId;
		const LONG = "A project name of forty-one code points!!";

		before(async () => {
			for (let at = 1; at <= 13; at++) {
				const name = `Project ${String(at).padStart(2, "0")}`;
				made.set(name, await project(name));
			}
			await project(LONG, made.get("Project 01"));
			hidden = await project("A private project", undefined, true);
		});

		it("lists the first 12 projects that are not Private, sorted by name, and counts the rest", async () => {
			assert.equal([...LONG].length, 41);
			await choose(await session(["Never."]));
			const response = await fetch(choicesUrl(), { headers: { authorization: `Bearer ${KEY}` } });
			assert.equal(response.status, 200);
			const body = (await response.json()) as { choices: { id: WorkspaceId; label: string }[]; omitted: number };
			assert.equal(schemaError(await protocolFile<object>("schemas/choices.schema.json"), body), undefined);
			const names = ["Home", ...Array.from({ length: 11 }, (_, at) => `Project ${String(at + 1).padStart(2, "0")}`)];
			assert.deepEqual(
				body.choices.map((choice) => choice.label),
				names,
			);
			for (const choice of body.choices)
				assert.equal(choice.id, choice.label === "Home" ? home : made.get(choice.label));
			assert.ok(!body.choices.some((choice) => choice.id === hidden));
			// Project 12, Project 13 and the long name; never the Private one.
			assert.equal(body.omitted, 3);
		});

		it("refuses no key and a wrong key with 401", async () => {
			await choose(await session(["Never."]));
			assert.equal((await fetch(choicesUrl())).status, 401);
			assert.equal((await fetch(choicesUrl(), { headers: { authorization: "Bearer wrong" } })).status, 401);
		});

		it("adds the picked project's line for a listed choice only, in the same session", async () => {
			const chosen = await session(["One.", "Two.", "Three."]);
			await choose(chosen);
			const line = 'The user picked the project "Project 01".';
			const withChoice = (text: string, choice: string) => post(text, undefined, undefined, undefined, choice);
			assert.equal((await withChoice("First?", made.get("Project 01")!)).status, 200);
			assert.equal((await withChoice("Second?", "no-such-project")).status, 200);
			assert.equal((await withChoice("Third?", hidden)).status, 200);
			const isInput = (entry: EntryRecord) => entry.kind === "pi.harness.input";
			const view = await viewOf(chosen, (now) => now.entries.filter(isInput).length === 3);
			const inputs = view.entries.filter(isInput).map(textOf);
			assert.ok(inputs[0]!.endsWith(`${SPOKEN}\n${line}\n\nFirst?`), inputs[0]);
			assert.ok(inputs[1]!.endsWith(`${SPOKEN}\n\nSecond?`), inputs[1]);
			assert.ok(inputs[2]!.endsWith(`${SPOKEN}\n\nThird?`), inputs[2]);
			for (const input of inputs) assert.ok(!input!.includes("private project"), input);
		});
	});
});

/** An entry's text: its message's text parts, joined. */
function textOf(entry: EntryRecord): string | undefined {
	const message = entry.model?.[0];
	if (message === undefined || message.role === "toolResult") return undefined;
	const { content } = message;
	return typeof content === "string"
		? content
		: content.map((part) => (part.type === "text" ? part.text : "")).join("");
}
