import { constants as fsConstants, promises as fs } from "fs";
import DataAccess from "./dataAccess";
import EventSender from "../eventSender";
import MS from "../ms";
import * as path from "path";
import { isSoundboard, Soundboard } from "./models/soundboard";
import { GroupMode, IBaseData, ISoundData, ISoundboardData } from "../../shared/models/dataInterfaces";
import { Sound } from "./models/sound";
import { IBase, IBaseChild, IBaseContainer, IContainer, isIBaseChild, isIContainer } from "./models/interfaces";
import Utils, { getHierarchy } from "../utils/utils";
import { ContainerSortedArgs, INameNode, PlayableAddedArgs } from "../../shared/interfaces";
import { Group } from "./models/group";
import UuidHierarchy from "./models/uuidHierarchy";
import UuidTree from "./models/uuidTree";

/** Number of name candidates tried for one moved file before its import is reported as failed. */
const maxNameAttempts = 1000;

/** Destination paths held by the imports running at the moment. */
const reservedDestinations = new Set<string>();

/** Identifies a path the way the file system does, so that two spellings of the same file
 * (another case or separator on Windows) share one reservation. */
function destinationKey(destinationPath: string): string {
	const resolved = path.resolve(destinationPath);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export class MoveImportError extends Error { }

export class SaveSoundboardsError extends Error {
	constructor(public readonly containerUuid: string, message: string) {
		super(message);
	}
}

export default class SoundboardsCache {
	constructor(public readonly soundboards: Soundboard[]) { }

	async addSounds(
		sounds: ISoundData[], destinationId: string | null, move: boolean, startIndex?: number
	): Promise<IBase & IContainer> {
		// A destination given by uuid must exist before any file is moved. An import without
		// one gets a new soundboard, but only further down: a failed import must not leave an
		// empty soundboard behind.
		let targetContainer: IBaseContainer | null = null;
		if (destinationId !== null) {
			targetContainer = await this.getOrCreateContainer(destinationId);
			if (!targetContainer) throw new Error("Destination container not found.");
		}
		const destinationPath = MS.instance.settingsCache.settings.soundsLocation || MS.defaultSoundsPath;

		// Move the files first, so that the sounds only get added once their files were moved.
		const addedSounds: Sound[] = [];
		const moveTasks: Promise<string>[] = [];
		for (const soundData of sounds) {
			const sound = Sound.fromData(soundData);
			// Synthetic entries without a path must not break the valid part of an import.
			if (typeof sound.path != "string" || sound.path.length === 0) continue;
			addedSounds.push(sound);
			if (move) moveTasks.push(this.moveSound(sound.path, destinationPath));
		}

		// A file that cannot be moved (locked, deleted in the meantime) must not cancel the
		// import of the others: wait for every move, add the sounds whose files were moved
		// and report the failed ones.
		let importedSounds = addedSounds;
		const failures: string[] = [];
		if (move) {
			const failedSounds = new Set<Sound>();
			(await Promise.allSettled(moveTasks)).forEach((result, i) => {
				const sound = addedSounds[i]!;
				if (result.status === "fulfilled") sound.path = result.value;
				else {
					const reason: unknown = result.reason;
					failedSounds.add(sound);
					failures.push(`${sound.getName()}: ${reason instanceof Error ? reason.message : String(reason)}`);
				}
			});
			importedSounds = addedSounds.filter(sound => !failedSounds.has(sound));
		}

		if (failures.length > 0) EventSender.send("soundsAddFailed", failures);

		// Nothing could be imported: the caller learns why, and nothing else has changed.
		if (importedSounds.length === 0 && failures.length > 0) throw new MoveImportError(failures.join("\n"));

		targetContainer ??= await this.getOrCreateContainer(destinationId);
		if (!targetContainer) throw new Error("Destination container not found.");
		let index = startIndex ?? targetContainer.getChildren().length + 1;

		for (const sound of importedSounds) {
			targetContainer.addChild(sound, index);
			EventSender.send("playablesAdded", {
				parentUuid: targetContainer.getUuid(),
				playables: [{ playable: sound.asData(), isPlaying: false }],
				index,
			});
			index += 1;
		}
		this.captureProgress(targetContainer);

		try {
			await DataAccess.saveSoundboards(this.soundboards);
		} catch (error) {
			throw new SaveSoundboardsError(
				targetContainer.getUuid(),
				error instanceof Error ? error.message : String(error),
			);
		}
		return targetContainer;
	}

	async saveSoundboards(): Promise<void> {
		await DataAccess.saveSoundboards(this.soundboards);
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

	/** Moves a file into a directory without ever replacing an existing file. The file keeps
	 * its name when it is free in the destination, otherwise a counter is appended
	 * ("sound (1).mp3"). Returns the path the file was moved to. */
	private async moveSound(currentPath: string, destinationDir: string): Promise<string> {
		const name = path.basename(currentPath);
		// The file already is at its destination, e.g. it was imported again from the sounds location.
		if (destinationKey(currentPath) === destinationKey(path.join(destinationDir, name))) return currentPath;

		await fs.mkdir(destinationDir, { recursive: true });
		for (let attempt = 1; ; attempt++) {
			const destination = await this.reserveDestination(destinationDir, name, attempt);
			try {
				if (await this.moveWithoutReplacing(currentPath, destination)) return destination;
			} finally {
				reservedDestinations.delete(destinationKey(destination));
			}
			if (attempt >= maxNameAttempts) {
				throw new Error(`No free name could be found for "${name}" in "${destinationDir}".`);
			}
		}
	}

	/** Reserves a free name for a file: its own name, then "name (n).ext", starting at the
	 * attempt-th candidate. Names reserved by imports running in parallel and names already
	 * present on disk are skipped, so parallel imports never pick the same name. */
	private async reserveDestination(destinationDir: string, name: string, attempt: number): Promise<string> {
		const parsed = path.parse(name);
		for (let counter = attempt; ; counter++) {
			const candidateName = counter === 1 ? name : `${parsed.name} (${counter - 1})${parsed.ext}`;
			const candidate = path.join(destinationDir, candidateName);
			const key = destinationKey(candidate);
			if (reservedDestinations.has(key)) continue;
			// Taken synchronously, before the disk check yields: a parallel import that reaches
			// the same name in the meantime finds it reserved.
			reservedDestinations.add(key);
			if (!await Utils.isPathAccessible(candidate)) return candidate;
			reservedDestinations.delete(key);
		}
	}

	/** Moves a file to a reserved destination, refusing to replace anything. Returns false
	 * when the name was taken in the meantime by another program. */
	private async moveWithoutReplacing(currentPath: string, destination: string): Promise<boolean> {
		try {
			try {
				// A hard link is the same-volume equivalent of rename, but unlike rename it
				// fails instead of replacing an existing file.
				await fs.link(currentPath, destination);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
				// A hard link cannot cross devices (EXDEV) and some file systems do not support
				// it: copy exclusively instead and delete the original below.
				await fs.copyFile(currentPath, destination, fsConstants.COPYFILE_EXCL);
			}
		} catch (error) {
			// Both primitives refuse to replace an existing file.
			if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
			throw error;
		}

		try {
			await fs.unlink(currentPath);
		} catch (error) {
			// The original cannot be removed (e.g. it is locked): undo the move, so that no
			// unregistered copy is left behind and the import can be repeated later.
			await fs.unlink(destination).catch(() => undefined);
			throw error;
		}
		return true;
	}
}
