// One voice call in the page: the microphone to the relay socket, the service's speech to the speaker.

import { CLOSE_NOT_CONFIGURED } from "./protocol.ts";
import { heard, type Utterance } from "./speech.ts";

/** The microphone's rate the service takes. */
const MIC_RATE = 16_000;
/** Utterances sent and not yet synthesized, at most (the service holds 32). */
const IN_FLIGHT = 8;

/** Why `getUserMedia` refused, by the error's name (no `mediaDevices` at all: an insecure page). */
function microphoneProblem(error: unknown): CallProblem {
	const name = error instanceof Error ? error.name : "";
	if (name === "NotAllowedError" || name === "SecurityError") return "blocked";
	if (name === "NotFoundError" || name === "OverconstrainedError") return "noMicrophone";
	return "microphone";
}

export type CallProblem = "insecure" | "blocked" | "noMicrophone" | "microphone" | "notConfigured" | "unavailable";

export type CallEvents = {
	/** The person is talking over the agent (also just before `said`). */
	readonly talking: () => void;
	/** A finished utterance of the person. */
	readonly said: (text: string) => void;
	/** The call ended by itself. */
	readonly failed: (problem: CallProblem) => void;
};

export class VoiceCall {
	readonly #events: CallEvents;
	readonly #audio: AudioContext;
	#socket: WebSocket | undefined;
	#mic: MediaStream | undefined;
	#capture: ScriptProcessorNode | undefined;
	#queue: Utterance[] = [];
	readonly #inFlight = new Set<string>();
	readonly #rates = new Map<string, number>();
	readonly #playing = new Set<AudioBufferSourceNode>();
	#playAt = 0;
	#closed = false;

	/** `audio` must have been made in a press's own handler, as iOS lets only that start it. */
	constructor(audio: AudioContext, events: CallEvents) {
		this.#audio = audio;
		this.#events = events;
		void this.#audio.resume();
	}

	/** Opens the microphone, then the socket at `address` (asked late: it is good for a minute). */
	async start(address: () => Promise<string>): Promise<void> {
		if (navigator.mediaDevices === undefined) return this.#fail("insecure");
		try {
			this.#mic = await navigator.mediaDevices.getUserMedia({
				audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
			});
		} catch (error) {
			return this.#fail(microphoneProblem(error));
		}
		if (this.#closed) return this.#release();
		let path: string;
		try {
			path = await address();
		} catch {
			return this.#fail("unavailable");
		}
		if (this.#closed) return;
		const url = new URL(path, location.href);
		url.protocol = url.protocol === "http:" ? "ws:" : url.protocol === "https:" ? "wss:" : url.protocol;
		const socket = new WebSocket(url);
		socket.binaryType = "arraybuffer";
		socket.onmessage = ({ data }) => {
			if (typeof data === "string") this.#message(JSON.parse(data));
			else this.#play(data as ArrayBuffer);
		};
		socket.onclose = ({ code }) => this.#fail(code === CLOSE_NOT_CONFIGURED ? "notConfigured" : "unavailable");
		socket.onopen = () => this.#send();
		this.#socket = socket;
		this.#listen(this.#mic);
	}

	speak(utterances: readonly Utterance[]): void {
		this.#queue.push(...utterances);
		this.#send();
	}

	/** Stops the speech being played and everything queued. */
	hush(): void {
		this.#queue = [];
		this.#inFlight.clear();
		this.#rates.clear();
		for (const source of this.#playing) source.stop();
		this.#playing.clear();
		this.#playAt = 0;
		this.#json({ type: "cancel" });
	}

	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		this.#release();
	}

	#release(): void {
		for (const track of this.#mic?.getTracks() ?? []) track.stop();
		this.#capture?.disconnect();
		if (this.#socket !== undefined) this.#socket.onclose = null;
		this.#socket?.close();
		if (this.#audio.state !== "closed") void this.#audio.close();
	}

	#fail(problem: CallProblem): void {
		if (this.#closed) return;
		this.close();
		this.#events.failed(problem);
	}

	#json(message: object): void {
		if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.send(JSON.stringify(message));
	}

	#send(): void {
		if (this.#socket?.readyState !== WebSocket.OPEN) return;
		while (this.#inFlight.size < IN_FLIGHT && this.#queue.length > 0) {
			const { id, text } = this.#queue.shift()!;
			this.#inFlight.add(id);
			this.#json({ type: "speak", id, text });
		}
	}

	#message(message: { type: string; id?: string; sampleRate?: number; text?: string }): void {
		const { type, id, text } = message;
		if (type === "interim") {
			if (text !== undefined && heard(text) === "interrupt") this.#events.talking();
		} else if (type === "final" && text?.trim()) {
			const worth = heard(text);
			// One word over the agent's speech is dropped; in silence it is an answer.
			const speaking = this.#queue.length + this.#inFlight.size + this.#playing.size > 0;
			if (worth === "noise" || (worth === "aside" && speaking)) return;
			if (worth === "interrupt") this.#events.talking();
			this.#events.said(text.trim());
		} else if (type === "tts_start" && id !== undefined && this.#inFlight.has(id)) {
			this.#rates.set(id, message.sampleRate!);
		} else if ((type === "tts_done" || type === "tts_error" || type === "error") && id !== undefined) {
			this.#inFlight.delete(id);
			this.#send();
		}
	}

	// A `ScriptProcessorNode`, deprecated but everywhere: an audio worklet needs a script of the plugin's own, which
	// the page's content security policy doesn't load.
	#listen(mic: MediaStream): void {
		const source = this.#audio.createMediaStreamSource(mic);
		const capture = this.#audio.createScriptProcessor(4096, 1, 1);
		const step = this.#audio.sampleRate / MIC_RATE;
		capture.onaudioprocess = ({ inputBuffer }) => {
			if (this.#socket?.readyState !== WebSocket.OPEN) return;
			const input = inputBuffer.getChannelData(0);
			const out = new Int16Array(Math.floor(input.length / step));
			for (let i = 0; i < out.length; i++) {
				// The mean of the samples this one stands for, against aliasing.
				const from = Math.floor(i * step);
				const to = Math.max(from + 1, Math.floor((i + 1) * step));
				let sum = 0;
				for (let j = from; j < to; j++) sum += input[j]!;
				out[i] = Math.max(-1, Math.min(1, sum / (to - from))) * 0x7fff;
			}
			this.#socket.send(out);
		};
		source.connect(capture);
		// It runs only while connected; its output stays silent.
		capture.connect(this.#audio.destination);
		this.#capture = capture;
	}

	/** One chunk of agent speech: kind, id length, id, padding to even, PCM16LE. */
	#play(frame: ArrayBuffer): void {
		const bytes = new Uint8Array(frame);
		const length = bytes[1]!;
		const rate = this.#rates.get(String.fromCharCode(...bytes.subarray(2, 2 + length)));
		// Another kind, or a chunk of speech cancelled since.
		if (bytes[0] !== 1 || rate === undefined) return;
		const pcm = new Int16Array(frame, 2 + length + (length & 1));
		if (pcm.length === 0) return;
		const buffer = this.#audio.createBuffer(1, pcm.length, rate);
		const samples = buffer.getChannelData(0);
		for (let i = 0; i < pcm.length; i++) samples[i] = pcm[i]! / 0x8000;
		const source = this.#audio.createBufferSource();
		source.buffer = buffer;
		source.connect(this.#audio.destination);
		source.onended = () => this.#playing.delete(source);
		this.#playing.add(source);
		this.#playAt = Math.max(this.#playAt, this.#audio.currentTime);
		source.start(this.#playAt);
		this.#playAt += buffer.duration;
	}
}
