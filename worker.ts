// The worker half of Converse: submits one spoken turn to the session's main conversation through the harness's one
// way to start work, waits on that submission, and answers the text of its answer entry. The server alone calls it.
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
	until,
} from "@earendil-works/pi-roam/v1";
import type { SubmissionId } from "@earendil-works/pi-roam/v1/worker";
import { type OpenHarness, SessionHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ConverseTurn } from "./contract.ts";
import { voicePlugin } from "./plugin.ts";

const AUTHOR = { kind: "plugin", plugin: voicePlugin.name, name: "Converse" } as const;

/**
 * Each request's submission until it settles, for this worker's one session: a cancel finds it also after the asking
 * call went, which drops the object that asked.
 */
const pending = new Map<string, SubmissionId>();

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
				ask: async ({ text, requestId }, ctx) => {
					const opened = await open(ctx);
					const input = {
						text,
						requestId: `converse:${requestId}`,
						author: AUTHOR,
						whenBusy: "followUp",
					} as const;
					const id = await opened.submit(undefined, input, ctx);
					pending.set(requestId, id);
					const submission = (await opened.durable.submission(id, ctx))!;
					void submission.wait(BACKGROUND_CONTEXT).then(
						() => pending.delete(requestId),
						() => pending.delete(requestId),
					);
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

const SERVER: Admission<Record<string, never>> = allow({});
const NOT_SERVER: Admission<never> = deny("voice: a Converse turn takes the server only");

/** The server alone, which checked the Converse key. */
const serverOnly: Admit<typeof ConverseTurn, PiRoamPrincipal> = (_params, principal) =>
	constant(principal.kind === "server" ? SERVER : NOT_SERVER);
