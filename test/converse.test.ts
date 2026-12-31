// Converse's chat endpoint on Pi Roam's testing server, with real session workers and the test model: the key, the
// settings, the answer to that very request, one request at a time, and a closed request cancelled (a running one
// stopped, a queued one withdrawn while the run under way goes on).
import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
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
import { AgentConversation, AgentKind, SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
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

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const KEY = "test-key-0123456789";
/** A bash call that holds a run far longer than any case waits. */
const HOLD = callAnswer("bash", { command: "sleep 60" });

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
	) =>
		fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json", ...headers },
			body: JSON.stringify({ model: "pi", messages: [{ role: "user", content: text }] }),
			...(signal === undefined ? {} : { signal }),
		});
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

	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "voice-converse-"));
		process.env.PI_VOICE_MODE_DIR = dir;
		// The plugin's own files, out of the repository: its build refuses Pi Roam's files inside the plugin's folder.
		const plugin = join(dir, "mark-voice");
		const skip = new Set(["node_modules", ".git", "test"]);
		await cp(ROOT, plugin, { recursive: true, filter: (from) => !skip.has(from.slice(ROOT.length).split("/")[0]!) });
		t = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
		owner = await machineOwner(t, context);
		url = `http://127.0.0.1:${t.port}/x/mark.voice/v1/chat/completions`;
		home = await asServer(async (ctx) => {
			const things = await ctx.get(Things, {});
			const by = { kind: "person", person: owner.person } as const;
			const input = { workspace: await things.pi({}, ctx), name: "Home", input: { folder: ids.folder(dir) }, by };
			return (await makeWorkspace(things, Project, input, ctx)).workspace;
		});
	});
	after(async () => {
		try {
			await t?.close(context);
		} finally {
			await rm(dir, { recursive: true, force: true });
			delete process.env.PI_VOICE_MODE_DIR;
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
