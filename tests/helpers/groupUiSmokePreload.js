"use strict";

/** Preload for tests/groupUiSmoke.test.js. Replaces the real preload bridge
 * (src/shared/preload.ts) with deterministic stubs: no Electron IPC at all.
 * `window.actions` records every call and answers from a fixed fixture,
 * `window.addListener` collects the main-process event listeners so the test
 * can raise events by hand (window.__smoke.emit), mirroring what the main
 * process would send. window.__smoke also edits the fixture the way the main
 * process edits the model (setChildren / addPlayables / removePlayable /
 * movePlayable / renamePlayable), broadcasting the same events. Runs with
 * contextIsolation:false, so these assignments land in the same world the
 * bundle and the test driver execute in. */

(function () {
	// --- Call recorder ------------------------------------------------------

	const calls = [];
	const errors = [];
	const listeners = Object.create(null);
	const deleted = new Set();
	let createdCount = 0;

	function record(name, args) {
		calls.push({ name, args: Array.from(args) });
	}

	/** Raises a main-process event through every listener GlobalEvents registered. */
	function emit(name, param) {
		for (const handler of listeners[name] || []) {
			try {
				handler(param);
			} catch (err) {
				errors.push("emit(" + name + ") handler threw: " + ((err && err.stack) || String(err)));
			}
		}
	}

	// --- Fixture ------------------------------------------------------------

	const sb1 = { uuid: "sb-1", name: "Test Soundboard", volume: 1, keys: [], isGroup: false, linkedFolder: null, hasSounds: true };
	const s1 = { uuid: "s-1", name: "Sound One", volume: 1, keys: [], isGroup: false, path: "C:\\audio\\one.wav" };
	const s2 = { uuid: "s-2", name: "Sound Two", volume: 1, keys: [], isGroup: false, path: "C:\\audio\\two.wav" };
	const s3 = { uuid: "s-3", name: "Sound Three", volume: 1, keys: [], isGroup: false, path: "C:\\audio\\three.wav" };
	const g1 = { uuid: "g-1", name: "Existing Group", volume: 1, keys: [], isGroup: true, mode: "shuffle", busyPolicy: "skipWhenPlaying" };
	const g2 = { uuid: "g-2", name: "Nested Group", volume: 1, keys: [], isGroup: true, mode: "sequence", busyPolicy: "app" };

	const args = (data) => ({ data, isPlaying: false, isInLinkedSoundboard: false });

	/** Root container order; children per group. Reads honour `deleted`. */
	const rootItems = [args(s1), args(g1)];
	const childItems = {
		"g-1": [args(s2), args(g2)],
		"g-2": [args(s3)],
	};

	/** Every playable of the fixture at any depth, the soundboard included. */
	const allKnownData = () => [sb1, ...rootItems, ...Object.values(childItems).flat()].map((entry) => entry.data ?? entry);

	/** The fixture list holding the children of a container: the root or a group. */
	const childListOf = (uuid) => (uuid === sb1.uuid ? rootItems : childItems[uuid]) || null;

	/** The fixture list holding the entry of a playable, or null. */
	const listHolding = (data) => [rootItems, ...Object.values(childItems)].find((list) => list.some((a) => a.data === data)) || null;

	/** Mirrors SoundboardsCache.getContainerNames: the direct and nested children of a
	 * container as a names-only tree; nothing for an unknown container. */
	function namesOf(uuid) {
		return (childListOf(uuid) || []).filter((a) => !deleted.has(a.data.uuid)).map((a) => ({
			uuid: a.data.uuid,
			name: a.data.name,
			isGroup: !!a.data.isGroup,
			children: a.data.isGroup ? namesOf(a.data.uuid) : [],
		}));
	}

	const settings = {
		minToTray: false,
		mainDevice: "default",
		secondaryDevice: "",
		mainDeviceVolume: 1,
		secondaryDeviceVolume: 0,
		selectedSoundboard: 0,
		latestLogViewed: 0,
		showSoundDragTutorial: false,
		soundsLocation: "",
		pttKeys: [],
		processKeysOnRelease: false,
		windowSize: [1280, 800],
		windowPosition: [0, 0],
		windowIsMaximized: false,
		quickActionKeys: { get: () => [] },
		quickActionStates: {
			get: (k) => ({ toggleKeybinds: false, toggleSoundOverlap: false, toggleSoundLooping: false }[k] ?? false),
		},
	};

	const initialContent = {
		settings,
		soundboards: [sb1],
		initialPlayables: rootItems,
		shouldShowChangelog: false,
	};

	function findData(uuid) {
		return allKnownData().find((d) => d.uuid === uuid) || null;
	}

	// --- Action stubs -------------------------------------------------------

	const specific = {
		createEmptyGroup: function (sbUuid, name, mode) {
			record("createEmptyGroup", arguments);
			createdCount += 1;
			const group = {
				uuid: "g-new-" + createdCount,
				name,
				volume: 1,
				keys: [],
				isGroup: true,
				mode: mode || "shuffle",
				busyPolicy: "app",
			};
			// The main process answers the invoke and broadcasts the change: the
			// expanded GroupRow must appear through the playablesAdded event alone.
			queueMicrotask(() => emit("playablesAdded", {
				playables: [{ playable: group, isPlaying: false }],
				parentUuid: sbUuid,
				initialExpanded: true,
			}));
			return group;
		},

		getContainerItems: function (uuid) {
			record("getContainerItems", arguments);
			const items = childListOf(uuid) || [];
			return items.filter((a) => !deleted.has(a.data.uuid)).map((a) => ({ data: { ...a.data }, isPlaying: a.isPlaying, isInLinkedSoundboard: a.isInLinkedSoundboard }));
		},

		getContainerNames: function (uuid) {
			record("getContainerNames", arguments);
			// The real bridge answers through IPC, never synchronously.
			return Promise.resolve(namesOf(uuid));
		},

		getPlayable: function (uuid) {
			record("getPlayable", arguments);
			const data = findData(uuid);
			return data ? { data: { ...data }, isPlaying: false, isInLinkedSoundboard: false } : undefined;
		},

		deletePlayable: function (uuid) {
			record("deletePlayable", arguments);
			deleted.add(uuid);
		},

		browseSounds: function () {
			record("browseSounds", arguments);
			return []; // The user cancels the picker: nothing is added.
		},

		getSettings: function () {
			record("getSettings", arguments);
			return settings;
		},
	};

	// Every remaining action key records the call and answers undefined.
	const actionKeys = [
		"minimize", "toggleMaximizedState", "close",
		"zoomIncrement", "zoomSet", "zoomGet", "zoomReset",
		"addSounds", "saveSoundboards", "editPlayable", "copyOrMovePlayable",
		"getSoundDataFromPaths", "getValidSoundPaths", "getPlayableRoot",
		"createGroup", "ungroupGroup", "resetGroupProgress",
		"getSoundboard", "getNewSoundboard", "addSoundboard", "moveSoundboard",
		"deleteSoundboard", "editSoundboard", "setCurrentSoundboard",
		"getCurrentSoundboard", "getSoundboards", "getInitialSoundboardIndex",
		"sortSoundboard", "flagChangelogViewed", "installUpdate", "checkUpdate",
		"setMainDevice", "setSecondaryDevice", "saveSettings", "shouldShowChangelog",
		"executeQuickAction", "openRepo", "openFeedback", "browseFolder",
		"getNameFromPath", "getDefaultMovePath", "parsePath",
		"startKeyRecordingSession", "stopKeyRecordingSession",
		"getNewsHtml", "getVersion", "play", "stop", "stopAll",
		"soundStarted", "soundEnd", "soundStartFailed",
	];

	const actions = {};
	for (const key of actionKeys) {
		actions[key] = function () { record(key, arguments); };
	}
	Object.assign(actions, specific);

	// --- Bridge -------------------------------------------------------------

	window.actions = actions;
	window.addListener = (name, handler) => {
		(listeners[name] = listeners[name] || []).push(handler);
	};
	window.getInitialContent = () => initialContent;

	window.__smoke = {
		calls,
		errors,
		emit,
		findData,
		/** Puts content into a container of the fixture without announcing it: data that
		 * already exists in the model, as if loaded from disk. */
		setChildren(parentUuid, playables) {
			const list = playables.map(args);
			if (parentUuid === sb1.uuid) rootItems.splice(0, rootItems.length, ...list);
			else childItems[parentUuid] = list;
		},
		/** Mirrors SoundboardsCache (unGroupGroup, createEmptyGroup): adds to the fixture,
		 * then broadcasts one playablesAdded with the index of the first entry. */
		addPlayables(parentUuid, playables, index) {
			const list = childListOf(parentUuid);
			if (!list) throw new Error("addPlayables: unknown container " + parentUuid);
			let position = index === undefined ? list.length : index;
			for (const data of playables) {
				// A group is a container as soon as it exists, empty or not.
				if (data.isGroup && !childItems[data.uuid]) childItems[data.uuid] = [];
				list.splice(Math.min(position, list.length), 0, args(data));
				position += 1;
			}
			emit("playablesAdded", {
				playables: playables.map((data) => ({ playable: { ...data }, isPlaying: false })),
				parentUuid,
				index,
			});
		},
		/** Mirrors SoundboardsCache.removePlayable: removes from the fixture, then broadcasts. */
		removePlayable(uuid) {
			const data = findData(uuid);
			if (!data) throw new Error("removePlayable: unknown playable " + uuid);
			const list = listHolding(data);
			list.splice(list.findIndex((a) => a.data === data), 1);
			emit("playableRemoved", { ...data });
		},
		/** Mirrors SoundboardsCache.editPlayable after a rename. */
		renamePlayable(uuid, name) {
			const data = findData(uuid);
			if (!data) throw new Error("renamePlayable: unknown playable " + uuid);
			data.name = name;
			emit("playableChanged", { ...data });
		},
		/** Mirrors a SoundboardsCache.copyOrMove move: the removal is announced first,
		 * then the addition at its destination index. */
		movePlayable(uuid, destinationUuid, index) {
			const data = { ...findData(uuid) };
			this.removePlayable(uuid);
			this.addPlayables(destinationUuid, [data], index);
		},
	};
	window.addEventListener("error", (e) => {
		errors.push(((e && e.message) || "unknown error") + (((e && e.error && e.error.stack) ? "\n" + e.error.stack : "")));
	});
	window.addEventListener("unhandledrejection", (e) => {
		const reason = e && e.reason;
		errors.push("Unhandled rejection: " + ((reason && reason.stack) || String(reason)));
	});
})();
