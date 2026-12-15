import * as p from "path";
import { promises as fs, constants as fsConstants, PathLike } from "fs";
import { randomUUID } from "crypto";
import { IBase, IBaseChild, isIBaseChild, JSONObject } from "../data/models/interfaces";
import { Group } from "../data/models/group";
import { Sound } from "../data/models/sound";
import UuidHierarchy from "../data/models/uuidHierarchy";

export default class Utils {

	static resourcesPath = p.join(__dirname, "../../res");

	static *map<T, R>(source: Iterable<T>, callback: (element: T) => R): Iterable<R> {
		for (const item of source) {
			yield callback(item);
		}
	}

	static arraysEqual<T>(a: readonly T[], b: readonly T[]): boolean {
		return a.length === b.length && a.every((x, i) => x === b[i]);
	}

	static getNameFromFile(path: string): string {
		return p.basename(path, p.extname(path));
	}

	static getFileNameNoExtension(path: string): string {
		return p.basename(path, p.extname(path));
	}

	static async isPathAccessible(path: PathLike): Promise<boolean> {
		try {
			await fs.access(path, fsConstants.F_OK);
			return true;
		} catch (error) {
			void error;
			return false;
		}
	}

	static async isDirectoryAccessible(path: string): Promise<boolean> {
		if (!await Utils.isPathAccessible(path)) {
			return false;
		}
		if (!(await fs.stat(path)).isDirectory()) {
			return false;
		}
		return true;
	}

	static parsePath(path: string): string | null {
		const res = p.parse(path);
		const parsed = p.join(res.dir, res.base);
		return res.dir === "" ? null : parsed;
	}

	static folderContains(basePath: string, files: string[], fileToCompare: string): boolean {
		let contains = false;
		for (const file of files) {
			const path = p.join(basePath, file);
			if (p.resolve(fileToCompare) == p.resolve(path)) contains = true;
		}
		return contains;
	}

	static wait(seconds: number): Promise<void> {
		return new Promise<void>(p => setTimeout(() => p(), seconds * 1000));
	}

	static isPointInsideRect(point: [number, number], rect: Electron.Rectangle): boolean {
		return point[0] >= rect.x && point[0] <= rect.x + rect.width &&
			point[1] >= rect.y && point[1] <= rect.y + rect.height;
	}
}

export function convertChildren(data: JSONObject[]): IBaseChild[] {
	const playables: IBaseChild[] = [];
	data.forEach(item => {
		let s: IBaseChild;
		if ("playables" in item && "mode" in item) {
			s = Group.convert(item);
		} else {
			s = Sound.convert(item);
		}
		playables.push(s);
	});
	return playables;
}

export function getHierarchy(child: IBase): UuidHierarchy {
	if (isIBaseChild(child) && child.parent) {
		return new UuidHierarchy(...getHierarchy(child.parent), child.getUuid());
	} else {
		return new UuidHierarchy(child.getUuid());
	}
}

/** Deep-copies a savable object tree, replacing every uuid with a newly generated one.
 * Used when copying playables so the copy does not share identity or state with the original. */
export function withFreshUuids(data: JSONObject): JSONObject {
	const copy: JSONObject = {};
	for (const key of Object.keys(data)) {
		const value = data[key];
		if (key === "uuid") {
			copy[key] = randomUUID();
		} else if (Array.isArray(value)) {
			copy[key] = value.map((item: unknown) =>
				typeof item === "object" && item !== null ? withFreshUuids(item as JSONObject) : item
			);
		} else if (typeof value === "object" && value !== null) {
			copy[key] = withFreshUuids(value as JSONObject);
		} else {
			copy[key] = value;
		}
	}
	return copy;
}

/** Replaces duplicated uuids inside parsed save/package data with fresh ones, keeping every node unique. */
export function dedupeUuids(data: unknown, seen: Set<string> = new Set<string>()): void {
	if (Array.isArray(data)) {
		for (const item of data) dedupeUuids(item, seen);
	} else if (typeof data === "object" && data !== null) {
		const obj = data as JSONObject;
		const uuid = obj["uuid"];
		if (typeof uuid === "string" && uuid.length > 0) {
			if (seen.has(uuid)) {
				obj["uuid"] = randomUUID();
			} else {
				seen.add(uuid);
			}
		}
		for (const value of Object.values(obj)) dedupeUuids(value, seen);
	}
}

