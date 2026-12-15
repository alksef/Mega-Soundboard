import DataAccess from "./dataAccess";
import { Group } from "./models/group";
import { GroupProgress } from "./models/playbackState";
import { Soundboard } from "./models/soundboard";

/** Caches the playback progress of groups and persists it to a separate state file.
 * Frequent writes are merged with a debounce and flushed synchronously on graceful app exit. */
export default class PlaybackStateCache {
	private static readonly saveDebounceMs = 500;

	private readonly groups: Map<string, GroupProgress>;
	private saveTimer: NodeJS.Timeout | null = null;

	constructor(groups: Map<string, GroupProgress>) {
		this.groups = groups;
	}

	/** Applies the persisted progress to the loaded groups, resetting/dropping stale entries. */
	restore(soundboards: readonly Soundboard[]): void {
		const groups: Group[] = [];
		for (const soundboard of soundboards) {
			for (const child of soundboard.findChildrenRecursive(p => p instanceof Group)) {
				groups.push(child as Group);
			}
		}

		let changed = false;
		const restored = new Set<string>();
		for (const group of groups) {
			const progress = this.groups.get(group.getUuid());
			if (!progress) continue;
			if (group.applyProgress(progress)) {
				restored.add(group.getUuid());
			} else {
				changed = true; // Stale progress: composition or mode changed between launches.
			}
		}
		// Drop entries of groups that do not exist anymore.
		for (const uuid of [...this.groups.keys()]) {
			if (!restored.has(uuid)) {
				this.groups.delete(uuid);
				changed = true;
			}
		}
		if (changed) this.scheduleSave();
	}

	/** Stores the current progress of the specified group and schedules a debounced save. */
	capture(group: Group): void {
		this.groups.set(group.getUuid(), group.captureProgress());
		this.scheduleSave();
	}

	/** Stores a pre-captured progress snapshot for the specified group and schedules a debounced save. */
	captureSnapshot(groupUuid: string, progress: GroupProgress): void {
		this.groups.set(groupUuid, progress);
		this.scheduleSave();
	}

	/** Removes the persisted progress of groups that do not exist anymore (removed or ungrouped). */
	drop(uuids: string[]): void {
		let changed = false;
		for (const uuid of uuids) {
			if (this.groups.delete(uuid)) changed = true;
		}
		if (changed) this.scheduleSave();
	}

	/** Cancels any pending debounced save and writes the state synchronously. Used on graceful app exit. */
	flushSync(): void {
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		DataAccess.savePlaybackStateSync(this.groups);
	}

	private scheduleSave(): void {
		if (this.saveTimer) clearTimeout(this.saveTimer);
		this.saveTimer = setTimeout(() => {
			this.saveTimer = null;
			void DataAccess.savePlaybackState(this.groups);
		}, PlaybackStateCache.saveDebounceMs);
	}
}
