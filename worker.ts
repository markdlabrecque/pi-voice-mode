// The worker half of Converse: submits one spoken turn to the session's main conversation through the harness's one
// way to start work, waits on that submission, and answers the text of its answer entry. The server alone calls it.
// A streamed request's run is followed through Durable's view of the conversation, as the sessions plugin's reporter
// follows it: the observer only records, and `follow` hands out what it recorded.
// A request still queued once its conversation goes idle was left with nothing to start it, as a Stop or a failed run
// leaves a plugin's input queued: it is withdrawn (`dropWhenStranded`), and so answered unanswered at once.
// The configured session's worker also keeps its news (`news.ts`): each unprompted final answer of the main
// conversation, as each run ends (`onRunEnd`) and, from the stored cursor, once the worker starts (catch-up). It adds
// the headline instruction to the main conversation's system prompt, and serves `ConverseNews` to the server.
import {
	type Admission,
	type Admit,
	allow,
	BACKGROUND_CONTEXT,
	type Context,
	constant,
	contribute,
	defineFacet,
	deny,
	forbidden,
	type NativeWatchable,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
	until,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import { conversationId, conversationKey, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import {
	type ConversationId,
	type Cursor,
	defineExtension,
	type EntryId,
	type EntryRecord,
	GenerationTask,
	hook,
	type Page,
	type SubmissionId,
	section,
	WorkerRuntime,
} from "@earendil-works/pi-roam/v1/worker";
import {
	HarnessPlugins,
	type OpenHarness,
	SessionHarness,
	SessionSettings,
} from "@earendil-works/pi-roam/v1/worker/harness";
import { ConverseNews, ConverseTurn } from "./contract.ts";
import { Following } from "./following.ts";
import { isNews, NEWS_LINE, NewsStore, newsOf, settingsSession } from "./news.ts";
import { voicePlugin } from "./plugin.ts";

const AUTHOR = { kind: "plugin", plugin: voicePlugin.name, name: "Converse" } as const;

/**
 * Each request's submission until it settles, for this worker's one session: a cancel finds it also after the asking
 * call went, which drops the object that asked.
 */
const pending = new Map<string, SubmissionId>();

/** Each streamed request's run as followed, until its end was handed out or nobody asked for a while. */
const followed = new Map<string, { following: Following; detach: () => void }>();

/** How long `follow` waits for news; how long a settled request is kept for its last `follow`. */
const FOLLOW_WAIT_MS = 2_000;
const KEEP_MS = 60_000;

/** Stops following request `requestId`. */
function unfollow(requestId: string): void {
	followed.get(requestId)?.detach();
	followed.delete(requestId);
}

/** Follows the run that holds submission `id` of request `requestId` in `opened`'s conversation; never throws. */
async function follow(opened: OpenHarness, requestId: string, id: SubmissionId, ctx: Context): Promise<void> {
	const following = new Following(id);
	let detached = false;
	let detach = () => {
		detached = true;
	};
	followed.set(requestId, { following, detach: () => detach() });
	try {
		const { conversationId } = await (await opened.durable.submission(id, ctx))!.status(ctx);
		let advanced = false;
		const watched = await opened.durable.observeConversation(
			conversationId,
			{
				advance: (call) => {
					if (call.kind !== "value" || detached) return;
					advanced = true;
					following.record(call.value);
				},
				end: () => following.settle(),
			},
			BACKGROUND_CONTEXT,
			// The newest entry is all it reads: a window of one, two before the splice.
			{ min: 1, max: 2 },
		);
		if (detached) return watched.detach();
		detach = () => {
			detached = true;
			watched.detach();
		};
		if (!advanced) following.record(watched.value);
	} catch (error) {
		reportError("voice: a Converse request's run could not be followed", error, BACKGROUND_CONTEXT);
	}
}

/**
 * Withdraws submission `id` once its conversation is idle, if it is still queued then. An idle conversation never holds
 * a queued input about to start: idle input is placed at once, and a pending boundary is itself a live task. So idle
 * and still queued means the run ahead ended (a Stop, a failure, after-answer work cut off, or a request that came
 * while a stopped run wound down) and left nothing to start it. An answered run, a handoff or a reset starts the next
 * run in the same commit, so the conversation is never idle between and the request is answered as before. Should a
 * new input place ours first, `abortSubmission` ends harmlessly in `already_placed`.
 */
async function dropWhenStranded(opened: OpenHarness, id: SubmissionId, ctx: Context): Promise<void> {
	const submission = (await opened.durable.submission(id, ctx))!;
	const { conversationId } = await submission.status(ctx);
	const conversation = await opened.durable.conversation(conversationId, ctx);
	if (conversation === undefined) return;
	await conversation.waitForIdle(ctx);
	if ((await submission.status(ctx)).status === "queued")
		await opened.durable.abortSubmission(id, ctx, conversationId);
}

/** The open harness of `harness`, once open; refused once the session's work ended. */
async function openOf(harness: NativeWatchable<OpenHarness | undefined>, ctx: Context): Promise<OpenHarness> {
	const opened = (await until(harness, (value) => value !== undefined, ctx))!;
	if (opened.closing) throw forbidden("voice: this session's work ended");
	return opened;
}

export default defineFacet((host) => {
	host.serve(
		ConverseTurn,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const open = (ctx: Context) => openOf(harness, ctx);
			return {
				ask: async ({ text, requestId, stream }, ctx) => {
					const opened = await open(ctx);
					const input = {
						text,
						requestId: `converse:${requestId}`,
						author: AUTHOR,
						whenBusy: "followUp",
					} as const;
					const id = await opened.submit(undefined, input, ctx);
					pending.set(requestId, id);
					const { context: watch, cancel } = withCancel(BACKGROUND_CONTEXT);
					void dropWhenStranded(opened, id, watch).catch((error) => {
						if (watch.abortSignal?.aborted !== true)
							reportError("voice: a stranded Converse request was not dropped", error, BACKGROUND_CONTEXT);
					});
					if (stream === true) await follow(opened, requestId, id, ctx);
					const submission = (await opened.durable.submission(id, ctx))!;
					const release = () => {
						cancel();
						pending.delete(requestId);
						followed.get(requestId)?.following.settle();
						setTimeout(() => unfollow(requestId), KEEP_MS).unref();
					};
					void submission.wait(BACKGROUND_CONTEXT).then(release, release);
					const settled = await submission.wait(ctx);
					if (settled.status !== "done" || settled.answer === undefined)
						return { outcome: "unanswered", text: "" };
					const answer = settled.answer;
					const entry = await opened.durable.commit((tx) => tx.entry(answer), ctx);
					const message = entry?.model?.[0];
					const words =
						message?.role === "assistant"
							? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("")
							: "";
					return words.trim() === "" ? { outcome: "unanswered", text: "" } : { outcome: "answered", text: words };
				},
				follow: async ({ requestId }, ctx) => {
					const found = followed.get(requestId)?.following;
					if (found === undefined) {
						await sleep(ctx, 500);
						return { state: "unknown", text: "", current: "", tools: [] };
					}
					let { text, current } = found.take();
					if (text === "" && !found.settled) {
						await new Promise<void>((resolve) => {
							const timer = setTimeout(done, FOLLOW_WAIT_MS);
							const signal = ctx.abortSignal;
							function done() {
								clearTimeout(timer);
								signal?.removeEventListener("abort", done);
								found!.changed = () => {};
								resolve();
							}
							found!.changed = done;
							signal?.addEventListener("abort", done, { once: true });
						});
						({ text, current } = found.take());
					}
					if (!found.settled) return { state: "following", text, current, tools: found.tools };
					unfollow(requestId);
					return { state: "done", text, current, tools: [] };
				},
				cancel: async ({ requestId }, ctx) => {
					const id = pending.get(requestId);
					if (id === undefined) return { placed: false };
					const result = await (await open(ctx)).durable.abortSubmission(id, ctx);
					return { placed: result === "already_placed" };
				},
			};
		},
		{ admit: serverOnly },
	);
	host.serve(
		ConverseNews,
		({ session }, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const settings = self.registry(SessionSettings);
			const ready = async (ctx: Context) => {
				const opened = await openOf(harness, ctx);
				const now = (await until(settings, (value) => value !== undefined && value !== null, ctx))!;
				if (now.known) await caughtUp(() => catchUp(opened, session, conversationId(now.main), "newest", ctx));
				return new NewsStore(session);
			};
			return {
				pending: async ({ seen }, ctx) => {
					const store = await ready(ctx);
					const items = async () => (await store.load())?.items ?? [];
					const now = await items();
					if (now.some((item) => !seen.includes(item.id))) return { items: now };
					await sleep(ctx, FOLLOW_WAIT_MS, true);
					return { items: await items() };
				},
				ack: async ({ id }, ctx) => ({ found: await (await ready(ctx)).ack(id) }),
			};
		},
		{ admit: serverOnly },
	);
	contribute(host, voicePlugin.id("news-watch"), (part) => {
		const settings = part.registry(SessionSettings);
		const harness = part.registry(SessionHarness);
		const session = part.registry(WorkerRuntime).value.session;
		const isMain = (id: ConversationId) => {
			const now = settings.value;
			return now?.known === true && now.main === conversationKey(id);
		};
		part.contribute(HarnessPlugins, [
			defineExtension({
				name: voicePlugin.id("news-watch"),
				// Fixed text while given, so the provider's cache keeps it.
				sections: [
					section("converse_news", async ({ conversationId: id }) =>
						isMain(id) && (await settingsSession()) === session ? NEWS_LINE : undefined,
					),
				],
				hooks: [
					hook(GenerationTask, {
						onRunEnd: async (end, api, ctx) => {
							const opened = harness.value;
							if (end.kind !== "answered" || !isMain(api.conversationId) || opened === undefined) return;
							const first = end.first;
							if (!(await caughtUp(() => catchUp(opened, session, api.conversationId, first, ctx)))) return;
							const store = new NewsStore(session);
							const stored = await store.load();
							if (stored === undefined || end.answer <= stored.last) return;
							const query = { minEntryId: end.first, maxEntryId: end.last, order: "ascending" } as const;
							const entries = await everyEntry((cursor) => api.entries(query, 200, cursor, ctx));
							const answer =
								entries.find((entry) => entry.id === end.answer) ?? (await api.entry(end.answer, ctx));
							if (answer !== undefined) await record(store, session, entries.filter(isInput), answer);
						},
					}),
				],
			}),
		]);
		// Catch-up once the harness opens, from a stored cursor only: a store is started by a call or a run's end.
		void until(harness, (value) => value !== undefined && settings.value?.known === true, BACKGROUND_CONTEXT)
			.then((opened) => {
				const now = settings.value;
				if (now?.known)
					return caughtUp(() => catchUp(opened!, session, conversationId(now.main), null, BACKGROUND_CONTEXT));
			})
			.catch((error) => reportError("voice: news catch-up", error, BACKGROUND_CONTEXT));
	});
});

/** Waiters woken when news is added. */
const newsWaiters = new Set<() => void>();

/** The catch-up of this worker, once it ran for the configured session. */
let caught: Promise<boolean> | undefined;

/** `run`'s catch-up, memoised once it ran (answered true); run again after a failure or while not configured. */
function caughtUp(run: () => Promise<boolean>): Promise<boolean> {
	const now = caught ?? run();
	caught = now;
	const drop = () => {
		if (caught === now) caught = undefined;
	};
	now.then((ran) => ran || drop(), drop);
	return now;
}

/**
 * Stores the news of main conversation `main`'s finished runs after the stored cursor; false when `session` is not the
 * configured one. With no store yet, starts one at the newest assistant entry (before entry `start` when a number;
 * none at all for `null`) instead: answers from before Converse was configured are never news.
 */
async function catchUp(
	opened: OpenHarness,
	session: SessionId,
	main: ConversationId,
	start: "newest" | number | null,
	ctx: Context,
): Promise<boolean> {
	if ((await settingsSession()) !== session) return false;
	const store = new NewsStore(session);
	const stored = await store.load();
	const conversation = await opened.durable.conversation(main, ctx);
	if (conversation === undefined || (stored === undefined && start === null)) return false;
	if (stored === undefined) {
		const query = typeof start === "number" ? { maxEntryId: (start - 1) as EntryId } : {};
		const newest = await conversation.entries(query, 200, undefined, ctx);
		await store.start(newest.items.find((entry) => entry.kind === ASSISTANT)?.id ?? 0);
		return true;
	}
	const query = { minEntryId: (stored.last + 1) as EntryId, order: "ascending" } as const;
	const entries = await everyEntry((cursor) => conversation.entries(query, 200, cursor, ctx));
	// Runs split at an input placed after an assistant entry; the last one only once it gave a final answer.
	let inputs: EntryRecord[] = [];
	let answer: EntryRecord | undefined;
	for (const entry of entries) {
		if (isInput(entry)) {
			if (answer !== undefined) await record(store, session, inputs, answer);
			if (answer !== undefined) inputs = [];
			answer = undefined;
			inputs.push(entry);
		} else if (entry.kind === ASSISTANT) answer = entry;
	}
	if (answer !== undefined && finalText(answer) !== undefined) await record(store, session, inputs, answer);
	return true;
}

const ASSISTANT = "pi.assistant";

function isInput(entry: EntryRecord): boolean {
	return inputAuthor(entry) !== undefined;
}

/** Stores the news of `answer` (id `<session>:<entry>`), when it is a final answer of a run with `inputs` that gives news; moves the cursor. */
async function record(store: NewsStore, session: SessionId, inputs: EntryRecord[], answer: EntryRecord) {
	const text = finalText(answer);
	if (text !== undefined && isNews(inputs) && (await store.add(newsOf(`${session}:${answer.id}`, text))))
		for (const wake of newsWaiters) wake();
	await store.setLast(answer.id);
}

/** An assistant entry's words when it is a final answer: no tool call, neither failed nor aborted. */
function finalText(entry: EntryRecord): string | undefined {
	const message = entry.model?.[0];
	if (message?.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") return;
	if (message.content.some((part) => part.type === "toolCall")) return;
	const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
	return text.trim() === "" ? undefined : text;
}

/** Every entry of a scan, page after page. */
async function everyEntry(page: (cursor: Cursor | undefined) => Promise<Page<EntryRecord, Cursor>>) {
	const all: EntryRecord[] = [];
	let cursor: Cursor | undefined;
	do {
		const got = await page(cursor);
		all.push(...got.items);
		cursor = got.next;
	} while (cursor !== undefined);
	return all;
}

/** Waits `ms`, less when `ctx` is cancelled or, with `news`, once news is added. */
function sleep(ctx: Context, ms: number, news = false): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(stop, ms);
		function stop() {
			clearTimeout(timer);
			newsWaiters.delete(stop);
			ctx.abortSignal?.removeEventListener("abort", stop);
			resolve();
		}
		if (news) newsWaiters.add(stop);
		ctx.abortSignal?.addEventListener("abort", stop, { once: true });
	});
}

const SERVER: Admission<Record<string, never>> = allow({});
const NOT_SERVER: Admission<never> = deny("voice: Converse's objects take the server only");

/** The server alone, which checked the Converse key. */
const serverOnly: Admit<typeof ConverseTurn | typeof ConverseNews, PiRoamPrincipal> = (_params, principal) =>
	constant(principal.kind === "server" ? SERVER : NOT_SERVER);
