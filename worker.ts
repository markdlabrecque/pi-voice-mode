// The worker half of Converse: submits one spoken turn to the session's main conversation through the harness's one
// way to start work, waits on that submission, and answers the text of its answer entry. The server alone calls it.
// A streamed request's run is followed through Durable's view of the conversation, as the sessions plugin's reporter
// follows it: the observer only records, and `follow` hands out what it recorded.
import {
	type Admission,
	type Admit,
	allow,
	BACKGROUND_CONTEXT,
	type Context,
	constant,
	defineFacet,
	deny,
	forbidden,
	type PiRoamPrincipal,
	reportError,
	until,
} from "@earendil-works/pi-roam/v1";
import type { SubmissionId } from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ConverseTurn } from "./contract.ts";
import { Following } from "./following.ts";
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

export default defineFacet((host) => {
	host.serve(
		ConverseTurn,
		(_params, _principal, _admitted, self) => {
			const harness = self.registry(SessionHarness);
			const open = async (ctx: Context): Promise<OpenHarness> => {
				const opened = (await until(harness, (value) => value !== undefined, ctx))!;
				if (opened.closing) throw forbidden("voice: this session's work ended");
				return opened;
			};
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
					if (stream === true) await follow(opened, requestId, id, ctx);
					const submission = (await opened.durable.submission(id, ctx))!;
					const release = () => {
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
});

/** Waits `ms`, less when `ctx` is cancelled. */
function sleep(ctx: Context, ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		const stop = () => {
			clearTimeout(timer);
			resolve();
		};
		ctx.abortSignal?.addEventListener("abort", stop, { once: true });
	});
}

const SERVER: Admission<Record<string, never>> = allow({});
const NOT_SERVER: Admission<never> = deny("voice: a Converse turn takes the server only");

/** The server alone, which checked the Converse key. */
const serverOnly: Admit<typeof ConverseTurn, PiRoamPrincipal> = (_params, principal) =>
	constant(principal.kind === "server" ? SERVER : NOT_SERVER);
