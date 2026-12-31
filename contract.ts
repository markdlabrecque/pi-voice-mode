// What the page asks the server: a signed-in address for the speech socket; and what the server asks a session's
// worker for Converse. Data only: every facet imports it.
import { arr, bool, method, obj, oneOf, opt, Server, Session, SessionId, str } from "@earendil-works/pi-roam/v1";
import { voicePlugin } from "./plugin.ts";

/** The speech service, as any signed-in person reaches it. */
export const Speech = voicePlugin.remote("speech", {
	version: 1,
	params: {},
	hostAddress: () => Server(),
	admission: obj({}),
	state: {},
	methods: {
		/** A path for one WebSocket to the speech service: single use, within a minute, the caller's sign-in. */
		address: method(obj({}), str()),
	},
});

/**
 * One Converse turn on a session's worker, for the server alone: `ask` submits `text` to the main conversation and
 * waits for the answer to that very submission; `cancel` withdraws it while queued, else says it is `placed` (a run
 * holds it, which the server then stops). With `stream`, the worker follows the run that holds the submission, and
 * `follow` reports what it said and runs since the last `follow`: `text`, the new answer text (`current` the latest
 * message's text told so far), and the names of its running tools; `following` until it settles, then `done` once;
 * `unknown` for no such request.
 */
export const ConverseTurn = voicePlugin.remote("converse", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		ask: method(
			obj({ text: str(), requestId: str(), stream: opt(bool()) }),
			// `placed`: the message reached the conversation, so the session has it, whatever came of the run.
			obj({ outcome: oneOf("answered", "unanswered"), text: str(), placed: bool() }),
		),
		follow: method(
			obj({ requestId: str() }),
			obj({ state: oneOf("following", "done", "unknown"), text: str(), current: str(), tools: arr(str()) }),
		),
		cancel: method(obj({ requestId: str() }), obj({ placed: bool() })),
	},
});

/** One news item: what the session's agent reported on its own (`news.ts`). */
const NewsItem = obj({ id: str(), headline: str(), result: str(), urgent: bool() });

/**
 * The configured session's news on its worker, for the server alone: `pending` answers the stored items at once when
 * one is not in `seen`, else after waiting up to about 2 s for one; `ack` drops item `id`, saying whether it was there.
 */
export const ConverseNews = voicePlugin.remote("news", {
	version: 1,
	params: { session: SessionId },
	hostAddress: ({ session }) => Session({ session }),
	admission: obj({}),
	methods: {
		pending: method(obj({ seen: arr(str()) }), obj({ items: arr(NewsItem) })),
		ack: method(obj({ id: str() }), obj({ found: bool() })),
	},
});
