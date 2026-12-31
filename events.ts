// Converse's news, on the server: `GET …/v1/converse/events` streams every news item the configured session stored and
// nobody acknowledged as server-sent `converse.news` events, until the request closes (a new connection sends them all
// again); `POST …/v1/converse/events/ack` with `{ "id" }` drops one. The same key as the chat endpoint. Outside news
// (`outside.ts`) comes on the same stream with `source: "outside"`.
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
import { OutsideStore } from "./outside.ts";
import { voicePlugin } from "./plugin.ts";

export const EVENTS_PATH = voicePlugin.route("v1/converse/events");
export const ACK_PATH = voicePlugin.route("v1/converse/events/ack");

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
					stream.event("converse.news", item);
				}
				const outside = (await new OutsideStore().unheard()).filter((item) => !sent.has(item.id));
				for (const item of outside) {
					sent.add(item.id);
					stream.event("converse.news", { ...item, source: "outside" });
				}
				fresh.push(...outside);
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

/** `POST …/v1/converse/events/ack`: drops news item `id`; 204, or 404 when there is no such item. */
export async function ack(host: Root, request: HttpRequest, ctx: Context): Promise<HttpResponse> {
	const found = await admitted(request);
	if ("kind" in found) return found;
	let id: unknown;
	try {
		id = ((await request.json(4096)) as { id?: unknown } | null)?.id;
	} catch {}
	if (typeof id !== "string" || id === "") return failure(400, "invalid_body", 'The body is no JSON { "id": string }');
	if (id.startsWith("outside/")) {
		const there = await new OutsideStore().ack(id);
		return there ? { kind: "error", status: 204 } : failure(404, "unknown_news", "No such news item");
	}
	const { session } = found;
	try {
		const { found: there } = await host.root(
			async (root) => (await root.get(ConverseNews, { session })).ack({ id }, root),
			ctx,
		);
		return there ? { kind: "error", status: 204 } : failure(404, "unknown_news", "No such news item");
	} catch (error) {
		reportError("voice: Converse's news ack", error, BACKGROUND_CONTEXT);
		return failure(502, "session_unavailable", "The session could not be reached");
	}
}
