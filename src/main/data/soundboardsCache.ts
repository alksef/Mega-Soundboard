import { promises as fs } from "fs";
import DataAccess from "./dataAccess";
import EventSender from "../eventSender";
import MS from "../ms";
import * as path from "path";
import { isSoundboard, Soundboard } from "./models/soundboard";
import { GroupMode, IBaseData, ISoundData, ISoundboardData } from "../../shared/models/dataInterfaces";
import { Sound } from "./models/sound";
import { IBase, IBaseChild, IBaseContainer, IContainer, isIBaseChild, isIContainer } from "./models/interfaces";
import { getHierarchy } from "../utils/utils";
import { ContainerSortedArgs, INameNode, PlayableAddedArgs } from "../../shared/interfaces";
import { Group } from "./models/group";
import UuidHierarchy from "./models/uuidHierarchy";
import UuidTree from "./models/uuidTree";

export default class SoundboardsCache {
	constructor(public readonly soundboards: Soundboard[]) { }

	async addSounds(
		sounds: ISoundData[], destinationId: string | null, move: boolean, startIndex?: number
	): Promise<IBase & IContainer> {
		const targetContainer = await this.getOrCreateContainer(destinationId);
		if (!targetContainer) throw new Error("Destination container not found.");
		const destinationPath = MS.instance.settingsCache.settings.soundsLocation || MS.defaultSoundsPath;
		let index = startIndex ?? targetContainer.getChildren().length + 1;

		// Move the files first, so that the sounds only get added if all moves succeeded.
		const moveTasks: Promise<void>[] = [];
		const addedSounds: Sound[] = [];
		for (const soundData of sounds) {
			const sound = Sound.fromData(soundData);
			// Synthetic entries without a path must not break the valid part of an import.
			if (typeof sound.path != "string" || sound.path.length === 0) continue;
			if (move) {
				const basename = path.basename(sound.path);
				const soundDestination = path.join(destinationPath, basename);
				moveTasks.push(this.moveSound(sound.path, soundDestination).then(() => {
					sound.path = soundDestination;
				}));
			}
			addedSounds.push(sound);
		}
		await Promise.all(moveTasks);

		for (const sound of addedSounds) {
			targetContainer.addChild(sound, index);
			EventSender.send("playablesAdded", {
				parentUuid: targetContainer.getUuid(),
				playables: [{ playable: sound.asData(), isPlaying: false }],
				index,
			});
			index += 1;
		}
		this.captureProgress(targetContainer);

		await DataAccess.saveSoundboards(this.soundboards);
		return targetContainer;
	}

	async editPlayable(data: IBaseData): Promise<void> {
		const playable = this.find(data.uuid);
		if (!playable) throw new Error(`Playable with runtime UUID ${data.uuid} could not be found.`);
		const modeBefore = playable instanceof Group ? playable.mode : null;
		playable.edit(data);
		if (playable instanceof Group && playable.mode !== modeBefore) {
			// Only a mode change clears progress; rename/volume/busyPolicy edits must not
			// capture an in-flight unconfirmed launch cursor into PlaybackStateCache.
			this.captureProgress(playable);
		}
		// The edited model state is authoritative: the incoming form data can carry
		// a stale progress snapshot from when the editor was opened.
		EventSender.send("playableChanged", playable.asData());
		await DataAccess.saveSoundboards(this.soundboards);
	}

	async copyOrMove(
		playableId: string, destinationId: string | null, destinationIndex: number, move: boolean
	): Promise<IBaseContainer> {
		const playable = this.find(playableId);
		if (!playable) throw new Error(`Object with runtime UUID ${playableId} could not be found.`);
		if (!isIBaseChild(playable)) throw Error("Object cannot be moved because it is not an IBaseChild.");
		const destination = await this.getOrCreateContainer(destinationId);
		if (!destination) throw new Error("Destination container not found.");

		destinationId = destination.getUuid();
		const sourceUuid = playable.parent!.getUuid();
		if (sourceUuid !== destinationId && isSoundboard(destination) && destination.linkedFolder !== null) {
			throw Error(`Cannot ${move ? "move" : "copy"} a sound to a linked Soundboard.`);
		}

		const treeBefore = MS.instance.soundboardsCache.getGeneralTree();
		const source = playable.parent!;
		let inserted: IBaseChild;

		if (move) {
			if (sourceUuid === destinationId) {
				// Atomic reorder inside the same parent: keeps the group playback progress intact.
				destination.moveChild(playable, destinationIndex);
			} else {
				// Moving between parents applies the removal rules to the source group
				// and the addition rules to the destination group.
				source.removeChild(playable);
				destination.addChild(playable, destinationIndex);
			}
			EventSender.send("playableRemoved", playable.asData());
			inserted = playable;
		} else {
			inserted = playable.copy();
			destination.addChild(inserted, destinationIndex);
		}

		// The inserted playable is the moved original or a copy with fresh uuids: query
		// its own uuid, so a copy is never flagged as playing with the original's status.
		const isPlaying = MS.instance.audioManager.getPlayingInstanceCount(inserted.getUuid()) > 0;
		EventSender.send("playablesAdded", {
			parentUuid: destinationId,
			playables: [{ playable: inserted.asData(), isPlaying }],
			index: destinationIndex,
		});

		if (move) {
			const treeAfter = MS.instance.soundboardsCache.getGeneralTree();
			MS.instance.audioManager.notifyMove(treeBefore, treeAfter);
		}

		// Both affected groups keep an up-to-date progress snapshot, even before the next launch.
		this.captureProgress(source);
		this.captureProgress(destination);

		await DataAccess.saveSoundboards(this.soundboards);
		return destination;
	}

	async removePlayable(uuid: string): Promise<void> {
		const object = this.find(uuid);
		if (!object) throw new Error(`Object with runtime UUID ${uuid} could not be found.`);
		if (!isIBaseChild(object) || !object.parent) return; // Cannot be removed because it's not in a parent.
		const parent = object.parent;
		MS.instance.audioManager.stop(uuid);
		parent.removeChild(object);
		if (object instanceof Group) this.dropProgress(object);
		this.captureProgress(parent);
		EventSender.send("playableRemoved", object.asData());
		await DataAccess.saveSoundboards(this.soundboards);
	}

	async addSoundboard(soundboardData: ISoundboardData): Promise<void> {
		const soundboard = Soundboard.fromData(soundboardData);
		await this.addSoundboardInternal(soundboard);
	}

	async addQuickSoundboard(): Promise<Soundboard> {
		const sb = Soundboard.getDefault("Quick Sounds");
		await this.addSoundboardInternal(sb);
		return sb;
	}

	async editSoundboard(soundboardData: ISoundboardData): Promise<void> {
		const soundboard = this.find(soundboardData.uuid) as Soundboard | null;
		if (!soundboard) throw new Error("Soundboard not found.");
		soundboard.edit(soundboardData);
		const hasLinkedSoundboardChanges = await soundboard.syncSounds();
		EventSender.send("soundboardChanged", soundboardData);
		if (hasLinkedSoundboardChanges)
			EventSender.send("currentSoundboardChanged", soundboard.asData());
		await DataAccess.saveSoundboards(this.soundboards);
	}

	async moveSoundboard(id: string, isCurrent: boolean, destinationIndex: number): Promise<void> {
		const sbIndex = this.findSoundboardIndex(id);
		const soundboard = this.soundboards[sbIndex]!;
		this.soundboards.splice(sbIndex, 1);
		EventSender.send("soundboardRemoved", soundboard.asData());
		this.soundboards.splice(destinationIndex, 0, soundboard);
		EventSender.send("soundboardAdded", {
			soundboard: soundboard.asData(),
			isCurrent: isCurrent,
			index: destinationIndex
		});
		await DataAccess.saveSoundboards(this.soundboards);
	}

	async removeSoundboard(uuid: string): Promise<void> {
		const index = this.findSoundboardIndex(uuid);
		const soundboard = this.soundboards[index];
		this.soundboards.splice(index, 1);
		EventSender.send("soundboardRemoved", soundboard?.asData());
		await DataAccess.saveSoundboards(this.soundboards);
	}

	async sortContainer(uuid: string): Promise<void> {
		const container = await this.getOrCreateContainer(uuid);
		if (!container) throw new Error("Destination container not found.");
		container.sortChildren();
		this.captureProgress(container);
		const args: ContainerSortedArgs = {
			containerUuid: uuid,
			itemsUuids: container.getChildren().map(p => p.getUuid()),
		};
		EventSender.send("containerSorted", args);
		await DataAccess.saveSoundboards(this.soundboards);
	}

	find(uuid: string): IBase | null {
		return this.findRecursive(p => p.getUuid() == uuid);
	}

	/** Finds the Soundboard where the playable whith the specified uuid is. */
	findSoundboardOf(playableUuid: string): Soundboard | undefined {
		for (const soundboard of this.soundboards) {
			const result = soundboard.findChildrenRecursive(p => p.getUuid() === playableUuid);
			if (result.length > 0) return soundboard;
		}
		return undefined;
	}

	findSoundboardIndex(uuid: string): number {
		const soundboardIndex = this.soundboards.findIndex(x => x.uuid === uuid);
		if (soundboardIndex < 0) throw new Error(`Soundboard with runtime UUID ${uuid} could not be found.`);
		return soundboardIndex;
	}

	getHierarchies(uuids: string[]): UuidHierarchy[] {
		const bases = this.findPlayablesRecursive(p => uuids.includes(p.getUuid()));
		return bases.map((p) => getHierarchy(p));
	}

	/** If the object is a container, returns all children inside recursively. If it's a sound, returns it. */
	getAllSounds(uuid: string): readonly Sound[] {
		const base = this.find(uuid);
		if (!base) throw Error("Object not found.");
		if (isIContainer(base)) {
			return base.findChildrenRecursive(p => !isIContainer(p)) as readonly Sound[];
		} else {
			return [base as Sound];
		}
	}

	getContainer(uuid: string): IBaseContainer | null {
		return this.findRecursive(p => isIContainer(p) && p.getUuid() == uuid) as IBaseContainer | null;
	}

	/** Names of the direct and nested children of a container (Soundboard or Group), as a
	 * tree. Lets the renderer search inside groups that were never loaded for display. */
	getContainerNames(uuid: string): INameNode[] {
		const container = this.getContainer(uuid);
		if (!container) return [];

		const toNameNode = (playable: IBaseChild): INameNode => {
			if (!isIContainer(playable)) {
				return { uuid: playable.getUuid(), name: playable.getName(), isGroup: false, children: [] };
			}
			return {
				uuid: playable.getUuid(),
				name: playable.getName(),
				isGroup: true,
				children: playable.getChildren().map(toNameNode),
			};
		};
		return container.getChildren().map(toNameNode);
	}

	getGeneralTree(): UuidTree {
		const root = {
			getUuid: (): string => "",
			getChildren: (): readonly Soundboard[] => {
				return this.soundboards;
			}
		};
		return new UuidTree(root);
	}

	async createGroup(mainUuid: string, secondUuid: string, copy: boolean): Promise<Group> {
		const mainObject = this.find(mainUuid);
		if (!mainObject) throw Error("Main object for the group could not be found.");
		if (!isIBaseChild(mainObject) || !mainObject.parent)
			throw Error("Could not get the parent of the main object where to create the group.");

		const parent = mainObject.parent;

		const secondObject = this.find(secondUuid);
		if (!secondObject || !isIBaseChild(secondObject))
			throw Error("Second object for the group could not be found.");

		if (!copy) {
			parent.removeChild(secondObject);
			EventSender.send("playableRemoved", secondObject.asData());
		}

		const index = parent.getChildren().indexOf(mainObject);
		parent.removeChild(mainObject);
		EventSender.send("playableRemoved", mainObject.asData());

		const group = Group.getWithName(mainObject.getName());
		// Explicit positions: without an index the second child would land before the first one.
		group.addChild(mainObject, 0);
		group.addChild(secondObject.copy(), 1);

		parent.addChild(group, index);
		this.captureProgress(parent);
		this.captureProgress(group);
		EventSender.send("playablesAdded", {
			playables: [{ playable: group.asData(), isPlaying: false }],
			parentUuid: parent.getUuid(),
			index: index,
		});
		await DataAccess.saveSoundboards(this.soundboards);
		return group;
	}

	async unGroupGroup(uuid: string): Promise<void> {
		const container = this.getContainer(uuid);
		if (!container || !isIBaseChild(container)) throw Error("Group not found.");

		const children = container.getChildren();
		if (!container.parent) return;

		const parent = container.parent;
		const startIndex = parent.getChildren().indexOf(container);
		parent.removeChild(container);
		EventSender.send("playableRemoved", container.asData());

		let index = startIndex;
		for (const playable of children) {
			parent.addChild(playable, index);
			index += 1;
		}

		if (container instanceof Group) this.dropProgress(container);
		this.captureProgress(parent);

		EventSender.send("playablesAdded", {
			parentUuid: parent.getUuid(),
			index: startIndex,
			playables: children.map((x): PlayableAddedArgs => ({
				playable: x.asData(),
				isPlaying: MS.instance.audioManager.getPlayingInstanceCount(x.getUuid()) > 0,
			}))
		});
		await DataAccess.saveSoundboards(this.soundboards);
	}

	/** Creates an empty group with the specified mode as a direct child of the Soundboard. */
	async createEmptyGroup(soundboardUuid: string, name: string, mode: GroupMode = "shuffle"): Promise<Group> {
		const soundboard = this.soundboards.find(x => x.uuid === soundboardUuid);
		if (!soundboard) throw Error(`Soundboard with runtime UUID ${soundboardUuid} could not be found.`);

		// The append position must be computed before insertion and sent to the renderer:
		// without an index the model would insert before the last child while the UI appends.
		const index = soundboard.getChildren().length;
		const group = Group.getWithName(name, mode);
		soundboard.addChild(group, index);
		this.captureProgress(group);
		EventSender.send("playablesAdded", {
			playables: [{ playable: group.asData(), isPlaying: false }],
			parentUuid: soundboard.uuid,
			index,
			initialExpanded: true,
		});
		await DataAccess.saveSoundboards(this.soundboards);
		return group;
	}

	/** Manually resets the playback progress of the specified group. */
	async resetGroupProgress(groupUuid: string): Promise<void> {
		const group = this.find(groupUuid);
		if (!group || !(group instanceof Group)) throw Error(`Group with runtime UUID ${groupUuid} could not be found.`);
		group.resetProgress();
		this.captureProgress(group);
	}

	// ---

	/** Stores an up-to-date progress snapshot of the specified container when it is a Group. */
	private captureProgress(container: IBaseContainer): void {
		if (container instanceof Group) {
			MS.instance.playbackStateCache.capture(container);
			EventSender.send("groupProgressChanged", container.getProgressView());
		}
	}

	/** Removes the persisted progress of the specified group and of every group nested inside it. */
	private dropProgress(group: Group): void {
		const uuids = [group.getUuid(),
			...group.findChildrenRecursive(c => c instanceof Group).map(c => c.getUuid())];
		MS.instance.playbackStateCache.drop(uuids);
	}

	private async addSoundboardInternal(soundboard: Soundboard): Promise<void> {
		this.soundboards.splice(0, 0, soundboard);
		EventSender.send("soundboardAdded", {
			soundboard: soundboard.asData(),
			isCurrent: true,
			index: 0
		});
		await soundboard.syncSounds();
		EventSender.send("currentSoundboardChanged", soundboard.asData());
		await DataAccess.saveSoundboards(this.soundboards);
	}

	private async getOrCreateContainer(uuid: string | null): Promise<IBaseContainer | null> {
		if (uuid) {
			return this.findRecursive(p => isIContainer(p) && p.getUuid() == uuid) as IBaseContainer | null;
		}
		return await this.addQuickSoundboard();
	}

	private findPlayablesRecursive(predicate: (p: IBase) => boolean): readonly IBase[] {
		const result: IBase[] = [];
		for (const sb of this.soundboards) {
			if (predicate(sb)) result.push(sb);
			result.push(...sb.findChildrenRecursive(predicate));
		}
		return result;
	}

	private findRecursive(predicate: (p: IBase) => boolean): IBase | null {
		const playables = this.findPlayablesRecursive(predicate);
		return playables.length > 0 ? playables[0]! : null;
	}

	private async moveSound(currentPath: string, newPath: string): Promise<void> {
		if (path.resolve(currentPath) === path.resolve(newPath)) return;
		await fs.mkdir(path.dirname(newPath), { recursive: true });
		try {
			await fs.rename(currentPath, newPath);
		} catch (error) {
			// rename cannot move a file across devices, fall back to copying and deleting instead.
			if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
			await fs.copyFile(currentPath, newPath);
			await fs.unlink(currentPath);
		}
	}
}
