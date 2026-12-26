// The plugin's texts people read.
import { voicePlugin } from "./plugin.ts";

export const messages = voicePlugin.messages({
	en: {
		start: "Start voice call",
		end: "End voice call",
		microphone: "No microphone: allow it for this site, over HTTPS.",
		notConfigured: "The speech service has no token set up.",
		unavailable: "The speech service can't be reached.",
		onlyPeople: "Only a person can talk.",
	},
	de: {
		start: "Sprachanruf starten",
		end: "Sprachanruf beenden",
		microphone: "Kein Mikrofon: für diese Seite über HTTPS erlauben.",
		notConfigured: "Für den Sprachdienst ist kein Token eingerichtet.",
		unavailable: "Der Sprachdienst ist nicht erreichbar.",
		onlyPeople: "Nur eine Person kann sprechen.",
	},
});
