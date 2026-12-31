// Converse's news on Pi Roam's testing server, with real session workers and the test model: an unprompted answer
// delivered as a `converse.news` event of the protocol's shape, delivered again on a new connection until acknowledged
// by its path (204 each time, also for an unknown id; the old route gone), no news for a Converse request or a person's
// input, catch-up after a restart, the key on both routes, and the system prompt's line.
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
	ids,
	owner as machineOwner,
	type PagePerson,
	TEST_MODEL_PROVIDER,
	type TestServer,
	testModelProvider,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";
import { NEWS_LINE } from "../news.ts";
import { protocolFile, schemaError } from "./schema.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const KEY = "test-key-0123456789";
const AUTH = { authorization: `Bearer ${KEY}` };

type News = { id: string; headline: string; result: string; source: string; urgent: boolean };

describe("Converse's news", () => {
	let t: TestServer;
	let owner: PagePerson;
	let home: WorkspaceId;
	let dir: string;
	const base = () => `http://127.0.0.1:${t.port}/x/mark.voice/v1`;
	const choose = (session: SessionId) =>
		writeFile(join(dir, ".env"), `CONVERSE_KEY=${KEY}\nCONVERSE_SESSION=${session}\n`);
	const asServer = <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) => t.host.root(fn, context);
	const asOwner = async <T>(fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>) =>
		(await t.client(owner, context)).root(fn, context);
	const ack = (id: string) =>
		fetch(`${base()}/converse/events/${encodeURIComponent(id)}/ack`, { method: "POST", headers: AUTH });

	/** A session in Home whose model answers `script` in turn (the last repeating). */
	async function session(script: string[]): Promise<SessionId> {
		const provider = await testModelProvider(t, { workspace: home, by: owner, script }, context);
		const model = { provider, model: ids.model("faux-1"), thinking: "off" } as const;
		return asServer(async (ctx) => {
			const things = await ctx.get(Things, {});
			const by = { kind: "person", person: owner.person } as const;
			const input = { workspace: home, name: "News", input: { model }, by };
			return sessionOf((await makeWorkspace(things, SessionWorkspace, input, ctx)).workspace);
		});
	}

	/** `of`'s main conversation as the owner holds it. */
	async function mainOf(of: SessionId, ctx: Ctx<PiRoamPrincipal>) {
		const things = await ctx.get(ThingsList, { workspace: of, kind: AgentKind.name, from: "" });
		const [row] = (await until(things.list, (list) => list.rows.length > 0, within("the agent's row", ctx))).rows;
		const agent = await ctx.get(AgentKind.contract, { workspace: of, thing: idOf(AgentKind, row!)! });
		const main = (await until(agent.main, (key) => key !== null, within("the main conversation", ctx)))!;
		return ctx.get(AgentConversation, { session: of, conversation: main });
	}

	/** `of`'s main conversation once `count` assistant entries have no tool call. */
	function answered(of: SessionId, count: number): Promise<ConversationView> {
		return asOwner(async (ctx) => {
			const read = withTicks(await mainOf(of, ctx), "read")!;
			const done = (view: unknown) =>
				view !== null &&
				(view as ConversationView).entries.filter((entry) => entry.kind === "pi.assistant").length >= count;
			return (await until(read.view, done, within("the answers", ctx))) as ConversationView;
		});
	}

	/** An input from another plugin's server code, as a report nobody asked for through Converse. */
	const report = (to: SessionId, text: string) =>
		asServer(async (ctx) =>
			(await ctx.get(SessionControl, { session: to })).send(
				{ text, author: { kind: "plugin", plugin: "test", name: "Reports" } as never, requestId: uuidv7() },
				ctx,
			),
		);

	/** The news a new connection sends until `done` holds for it (asked again at each keepalive), then closed. */
	async function stream(done: (news: News[], quiet: boolean) => boolean): Promise<News[]> {
		const closing = new AbortController();
		const response = await fetch(`${base()}/converse/events`, { headers: AUTH, signal: closing.signal });
		assert.equal(response.status, 200);
		assert.match(response.headers.get("content-type") ?? "", /^text\/event-stream/);
		const news: News[] = [];
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			for await (const piece of response.body!) {
				buffer += decoder.decode(piece, { stream: true });
				for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
					const block = buffer.slice(0, end);
					buffer = buffer.slice(end + 2);
					if (/^event: converse\.news$/m.test(block)) news.push(JSON.parse(/^data: (.*)$/m.exec(block)![1]!));
					if (done(news, block.startsWith(": keepalive"))) return news;
				}
			}
		} finally {
			closing.abort();
		}
		return assert.fail("the stream ended");
	}
	const quietly = () => stream((_news, quiet) => quiet);
	const storedNews = async () => JSON.parse(await readFile(join(dir, "news.json"), "utf8"));

	before(async () => {
		dir = await mkdtemp(join(tmpdir(), "voice-news-"));
		process.env.PI_VOICE_MODE_DIR = dir;
		const plugin = join(dir, "mark-voice");
		const skip = new Set(["node_modules", ".git", "test"]);
		await cp(ROOT, plugin, { recursive: true, filter: (from) => !skip.has(from.slice(ROOT.length).split("/")[0]!) });
		t = await testServer({ plugins: [plugin, TEST_MODEL_PROVIDER] }, context);
		owner = await machineOwner(t, context);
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

	it("delivers an unprompted answer as news, again on a new connection until acknowledged", async () => {
		const chosen = await session(["URGENT: Build finished\n\nAll 12 tests pass."]);
		await choose(chosen);
		await report(chosen, "The build is done.");
		const [first] = await stream((news) => news.length > 0);
		const expected = { headline: "Build finished", result: "All 12 tests pass.", source: "agent", urgent: true };
		assert.deepEqual({ ...first, id: undefined }, { id: undefined, ...expected });
		assert.match(first!.id, new RegExp(`^${chosen}:\\d+$`));
		assert.equal(schemaError(await protocolFile<object>("schemas/news.schema.json"), first), undefined);
		assert.deepEqual(await quietly(), [first]);
		for (let time = 0; time < 2; time++) {
			const acked = await ack(first!.id);
			assert.equal(acked.status, 204);
			assert.equal(await acked.text(), "");
		}
		assert.deepEqual(await quietly(), []);
		assert.deepEqual(await quietly(), []);
		assert.deepEqual((await storedNews()).items, []);
		assert.equal((await ack("nope")).status, 204);
		const old = await fetch(`${base()}/converse/events/ack`, {
			method: "POST",
			headers: { ...AUTH, "content-type": "application/json" },
			body: JSON.stringify({ id: first!.id }),
		});
		assert.equal(old.status, 404);
	});

	it("gives no news for a Converse request or a person's input", async () => {
		const chosen = await session(["To Converse.", "To the owner.", "Reported\n\nDone."]);
		await choose(chosen);
		const chat = await fetch(`${base()}/chat/completions`, {
			method: "POST",
			headers: { ...AUTH, "content-type": "application/json" },
			body: JSON.stringify({ model: "pi", messages: [{ role: "user", content: "Hi?" }] }),
		});
		assert.equal(chat.status, 200);
		await asOwner(async (ctx) => {
			const send = withTicks(await mainOf(chosen, ctx), "send")!;
			await send.submit({ parts: ["Hello?"], whenBusy: "followUp", requestId: uuidv7() }, ctx);
		});
		await answered(chosen, 2);
		await report(chosen, "Report, please.");
		const news = await stream((items, quiet) => quiet && items.length > 0);
		assert.deepEqual(
			news.map((item) => [item.headline, item.result]),
			[["Reported", "Done."]],
		);
		assert.deepEqual(
			(await storedNews()).items.map((item: News) => item.headline),
			["Reported"],
		);
	});

	it("catches up after a restart from the stored cursor, never with answers from before configuring", async () => {
		const chosen = await session(["Before configuring.", "First\n\nOne.", "Second\n\nTwo."]);
		await report(chosen, "Too early.");
		await answered(chosen, 1);
		await choose(chosen);
		assert.deepEqual(await quietly(), []);
		await report(chosen, "One.");
		await answered(chosen, 2);
		await report(chosen, "Two.");
		const news = await stream((items) => items.length === 2);
		assert.deepEqual(
			news.map((item) => item.headline),
			["First", "Second"],
		);
		// As if the worker stopped before it stored the second: the cursor at the first's answer, nothing waiting.
		const last = Number(news[0]!.id.split(":").at(-1));
		await writeFile(join(dir, "news.json"), JSON.stringify({ session: chosen, last, items: [] }));
		t = await t.restart(context);
		owner = await machineOwner(t, context);
		const again = await stream((items, quiet) => quiet && items.length > 0);
		assert.deepEqual(
			again.map((item) => [item.id, item.headline]),
			[[news[1]!.id, "Second"]],
		);
	});

	it("refuses both routes without the key", async () => {
		await choose(await session(["Never."]));
		assert.equal((await fetch(`${base()}/converse/events`)).status, 401);
		assert.equal((await fetch(`${base()}/converse/events/x/ack`, { method: "POST" })).status, 401);
	});

	it("tells the configured session's main agent to begin a report with a headline, and no other session", async () => {
		const chosen = await session(["Noted."]);
		const other = await session(["Noted."]);
		await choose(chosen);
		await report(chosen, "Hello.");
		await report(other, "Hello.");
		const prompt = async (of: SessionId) => JSON.stringify((await answered(of, 1)).entries);
		assert.ok((await prompt(chosen)).includes(NEWS_LINE));
		assert.ok(!(await prompt(other)).includes(NEWS_LINE));
	});
});
