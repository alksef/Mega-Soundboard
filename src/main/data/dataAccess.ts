import { app } from "electron";
import { randomUUID } from "crypto";
import * as p from "path";
import Utils, { ensureUniqueUuids } from "../utils/utils";
import { promises as fs, constants as fsc } from "fs";
import * as fsSync from "fs";
import { Soundboard } from "./models/soundboard";
import Settings from "./models/settings";
import { GroupProgress, parsePlaybackState, serializePlaybackState } from "./models/playbackState";
import { JSONObject } from "./models/interfaces";

type JSONObj = { [key: string]: unknown }

const savePath = p.join(app.getPath("appData"), "MegaSoundboard");
const soundboardsPath = p.join(savePath, "Soundboards.json");
const settingsPath = p.join(savePath, "Settings.json");
const playbackStatePath = p.join(savePath, "PlaybackState.json");

export default class DataAccess {
	private static readonly writeQueues = new Map<string, Promise<void>>();
	private static readonly syncEpoch = new Map<string, number>();

	static async getSoundboardsFromSaveFile(): Promise<Soundboard[]> {
		const data = await this.readSoundboardsData();
		if (Array.isArray(data["soundboards"])) {
			const soundboards = data["soundboards"] as JSONObj[];
			// Old files have no uuids and copied/imported data can contain duplicates:
			// give every node a uuid of its own.
			const migrated = ensureUniqueUuids(soundboards);
			const loaded = DataAccess.getSoundboards(soundboards);
			if (migrated) await DataAccess.saveMigratedSoundboards(loaded);
			return loaded;
		}
		else {
			return DataAccess.getDefaultSoundboards();
		}
	}

	/** Loads the playback progress saved separately from soundboard settings. Returns an empty map when absent/corrupted. */
	static async getPlaybackState(): Promise<Map<string, GroupProgress>> {
		const hasAccess = await Utils.isPathAccessible(playbackStatePath);
		if (!hasAccess) return new Map<string, GroupProgress>();
		try {
			const JSONtext = await fs.readFile(playbackStatePath, "utf-8");
			return parsePlaybackState(JSON.parse(JSONtext) as JSONObject);
		} catch (error) {
			console.error(error);
			return new Map<string, GroupProgress>();
		}
	}

	static async savePlaybackState(groups: Map<string, GroupProgress>): Promise<void> {
		const json = JSON.stringify(serializePlaybackState(groups), undefined, 4);
		await DataAccess.writeFileAtomic(playbackStatePath, json);
		console.log("Saved playback state.");
	}

	/** Used when exiting the app: async writes can silently fail during quit. */
	static savePlaybackStateSync(groups: Map<string, GroupProgress>): void {
		const json = JSON.stringify(serializePlaybackState(groups), undefined, 4);
		DataAccess.writeFileAtomicSync(playbackStatePath, json);
		console.log("Saved playback state.");
	}

	static async getSettingsFromSaveFile(): Promise<Settings> {
		let settings = new Settings();

		const hasAcess = await Utils.isPathAccessible(settingsPath);
		if (hasAcess) {
			try {
				const JSONtext = await fs.readFile(settingsPath, "utf-8");
				const jsonObj = JSON.parse(JSONtext) as JSONObj;
				settings = Settings.convert(jsonObj);
			} catch (error) {
				console.error(error);
			}
		}
		return settings;
	}

	static async saveSettings(settings: Settings): Promise<void> {
		const json = JSON.stringify(settings.getSavable(), undefined, 4);
		await DataAccess.writeFileAtomic(settingsPath, json);
		console.log("Saved Settings.");
	}

	static saveSettingsSync(settings: Settings): void {
		const json = JSON.stringify(settings.getSavable(), undefined, 4);
		DataAccess.writeFileAtomicSync(settingsPath, json);
		console.log("Saved Settings.");
	}

	static async saveSoundboards(soundboards: readonly Soundboard[]): Promise<void> {
		const obj = { soundboards: soundboards.map(x => x.getSavable()) };
		const json = JSON.stringify(obj, undefined, 4);
		await DataAccess.writeFileAtomic(soundboardsPath, json);
		console.log("Saved Soundboards.");
	}

	/** Writes to a sibling temp file first and renames over the target on success, so an
	 * interrupted write (e.g. ENOSPC) never truncates or corrupts the existing file.
	 * Calls for the same path are serialized in call order, and a synchronous exit write
	 * bumps syncEpoch so an older in-flight async write cannot overwrite it. */
	private static writeFileAtomic(filePath: string, content: string): Promise<void> {
		const key = p.resolve(filePath);
		const epoch = DataAccess.syncEpoch.get(key) ?? 0;
		const previous = DataAccess.writeQueues.get(key) ?? Promise.resolve();

		const next = previous.catch(() => undefined).then(async () => {
			if ((DataAccess.syncEpoch.get(key) ?? 0) !== epoch) return;
			await fs.mkdir(p.dirname(filePath), { recursive: true });
			const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
			try {
				await fs.writeFile(tempPath, content);
				if ((DataAccess.syncEpoch.get(key) ?? 0) !== epoch) {
					await fs.unlink(tempPath).catch(() => undefined);
					return;
				}
				// Rename synchronously without yielding to the event loop so a shutdown
				// writeFileAtomicSync() cannot interleave after the epoch check.
				fsSync.renameSync(tempPath, filePath);
			} catch (error) {
				await fs.unlink(tempPath).catch(() => undefined);
				throw error;
			}
		});

		const tracked = next.then(() => undefined, () => undefined);
		DataAccess.writeQueues.set(key, tracked);
		void tracked.finally(() => {
			if (DataAccess.writeQueues.get(key) === tracked) {
				DataAccess.writeQueues.delete(key);
			}
		});
		return next;
	}

	/** Synchronous counterpart of writeFileAtomic() for shutdown flushes. */
	private static writeFileAtomicSync(filePath: string, content: string): void {
		const key = p.resolve(filePath);
		DataAccess.syncEpoch.set(key, (DataAccess.syncEpoch.get(key) ?? 0) + 1);
		fsSync.mkdirSync(p.dirname(filePath), { recursive: true });
		const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
		try {
			fsSync.writeFileSync(tempPath, content);
			fsSync.renameSync(tempPath, filePath);
		} catch (error) {
			try {
				fsSync.unlinkSync(tempPath);
			} catch {
				// Ignore cleanup errors when the temp file was not created.
			}
			throw error;
		}
	}

	/** Writes the soundboards back right after their uuids were migrated. The uuids key the
	 * saved playback progress and interface settings: stored only in memory, they would be
	 * generated anew on every start until the user edits something. A failed write only logs:
	 * the app starts all the same and retries the migration on the next start. */
	private static async saveMigratedSoundboards(soundboards: Soundboard[]): Promise<void> {
		try {
			await this.saveSoundboards(soundboards);
		} catch (error) {
			console.error("Could not save the migrated uuids.", error);
		}
	}

	private static async readSoundboardsData(): Promise<JSONObj> {
		let hasAcess: boolean;
		try {
			await fs.access(soundboardsPath, fsc.F_OK);
			hasAcess = true;
		} catch (error) {
			void error;
			hasAcess = false;
		}

		if (hasAcess) {
			const jsonText = await fs.readFile(soundboardsPath, "utf-8");
			return JSON.parse(jsonText) as JSONObj;
		}
		return {};
	}

	private static getSoundboards(soundboards: JSONObj[]): Soundboard[] {
		const sbs: Soundboard[] = [];
		soundboards.forEach(sb => {
			sbs.push(Soundboard.convert(sb));
		});
		return sbs;
	}

	private static getDefaultSoundboards(): Soundboard[] {
		const sbs = [Soundboard.getDefault("Default")];
		return sbs;
	}
}
