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
			obj({ outcome: oneOf("answered", "unanswered"), text: str() }),
		),
		follow: method(
			obj({ requestId: str() }),
			obj({ state: oneOf("following", "done", "unknown"), text: str(), current: str(), tools: arr(str()) }),
		),
		cancel: method(obj({ requestId: str() }), obj({ placed: bool() })),
	},
});
