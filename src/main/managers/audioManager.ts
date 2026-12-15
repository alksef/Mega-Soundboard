import { ExposedEvent, Event } from "../../shared/events";
import { Group } from "../data/models/group";
import { GroupProgress } from "../data/models/playbackState";
import { IDirectPlayable, IDirectPlayableChild, isIBaseChild } from "../data/models/interfaces";
import UuidTree from "../data/models/uuidTree";
import EventSender from "../eventSender";
import MS from "../ms";
import { getHierarchy } from "../utils/utils";

// The audio is actually played on the renderer process using HTMLAudioElement.
// The audio manager is in the main process to have access to all the data.
// Otherwise, we would have to send current playing sounds to the main process before loading a soundboard.
/** An active playing instance, tied to the base (sound or group) it was launched from. */
type PlayingInstance = {
	/** Uuid of the sound being played. */
	soundUuid: string,
	/** Uuid of the base the instance was launched from. */
	sourceUuid: string,
};

/** A group playback that was accepted but has not settled (ended or been stopped) yet. */
type PendingLaunch = {
	/** The group the playback was launched from. */
	group: Group,
	/** Progress of the group before the launch advanced its Sequence/Shuffle cursors.
	 * Used to roll back failed starts so a variant is not consumed. */
	progressBefore: GroupProgress,
	/** Run generation of the group right after the launch advanced it. The rollback is only
	 * applied while the generation still matches: a manual reset, a mode change or a newer
	 * launch that happened in the meantime is not overwritten. Reorders and composition edits
	 * keep the rollback applicable — the group then restores the snapshot by uuid or
	 * reconciles it with the changed composition. */
	runVersionAfter: number,
	/** Uuids of the sounds the launch started. */
	soundUuids: string[],
};

export default class AudioManager {
	private currentKeyHoldHandle: string | null = null;

	/** Used when sounds do not overlap. */
	private readonly _onSingleInstanceChanged = new Event<IDirectPlayable | null>();
	get onSingleInstanceChanged(): ExposedEvent<IDirectPlayable | null> { return this._onSingleInstanceChanged.expose(); }

	/** Currently playing instances, tracked by sound uuid and launch source. */
	private readonly activeInstances: PlayingInstance[] = [];

	/** Accepted group launches that have not settled yet, used to commit or roll back progress. */
	private readonly pendingLaunches: PendingLaunch[] = [];

	/** Uuids of currently playing instances. */
	get playingInstances(): string[] {
		return this.activeInstances.map(x => x.soundUuid);
	}

	play(uuid: string, softError: boolean): void {
		const base = MS.instance.soundboardsCache.find(uuid);
		if (!base || !isIBaseChild(base)) throw Error("IBaseChild not found.");

		// Reject busy "skipWhenPlaying" groups before stopping anything, so the current
		// sound keeps playing and Sequence/Shuffle cursors do not advance.
	if (base instanceof Group && base.busyPolicy === "skipWhenPlaying" && this.isSourceBusy(base.getUuid())) return;

	// An empty group (or one holding only empty nested groups) is a no-op: keep the current
	// audio playing, leave the progress untouched and only report it as a soft error.
	if (base instanceof Group && !base.hasPlayableSounds()) {
		EventSender.send("playError", "The group is empty.");
		return;
	}

	const overlap = MS.instance.settingsCache.settings.quickActionStates.get("toggleSoundOverlap")!;
		if (!overlap) this.stopAllInternal();

		const hierarchy = getHierarchy(base);

		// Snapshot before getDirectPlayables() advances the Sequence/Shuffle cursors,
		// so a failed start can roll the group back without consuming a variant.
		const group = base instanceof Group ? base : null;
		const progressBefore = group ? group.captureProgress() : null;

		let playables: IDirectPlayableChild[] = [];
		try {
			playables = base.getDirectPlayables();
		} catch (error) {
			if (error instanceof Error) EventSender.send("playError", error.message);
			return;
		}

		if (group !== null) EventSender.send("groupProgressChanged", group.getProgressView());

		const allUuids = [...hierarchy, ...playables.map(x => x.getUuid())];
		const playData = {
			sounds: playables.map(p => ({ uuid: p.getUuid(), path: p.getAudioPath(), volume: p.getVolume() })),
			devices: MS.instance.settingsCache.getDevices(),
			loops: MS.instance.settingsCache.settings.quickActionStates.get("toggleSoundLooping")!
		};

		this.activeInstances.push(...playData.sounds.map(x => ({ soundUuid: x.uuid, sourceUuid: uuid })));

		if (group && progressBefore) {
			this.pendingLaunches.push({
				group: group,
				progressBefore: progressBefore,
				runVersionAfter: group.getRunVersion(),
				soundUuids: playData.sounds.map(x => x.uuid),
			});
		}

		EventSender.send("play", { data: playData, softError });
		EventSender.send("playing", allUuids); // No problem notifying multiple times for the same sound.
		this.updatePTTState();
	}

	/** Stops a single instance of the specified Playable. */
	stopInstance(uuid: string): void {
		const instanceIndex = this.activeInstances.findIndex(i => i.soundUuid === uuid);
		if (instanceIndex < 0) return; // Already stopped.

		this.removeInstance(instanceIndex);
		// The launch settled: its consumed variant is now committed for persistence.
		this.commitPendingLaunchesOf(uuid);
	}

	/** Handles a sound that failed to start (e.g. missing file): stops its instances and
	 * rolls back the group progress the launch had already advanced. */
	startFailed(uuid: string): void {
		// Roll back the most recent affected launch, so its consumed variant is not persisted.
		let failedSourceUuid: string | null = null;
		for (let i = this.pendingLaunches.length - 1; i >= 0; i--) {
			const launch = this.pendingLaunches[i]!;
			if (!launch.soundUuids.includes(uuid)) continue;
			this.pendingLaunches.splice(i, 1);
			// Only roll back when no manual reset and no newer launch happened since: otherwise
			// the stale snapshot would overwrite them. Reorders and composition edits do not
			// block the rollback: the group restores the snapshot by uuid or reconciles it.
			if (launch.group.getRunVersion() === launch.runVersionAfter) {
				launch.group.undoLaunch(launch.progressBefore);
				MS.instance.playbackStateCache.capture(launch.group);
				EventSender.send("groupProgressChanged", launch.group.getProgressView());
			}
			failedSourceUuid = launch.group.getUuid();
			break;
		}
		const instanceIndex = this.findLastInstanceIndex(uuid, failedSourceUuid);
		if (instanceIndex >= 0) this.removeInstance(instanceIndex);
	}

	private findLastInstanceIndex(soundUuid: string, sourceUuid: string | null): number {
		for (let i = this.activeInstances.length - 1; i >= 0; i--) {
			const instance = this.activeInstances[i]!;
			if (instance.soundUuid !== soundUuid) continue;
			if (sourceUuid !== null && instance.sourceUuid !== sourceUuid) continue;
			return i;
		}
		if (sourceUuid !== null) return this.findLastInstanceIndex(soundUuid, null);
		return -1;
	}

	/** Stops all instances of the specified Playable. */
	stop(uuid: string): void {
		const sounds = MS.instance.soundboardsCache.getAllSounds(uuid);
		const uuids = sounds.map(s => s.uuid);

		this.stopMultiple(uuids);
	}

	stopAll(): void {
		this.stopAllInternal();
		this.updatePTTState();
	}

	/** Returns the number of instances of playable that are playing. */
	getPlayingInstanceCount(uuid: string): number {
		return this.activeInstances.filter(x => x.soundUuid == uuid).length;
	}

	isAnyPlaying(): boolean {
		return this.activeInstances.length > 0;
	}

	/** Returns true when the specified base has active playing instances launched from it. */
	private isSourceBusy(sourceUuid: string): boolean {
		return this.activeInstances.some(x => x.sourceUuid === sourceUuid);
	}

	/** Sends the appropriate notifications to the renderer process when a playing playable is moved. */
	notifyMove(treeBefore: UuidTree, treeAfter: UuidTree): void {
		this.notifyChanges(treeBefore, treeAfter, this.playingInstances, this.playingInstances);
	}

	// ###

	/** Removes a single active instance and sends the appropriate notifications. */
	private removeInstance(instanceIndex: number): void {
		const uuid = this.activeInstances[instanceIndex]!.soundUuid;
		const soundboard = MS.instance.soundboardsCache.findSoundboardOf(uuid);
		if (!soundboard) throw Error("Could not find soundboard of playable to stop.");
		const tree = new UuidTree(soundboard);
		const playingBefore = this.playingInstances;

		this.activeInstances.splice(instanceIndex, 1);

		this.notifyChanges(tree, tree, playingBefore, this.playingInstances);

		if (this.getPlayingInstanceCount(uuid) === 0) {
			EventSender.send("stop", uuid);
		}
		this.updatePTTState();
	}

	/** Commits the progress of every pending launch that included the specified sound.
	 * Called when a launch settles normally (natural end or explicit stop), meaning its variant was consumed. */
	private commitPendingLaunchesOf(soundUuid: string): void {
		for (let i = this.pendingLaunches.length - 1; i >= 0; i--) {
			const launch = this.pendingLaunches[i]!;
			if (!launch.soundUuids.includes(soundUuid)) continue;
			this.pendingLaunches.splice(i, 1);
			MS.instance.playbackStateCache.capture(launch.group);
		}
	}

	private stopMultiple(uuids: Iterable<string>): void {
		const tree = MS.instance.soundboardsCache.getGeneralTree();
		const playingBefore = this.playingInstances;
		for (const uuid of uuids) {
			this.stopInstancesOf(uuid);
		}
		this.updatePTTState();
		this.notifyChanges(tree, tree, playingBefore, this.playingInstances);
	}

	private updatePTTState(): void {
		const playing = this.isAnyPlaying();
		if (playing && !this.currentKeyHoldHandle) {
			this.currentKeyHoldHandle =
				MS.instance.keybindManager.holdKeys(MS.instance.settingsCache.settings.pttKeys);
		}
		if (!playing && this.currentKeyHoldHandle) {
			MS.instance.keybindManager.releaseKeys(this.currentKeyHoldHandle);
			this.currentKeyHoldHandle = null;
		}
	}

	private stopAllInternal(): void {
		const tree = MS.instance.soundboardsCache.getGeneralTree();
		const playingBefore = this.playingInstances;
		for (const playing of playingBefore) {
			this.stopInstancesOf(playing);
		}
		this.notifyChanges(tree, tree, playingBefore, this.playingInstances);
	}

	/** Stops all instances of the specified Playable. */
	private stopInstancesOf(playableUuid: string): void {
		const instances = this.activeInstances.filter(x => x.soundUuid === playableUuid);
		if (instances.length <= 0) return;

		for (const instance of instances) {
			this.activeInstances.splice(this.activeInstances.indexOf(instance), 1);
		}

		EventSender.send("stop", playableUuid);
		// An explicit stop consumes the variant: commit the progress of its launch.
		this.commitPendingLaunchesOf(playableUuid);
	}

	private getChanges(
		treeBefore: UuidTree,
		treeAfter: UuidTree,
		playingBefore: string[],
		playingAfter: string[],
	): { added: string[], removed: string[] } {
		const totalPlayingBefore = treeBefore.nodes.filter(n => playingBefore.includes(n.uuid));
		const beforeWithAncestors = totalPlayingBefore.flatMap(n => n.getHierarchy()).map(n => n.uuid);

		const totalPlayingAfter = treeAfter.nodes.filter(n => playingAfter.includes(n.uuid));
		const afterWithAncestors = totalPlayingAfter.flatMap(n => n.getHierarchy()).map(n => n.uuid);

		const added = afterWithAncestors.filter(n => !beforeWithAncestors.includes(n));
		const removed = beforeWithAncestors.filter(n => !afterWithAncestors.includes(n));
		return { added, removed };
	}

	private notifyChanges(
		treeBefore: UuidTree,
		treeAfter: UuidTree,
		playingBefore: string[],
		playingAfter: string[],
	): void {
		const changes = this.getChanges(treeBefore, treeAfter, playingBefore, playingAfter);
		if (changes.removed.length > 0) EventSender.send("notPlaying", changes.removed);
		if (changes.added.length > 0) EventSender.send("playing", changes.added);
	}
}
