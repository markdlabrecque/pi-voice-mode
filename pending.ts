// A call asked for on the new-session screen, waiting for the session its first message makes.

/** How long the session may take to appear before the call is given up. */
const WAIT_MS = 30_000;

export type Pending = {
	/** Made in the press that asked for the call. */
	readonly audio: AudioContext;
};

let pending: (Pending & { readonly timer: ReturnType<typeof setTimeout> }) | undefined;

export function askCall(call: Pending): void {
	dropCall();
	pending = { ...call, timer: setTimeout(dropCall, WAIT_MS) };
}

export function dropCall(): void {
	const call = takeCall();
	void call?.audio.close();
}

/** The call asked for, if one still waits; taken once. */
export function takeCall(): Pending | undefined {
	const call = pending;
	pending = undefined;
	clearTimeout(call?.timer);
	return call;
}

export function callWaits(): boolean {
	return pending !== undefined;
}
