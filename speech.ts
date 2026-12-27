// What gets read aloud: an agent's Markdown as plain sentences, taken from a conversation view as they are written.
import type { ConversationView } from "@earendil-works/pi-roam/v1/web";

/** The longest piece sent to be spoken at once (the service takes 2000 characters). */
const PIECE_MAX = 400;

/** `markdown` as it is said aloud: no code blocks or tables, links as their words, no formatting marks. */
export function speakable(markdown: string): string {
	return (
		markdown
			// A fence that is still open hides everything after it.
			.replace(/^[ \t]*(```|~~~)[\s\S]*?(^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, "")
			.replace(/^[ \t]*\|.*$/gm, "")
			.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
			.replace(/https?:\/\/\S*[^\s.,;:!?)]/g, "a link")
			.replace(/^[ \t]*(#{1,6}|>|[-*+]|\d+\.)[ \t]+/gm, "")
			.replace(/<[^>\n]*>/g, "")
			.replace(/[*`~]+|(?<!\w)_+|_+(?!\w)/g, "")
	);
}

/** `text` cut into sentences and lines. Unless `complete`, the unfinished last one is left for later. */
export function sentences(text: string, complete: boolean): string[] {
	const parts = text.split(/(?<=[.!?…:])[ \t]+|\n+/);
	// What follows the last break may still grow.
	if (!complete) parts.pop();
	return parts.flatMap(pieces).filter((part) => /[\p{L}\p{N}]/u.test(part));
}

function pieces(sentence: string): string[] {
	const found: string[] = [];
	let rest = sentence.trim();
	while (rest.length > PIECE_MAX) {
		const space = rest.lastIndexOf(" ", PIECE_MAX);
		const cut = space > 0 ? space : PIECE_MAX;
		found.push(rest.slice(0, cut));
		rest = rest.slice(cut).trim();
	}
	found.push(rest);
	return found;
}

type Answer = { readonly at: number; readonly text: string; readonly complete: boolean };

/** The assistant messages a view shows: the committed ones, then the one being written. */
function answers(view: ConversationView): Answer[] {
	const found = new Map<number, Answer>();
	const add = (message: unknown, complete: boolean) => {
		const { role, timestamp, content } = (message ?? {}) as {
			role?: string;
			timestamp?: number;
			content?: readonly { type: string; text?: string }[];
		};
		if (role !== "assistant" || timestamp === undefined || content === undefined || found.has(timestamp)) return;
		const text = content.flatMap((part) => (part.type === "text" ? [part.text ?? ""] : [])).join("\n");
		found.set(timestamp, { at: timestamp, text, complete });
	};
	for (const entry of view.entries) if (entry.kind === "pi.assistant") add(entry.model?.[0], true);
	const live = view.docs["pi.live"] as { generation?: { message?: unknown } } | undefined;
	add(live?.generation?.message, false);
	return [...found.values()];
}

/** Sounds that are not words, as the speech service writes down noise and hesitation. */
const FILLERS = new Set(["ah", "eh", "er", "hm", "hmm", "mm", "mhm", "oh", "uh", "um"]);
/** The words that stop the speech on their own. */
const STOPS = new Set(["cancel", "enough", "pause", "quiet", "stop", "wait"]);

/**
 * What heard `words` are worth: `interrupt` talks over the agent, `aside` is too little for that (one word, often a
 * noise), `noise` is nothing said.
 */
export function heard(words: string): "interrupt" | "aside" | "noise" {
	const found = (words.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []).filter((word) => !FILLERS.has(word));
	if (found.length === 0) return "noise";
	return found.length > 1 || STOPS.has(found[0]!) ? "interrupt" : "aside";
}

export type Utterance = { readonly id: string; readonly text: string };

/** Follows one conversation from the moment voice starts: each new view gives the sentences not yet said. */
export class ReplyReader {
	readonly #floor: number;
	readonly #said = new Map<number, number>();
	readonly #muted = new Set<number>();
	#last: ConversationView;

	/** What `view` already holds as committed is history and never read out. */
	constructor(view: ConversationView) {
		this.#last = view;
		this.#floor = Math.max(0, ...answers(view).flatMap((each) => (each.complete ? [each.at] : [])));
	}

	next(view: ConversationView): Utterance[] {
		this.#last = view;
		const found: Utterance[] = [];
		for (const { at, text, complete } of answers(view)) {
			if (at <= this.#floor || this.#muted.has(at)) continue;
			const all = sentences(speakable(text), complete);
			for (let i = this.#said.get(at) ?? 0; i < all.length; i++) found.push({ id: `${at}-${i}`, text: all[i]! });
			this.#said.set(at, Math.max(all.length, this.#said.get(at) ?? 0));
		}
		return found;
	}

	/** The person talked over the agent: nothing more of the answers there are now is read out. */
	interrupt(): void {
		for (const { at } of answers(this.#last)) this.#muted.add(at);
	}
}
