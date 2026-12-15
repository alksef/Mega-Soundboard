import { randomUUID } from "crypto";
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
/** An active playing instance: one launched copy of a sound, tied to the base it was launched from. */
type PlayingInstance = {
	/** Identifies this copy. The renderer reports it back when the sound starts, ends or fails
	 * to start: with Overlap the same sound can play several times at once (directly and through
	 * a group), so the sound uuid alone does not tell the copies apart. */
	instanceId: string,
	/** Uuid of the sound being played. */
	soundUuid: string,
	/** Uuid of the base the instance was launched from. */
	sourceUuid: string,
	/** Set once the renderer reported that the sound is playing. */
	started: boolean,
};

/** A group as it was right before a launch touched it. */
type GroupSnapshot = {
	group: Group,
	/** Progress of the group before the launch advanced its Sequence/Shuffle cursors.
	 * Used to roll back failed starts so a variant is not consumed. */
	progressBefore: GroupProgress,
	/** Progress version before the launch: a group that chose a sound for the launch bumped it. */
	progressVersionBefore: number,
};

/** A group the launch advanced: the launched one or one nested in it that chose a sound. */
type LaunchGroup = {
	group: Group,
	progressBefore: GroupProgress,
	/** Progress right after this launch chose its sound, used when a newer unconfirmed
	 * launch has already moved the group's in-memory cursor further ahead. */
	progressAfter: GroupProgress,
	/** Run generation of the group right after the launch advanced it. The rollback is only
	 * applied while the generation still matches: a manual reset, a mode change or a newer
	 * launch that happened in the meantime is not overwritten. Reorders and composition edits
	 * keep the rollback applicable — the group then restores the snapshot by uuid or
	 * reconciles it with the changed composition. */
	runVersionAfter: number,
	/** Reset generation right after the launch, so a manual reset/mode change is not overwritten. */
	resetVersionAfter: number,
	/** Monotonic launch order, so an older launch finishing late never overwrites a newer confirmed one. */
	launchSeq: number,
	/** Instances from this group's branch only (for Combine, each child branch settles independently). */
	branchInstanceIds: Set<string>,
	/** Failed instances from this branch; the branch rolls back only when all of them fail. */
	failedInstanceIds: Set<string>,
	confirmed: boolean,
	failed: boolean,
	rolledBack: boolean,
	settled: boolean,
};

/** A group playback that was accepted but has not settled (ended or been stopped) yet. */
type PendingLaunch = {
	/** Every group that chose a sound for the launch, outermost first. */
	groups: LaunchGroup[],
};

export default class AudioManager {
	private currentKeyHoldHandle: string | null = null;

	/** Used when sounds do not overlap. */
	private readonly _onSingleInstanceChanged = new Event<IDirectPlayable | null>();
	get onSingleInstanceChanged(): ExposedEvent<IDirectPlayable | null> { return this._onSingleInstanceChanged.expose(); }

	/** Currently playing instances, tracked by launch and sound uuid. */
	private readonly activeInstances: PlayingInstance[] = [];

	/** Accepted group launches that have not settled yet, used to commit or roll back progress. */
	private readonly pendingLaunches: PendingLaunch[] = [];

	private nextLaunchSeq = 0;
	private readonly lastCommittedSeq = new WeakMap<Group, number>();
	private readonly groupLaunches = new WeakMap<Group, LaunchGroup[]>();
	private readonly latestRunVersion = new WeakMap<Group, { resetVersion: number, runVersion: number }>();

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

		// Snapshot every group the launch can advance, the nested ones included, before
		// getDirectPlayables() moves their Sequence/Shuffle cursors.
		const snapshots = base instanceof Group ? this.snapshotGroups(base) : [];

		let playables: IDirectPlayableChild[];
		try {
			playables = base.getDirectPlayables();
		} catch (error) {
			if (error instanceof Error) EventSender.send("playError", error.message);
			return;
		}

		const playData = {
			sounds: playables.map(p => ({
				uuid: p.getUuid(),
				instanceId: randomUUID(),
				path: p.getAudioPath(),
				volume: p.getVolume(),
			})),
			devices: MS.instance.settingsCache.getDevices(),
			loops: MS.instance.settingsCache.settings.quickActionStates.get("toggleSoundLooping")!
		};

		const launchGroups = this.getLaunchGroups(
			snapshots,
			playables,
			playData.sounds.map(x => x.instanceId),
		);
		for (const { group } of launchGroups) {
			EventSender.send("groupProgressChanged", group.getProgressView());
		}

		const allUuids = [...hierarchy, ...playables.map(x => x.getUuid())];

		this.activeInstances.push(...playData.sounds.map(x => ({
			instanceId: x.instanceId, soundUuid: x.uuid, sourceUuid: uuid, started: false,
		})));

		if (launchGroups.length > 0) {
			this.pendingLaunches.push({
				groups: launchGroups,
			});
		}

		EventSender.send("play", { data: playData, softError });
		EventSender.send("playing", allUuids); // No problem notifying multiple times for the same sound.
		this.updatePTTState();
	}

	/** Settles the instance the renderer reported as ended: removes it and commits the progress
	 * of its launch, whose consumed variant is final now. */
	stopInstance(instanceId: string): void {
		const instanceIndex = this.activeInstances.findIndex(i => i.instanceId === instanceId);
		if (instanceIndex < 0) return; // Already stopped or unknown.

		this.removeInstance(instanceIndex);
		this.commitPendingLaunchOf(instanceId);
	}

	/** Takes note that the instance the renderer reported is playing. A launch that started
	 * consumed its variant, even when the app exits before the sound ends. */
	soundStarted(instanceId: string): void {
		const instance = this.activeInstances.find(i => i.instanceId === instanceId);
		if (instance) instance.started = true;
		for (const launch of this.pendingLaunches) {
			for (const lg of launch.groups) {
				if (lg.branchInstanceIds.has(instanceId)) lg.confirmed = true;
			}
		}
	}

	/** Handles an instance that failed to start (e.g. missing file): rolls back the group
	 * progress its launch had already advanced and removes the instance. Other instances of
	 * the same sound are not touched. */
	startFailed(instanceId: string): void {
		this.rollbackPendingLaunchOf(instanceId);
		const instanceIndex = this.activeInstances.findIndex(i => i.instanceId === instanceId);
		if (instanceIndex >= 0) this.removeInstance(instanceIndex);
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

	/** Commits the progress of the launches that started playing but have not settled yet,
	 * e.g. because a long or looped sound is still playing when the app exits. A launch whose
	 * start was not confirmed is left out: its earlier progress stays the persisted one, so
	 * its variant is not consumed. Called right before the playback state is flushed on exit. */
	commitStartedLaunches(): void {
		for (const launch of this.pendingLaunches) {
			for (const lg of launch.groups) {
				if (lg.settled) continue;
				const started = this.activeInstances.some(
					i => i.started && lg.branchInstanceIds.has(i.instanceId));
				if (!started) continue;
				this.commitLaunchGroup(lg);
			}
		}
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

	/** The group and every group nested in it, captured before a launch. */
	private snapshotGroups(group: Group): GroupSnapshot[] {
		const groups = [group, ...group.findChildrenRecursive(c => c instanceof Group)] as Group[];
		return groups.map(g => ({
			group: g,
			progressBefore: g.captureProgress(),
			progressVersionBefore: g.getProgressVersion(),
		}));
	}

	/** The groups a launch advanced: the launched one, and every nested group that consumed a
	 * variant while the launch chose its sounds (it bumped its progress version). Each group is
	 * paired with only the instances from its own branch. */
	private getLaunchGroups(
		snapshots: GroupSnapshot[],
		playables: readonly IDirectPlayableChild[],
		instanceIds: readonly string[],
	): LaunchGroup[] {
		const branchMap = new Map<Group, Set<string>>();
		for (const snapshot of snapshots) branchMap.set(snapshot.group, new Set<string>());

		for (let i = 0; i < playables.length; i++) {
			const instanceId = instanceIds[i]!;
			let cursor = playables[i]!.parent;
			while (cursor) {
				if (cursor instanceof Group) {
					const branch = branchMap.get(cursor);
					if (branch) branch.add(instanceId);
				}
				cursor = "parent" in cursor ? (cursor as { parent?: unknown }).parent as typeof cursor : undefined;
			}
		}

		const launchSeq = ++this.nextLaunchSeq;
		const launchGroups: LaunchGroup[] = snapshots
			.filter((snapshot, index) => index === 0 ||
				snapshot.group.getProgressVersion() !== snapshot.progressVersionBefore)
			.map(snapshot => ({
				group: snapshot.group,
				progressBefore: snapshot.progressBefore,
				progressAfter: snapshot.group.captureProgress(),
				runVersionAfter: snapshot.group.getRunVersion(),
				resetVersionAfter: snapshot.group.getResetVersion(),
				launchSeq,
				branchInstanceIds: branchMap.get(snapshot.group)!,
				failedInstanceIds: new Set<string>(),
				confirmed: false,
				failed: false,
				rolledBack: false,
				settled: false,
			}))
			.filter(lg => lg.branchInstanceIds.size > 0);

		for (const lg of launchGroups) {
			let history = this.groupLaunches.get(lg.group);
			if (!history) {
				history = [];
				this.groupLaunches.set(lg.group, history);
			}
			history.push(lg);
			this.latestRunVersion.set(lg.group, {
				resetVersion: lg.resetVersionAfter,
				runVersion: lg.runVersionAfter,
			});
		}
		return launchGroups;
	}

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

	/** Persists the confirmed progress of one LaunchGroup without letting an older launch
	 * overwrite a newer confirmed one or an unconfirmed newer launch leak its cursor. */
	private commitLaunchGroup(lg: LaunchGroup): void {
		if (lg.settled) return;
		lg.settled = true;
		lg.confirmed = true;

		const lastSeq = this.lastCommittedSeq.get(lg.group) ?? 0;
		if (lg.launchSeq <= lastSeq) {
			this.pruneGroupHistory(lg.group);
			return;
		}
		if (lg.group.getResetVersion() !== lg.resetVersionAfter) {
			this.pruneGroupHistory(lg.group);
			return;
		}

		this.lastCommittedSeq.set(lg.group, lg.launchSeq);
		if (lg.group.getRunVersion() === lg.runVersionAfter) {
			MS.instance.playbackStateCache.capture(lg.group);
		} else {
			MS.instance.playbackStateCache.captureSnapshot(lg.group.getUuid(), lg.progressAfter);
		}
		this.pruneGroupHistory(lg.group);
	}

	/** Commits the progress of every unsettled group branch that owns the specified instance.
	 * Called when the instance settles normally (natural end or explicit stop). */
	private commitPendingLaunchOf(instanceId: string): void {
		for (let i = this.pendingLaunches.length - 1; i >= 0; i--) {
			const launch = this.pendingLaunches[i]!;
			for (const lg of launch.groups) {
				if (!lg.settled && lg.branchInstanceIds.has(instanceId)) {
					this.commitLaunchGroup(lg);
				}
			}
			if (launch.groups.every(g => g.settled)) {
				this.pendingLaunches.splice(i, 1);
			}
		}
	}

	/** Records a failed instance start on every unsettled group branch that owns it and rolls
	 * back a branch only when every instance in that branch has failed. */
	private rollbackPendingLaunchOf(instanceId: string): void {
		for (let i = this.pendingLaunches.length - 1; i >= 0; i--) {
			const launch = this.pendingLaunches[i]!;
			for (const lg of launch.groups) {
				if (lg.settled || !lg.branchInstanceIds.has(instanceId)) continue;
				lg.failedInstanceIds.add(instanceId);
				if (lg.failedInstanceIds.size < lg.branchInstanceIds.size) continue;

				lg.settled = true;
				lg.failed = true;
				this.applyDeferredRollback(lg);
			}
			if (launch.groups.every(g => g.settled)) {
				this.pendingLaunches.splice(i, 1);
			}
		}
	}

	/** Rolls back a failed LaunchGroup together with any immediately preceding unconfirmed
	 * failed launches once no newer non-failed launch protects the cursor. Never persists
	 * an earlier unconfirmed launch's progress into PlaybackStateCache. */
	private applyDeferredRollback(lg: LaunchGroup): void {
		const currentResetVersion = lg.group.getResetVersion();
		const lastCommitted = this.lastCommittedSeq.get(lg.group) ?? 0;
		if (lg.resetVersionAfter !== currentResetVersion || lg.launchSeq <= lastCommitted) {
			// Belongs to an older reset generation or precedes an already committed launch:
			// free it without rolling back newer progress.
			lg.rolledBack = true;
			this.pruneGroupHistory(lg.group);
			return;
		}

		const history = (this.groupLaunches.get(lg.group) ?? [lg])
			.filter(h => h.resetVersionAfter === currentResetVersion && h.launchSeq > lastCommitted);
		const hasNewerActive = history.some(h => h.launchSeq > lg.launchSeq && !h.failed && !h.rolledBack);
		if (hasNewerActive) return;

		const activeTail = history.filter(h => !h.rolledBack);
		const failedTail: LaunchGroup[] = [];
		for (let j = activeTail.length - 1; j >= 0; j--) {
			const entry = activeTail[j]!;
			if (!entry.failed) break;
			failedTail.unshift(entry);
		}
		if (failedTail.length === 0) {
			this.pruneGroupHistory(lg.group);
			return;
		}

		const earliestFailed = failedTail[0]!;
		const latest = this.latestRunVersion.get(lg.group);
		const tailRunVersion = latest && latest.resetVersion === currentResetVersion
			? latest.runVersion
			: failedTail[failedTail.length - 1]!.runVersionAfter;
		for (const entry of failedTail) entry.rolledBack = true;

		if (lg.group.getRunVersion() !== tailRunVersion) {
			this.pruneGroupHistory(lg.group);
			return;
		}

		lg.group.undoLaunch(earliestFailed.progressBefore);

		const hasPriorUnconfirmed = activeTail.some(
			h => h.launchSeq > lastCommitted && h.launchSeq < earliestFailed.launchSeq && !h.confirmed && !h.failed);
		if (!hasPriorUnconfirmed) {
			MS.instance.playbackStateCache.capture(lg.group);
		}
		EventSender.send("groupProgressChanged", lg.group.getProgressView());
		this.pruneGroupHistory(lg.group);
	}

	/** Drops settled/rolled-back entries once no unsettled launch still depends on them. */
	private pruneGroupHistory(group: Group): void {
		const history = this.groupLaunches.get(group);
		if (!history) return;

		const currentResetVersion = group.getResetVersion();
		const lastCommitted = this.lastCommittedSeq.get(group) ?? 0;

		for (let i = history.length - 1; i >= 0; i--) {
			const entry = history[i]!;
			if (entry.resetVersionAfter !== currentResetVersion ||
				entry.rolledBack ||
				(entry.settled && entry.launchSeq <= lastCommitted)) {
				history.splice(i, 1);
			}
		}

		if (!history.some(h => !h.settled)) {
			this.groupLaunches.delete(group);
			return;
		}

		// Any settled entry at or before the latest confirmed launch can never be part of a
		// future failedTail rollback or unconfirmed boundary.
		let lastConfirmedIdx = -1;
		for (let i = history.length - 1; i >= 0; i--) {
			if (history[i]!.confirmed) {
				lastConfirmedIdx = i;
				break;
			}
		}
		for (let i = lastConfirmedIdx; i >= 0; i--) {
			if (history[i]!.settled) history.splice(i, 1);
		}

		if (history.length === 0) this.groupLaunches.delete(group);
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
		// An explicit stop consumes the variant: commit the progress of the launches that were stopped.
		for (const instance of instances) this.commitPendingLaunchOf(instance.instanceId);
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
