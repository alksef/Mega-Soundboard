import { convertChildren } from "../../utils/utils";
import { GroupBusyPolicy, GroupMode, IGroupData } from "../../../shared/models/dataInterfaces";
import { tryGetValue } from "../../../shared/sharedUtils";
import { BaseProperties } from "./baseProperties";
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
		return playables[index]!.getDirectPlayables();
	}

	/** Returns the next child of the current shuffle cycle, starting a new cycle when it is exhausted. */
	private nextShuffleChild(): IBaseChild {
		if (this.shuffleIndex >= this.shuffleOrder.length) {
			const previousLast = this.shuffleOrder[this.shuffleOrder.length - 1];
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
			name: this.name,
			volume: this.volume,
			keys: this.keys,
			playables: this.getChildren().map(x => x.getSavable()),
			mode: this.mode,
			busyPolicy: this.busyPolicy,
		};
	}

	copy(): Group {
		return Group.convert(this.getSavable());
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
