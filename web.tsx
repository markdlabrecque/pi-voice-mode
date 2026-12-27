// The call button beside Send: while on, what is said goes to this conversation as the person's message, and the
// agent's new answers are read aloud. Leaving the session ends the call. On the new-session screen it sends the first
// message, and the call starts in the session that makes.
import { IconButton } from "@earendil-works/elanor-react";
import { defineFacet, Translations, uuidv7 } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { type ConversationView, ErrorLine, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { type CallProblem, VoiceCall } from "./call.ts";
import { Speech } from "./contract.ts";
import { messages } from "./messages.ts";
import { askCall, callWaits, type Pending, takeCall } from "./pending.ts";
import { voicePlugin } from "./plugin.ts";
import { ReplyReader } from "./speech.ts";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	composerPart(self, { slot: "controls", part: voicePlugin.id("call"), component: CallButton });
});

/** Added to a call's first message, so the answers suit being heard. */
const SPOKEN_HINT = "(This is a voice call: answer briefly, in plain spoken sentences.)";

function CallButton({ where, insert }: ComposerButtonProps) {
	const { session, conversation } = where;
	if (session === undefined) return <NewCall insert={insert} />;
	if (conversation === undefined) return null;
	return <Call conversation={conversation} key={`${session}/${conversation}`} session={session} />;
}

/**
 * Outside a session a composer button can't send, so this presses the composer's own Send, which keeps the model and
 * folder picked there. An empty field gets opening words first.
 */
function NewCall({ insert }: Pick<ComposerButtonProps, "insert">) {
	const { t } = useMessages(messages);
	const start = (event: MouseEvent<HTMLElement>) => {
		let box: HTMLElement | null = event.currentTarget;
		while (box !== null && box.querySelector("[data-composer-send]") === null) box = box.parentElement;
		if (box === null) return;
		const send = () => box.querySelector<HTMLButtonElement>("[data-composer-send]");
		const ready = () => {
			const button = send();
			return button !== null && !button.disabled && button.getAttribute("aria-disabled") !== "true";
		};
		// Alone, as it names the session; the request for spoken answers goes with the first words said.
		if (!ready()) insert(t("opening"));
		const audio = new AudioContext();
		void audio.resume();
		askCall({ audio });
		// Send turns on a render after the words are in.
		const press = (tries: number) => {
			if (ready()) send()?.click();
			else if (tries > 0) requestAnimationFrame(() => press(tries - 1));
		};
		press(30);
	};
	return (
		<IconButton aria-label={t("start")} data-voice-call="new" hierarchy="tertiary" onClick={start}>
			<PhoneIcon />
		</IconButton>
	);
}

const VIEW = ["view"] as const;
const NONE = [] as const;

function Call(props: { session: NonNullable<ComposerButtonProps["where"]["session"]>; conversation: ConversationKey }) {
	const { session, conversation } = props;
	const { t } = useMessages(messages);
	const feed = useHeld(AgentConversation, { session, conversation }, VIEW);
	const speech = useHeld(Speech, {}, NONE);
	const sends = useAction(feed.kind === "ready" ? feed.held : undefined);
	const asks = useAction(speech.kind === "ready" ? speech.held : undefined);
	const [on, setOn] = useState(false);
	const [problem, setProblem] = useState<CallProblem>();
	const running = useRef<{ call: VoiceCall; reader: ReplyReader }>(undefined);
	const view = feed.kind === "ready" ? (feed.held.data.view as ConversationView | null) : null;

	useEffect(() => {
		const current = running.current;
		if (current !== undefined && view !== null) current.call.speak(current.reader.next(view));
	}, [view]);
	useEffect(() => () => running.current?.call.close(), []);
	// Takes over a call asked for on the new-session screen, once this conversation can be read and written.
	const startPending = useRef<(call: Pending) => void>(undefined);
	const readable = view !== null && feed.kind === "ready" && speech.kind === "ready" && feed.held.can.send;
	useEffect(() => {
		if (!readable || !callWaits()) return;
		// An answered conversation is not the one just made.
		if (view?.entries.some((entry) => entry.kind === "pi.assistant")) return;
		const call = takeCall();
		if (call !== undefined) startPending.current?.(call);
	}, [readable, view]);

	if (feed.kind !== "ready" || speech.kind !== "ready") return null;
	const send = feed.held.can.send;
	const ask = speech.held.plain;
	if (send === undefined) return null;

	const stop = () => {
		running.current?.call.close();
		running.current = undefined;
		setOn(false);
	};
	const start = (audio: AudioContext, from: ConversationView) => {
		let hinted = false;
		const reader = new ReplyReader(from);
		const call = new VoiceCall(audio, {
			talking: () => {
				reader.interrupt();
				call.hush();
			},
			said: (words) => {
				const parts = [hinted ? words : `${words}\n\n${SPOKEN_HINT}`];
				hinted = true;
				void sends.overlap((ctx) => send.submit({ parts, whenBusy: "steer", requestId: uuidv7() }, ctx));
			},
			failed: (why) => {
				stop();
				setProblem(why);
			},
		});
		running.current = { call, reader };
		setProblem(undefined);
		setOn(true);
		void call.start(async () => {
			const answer = await asks.run((ctx) => ask.address({}, ctx));
			if (answer.kind !== "done") throw new Error("no address");
			return answer.value;
		});
		if (view !== null) call.speak(reader.next(view));
	};
	// A new session has no history: every answer in it is read out.
	startPending.current = ({ audio }) => start(audio, { entries: [], docs: {} } as never);
	const press = () => {
		if (view !== null) start(new AudioContext(), view);
	};

	return (
		<>
			<IconButton
				aria-label={on ? t("end") : t("start")}
				aria-pressed={on}
				data-voice-call={on ? "on" : "off"}
				hierarchy={on ? "primary" : "tertiary"}
				onClick={on ? stop : press}
			>
				<PhoneIcon />
			</IconButton>
			<ErrorLine text={problem === undefined ? sends.error : t(problem)} />
		</>
	);
}

function PhoneIcon() {
	return (
		<svg aria-hidden="true" fill="currentColor" height="1em" viewBox="0 0 24 24" width="1em">
			<path d="M6.6 10.8a15 15 0 0 0 6.6 6.6l2.2-2.2a1 1 0 0 1 1-.25 11 11 0 0 0 3.6.6 1 1 0 0 1 1 1V20a1 1 0 0 1-1 1A17 17 0 0 1 3 4a1 1 0 0 1 1-1h3.5a1 1 0 0 1 1 1 11 11 0 0 0 .6 3.6 1 1 0 0 1-.25 1z" />
		</svg>
	);
}
