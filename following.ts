// What one streamed Converse request's run said and runs, recorded from the main conversation's views. Only the run that
// holds the request's submission counts (`pi.live`'s run lists it among its inputs): another run's words never reach
// the stream. Recording is synchronous and calls nothing, as an observer's `advance` must (Durable §9.1).
import { INPUT_ENTRY } from "@earendil-works/pi-roam/v1/harness";
import type { ConversationView, LiveState, SubmissionId } from "@earendil-works/pi-roam/v1/worker";

/** The kind of `pi.live`, the conversation's run state. */
const LIVE = "pi.live";

export class Following {
	/** Each finished message's text of the run, in order. */
	#messages: string[] = [];
	/** The message the model is writing now (its throttled partial). */
	#partial = "";
	/** The text handed out so far: a prefix of what the run said. */
	#told = "";
	#ours = false;
	#seen = new Set<unknown>();
	/** The run's running tools, by name. */
	tools: string[] = [];
	/** Whether the run that held the submission ended, or the submission settled. */
	settled = false;
	/** Called after each change, outside nothing: it must only wake a waiter. */
	changed: () => void = () => {};

	readonly id: SubmissionId;

	constructor(id: SubmissionId) {
		this.id = id;
	}

	/** Records `view`, a new revision of the conversation. */
	record(view: ConversationView): void {
		if (this.settled) return;
		const live = view.docs[LIVE] as Readonly<LiveState> | undefined;
		const ours = live?.run?.inputs.includes(this.id) === true;
		const starting = ours && !this.#ours;
		if (!ours && !this.#ours) {
			for (const entry of view.entries) this.#seen.add(entry.id);
			return;
		}
		// The commit that starts the run places its input: what comes before it is an earlier run's.
		const input = starting ? view.entries.findLastIndex((entry) => entry.kind === INPUT_ENTRY) : -1;
		view.entries.forEach((entry, at) => {
			if (this.#seen.has(entry.id)) return;
			this.#seen.add(entry.id);
			if (at <= input || entry.kind !== "pi.assistant") return;
			const text = textOf(entry.model?.[0]);
			if (text !== "") this.#messages.push(text);
		});
		this.#partial = ours ? textOf(live?.generation?.message) : "";
		this.tools = ours ? (live?.tools ?? []).filter((tool) => tool.status === "running").map((tool) => tool.name) : [];
		if (this.#ours && !ours) this.settled = true;
		this.#ours = ours;
		this.changed();
	}

	/** The run's submission settled (its run may have gone unseen). */
	settle(): void {
		this.settled = true;
		this.tools = [];
		this.changed();
	}

	/** What the run said since the last `take`, and the latest message's text told so far. */
	take(): { text: string; current: string } {
		const said = [...this.#messages, this.#partial].filter((text) => text !== "");
		const all = said.join("\n\n");
		// A retried generation may say otherwise than its partial did: nothing more until it says more than was told.
		const text = all.startsWith(this.#told) ? all.slice(this.#told.length) : "";
		if (text !== "") this.#told = all;
		const start = all.length - (said.at(-1)?.length ?? 0);
		const along = all.startsWith(this.#told) && this.#told.length > start;
		return { text, current: along ? this.#told.slice(start) : "" };
	}
}

/** A message's text parts, joined; no thinking, no tool calls. */
function textOf(message: unknown): string {
	const content = (message as { role?: string; content?: unknown } | undefined)?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
		.join("");
}
