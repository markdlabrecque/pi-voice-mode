// The plugin's texts people read.
import { voicePlugin } from "./plugin.ts";

export const messages = voicePlugin.messages({
	en: {
		start: "Start voice call",
		opening: "Let's talk.",
		end: "End voice call",
		insecure: "The browser gives the microphone only over HTTPS or on localhost.",
		blocked:
			"Microphone blocked. Allow it from the icon beside the address (or the system's privacy settings), then try again.",
		noMicrophone: "No microphone found. Connect one, then try again.",
		microphone: "The microphone didn't start. Another app may be using it.",
		notConfigured: "The speech service has no token set up.",
		unavailable: "The speech service can't be reached.",
		onlyPeople: "Only a person can talk.",
	},
	de: {
		start: "Sprachanruf starten",
		opening: "Lass uns reden.",
		end: "Sprachanruf beenden",
		insecure: "Der Browser gibt das Mikrofon nur über HTTPS oder auf localhost frei.",
		blocked:
			"Mikrofon blockiert. Über das Symbol neben der Adresse (oder die Datenschutzeinstellungen des Systems) erlauben und erneut versuchen.",
		noMicrophone: "Kein Mikrofon gefunden. Eines anschließen und erneut versuchen.",
		microphone: "Das Mikrofon ist nicht gestartet. Vielleicht nutzt es eine andere App.",
		notConfigured: "Für den Sprachdienst ist kein Token eingerichtet.",
		unavailable: "Der Sprachdienst ist nicht erreichbar.",
		onlyPeople: "Nur eine Person kann sprechen.",
	},
});
