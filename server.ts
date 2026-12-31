// The server half: it holds the speech service's token and relays a page's socket to one `/room` of sts-server.
// The page never sees the token or names itself: the room and the participant headers are set here. Each connection
// gets a room of its own, so nobody hears anyone else.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	type Admission,
	allow,
	type Ctx,
	constant,
	contribute,
	defineFacet,
	deny,
	type PiRoamPrincipal,
	type Watchable,
} from "@earendil-works/pi-roam/v1";
import { Http, ServerRuntime, WebSocket, type WebSocketHandle } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { CHOICES_PATH, choices } from "./choices.ts";
import { Speech } from "./contract.ts";
import { CHAT_PATH, converse, DISCOVERY_PATH, discovery } from "./converse.ts";
import { ACK_PATH, ack, EVENTS_PATH, events } from "./events.ts";
import { messages } from "./messages.ts";
import { intake, OUTSIDE_PATH } from "./outside.ts";
import { voicePlugin } from "./plugin.ts";
import { CLOSE_NOT_CONFIGURED, CLOSE_UNAVAILABLE } from "./protocol.ts";

const PATH = voicePlugin.route("speech");

/** The sts-server's own `.env`: `VOICE_TOKEN`, and `STS_URL` when it isn't on port 8011 of this machine. */
const ENV_FILE = join(homedir(), ".local/share/sts-server/.env");

async function service(): Promise<{ url: string; token: string } | undefined> {
	const text = await readFile(ENV_FILE, "utf8").catch(() => "");
	const value = (name: string) => new RegExp(`^${name}=(.+)$`, "m").exec(text)?.[1]?.trim();
	const token = value("VOICE_TOKEN");
	return token === undefined ? undefined : { url: value("STS_URL") ?? "ws://127.0.0.1:8011", token };
}

export default defineFacet((host) => {
	host.serve(
		Speech,
		(_params, _principal, _admitted, self) => {
			const signIns = self.get(SignIns, {});
			return {
				address: async (_args, ctx: Ctx<PiRoamPrincipal>) => {
					const caller = ctx.principal;
					if (caller?.kind !== "person" || caller.signIn === undefined) {
						throw new Error("voice: the speech socket needs a person's sign-in");
					}
					return (await signIns.urlToken({ signIn: caller.signIn, path: PATH }, ctx)).url;
				},
			};
		},
		{ admit: admitPerson },
	);
	contribute(host, voicePlugin.id("relay"), (self) => {
		const runtime = self.registry(ServerRuntime);
		self.contribute(Http, {
			sockets: { [PATH]: (page, _request, ctx) => relay(page, ctx as Ctx<PiRoamPrincipal>) },
			routes: {
				[`POST ${CHAT_PATH}`]: {
					public: true,
					handler: (request, ctx) => converse(runtime.value.host, request, ctx),
				},
				[`GET ${DISCOVERY_PATH}`]: { public: true, handler: (request) => discovery(request) },
				[`GET ${CHOICES_PATH}`]: {
					public: true,
					handler: (request, ctx) => choices(runtime.value.host, request, ctx),
				},
				[`GET ${EVENTS_PATH}`]: {
					public: true,
					handler: (request, ctx) => events(runtime.value.host, request, ctx),
				},
				[`POST ${ACK_PATH}`]: { public: true, handler: (request, ctx) => ack(runtime.value.host, request, ctx) },
				[`POST ${OUTSIDE_PATH}`]: { public: true, handler: (request) => intake(request) },
			},
		});
	});
});

const PERSON: Admission<Record<never, never>> = allow({});
const NOT_A_PERSON = deny("voice: only a person talks", messages.message("onlyPeople"));

function admitPerson(_params: object, principal: PiRoamPrincipal): Watchable<Admission<object>> {
	return constant(principal.kind === "person" ? PERSON : NOT_A_PERSON);
}

/** Relays `page` and a fresh room of the speech service both ways until either closes. */
async function relay(page: WebSocketHandle, ctx: Ctx<PiRoamPrincipal>): Promise<void> {
	const person = ctx.principal;
	if (person?.kind !== "person") return page.close(1008, "forbidden");
	// Frames the page sends before the room is open; audio that early is dropped.
	const early: string[] = [];
	let upstream: WebSocket | undefined;
	page.on("message", (data: Buffer, isBinary: boolean) => {
		if (upstream?.readyState === WebSocket.OPEN) upstream.send(data, { binary: isBinary });
		else if (!isBinary && early.length < 32) early.push(String(data));
	});
	page.on("close", () => upstream?.close());

	const found = await service();
	if (found === undefined) return page.close(CLOSE_NOT_CONFIGURED, "no VOICE_TOKEN");
	if (page.readyState !== WebSocket.OPEN) return;
	const id = randomUUID();
	upstream = new WebSocket(`${found.url}/room`, {
		headers: {
			Authorization: `Bearer ${found.token}`,
			"X-Room": `p2-voice-${id}`,
			"X-Participant-Id": id,
			"X-Participant-Name": encodeURIComponent(person.name.slice(0, 64)),
			"X-Participant-Role": "owner",
		},
	});
	upstream.on("open", () => {
		for (const text of early.splice(0)) upstream?.send(text);
	});
	upstream.on("message", (data: Buffer, isBinary: boolean) => page.send(data, { binary: isBinary }));
	upstream.on("error", () => page.close(CLOSE_UNAVAILABLE, "speech service unavailable"));
	upstream.on("close", () => page.close(CLOSE_UNAVAILABLE, "speech service closed"));
}
