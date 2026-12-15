import { contextBridge, ipcRenderer, webUtils } from "electron";
import { Events, EventsMap } from "./ipcEvents";
import { actionsKeys, Actions } from "./ipcActions";
import { IInitialContent } from "./models/dataInterfaces";

function registerGetInitialContent(): void {
	const content = ipcRenderer.sendSync("load") as IInitialContent;
	contextBridge.exposeInMainWorld("getInitialContent", () => content);
}

function registerEvents(): void {
	const bridgeObject = <T extends keyof Events>(name: T, f: (param: unknown) => void): void => {
		ipcRenderer.on(name, (_e, param) => {
			f(param as EventsMap[typeof name]);
		});
	};
	contextBridge.exposeInMainWorld("addListener", bridgeObject);
}

function registerActions(): void {
	const bridgeObject: Record<string, unknown> = {};
	for (const k of actionsKeys) {
		const f: Actions[typeof k] = async (...params: unknown[]) => {
			return await ipcRenderer.invoke(k, params) as unknown;
		};
		bridgeObject[k] = f;
	}
	contextBridge.exposeInMainWorld("actions", bridgeObject);
}

function registerFilePathHelper(): void {
	// File.path is undefined since Electron 32; webUtils is the supported way to resolve it.
	contextBridge.exposeInMainWorld("getPathForFile", (file: File): string => {
		try {
			const path = webUtils.getPathForFile(file);
			return typeof path === "string" ? path : "";
		}
		catch {
			// Not a real File object (e.g. a synthetic entry) — no path to resolve.
			return "";
		}
	});
}

registerGetInitialContent();
registerEvents();
registerActions();
registerFilePathHelper();
