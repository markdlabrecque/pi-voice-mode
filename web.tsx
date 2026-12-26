// The call button beside Send: while on, what is said goes to this conversation as the person's message, and the
// agent's new answers are read aloud. Leaving the session ends the call.
import { IconButton } from "@earendil-works/elanor-react";
import { defineFacet, Translations, uuidv7 } from "@earendil-works/pi-roam/v1";
import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
import { AgentConversation } from "@earendil-works/pi-roam/v1/sessions";
import { type ConversationView, ErrorLine, useAction, useHeld, useMessages } from "@earendil-works/pi-roam/v1/web";
import { type ComposerButtonProps, composerPart } from "@earendil-works/pi-roam/v1/web/transcript";
import { useEffect, useRef, useState } from "react";
import { type CallProblem, VoiceCall } from "./call.ts";
import { Speech } from "./contract.ts";
import { messages } from "./messages.ts";
import { voicePlugin } from "./plugin.ts";
import { ReplyReader } from "./speech.ts";

export default defineFacet((_host, self) => {
	self.contribute(Translations, messages.translations);
	composerPart(self, { slot: "controls", part: voicePlugin.id("call"), component: CallButton });
});

/** Added to a call's first message, so the answers suit being heard. */
const SPOKEN_HINT = "(This is a voice call: answer briefly, in plain spoken sentences.)";

function CallButton({ where }: ComposerButtonProps) {
	const { session, conversation } = where;
	if (session === undefined || conversation === undefined) return null;
	return <Call conversation={conversation} key={`${session}/${conversation}`} session={session} />;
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

	if (feed.kind !== "ready" || speech.kind !== "ready") return null;
	const send = feed.held.can.send;
	const ask = speech.held.plain;
	if (send === undefined) return null;

	const stop = () => {
		running.current?.call.close();
		running.current = undefined;
		setOn(false);
	};
	const start = () => {
		if (view === null) return;
		let hinted = false;
		const reader = new ReplyReader(view);
		const call = new VoiceCall({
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
	};

	return (
		<>
			<IconButton
				aria-label={on ? t("end") : t("start")}
				aria-pressed={on}
				data-voice-call={on ? "on" : "off"}
				hierarchy={on ? "primary" : "tertiary"}
				onClick={on ? stop : start}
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
