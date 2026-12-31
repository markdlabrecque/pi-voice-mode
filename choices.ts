// `GET …/v1/converse/choices`: the Pi's projects Converse offers to pick before talking, for the key's holder. They are
// listed as pi-dispatcher lists them: every project of the machine owner's places (`RolePlaces` of kind Project) that is
// not Private, sorted by name. Each is `{ id, label }`, the label being the project's name. No dispatcher setting is read.
import {
	BACKGROUND_CONTEXT,
	type Context,
	type Ctx,
	type Host,
	PI_WORKSPACE,
	type PiRoamPrincipal,
	RolePlaces,
	reportError,
	until,
	Workspace,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { Project } from "@earendil-works/pi-roam/v1/coding";
import type { HttpRequest, HttpResponse } from "@earendil-works/pi-roam/v1/server";
import { People } from "@earendil-works/pi-roam/v1/server";
import { admitted, failure } from "./converse.ts";
import { PROTOCOL_ID } from "./news.ts";
import { voicePlugin } from "./plugin.ts";

export const CHOICES_PATH = voicePlugin.route("v1/converse/choices");

/** At most this many choices, each labelled in at most this many code points. */
export const CHOICE_MAX = 12;
export const CHOICE_NAME_MAX = 40;

export type Choice = { id: WorkspaceId; label: string };

type Root = Pick<Host<PiRoamPrincipal>, "root">;

/** The projects that are not Private, sorted by label (the id breaking ties), as the machine owner sees them. */
export async function projectChoices(host: Root, ctx: Context): Promise<Choice[]> {
	const owner = await host.root(async (root) => (await root.get(People, {})).owner({}, root), ctx);
	const principal: PiRoamPrincipal = { kind: "person", person: owner.person, name: owner.name };
	return host.root(async (as) => sorted(await notPrivate(as, await projects(as))), ctx, { principal });
}

/** Every project where `as` has a role, with its parent. */
async function projects(as: Ctx<PiRoamPrincipal>) {
	const params = { under: PI_WORKSPACE, kind: Project.name, containers: false, makes: "", activity: false };
	const places = await as.get(RolePlaces, params);
	try {
		const { rows } = await until(places.list, () => true, as);
		return rows.map((row) => ({
			id: row.workspace,
			name: row.name,
			parent: row.path.at(-2)?.workspace ?? PI_WORKSPACE,
		}));
	} finally {
		places.release();
	}
}

/** `listed` less the Private projects and those `as` is not present at: read from each parent's children once. */
async function notPrivate(as: Ctx<PiRoamPrincipal>, listed: { id: WorkspaceId; name: string; parent: WorkspaceId }[]) {
	const open = new Set<WorkspaceId>();
	for (const parent of new Set(listed.map((project) => project.parent))) {
		const workspace = await as.get(Workspace, { workspace: parent });
		try {
			for (const row of (await until(workspace.children, () => true, as)).rows)
				if (row.presence.kind === "present" && !row.presence.access.private) open.add(row.workspace);
		} finally {
			workspace.release();
		}
	}
	return listed.filter((project) => open.has(project.id)).map(({ id, name }) => ({ id, label: name }));
}

function sorted(choices: Choice[]): Choice[] {
	return choices.sort((a, b) => a.label.localeCompare(b.label) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * The first `CHOICE_MAX` of sorted `projects` labelled in at most `CHOICE_NAME_MAX` code points, with a protocol id; the
 * rest counted.
 */
export function pickChoices(projects: readonly Choice[]): { choices: Choice[]; omitted: number } {
	const choices: Choice[] = [];
	let omitted = 0;
	for (const project of projects) {
		const fits = [...project.label].length <= CHOICE_NAME_MAX && PROTOCOL_ID.test(project.id);
		if (choices.length < CHOICE_MAX && fits) choices.push(project);
		else omitted++;
	}
	return { choices, omitted };
}

/** `GET …/v1/converse/choices`: `{ choices: [{ id, label }], omitted }` for the key's holder. */
export async function choices(host: Root, request: HttpRequest, ctx: Context): Promise<HttpResponse> {
	const found = await admitted(request);
	if ("kind" in found) return found;
	try {
		return { kind: "json", value: pickChoices(await projectChoices(host, ctx)) };
	} catch (error) {
		reportError("voice: Converse's choices", error, BACKGROUND_CONTEXT);
		return failure(502, "choices_unavailable", "The projects could not be read");
	}
}

/** The line added to a message for choice `id`, when it is one of the choices now; else undefined. */
export async function chosenLine(host: Root, id: string, ctx: Context): Promise<string | undefined> {
	const chosen = pickChoices(await projectChoices(host, ctx)).choices.find((choice) => choice.id === id);
	return chosen === undefined ? undefined : `The user picked the project "${chosen.label}".`;
}
