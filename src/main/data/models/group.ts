import Utils, { convertChildren, withFreshUuids } from "../../utils/utils";
import { GroupBusyPolicy, GroupMode, IGroupData } from "../../../shared/models/dataInterfaces";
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

	getName(): string {
		return this.name;
	}

	getChildren(): readonly IBaseChild[] {
		return this.container.getChildren();
	}

	addChild(playable: IBaseChild, index?: number | undefined): void {
		playable.parent = this;
		this.container.addChild(playable, index);
		this.resetShuffleCycle();
	}

	removeChild(playable: IBaseChild): void {
		playable.parent = undefined;
		this.container.removeChild(playable);
		this.resetShuffleCycle();
	}

	contains(playable: IBaseChild): boolean {
		return this.container.contains(playable);
	}

	findChildrenRecursive(predicate: (p: IBaseChild) => boolean): readonly IBaseChild[] {
		return this.container.findChildrenRecursive(predicate);
	}

	sortChildren(): void {
		this.container.sortChildren();
		this.resetShuffleCycle();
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
		return child;
	}

	private resetShuffleCycle(): void {
		this.shuffleOrder = [];
		this.shuffleIndex = 0;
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
	 * Returns false after a full reset when the saved state does not match the group anymore
	 * (composition, order or mode changed since it was saved). */
	applyProgress(progress: GroupProgress): boolean {
		const children = this.container.getChildren();
		const childUuids = children.map(c => c.getUuid());

		const reset = (): false => {
			this.current = -1;
			this.resetShuffleCycle();
			this.lastChoiceUuid = null;
			return false;
		};

		if (progress.mode !== this.mode || !Utils.arraysEqual(progress.childUuids, childUuids)) return reset();

		if (!Number.isInteger(progress.sequenceIndex) ||
			progress.sequenceIndex < -1 || progress.sequenceIndex >= children.length) return reset();
		this.current = progress.sequenceIndex;

		if (!Number.isInteger(progress.shuffleIndex) ||
			progress.shuffleIndex < 0 || progress.shuffleIndex > progress.shuffleOrder.length) return reset();
		if (!Utils.arraysEqual([...progress.shuffleOrder].sort(), [...childUuids].sort())) return reset();

		const shuffleOrder: IBaseChild[] = [];
		for (const uuid of progress.shuffleOrder) {
			const child = children.find(c => c.getUuid() === uuid);
			if (!child) return reset();
			shuffleOrder.push(child);
		}
		this.shuffleOrder = shuffleOrder;
		this.shuffleIndex = progress.shuffleIndex;

		this.lastChoiceUuid = progress.lastChoiceUuid !== null && childUuids.includes(progress.lastChoiceUuid)
			? progress.lastChoiceUuid
			: null;
		return true;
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
			this.resetShuffleCycle();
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
		};
	}

	static getWithName(name: string): Group {
		return new Group(new BaseProperties(randomUUID(), name, 1, []), "random", "app", []);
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
