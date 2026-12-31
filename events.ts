// Converse's news, on the server: `GET …/v1/converse/events` streams every news item the configured session stored and
// nobody acknowledged as server-sent `converse.news` events, until the request closes (a new connection sends them all
// again), each with `"source": "agent"`; `POST …/v1/converse/events/{id}/ack` with an empty body drops one, answering 204
// also for an unknown or already acknowledged id. The same key as the chat endpoint.
import {
	BACKGROUND_CONTEXT,
	type Context,
	type Host,
	type PiRoamPrincipal,
	reportError,
} from "@earendil-works/pi-roam/v1";
import type { HttpRequest, HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { ConverseNews } from "./contract.ts";
import { admitted, EventStream, failure } from "./converse.ts";
import { newsEvent, PROTOCOL_ID } from "./news.ts";
import { voicePlugin } from "./plugin.ts";

export const EVENTS_PATH = voicePlugin.route("v1/converse/events");
export const ACK_PATH = voicePlugin.route("v1/converse/events/:id/ack");

type Root = Pick<Host<PiRoamPrincipal>, "root">;

/** How long a failed read of the news waits before the next. */
const RETRY_MS = 1_000;

/** `GET …/v1/converse/events`: the unacknowledged news, then each new item, as server-sent events. */
export async function events(host: Root, request: HttpRequest, ctx: Context): Promise<HttpResponse> {
	const found = await admitted(request);
	if ("kind" in found) return found;
	const stream = new EventStream();
	const { session } = found;
	void (async () => {
		const sent = new Set<string>();
		const closed = () => ctx.abortSignal?.aborted === true;
		while (!closed()) {
			try {
				const { items } = await host.root(
					async (root) => (await root.get(ConverseNews, { session })).pending({ seen: [...sent] }, root),
					ctx,
				);
				const fresh = items.filter((item) => !sent.has(item.id));
				for (const item of fresh) {
					sent.add(item.id);
					stream.event("converse.news", newsEvent(item));
				}
				if (fresh.length === 0) stream.keepalive();
			} catch (error) {
				if (closed()) break;
				reportError("voice: Converse's news", error, BACKGROUND_CONTEXT);
				await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
			}
		}
		stream.end();
	})();
	return {
		kind: "bytes",
		mime: "text/event-stream; charset=utf-8",
		inline: true,
		headers: { "cache-control": "no-cache" },
		read: (_offset, _length, readCtx) => stream.read(readCtx),
	};
}

/** `POST …/v1/converse/events/{id}/ack` (the id percent-decoded by the router): drops news item `id`; 204 either way. */
export async function ack(host: Root, request: HttpRequest, ctx: Context): Promise<HttpResponse> {
	const found = await admitted(request);
	if ("kind" in found) return found;
	const id = request.params.id ?? "";
	const { session } = found;
	try {
		if (PROTOCOL_ID.test(id))
			await host.root(async (root) => (await root.get(ConverseNews, { session })).ack({ id }, root), ctx);
		return { kind: "error", status: 204 };
	} catch (error) {
		reportError("voice: Converse's news ack", error, BACKGROUND_CONTEXT);
		return failure(502, "session_unavailable", "The session could not be reached");
	}
}
