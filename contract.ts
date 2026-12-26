// What the page asks the server: a signed-in address for the speech socket. Data only: every facet imports it.
import { method, obj, Server, str } from "@earendil-works/pi-roam/v1";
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
