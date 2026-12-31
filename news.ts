// News for Converse: what the configured session's agent reported on its own (a final answer of the main conversation
// in a run that no Converse request and no person's input started), kept in `news.json` until Converse acknowledges
// it. Each item's id is `<session>:<entry>`, a protocol id (printable ASCII, 1 to 64 characters; no `/`, so it sits in
// one path segment), and Converse gets it with `"source": "agent"`. No Pi Roam calls here but the settings' file, so it is tested alone; the worker is the only writer of the file.
import { readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT, reportError, type SessionId } from "@earendil-works/pi-roam/v1";
import { type InputAuthor, inputAuthor } from "@earendil-works/pi-roam/v1/harness";
import { voicePlugin } from "./plugin.ts";

/** The instruction for unprompted reports, in Converse's message prefix and the configured session's system prompt. */
export const NEWS_LINE =
	"Begin a report nobody asked for with a headline line of at most 80 characters, prefixed URGENT: when it cannot wait.";

export const HEADLINE_MAX = 80;
export const RESULT_MAX_BYTES = 16_384;
export const PENDING_MAX = 20;
export const DEFAULT_HEADLINE = "Work finished";
export const TOO_LONG = "The result is too long to read; it is in the session.";

export type News = { id: string; headline: string; result: string; urgent: boolean };

/** An id of Converse's protocol: a news item's, a choice's, a `converse_choice`. */
export const PROTOCOL_ID = /^[!-~]{1,64}$/;

/** The data of a `converse.news` event for `news`. */
export function newsEvent(news: News): News & { source: "agent" } {
	return { ...news, source: "agent" };
}

/** The plugin's folder: `PI_VOICE_MODE_DIR`, else `~/.local/share/pi-voice-mode`. */
export function voiceDir(): string {
	return process.env.PI_VOICE_MODE_DIR ?? join(homedir(), ".local/share/pi-voice-mode");
}

/** Setting `name` of the plugin's `.env`, read now; undefined when missing or empty. */
export async function envValue(name: string): Promise<string | undefined> {
	const text = await readFile(join(voiceDir(), ".env"), "utf8").catch(() => "");
	return new RegExp(`^${name}=(.+)$`, "m").exec(text)?.[1]?.trim() || undefined;
}

/** `CONVERSE_KEY` and `CONVERSE_SESSION` from the plugin's `.env`, read at each call; none while either is missing. */
export async function settings(): Promise<{ key: string; session: SessionId } | undefined> {
	const [key, session] = [await envValue("CONVERSE_KEY"), await envValue("CONVERSE_SESSION")];
	return key && session ? { key, session: session as SessionId } : undefined;
}

/** `CONVERSE_SESSION` alone: the session whose reports are news. */
export async function settingsSession(): Promise<SessionId | undefined> {
	return (await envValue("CONVERSE_SESSION")) as SessionId | undefined;
}

/** The news of answer `answer`: its headline line taken off (see the file's head and the README). */
export function newsOf(id: string, answer: string): News {
	const text = answer.trimEnd();
	const end = text.indexOf("\n");
	let first = (end < 0 ? text : text.slice(0, end)).trim();
	const urgent = /^URGENT:/.test(first);
	if (urgent) first = first.slice("URGENT:".length).trim();
	const length = [...first].length;
	const news =
		length >= 1 && length <= HEADLINE_MAX
			? { id, headline: first, result: end < 0 ? first : text.slice(end + 1).trim() || first, urgent }
			: { id, headline: DEFAULT_HEADLINE, result: text.trim(), urgent: false };
	if (Buffer.byteLength(news.result, "utf8") > RESULT_MAX_BYTES) news.result = TOO_LONG;
	return news;
}

/** Whether a run with input entries `inputs` gives news: none of them a person's, nor Converse's own. */
export function isNews(inputs: readonly { readonly kind: string; readonly data?: unknown }[]): boolean {
	return inputs.every((entry) => {
		const author: InputAuthor | undefined = inputAuthor(entry);
		return author?.kind !== "person" && !(author?.kind === "plugin" && author.plugin === voicePlugin.name);
	});
}

type Stored = { session: string; last: number; items: News[] };

/**
 * `news.json` for one session: the last answer entry processed (`last`) and the items waiting for an ack. A file of
 * another session counts as none. Each change is written whole to a temporary file, then renamed, one at a time per
 * file in this process, whichever store object makes it.
 */
export class NewsStore {
	static readonly #queues = new Map<string, Promise<unknown>>();
	readonly #session: string;
	readonly #file: string;

	constructor(session: string, dir = voiceDir()) {
		this.#session = session;
		this.#file = join(dir, "news.json");
	}

	/** What is stored for this session; undefined when nothing is (not configured yet, or another session's file). */
	async load(): Promise<Stored | undefined> {
		await NewsStore.#queues.get(this.#file);
		return this.#read();
	}

	/** Starts this session's store at entry `last`, with no items. */
	async start(last: number): Promise<void> {
		await this.#change(() => ({ session: this.#session, last, items: [] }));
	}

	/** Stores `item` unless stored already; refused (and logged by size) at `PENDING_MAX` items. Whether it was added. */
	add(item: News): Promise<boolean> {
		return this.#change((stored) => {
			if (stored.items.some((held) => held.id === item.id)) return undefined;
			if (stored.items.length >= PENDING_MAX) {
				const size = Buffer.byteLength(JSON.stringify(item), "utf8");
				reportError(`voice: news refused, ${size} bytes`, new Error("too many news items"), BACKGROUND_CONTEXT);
				return undefined;
			}
			return { ...stored, items: [...stored.items, item] };
		});
	}

	/** Drops item `id`; whether it was there. */
	ack(id: string): Promise<boolean> {
		return this.#change((stored) => {
			const items = stored.items.filter((item) => item.id !== id);
			return items.length === stored.items.length ? undefined : { ...stored, items };
		});
	}

	/** Moves the cursor to answer entry `entry`, never back. */
	async setLast(entry: number): Promise<void> {
		await this.#change((stored) => (entry > stored.last ? { ...stored, last: entry } : undefined));
	}

	async #read(): Promise<Stored | undefined> {
		const text = await readFile(this.#file, "utf8").catch(() => undefined);
		if (text === undefined) return undefined;
		try {
			const stored = JSON.parse(text) as Stored;
			return stored.session === this.#session && Array.isArray(stored.items) ? stored : undefined;
		} catch {
			return undefined;
		}
	}

	/** Writes what `change` makes of the stored value (an empty store when none); whether it wrote. */
	#change(change: (stored: Stored) => Stored | undefined): Promise<boolean> {
		const next = (NewsStore.#queues.get(this.#file) ?? Promise.resolve()).then(async () => {
			const value = change((await this.#read()) ?? { session: this.#session, last: 0, items: [] });
			if (value === undefined) return false;
			const temporary = `${this.#file}.${process.pid}.tmp`;
			await writeFile(temporary, JSON.stringify(value));
			await rename(temporary, this.#file);
			return true;
		});
		NewsStore.#queues.set(
			this.#file,
			next.catch(() => {}),
		);
		return next;
	}
}
