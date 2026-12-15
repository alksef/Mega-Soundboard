import { GroupMode } from "../../../shared/models/dataInterfaces";
import { JSONObject } from "./interfaces";

/** Persisted playback progress of a single group. Stored separately from soundboard settings. */
export interface GroupProgress {
	/** Mode at capture time. Progress is dropped when the group uses another mode. */
	mode: GroupMode,
	/** Uuids of the direct children at capture time. On restore only the set of uuids must
	 * match; the same entries in another order are accepted and the state is rebuilt by uuid. */
	childUuids: string[],
	/** Cursor of the sequence mode: index of the last played child, or the position in front
	 * of the upcoming child after the latter was removed. -1 when nothing was played yet. */
	sequenceIndex: number,
	/** Planned order of the current shuffle cycle. */
	shuffleOrder: string[],
	/** Position inside the shuffle cycle. Equals shuffleOrder.length when the cycle is exhausted. */
	shuffleIndex: number,
	/** Uuid of the last directly selected child. */
	lastChoiceUuid: string | null,
}

export function serializePlaybackState(groups: Map<string, GroupProgress>): JSONObject {
	const groupsData: { [uuid: string]: GroupProgress } = {};
	for (const [uuid, progress] of groups) {
		groupsData[uuid] = progress;
	}
	return { groups: groupsData };
}

export function parsePlaybackState(data: JSONObject): Map<string, GroupProgress> {
	const groups = new Map<string, GroupProgress>();
	const groupsData = data["groups"];
	if (typeof groupsData !== "object" || groupsData === null) return groups;
	for (const [uuid, value] of Object.entries(groupsData)) {
		const progress = parseGroupProgress(value);
		if (progress) groups.set(uuid, progress);
	}
	return groups;
}

function parseGroupProgress(data: unknown): GroupProgress | null {
	if (typeof data !== "object" || data === null) return null;
	const obj = data as { [key: string]: unknown };
	if (!isGroupMode(obj["mode"])) return null;
	if (!isStringArray(obj["childUuids"]) || !isStringArray(obj["shuffleOrder"])) return null;
	if (typeof obj["sequenceIndex"] !== "number" || typeof obj["shuffleIndex"] !== "number") return null;
	const lastChoice = obj["lastChoiceUuid"];
	if (lastChoice !== null && typeof lastChoice !== "string") return null;
	return {
		mode: obj["mode"],
		childUuids: obj["childUuids"],
		sequenceIndex: Math.trunc(obj["sequenceIndex"]),
		shuffleOrder: obj["shuffleOrder"],
		shuffleIndex: Math.trunc(obj["shuffleIndex"]),
		lastChoiceUuid: typeof lastChoice === "string" ? lastChoice : null,
	};
}

function isGroupMode(value: unknown): value is GroupMode {
	return value === "sequence" || value === "random" || value === "first" ||
		value === "combine" || value === "shuffle";
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(x => typeof x === "string");
}
