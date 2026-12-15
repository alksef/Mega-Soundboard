import { IDevice, IPlayableArgs, Optional } from "../interfaces";
import { ActionName } from "../quickActions";

export interface IBaseData {
	uuid: string;
	name: string;
	volume: number;
	keys: number[];
	isGroup: boolean;
}

export interface ISoundData extends IBaseData {
	path: string;
}

export type GroupMode = "sequence" | "random" | "first" | "combine" | "shuffle";
export type GroupBusyPolicy = "app" | "skipWhenPlaying";
export interface IGroupData extends IBaseData {
	mode: GroupMode;
	busyPolicy: GroupBusyPolicy;
	progress?: IGroupProgressView;
}

/** UI-facing snapshot of the playback progress of a single group. */
export interface IGroupProgressView {
	groupUuid: string;
	/** Shuffle: number of entries already played in the current cycle. Sequence: 1-based position
	 * of the last played child, or 0 when it has not played yet / was reset. Other modes: 0. */
	playedCount: number;
	/** Current number of direct children of the group. */
	totalCount: number;
	/** Shuffle: uuids of the played entries of the current cycle. Other modes: []. */
	playedChildUuids: string[];
}

export interface ISoundboardData extends IBaseData {
	linkedFolder: string | null;
	hasSounds: boolean;
}

/** The last uuid belongs to the deepest item. The first belongs to the root. */
export type UuidHierarchyData = string[];

/** One launched copy of a sound. */
export type Audio = {
	uuid: string,
	/** Identifies this copy among the instances of the same sound. Sent back to the main
	 * process when the copy starts, ends or fails to start. */
	instanceId: string,
	path: string,
	volume: number
}

export type PlayData = {
	sounds: Audio[],
	devices: readonly IDevice[],
	loops: boolean,
}

export interface ISettingsData {
	minToTray: boolean,
	mainDevice: string,
	secondaryDevice: string,
	mainDeviceVolume: number,
	secondaryDeviceVolume: number,
	selectedSoundboard: number,
	latestLogViewed: number,
	showSoundDragTutorial: boolean,
	soundsLocation: string,
	pttKeys: number[],
	processKeysOnRelease: boolean,
	windowSize: number[],
	windowPosition: number[],
	windowIsMaximized: boolean,
	quickActionKeys: Map<ActionName, number[]>,
	quickActionStates: Map<ActionName, boolean>,
}

export type OptionalSettings = Optional<ISettingsData>;

export interface IInitialContent {
	readonly settings: ISettingsData,
	readonly soundboards: ISoundboardData[],
	readonly initialPlayables: IPlayableArgs[],
	readonly shouldShowChangelog: boolean,
}
