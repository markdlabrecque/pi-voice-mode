// Converse's chat endpoint, on the server: an OpenAI-compatible `POST …/v1/chat/completions` (non-streaming) that
// takes the newest user message to one chosen session's main conversation and answers what the agent said to it.
// Public, but only for a caller with the key in `.env`; with no key or session there, every request is refused.
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	BACKGROUND_CONTEXT,
	type Context,
	type Host,
	type PiRoamPrincipal,
	reportError,
	type SessionId,
	withCancel,
} from "@earendil-works/pi-roam/v1";
import type { HttpRequest, HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { ConverseTurn } from "./contract.ts";
import { voicePlugin } from "./plugin.ts";

export const CHAT_PATH = voicePlugin.route("v1/chat/completions");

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

function failure(status: number, code: string, message: string): HttpResponse {
	const type = status === 401 ? "authentication_error" : status < 500 ? "invalid_request_error" : "server_error";
	return { kind: "json", status, value: { error: { message, type, code } } };
}

/** One request at a time in this server. */
let busy = false;

/** Answers one chat completion `request` through the server's `host`. */
export async function converse(
	host: Pick<Host<PiRoamPrincipal>, "root">,
	request: HttpRequest,
	ctx: Context,
): Promise<HttpResponse> {
	const found = await settings();
	if (found === undefined) {
		return failure(503, "not_configured", "Converse is not set up: CONVERSE_KEY and CONVERSE_SESSION are needed");
	}
	if (!authorized(request.headers.get("authorization"), found.key)) {
		return failure(401, "invalid_api_key", "A valid bearer key is needed");
	}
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
	const requestId = randomUUID();
	const { context: call, cancel } = withCancel(ctx);
	let timedOut = false;
	const timer = setTimeout(() => {
		timedOut = true;
		cancel(new Error("voice: no answer in time"));
	}, ANSWER_MS);
	try {
		const turn = await host.root(
			async (root) =>
				(await root.get(ConverseTurn, { session })).ask({ text: `${SPOKEN}\n\n${said}`, requestId }, root),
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
