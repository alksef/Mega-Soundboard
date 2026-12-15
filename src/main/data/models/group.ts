import Utils, { convertChildren, withFreshUuids } from "../../utils/utils";
import { GroupBusyPolicy, GroupMode, IGroupData, IGroupProgressView } from "../../../shared/models/dataInterfaces";
import { tryGetValue } from "../../../shared/sharedUtils";
import { BaseProperties } from "./baseProperties";
import { GroupProgress } from "./playbackState";
import { IBase, IBaseChild, IBaseContainer, IDirectPlayableChild, JSONObject } from "./interfaces";
import { Container } from "./container";
import { randomUUID } from "crypto";

export class Group implements IBaseChild, IBaseContainer {
	constructor(
		baseProperties: BaseProperties,
		public mode: GroupMode,
		public busyPolicy: GroupBusyPolicy,
		children: IBaseChild[],
	) {
		this.container = new Container(children, this);
		this.uuid = baseProperties.uuid;
		this.name = baseProperties.name;
		this.volume = baseProperties.volume;
		this.keys = baseProperties.keys;
	}

	private current = -1;

	/** Remaining children of the current shuffle cycle. */
	private shuffleOrder: IBaseChild[] = [];
	private shuffleIndex = 0;

	/** Uuid of the last directly selected child. Only meaningful for single-choice modes. */
	private lastChoiceUuid: string | null = null;

	/** Monotonic version of the playback progress and the composition/order of the children.
	 * Incremented on every state change, including reorders and composition edits. */
	private progressVersion = 0;

	/** Monotonic generation of the playback run: incremented when a launch consumes a variant
	 * and when the whole progress is cleared (manual reset, mode change, emptied group).
	 * Unlike progressVersion it ignores composition and order changes, so a deferred rollback
	 * survives a reorder, while a reset or a newer launch invalidates it. */
	private runVersion = 0;

	/** Monotonic version incremented only when progress is cleared (reset, mode change, emptied). */
	private resetVersion = 0;

	private readonly container: Container;
	readonly parent?: IBaseContainer;
	readonly uuid: string;
	name: string;
	volume: number;
	keys: number[];

	getUuid(): string {
		return this.uuid;
	}

	getKeys(): number[] {
		return this.keys;
	}

	/** Returns the current progress version, bumped on every state change. */
	getProgressVersion(): number {
		return this.progressVersion;
	}

	/** Returns the current run generation, used to guard deferred rollbacks against
	 * overwriting a manual reset or a newer playback start. */
	getRunVersion(): number {
		return this.runVersion;
	}

	/** Returns the current reset generation, incremented when progress is cleared. */
	getResetVersion(): number {
		return this.resetVersion;
	}

	getName(): string {
		return this.name;
	}

	getChildren(): readonly IBaseChild[] {
		return this.container.getChildren();
	}

	addChild(playable: IBaseChild, index?: number): void {
		const upcoming = this.findUpcomingSequenceChild();
		playable.parent = this;
		this.container.addChild(playable, index);
		if (this.mode === "shuffle") {
			this.insertIntoShuffleRemainder(playable);
		} else {
			this.realignSequenceCursor(upcoming);
		}
		this.progressVersion++;
	}

	/** Atomically moves a child to another index of this group without removing and re-adding it,
	 * so the shuffle cycle and the sequence cursor survive reorderings. */
	moveChild(playable: IBaseChild, index?: number): void {
		const indexBefore = this.container.getChildren().indexOf(playable);
		const upcoming = this.findUpcomingSequenceChild();
		this.container.moveChild(playable, index);
		this.realignSequenceCursor(upcoming);
		// A move ending at the same position changes nothing and keeps pending rollbacks valid.
		if (this.container.getChildren().indexOf(playable) !== indexBefore) this.progressVersion++;
	}

	removeChild(playable: IBaseChild): void {
		const children = this.container.getChildren();
		const index = children.indexOf(playable);
		// The former right neighbor of the removed child, used to reposition the sequence cursor.
		const rightNeighbor = index >= 0 && index + 1 < children.length ? children[index + 1]! : null;
		const upcoming = this.findUpcomingSequenceChild();
		const cursorChild = this.sequenceCursorChild();
		const wasLastChoice = this.lastChoiceUuid === playable.getUuid();

		playable.parent = undefined;
		this.container.removeChild(playable);

		if (this.container.getChildren().length === 0) {
			this.clearProgress(); // The group was emptied: return to the pre-first-launch state.
			return;
		}

		if (this.mode === "shuffle") {
			this.removeFromShuffleCycle(playable.getUuid());
			if (wasLastChoice) this.lastChoiceUuid = null;
		} else if (this.mode === "sequence") {
			if (cursorChild !== null && cursorChild === playable) {
				// The child the cursor is attached to was removed: the next one to play is its former
				// right neighbor. Park the cursor in front of it, or wrap to the start (shown as 0/N).
				this.lastChoiceUuid = null;
				this.current = rightNeighbor !== null
					? this.container.getChildren().indexOf(rightNeighbor) - 1
					: -1;
			} else {
				this.realignSequenceCursor(upcoming);
			}
		} else if (wasLastChoice) {
			this.lastChoiceUuid = null;
		}
		this.progressVersion++; // Emptying the group already bumped via clearProgress.
	}

	contains(playable: IBaseChild): boolean {
		return this.container.contains(playable);
	}

	findChildrenRecursive(predicate: (p: IBaseChild) => boolean): readonly IBaseChild[] {
		return this.container.findChildrenRecursive(predicate);
	}

	sortChildren(): void {
		const before = [...this.container.getChildren()];
		const upcoming = this.findUpcomingSequenceChild();
		this.container.sortChildren();
		this.realignSequenceCursor(upcoming);
		// Sorting an already sorted group changes nothing and keeps pending rollbacks valid.
		if (before.some((child, i) => child !== this.container.getChildren()[i])) this.progressVersion++;
	}

	/** Checks without changing progress that the group still has at least one playable sound,
	 * looking through nested groups as well. */
	hasPlayableSounds(): boolean {
		return this.getChildren().some(c => c instanceof Group ? c.hasPlayableSounds() : true);
	}

	getDirectPlayables(): IDirectPlayableChild[] {
		const playables = this.container.getChildren();
		if (playables.length <= 0) throw Error("The group is empty.");
		let index = 0;
		switch (this.mode) {
			case "first":
				index = 0;
				break;
			case "sequence":
				this.current = (this.current + 1) % playables.length;
				index = this.current;
				break;
			case "random":
				index = Math.floor(Math.random() * playables.length);
				break;
			case "combine":
				return playables.flatMap(p => p.getDirectPlayables());
			case "shuffle":
				return this.nextShuffleChild().getDirectPlayables();
		}
		this.lastChoiceUuid = playables[index]!.getUuid();
		this.progressVersion++; // The launch consumed a variant: invalidate older pending rollbacks.
		this.runVersion++;
		return playables[index]!.getDirectPlayables();
	}

	/** Returns the next child of the current shuffle cycle, starting a new cycle when it is exhausted. */
	private nextShuffleChild(): IBaseChild {
		if (this.shuffleIndex >= this.shuffleOrder.length) {
			const previousLast = this.shuffleOrder[this.shuffleOrder.length - 1] ??
				this.container.getChildren().find(c => c.getUuid() === this.lastChoiceUuid);
			const children = [...this.container.getChildren()];
			// Fisher-Yates shuffle.
			for (let i = children.length - 1; i > 0; i--) {
				const j = Math.floor(Math.random() * (i + 1));
				const temp = children[i]!;
				children[i] = children[j]!;
				children[j] = temp;
			}
			// Avoid an immediate repeat on the boundary between cycles.
			if (children.length >= 2 && children[0] === previousLast) {
				const swapIndex = 1 + Math.floor(Math.random() * (children.length - 1));
				const first = children[0]!;
				children[0] = children[swapIndex]!;
				children[swapIndex] = first;
			}
			this.shuffleOrder = children;
			this.shuffleIndex = 0;
		}
		const child = this.shuffleOrder[this.shuffleIndex]!;
		this.shuffleIndex++;
		this.lastChoiceUuid = child.getUuid();
		this.progressVersion++; // The launch consumed a variant: invalidate older pending rollbacks.
		this.runVersion++;
		return child;
	}

	private resetShuffleCycle(): void {
		this.shuffleOrder = [];
		this.shuffleIndex = 0;
	}

	/** Manual progress reset: clears the cycle and the last choice, returning to the state
	 * before the first launch. Does not stop audio and takes effect on the next launch. */
	resetProgress(): void {
		this.clearProgress();
	}

	/** Clears the whole playback state of the group. */
	private clearProgress(): void {
		this.current = -1;
		this.resetShuffleCycle();
		this.lastChoiceUuid = null;
		this.progressVersion++;
		this.runVersion++; // A reset starts a new run: pending rollbacks must not apply anymore.
		this.resetVersion++;
	}

	/** Inserts a newly added child once at a random place in the unplayed remainder of the
	 * current shuffle cycle. When the cycle is exhausted (N/N), the child becomes the only
	 * remaining entry and plays first on the next launch. A cycle that has not started yet
	 * stays untouched, keeping the fresh 0/N state. */
	private insertIntoShuffleRemainder(child: IBaseChild): void {
		if (this.shuffleOrder.length === 0 && this.shuffleIndex === 0) return;
		const position = this.shuffleIndex +
			Math.floor(Math.random() * (this.shuffleOrder.length - this.shuffleIndex + 1));
		this.shuffleOrder.splice(position, 0, child);
	}

	/** Removes a child from the current shuffle cycle. The played count is only decremented
	 * when a played entry is removed. */
	private removeFromShuffleCycle(uuid: string): void {
		const index = this.shuffleOrder.findIndex(c => c.getUuid() === uuid);
		if (index < 0) return; // Cycle not started yet or the entry is not part of it.
		this.shuffleOrder.splice(index, 1);
		if (index < this.shuffleIndex) this.shuffleIndex--;
	}

	/** When the sequence cursor is synthetic (points in front of the upcoming child because
	 * the last played one was removed), returns that upcoming child, otherwise null. */
	private findUpcomingSequenceChild(): IBaseChild | null {
		if (this.mode !== "sequence" || this.lastChoiceUuid !== null || this.current < 0) return null;
		return this.container.getChildren()[this.current + 1] ?? null;
	}

	/** The child the sequence cursor is attached to: the last played one when bound to a uuid,
	 * or the upcoming one when the cursor is synthetic. */
	private sequenceCursorChild(): IBaseChild | null {
		if (this.mode !== "sequence") return null;
		const children = this.container.getChildren();
		if (this.lastChoiceUuid !== null) {
			return children.find(c => c.getUuid() === this.lastChoiceUuid) ?? null;
		}
		if (this.current >= 0) return children[this.current + 1] ?? null;
		return null;
	}

	/** Recomputes the sequence cursor after a structural change: it keeps pointing at the last
	 * played child (by uuid) or in front of the same upcoming child. A group that has not
	 * started playing yet keeps its fresh cursor at -1. */
	private realignSequenceCursor(upcoming: IBaseChild | null): void {
		if (this.mode !== "sequence") return;
		const children = this.container.getChildren();
		if (this.lastChoiceUuid !== null) {
			this.current = children.findIndex(c => c.getUuid() === this.lastChoiceUuid);
		} else if (upcoming !== null) {
			const index = children.indexOf(upcoming);
			this.current = index >= 0 ? index - 1 : -1;
		}
	}

	getVolume(): number {
		return (this.parent?.getVolume() ?? 0) * this.volume;
	}

	getSavable(): JSONObject {
		return {
			uuid: this.uuid,
			name: this.name,
			volume: this.volume,
			keys: this.keys,
			playables: this.getChildren().map(x => x.getSavable()),
			mode: this.mode,
			busyPolicy: this.busyPolicy,
		};
	}

	copy(): Group {
		// Fresh uuids for the copy and all of its children, so it starts its own cycle
		// and does not share playback state with the original.
		return Group.convert(withFreshUuids(this.getSavable()));
	}

	/** Captures the current playback progress for persistence. */
	captureProgress(): GroupProgress {
		return {
			mode: this.mode,
			childUuids: this.getChildren().map(c => c.getUuid()),
			sequenceIndex: this.current,
			shuffleOrder: this.shuffleOrder.map(c => c.getUuid()),
			shuffleIndex: this.shuffleIndex,
			lastChoiceUuid: this.lastChoiceUuid,
		};
	}

	/** Restores persisted playback progress.
	 * Returns false after a full reset when the snapshot is incompatible with the group anymore
	 * (composition, mode changed, or a damaged queue). The same set of children in another order
	 * is accepted: the shuffle queue is restored by uuid and the sequence position is recomputed
	 * from lastChoiceUuid. */
	applyProgress(progress: GroupProgress): boolean {
		const validated = this.validateProgress(progress);
		if (validated === null) {
			this.clearProgress();
			return false;
		}
		this.applyValidated(progress, validated);
		return true;
	}

	/** Checks a snapshot against the current mode and composition without changing anything.
	 * Returns the derived cursor positions, or null when the snapshot cannot be applied. */
	private validateProgress(progress: GroupProgress): { sequenceIndex: number, shuffleOrder: IBaseChild[] } | null {
		const children = this.container.getChildren();
		const childUuids = children.map(c => c.getUuid());

		if (progress.mode !== this.mode) return null;

		// Composition check by uuid set: another order of the same entries is fine.
		if (!Utils.arraysEqual([...progress.childUuids].sort(), [...childUuids].sort())) return null;

		// Sequence cursor: the position is derived from the last played uuid; the stored index
		// is only used when no uuid is bound (fresh group or synthetic cursor after a removal).
		const anchoredIndex = progress.lastChoiceUuid !== null
			? childUuids.indexOf(progress.lastChoiceUuid) : -1;
		const sequenceIndex = anchoredIndex >= 0 ? anchoredIndex : progress.sequenceIndex;
		if (!Number.isInteger(sequenceIndex) ||
			sequenceIndex < -1 || sequenceIndex >= children.length) return null;

		const shuffleOrder: IBaseChild[] = [];
		if (this.mode === "shuffle") {
			if (!Number.isInteger(progress.shuffleIndex) ||
				progress.shuffleIndex < 0 || progress.shuffleIndex > progress.shuffleOrder.length) return null;
			if (progress.shuffleOrder.length > 0 &&
				!Utils.arraysEqual([...progress.shuffleOrder].sort(), [...childUuids].sort())) return null; // Damaged queue, duplicates or foreign uuids.

			for (const uuid of progress.shuffleOrder) {
				const child = children.find(c => c.getUuid() === uuid);
				if (!child) return null;
				shuffleOrder.push(child);
			}
		}
		return { sequenceIndex, shuffleOrder };
	}

	/** Mutates the group to the state described by an already validated snapshot. */
	private applyValidated(progress: GroupProgress, validated: { sequenceIndex: number, shuffleOrder: IBaseChild[] }): void {
		const children = this.container.getChildren();
		this.current = validated.sequenceIndex;
		if (this.mode === "shuffle") {
			this.shuffleOrder = validated.shuffleOrder;
			this.shuffleIndex = progress.shuffleIndex;
		} else {
			this.resetShuffleCycle();
		}
		this.lastChoiceUuid = progress.lastChoiceUuid !== null && children.some(c => c.getUuid() === progress.lastChoiceUuid)
			? progress.lastChoiceUuid
			: null;
		this.progressVersion++;
	}

	/** Undoes the variant consumption of a failed launch: the pre-launch snapshot is applied
	 * when it still fits the group (a reorder included — the state is rebuilt by uuid), and
	 * otherwise reconciled with the changed composition: the choice this group made for the
	 * launch is taken back, while additions and removals that happened in between keep their
	 * effect. Returns false when only the reconciliation was possible. Must only be called
	 * while no manual reset or newer launch touched the group (the run version guard in
	 * AudioManager). */
	undoLaunch(progressBefore: GroupProgress): boolean {
		const validated = this.validateProgress(progressBefore);
		if (validated !== null) {
			this.applyValidated(progressBefore, validated);
			return true;
		}
		this.undoLastConsumption(progressBefore);
		return false;
	}

	/** Steps the last consumption back without restoring the snapshot: used when the
	 * composition changed since the launch and the snapshot cannot be applied anymore. */
	private undoLastConsumption(progressBefore: GroupProgress): void {
		const children = this.container.getChildren();
		if (this.mode === "shuffle") {
			// The launch put its choice at the end of the played part: take it back out.
			if (this.shuffleIndex > 0 && this.lastChoiceUuid !== null &&
				this.shuffleOrder[this.shuffleIndex - 1]!.getUuid() === this.lastChoiceUuid) {
				this.shuffleIndex--;
			}
		} else if (this.mode === "sequence") {
			if (progressBefore.lastChoiceUuid !== null) {
				// Re-anchor the cursor on the previously played child, in the current order.
				const index = children.findIndex(c => c.getUuid() === progressBefore.lastChoiceUuid);
				this.current = index >= 0 ? index : -1;
			} else {
				// Park the cursor in front of the same upcoming child as before the launch,
				// or back to the fresh state (-1) when that child is gone.
				const parkUuid = progressBefore.childUuids[progressBefore.sequenceIndex + 1];
				const parkIndex = parkUuid !== undefined ? children.findIndex(c => c.getUuid() === parkUuid) : -1;
				this.current = progressBefore.sequenceIndex >= 0 && parkIndex >= 0 ? parkIndex - 1 : -1;
			}
		}
		// The previous last choice anchors the state again when it still exists; a removed
		// one leaves the group without an anchor.
		this.lastChoiceUuid = progressBefore.lastChoiceUuid !== null &&
			children.some(c => c.getUuid() === progressBefore.lastChoiceUuid)
			? progressBefore.lastChoiceUuid
			: null;
		this.progressVersion++;
	}

	compare(other: IBase): number {
		return this.name.localeCompare(other.getName());
	}

	edit(data: IGroupData): void {
		this.name = data.name;
		this.volume = data.volume;
		this.busyPolicy = data.busyPolicy;

		this.keys.length = 0;
		this.keys.push(...data.keys);

		if (data.mode !== this.mode) {
			this.mode = data.mode;
			this.clearProgress(); // A mode change returns the group to its pre-first-launch state.
		}
	}

	asData(): IGroupData {
		return {
			uuid: this.uuid,
			name: this.name,
			mode: this.mode,
			busyPolicy: this.busyPolicy,
			keys: this.keys,
			volume: this.volume,
			isGroup: true,
			progress: this.getProgressView(),
		};
	}

	/** Returns the UI-facing snapshot of the playback progress. */
	getProgressView(): IGroupProgressView {
		let playedCount = 0;
		let playedChildUuids: string[] = [];
		if (this.mode === "shuffle") {
			playedCount = this.shuffleIndex;
			playedChildUuids = this.shuffleOrder.slice(0, this.shuffleIndex).map(c => c.getUuid());
		} else if (this.mode === "sequence" && this.current >= 0) {
			playedCount = this.current + 1; // 1-based position of the last played child.
		}
		return {
			groupUuid: this.uuid,
			playedCount,
			totalCount: this.getChildren().length,
			playedChildUuids,
		};
	}

	static getWithName(name: string, mode: GroupMode = "random"): Group {
		return new Group(new BaseProperties(randomUUID(), name, 1, []), mode, "app", []);
	}

	static fromData(data: IGroupData): Group {
		return new Group(BaseProperties.fromData(data), data.mode, data.busyPolicy, []);
	}

	static convert(data: JSONObject): Group {
		const info = BaseProperties.convert(data);

		let playables: IBaseChild[] = [];
		const res = tryGetValue(data, ["playables"], v => Array.isArray(v));
		if (res) playables = convertChildren(res as []);

		let mode: GroupMode = "sequence";
		const res2 = tryGetValue(data, ["mode"], v => typeof v === "string");
		if (res2) mode = res2 as GroupMode;

		let busyPolicy: GroupBusyPolicy = "app";
		const res3 = tryGetValue(data, ["busyPolicy"], v => v === "app" || v === "skipWhenPlaying");
		if (res3) busyPolicy = res3 as GroupBusyPolicy;

		return new Group(info, mode, busyPolicy, playables);
	}
}
