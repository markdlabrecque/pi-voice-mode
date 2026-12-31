// Converse's chat endpoint, on the server: an OpenAI-compatible `POST …/v1/chat/completions` that takes the newest user
// message to one chosen session's main conversation and answers what the agent said to it, whole or, with
// `stream: true`, as server-sent events with short `converse.status` lines between (a `converse_choice` naming one of
// `choices.ts`'s projects adds a line saying it was picked); and `GET …/v1/converse`, the
// protocol's version. Public, but only for a caller with the key in `.env`; with no key or session there, every request
// is refused.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	type Host,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import type { HttpRequest, HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { chosenLine } from "./choices.ts";
import { ConverseTurn } from "./contract.ts";
import { voicePlugin } from "./plugin.ts";

export const CHAT_PATH = voicePlugin.route("v1/chat/completions");
export const DISCOVERY_PATH = voicePlugin.route("v1/converse");

/** Converse sends its whole history with each request. */
const BODY_MAX = 20 * 1024 * 1024;
const ANSWER_MS = 600_000;
const CANCEL_MS = 30_000;

/** The line put before every spoken message. */
export const SPOKEN =
	"[Spoken through Converse: answer briefly in plain sentences. Delegate long work, say it has started, and report when it finishes.]";

/** `CONVERSE_KEY` and `CONVERSE_SESSION` from the plugin's `.env`, read at each request; none while either is missing. */
async function settings(): Promise<{ key: string; session: SessionId } | undefined> {
	const dir = process.env.PI_VOICE_MODE_DIR ?? join(homedir(), ".local/share/pi-voice-mode");
	const text = await readFile(join(dir, ".env"), "utf8").catch(() => "");
	const value = (name: string) => new RegExp(`^${name}=(.+)$`, "m").exec(text)?.[1]?.trim();
	const key = value("CONVERSE_KEY");
	const session = value("CONVERSE_SESSION");
	return key && session ? { key, session: session as SessionId } : undefined;
}

/** Whether `header` is `Bearer <key>`, compared in constant time. */
function authorized(header: string | null, key: string): boolean {
	const given = /^Bearer\s+(\S+)$/i.exec(header ?? "")?.[1];
	if (given === undefined) return false;
	const hash = (text: string) => createHash("sha256").update(text).digest();
	return timingSafeEqual(hash(given), hash(key));
}

/** The newest user message's text: a string, or its text parts joined; undefined when there is none. */
function newestUserText(body: unknown): string | undefined {
	const list = (body as { messages?: unknown } | null)?.messages;
	if (!Array.isArray(list)) return undefined;
	for (let at = list.length - 1; at >= 0; at--) {
		const message = list[at] as { role?: unknown; content?: unknown } | null;
		if (message?.role !== "user") continue;
		const { content } = message;
		const text =
			typeof content === "string"
				? content
				: Array.isArray(content)
					? content
							.flatMap((part) => (part?.type === "text" && typeof part.text === "string" ? [part.text] : []))
							.join("\n")
					: "";
		return text.trim() === "" ? undefined : text;
	}
	return undefined;
}

export function failure(status: number, code: string, message: string): HttpResponse {
	const type = status === 401 ? "authentication_error" : status < 500 ? "invalid_request_error" : "server_error";
	return { kind: "json", status, value: { error: { message, type, code } } };
}

/** The key and session when set and `request` carries that key; else the refusal. */
export async function admitted(request: HttpRequest): Promise<{ key: string; session: SessionId } | HttpResponse> {
	const found = await settings();
	if (found === undefined) {
		return failure(503, "not_configured", "Converse is not set up: CONVERSE_KEY and CONVERSE_SESSION are needed");
	}
	if (!authorized(request.headers.get("authorization"), found.key)) {
		return failure(401, "invalid_api_key", "A valid bearer key is needed");
	}
	return found;
}

/** `GET …/v1/converse`: the Converse protocol version this endpoint speaks, for the key's holder. */
export async function discovery(request: HttpRequest): Promise<HttpResponse> {
	const found = await admitted(request);
	return "kind" in found ? found : { kind: "json", value: { version: 1 } };
}

/** One request at a time in this server. */
let busy = false;

/** Answers one chat completion `request` through the server's `host`. */
export async function converse(
	host: Pick<Host<PiRoamPrincipal>, "root">,
	request: HttpRequest,
	ctx: Context,
): Promise<HttpResponse> {
	const found = await admitted(request);
	if ("kind" in found) return found;
	let body: unknown;
	try {
		body = await request.json(BODY_MAX);
	} catch {
		return failure(400, "invalid_body", "The body is no JSON of at most 20 MiB");
	}
	const said = newestUserText(body);
	if (said === undefined) return failure(400, "no_user_message", "No user message with text");
	if (busy) return failure(409, "busy", "Another request is being answered");
	busy = true;
	const { session } = found;
	const text = textOf(said, await lineOf(host, (body as { converse_choice?: unknown }).converse_choice, ctx));
	if ((body as { stream?: unknown }).stream === true) {
		const events = new EventStream();
		void streamed(host, session, text, events, ctx).finally(() => {
			busy = false;
			events.end();
		});
		return {
			kind: "bytes",
			mime: "text/event-stream; charset=utf-8",
			inline: true,
			headers: { "cache-control": "no-cache" },
			read: (_offset, _length, readCtx) => events.read(readCtx),
		};
	}
	const requestId = randomUUID();
	const { context: call, cancel } = withCancel(ctx);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		cancel(new Error("voice: no answer in time"));
	}, ANSWER_MS);
	try {
		const turn = await host.root(
			async (root) => (await root.get(ConverseTurn, { session })).ask({ text, requestId }, root),
			call,
		);
		if (turn.outcome === "unanswered") return failure(502, "unanswered", "The session gave no answer");
		return { kind: "json", value: completion(turn.text) };
	} catch (error) {
		if (call.abortSignal?.aborted !== true) {
			reportError("voice: a Converse request", error, BACKGROUND_CONTEXT);
			return failure(502, "session_unavailable", "The session could not answer");
		}
		await withdrawn(host, session, requestId);
		return timedOut
			? failure(504, "timeout", "No answer in 600 seconds")
			: failure(499, "closed", "The request was closed");
	} finally {
		clearTimeout(timer);
		busy = false;
	}
}

/** The text sent for `said`: SPOKEN, then `line` (a picked project) when there is one, then what was said. */
export function textOf(said: string, line: string | undefined): string {
	return line === undefined ? `${SPOKEN}\n\n${said}` : `${SPOKEN}\n${line}\n\n${said}`;
}

/** The line for `converse_choice` `id`: none when it is no string, no choice now, or the choices can't be read. */
async function lineOf(host: Pick<Host<PiRoamPrincipal>, "root">, id: unknown, ctx: Context) {
	if (typeof id !== "string") return undefined;
	try {
		return await chosenLine(host, id, ctx);
	} catch (error) {
		reportError("voice: Converse's choice", error, BACKGROUND_CONTEXT);
		return undefined;
	}
}

/** How often a status line may come, at most: 15 s, unless `PI_VOICE_MODE_STATUS_MS` says otherwise (for tests). */
function statusEvery(): number {
	const set = Number(process.env.PI_VOICE_MODE_STATUS_MS);
	return Number.isFinite(set) && set >= 0 ? set : 15_000;
}

/** Streams the answer to `text` into `events`; the stream's end is the caller's. Never throws. */
async function streamed(
	host: Pick<Host<PiRoamPrincipal>, "root">,
	session: SessionId,
	text: string,
	events: EventStream,
	ctx: Context,
): Promise<void> {
	const requestId = randomUUID();
	const { context: call, cancel } = withCancel(ctx);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		cancel(new Error("voice: no answer in time"));
	}, ANSWER_MS);
	const id = `chatcmpl-${randomUUID()}`;
	const created = Math.floor(Date.now() / 1000);
	const chunk = (delta: object, finish: string | null = null) =>
		events.data({
			id,
			object: "chat.completion.chunk",
			created,
			model: "pi",
			choices: [{ index: 0, delta, finish_reason: finish }],
		});
	const status = new StatusLine(statusEvery(), (text) => events.event("converse.status", { text }));
	const turnOf = async (root: Ctx<PiRoamPrincipal>) => root.get(ConverseTurn, { session });
	try {
		chunk({ role: "assistant", content: "" });
		let answered = false;
		const asking = host.root(async (root) => (await turnOf(root)).ask({ text, requestId, stream: true }, root), call);
		const answer = () => {
			answered = true;
		};
		asking.then(answer, answer);
		let told = "";
		let current = "";
		try {
			for (;;) {
				const news = await host.root(async (root) => (await turnOf(root)).follow({ requestId }, root), call);
				if (news.text !== "") chunk({ content: news.text });
				told += news.text;
				if (news.state !== "unknown") current = news.current;
				if (news.state === "done" || (news.state === "unknown" && answered)) break;
				if (news.state === "following" && news.text === "") status.want(statusOf(news.tools));
			}
		} catch (error) {
			// A closed or timed-out request is the asking's to answer; anything else ends the following only.
			if (call.abortSignal?.aborted !== true)
				reportError("voice: a Converse stream's following", error, BACKGROUND_CONTEXT);
		}
		status.close();
		const turn = await asking;
		if (turn.outcome === "unanswered") return events.fail(failure(502, "unanswered", "The session gave no answer"));
		const rest = restOf(told, current, turn.text);
		if (rest !== "") chunk({ content: rest });
		chunk({}, "stop");
		events.done();
	} catch (error) {
		status.close();
		if (call.abortSignal?.aborted !== true) {
			reportError("voice: a Converse request", error, BACKGROUND_CONTEXT);
			return events.fail(failure(502, "session_unavailable", "The session could not answer"));
		}
		await withdrawn(host, session, requestId);
		if (timedOut) events.fail(failure(504, "timeout", "No answer in 600 seconds"));
	} finally {
		clearTimeout(timer);
	}
}

/**
 * What is left to stream of `answer` once `told` was: its end after `current` (the latest message's text told so far),
 * or the whole answer after a blank line when the stream told other words (a step before a tool call, a retried
 * generation).
 */
export function restOf(told: string, current: string, answer: string): string {
	if (answer.startsWith(current) && (current !== "" || told === "" || told.endsWith("\n\n")))
		return answer.slice(current.length);
	return told.endsWith(answer) ? "" : `\n\n${answer}`;
}

/** The tools that read files; the ones that reach other sessions and projects start with one of `ELSEWHERE`. */
const READING = new Set(["read", "grep", "find", "ls"]);
const ELSEWHERE = ["pi__agent_to_agent__", "pi__sessions__", "pi__coding__project__"];

/** The status line for a run running `tools` (their names): never what they were given or gave. */
export function statusOf(tools: readonly string[]): string {
	if (tools.some((name) => ELSEWHERE.some((prefix) => name.startsWith(prefix)))) return "Talking to another project";
	if (tools.includes("bash")) return "Running a command";
	if (tools.some((name) => READING.has(name))) return "Reading files";
	return "Working on it";
}

/** Status lines, at most one per `every` ms: a line wanted within it waits its end, replaced by a newer one. */
export class StatusLine {
	#last: string | undefined;
	#at = Number.NEGATIVE_INFINITY;
	#pending: string | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;
	#closed = false;
	readonly #every: number;
	readonly #send: (text: string) => void;

	constructor(every: number, send: (text: string) => void) {
		this.#every = every;
		this.#send = send;
	}

	/** `text` is the status now: sent unless it was the last one sent. */
	want(text: string): void {
		if (this.#closed) return;
		this.#pending = text === this.#last ? undefined : text;
		this.#flush();
	}

	/** No line more. */
	close(): void {
		this.#closed = true;
		this.#pending = undefined;
		clearTimeout(this.#timer);
	}

	#flush(): void {
		if (this.#pending === undefined || this.#timer !== undefined) return;
		const wait = this.#at + this.#every - Date.now();
		if (wait > 0) {
			this.#timer = setTimeout(() => {
				this.#timer = undefined;
				this.#flush();
			}, wait);
			return;
		}
		this.#last = this.#pending;
		this.#pending = undefined;
		this.#at = Date.now();
		this.#send(this.#last);
	}
}

/** A server-sent event stream, read by the response as it is written. */
class EventStream {
	#parts: string[] = [];
	#ended = false;
	#wake: (() => void) | undefined;

	/** A `data:` event of `value`. */
	data(value: unknown): void {
		this.#push(`data: ${JSON.stringify(value)}\n\n`);
	}

	/** An event named `name` of `value`. */
	event(name: string, value: unknown): void {
		this.#push(`event: ${name}\ndata: ${JSON.stringify(value)}\n\n`);
	}

	/** The stream's end after its answer. */
	done(): void {
		this.#push("data: [DONE]\n\n");
		this.end();
	}

	/** The stream's end after a failure: the error body as a `data:` event, and no `[DONE]`. */
	fail(response: HttpResponse): void {
		if (response.kind === "json") this.data(response.value);
		this.end();
	}

	end(): void {
		this.#ended = true;
		this.#wake?.();
	}

	/** What was written since the last read; empty once ended. */
	async read(ctx: Context): Promise<Uint8Array> {
		while (this.#parts.length === 0 && !this.#ended) {
			const signal = ctx.abortSignal;
			if (signal?.aborted) throw signal.reason;
			await new Promise<void>((resolve) => {
				const done = () => {
					this.#wake = undefined;
					signal?.removeEventListener("abort", done);
					resolve();
				};
				this.#wake = done;
				signal?.addEventListener("abort", done, { once: true });
			});
		}
		return new TextEncoder().encode(this.#parts.splice(0).join(""));
	}

	#push(text: string): void {
		if (this.#ended) return;
		this.#parts.push(text);
		this.#wake?.();
	}
}

/** Cancels request `requestId`: its queued submission withdrawn, else the run holding it stopped. Never throws. */
async function withdrawn(host: Pick<Host<PiRoamPrincipal>, "root">, session: SessionId, requestId: string) {
	const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
	const timer = setTimeout(() => cancel(new Error("voice: the cancel took too long")), CANCEL_MS);
	try {
		await host.root(async (root) => {
			const { placed } = await (await root.get(ConverseTurn, { session })).cancel({ requestId }, root);
			if (placed) await (await root.get(SessionControl, { session })).stop({}, root);
		}, context);
	} catch (error) {
		reportError("voice: a closed Converse request was not cancelled", error, BACKGROUND_CONTEXT);
	} finally {
		clearTimeout(timer);
	}
}

/** OpenAI's chat completion around `content`. */
function completion(content: string) {
	return {
		id: `chatcmpl-${randomUUID()}`,
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: "pi",
		choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
	};
}
