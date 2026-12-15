"use strict";

/** Checks for what the app finds again after a restart (review of the 2.0.0 alpha, items 3
 * and 4). Runs against the compiled out/ tree on plain Node with node:assert/strict: no
 * Electron, no test framework. The real DataAccess reads and writes a temporary app data
 * folder (tests/helpers/nodeTestHarness.js), the renderer's UiLayoutPrefs keeps its data in
 * a fake localStorage, and the app is booted and quit the way main.ts does it.
 *
 *   3. The soundboard uuid is part of the saved data, so the interface settings kept by
 *      that uuid (split ratio, collapsed sections, group order) survive a restart. A
 *      soundboard created in a session owns its uuid right away.
 *   4. Uuids assigned while loading (missing or duplicated ones) are written to disk at
 *      once and stay the same on the next start, so the saved Sequence/Shuffle progress
 *      keeps belonging to its groups.
 *
 * Run: node tests/persistence.test.js (after npm run build). */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
    out, installMainStubs, makeTempDir, requireAppModules, withRandomQueue, withNoRandom,
    startApp, quitApp, lastLaunch, launchIdOf, createRunner,
} = require("./helpers/nodeTestHarness");

// --- Environment. ---

const temp = makeTempDir();
const appData = path.join(temp.dir, "app-data");
const sentEvents = installMainStubs({ appDataPath: appData });

const { Group, Sound, Soundboard, BaseProperties, SoundboardsCache, DataAccess } = requireAppModules();
const fsp = fs.promises;

const saveDir = path.join(appData, "MegaSoundboard");
const soundboardsFile = path.join(saveDir, "Soundboards.json");
const playbackStateFile = path.join(saveDir, "PlaybackState.json");

// Every atomic replacement of the soundboards file is counted: a migration must write once.
let soundboardsWrites = 0;
const realWriteFile = fsp.writeFile;
const realRename = fsp.rename;
const realRenameSync = fs.renameSync;
fsp.writeFile = function (file, ...rest) {
    if (String(file) === soundboardsFile) soundboardsWrites++;
    return realWriteFile.call(this, file, ...rest);
};
fsp.rename = function (src, dest, ...rest) {
    if (String(dest) === soundboardsFile) soundboardsWrites++;
    return realRename.call(this, src, dest, ...rest);
};
fs.renameSync = function (src, dest, ...rest) {
    if (String(dest) === soundboardsFile) soundboardsWrites++;
    return realRenameSync.call(this, src, dest, ...rest);
};

// --- Helpers. ---

/** Runs fn with a function replaced, restoring it afterwards whatever happens. */
async function withReplaced(object, key, replacement, fn) {
    const original = object[key];
    object[key] = replacement;
    try {
        return await fn();
    } finally {
        object[key] = original;
    }
}

function makeSound(uuid) {
    return new Sound(new BaseProperties(uuid, uuid, 1, []), `C:/audio/${uuid}.mp3`);
}

function makeGroup(uuid, mode, children) {
    return new Group(new BaseProperties(uuid, uuid, 1, []), mode, "app", children);
}

/** Uuids of the soundboards and of every playable inside them. */
function uuidsOf(soundboards) {
    return soundboards.flatMap(sb => [sb.getUuid(), ...sb.findChildrenRecursive(() => true).map(c => c.getUuid())]);
}

/** Walks the stored JSON next to the loaded models: every node must carry its model's uuid. */
function assertStoredUuids(stored, playable) {
    assert.strictEqual(stored.uuid, playable.getUuid(), `uuid of "${playable.getName()}" on disk`);
    const children = typeof playable.getChildren === "function" ? playable.getChildren() : [];
    const storedChildren = stored.sounds ?? stored.playables ?? [];
    assert.strictEqual(storedChildren.length, children.length);
    children.forEach((child, i) => assertStoredUuids(storedChildren[i], child));
}

const readJson = file => JSON.parse(fs.readFileSync(file, "utf8"));

// The save format of versions without uuids.
const legacySound = name => ({ name, volume: 1, keys: [], path: `C:/audio/${name}.mp3` });
const legacyGroup = (name, mode, playables, busyPolicy = "app") =>
    ({ name, volume: 1, keys: [], playables, mode, busyPolicy });
const legacyBoard = (name, sounds) => ({ name, volume: 1, keys: [], linkedFolder: null, sounds });

function writeSoundboardsFile(soundboards) {
    fs.mkdirSync(saveDir, { recursive: true });
    fs.writeFileSync(soundboardsFile, JSON.stringify({ soundboards }, null, 4));
}

/** The renderer keeps layout preferences in localStorage; a Map stands in for the profile. */
function installLocalStorage() {
    const store = new Map();
    global.localStorage = {
        getItem: key => (store.has(key) ? store.get(key) : null),
        setItem: (key, value) => { store.set(key, String(value)); },
        removeItem: key => { store.delete(key); },
    };
    return store;
}

installLocalStorage();
const UiLayoutPrefs = require(out("renderer", "util", "uiLayoutPrefs.js")).default;

/** Plays the group the way the renderer does: the main process launches, the renderer confirms the start. */
function playStarted(app, uuid) {
    app.audioManager.play(uuid, false);
    app.audioManager.soundStarted(launchIdOf(sentEvents, lastLaunch(sentEvents)[0].uuid));
}

/** The names of the sounds of the last launch (the uuids of an old file are assigned on loading). */
function lastLaunchedNames(app) {
    return lastLaunch(sentEvents).map(s => app.soundboardsCache.find(s.uuid).getName());
}

const groupUuidsOnDisk = () => Object.keys(readJson(playbackStateFile).groups);

// =====================================================================================
// Checks.
// =====================================================================================

const { check, checkAsync, run } = createRunner();

// --- 3. Soundboard uuid and panel settings. ---

check("3. getSavable() keeps the uuid of the soundboard, like the ones of its sounds and groups", () => {
    const board = new Soundboard(new BaseProperties("BOARD-SAVE", "Board", 1, []), null,
        [makeSound("S-INSIDE"), makeGroup("G-INSIDE", "shuffle", [makeSound("S-NESTED")])]);

    // The probe of the review: it used to answer with another uuid.
    assert.strictEqual(Soundboard.convert(board.getSavable()).uuid, board.getUuid());
    const stored = JSON.parse(JSON.stringify(board.getSavable()));
    assert.strictEqual(stored.uuid, "BOARD-SAVE");
    assertStoredUuids(stored, board);
});

checkAsync("3. panel settings survive a full restart: the soundboard read from disk has the same uuid", async () => {
    const board = new Soundboard(new BaseProperties("BOARD-PREFS", "Board", 1, []), null,
        [makeSound("S-PREFS"), makeGroup("G-PREFS", "sequence", [makeSound("S-P-1"), makeSound("S-P-2")])]);
    await DataAccess.saveSoundboards([board]);

    // What the interface stores while the user works with the soundboard.
    UiLayoutPrefs.setSplitRatio(board.getUuid(), 0.3);
    UiLayoutPrefs.setSoundsCollapsed(board.getUuid(), true);
    UiLayoutPrefs.setGroupsCollapsed(board.getUuid(), false);
    UiLayoutPrefs.setGroupsSortMode(board.getUuid(), "name");

    // Restart: new models, read from disk; the profile (localStorage) is the same.
    const restarted = (await DataAccess.getSoundboardsFromSaveFile())[0];
    assert.strictEqual(restarted.getUuid(), board.getUuid(), "the uuid changed across the restart");
    assert.strictEqual(UiLayoutPrefs.getSplitRatio(restarted.getUuid()), 0.3, "split ratio lost");
    assert.strictEqual(UiLayoutPrefs.getSoundsCollapsed(restarted.getUuid()), true, "collapsed state lost");
    assert.strictEqual(UiLayoutPrefs.getGroupsCollapsed(restarted.getUuid()), false);
    assert.strictEqual(UiLayoutPrefs.getGroupsSortMode(restarted.getUuid()), "name", "group order lost");
    // Under another uuid there is nothing: that is what a regenerated uuid used to lead to.
    assert.strictEqual(UiLayoutPrefs.getSplitRatio("BOARD-THAT-IS-NOT-STORED"), 0.5);

    // A second restart changes nothing either.
    const again = (await DataAccess.getSoundboardsFromSaveFile())[0];
    assert.strictEqual(again.getUuid(), board.getUuid());
    assert.strictEqual(UiLayoutPrefs.getSplitRatio(again.getUuid()), 0.3);
});

check("3. a soundboard created in a session owns its uuid right away", () => {
    // What addSoundboard receives: the data of getNewSoundboard().
    const first = Soundboard.fromData({ ...Soundboard.getDefault("").asData(), name: "First" });
    const second = Soundboard.fromData({ ...Soundboard.getDefault("").asData(), name: "Second" });
    assert.ok(first.getUuid().length > 0 && second.getUuid().length > 0, "a new soundboard had no uuid");
    assert.notStrictEqual(first.getUuid(), second.getUuid(), "two new soundboards shared one uuid");
    // The uuid is written with the soundboard and found again after a restart.
    const stored = JSON.parse(JSON.stringify(first.getSavable()));
    assert.strictEqual(Soundboard.convert(stored).getUuid(), first.getUuid());
});

checkAsync("3. two soundboards created in one session: each keeps its own settings across a restart", async () => {
    const cache = new SoundboardsCache([]);
    const mark = sentEvents.length;
    await cache.addSoundboard({ ...Soundboard.getDefault("").asData(), name: "First" });
    await cache.addSoundboard({ ...Soundboard.getDefault("").asData(), name: "Second" });
    // The renderer knows the new soundboards by the uuids of the soundboardAdded events.
    const [firstUuid, secondUuid] = sentEvents.slice(mark)
        .filter(e => e.name === "soundboardAdded").map(e => e.param.soundboard.uuid);
    assert.notStrictEqual(firstUuid, secondUuid);
    UiLayoutPrefs.setSplitRatio(firstUuid, 0.25);
    UiLayoutPrefs.setSplitRatio(secondUuid, 0.75);

    const restarted = await DataAccess.getSoundboardsFromSaveFile();
    assert.deepEqual(restarted.map(sb => sb.getUuid()).sort(), [firstUuid, secondUuid].sort());
    assert.strictEqual(UiLayoutPrefs.getSplitRatio(firstUuid), 0.25);
    assert.strictEqual(UiLayoutPrefs.getSplitRatio(secondUuid), 0.75);
});

// --- 4. Uuids assigned during a migration. ---

checkAsync("4. an old file without uuids is migrated and written to disk once", async () => {
    writeSoundboardsFile([legacyBoard("Legacy", [
        legacySound("One"),
        legacyGroup("Cycle", "sequence", [legacySound("A"), legacySound("B"), legacySound("C")]),
    ])]);
    assert.ok(!fs.readFileSync(soundboardsFile, "utf8").includes("\"uuid\""), "precondition: no uuids at all");
    const writesBefore = soundboardsWrites;

    const loaded = await DataAccess.getSoundboardsFromSaveFile();

    const uuids = uuidsOf(loaded);
    assert.strictEqual(uuids.length, 6, "soundboard, sound, group and its three sounds");
    assert.ok(uuids.every(uuid => typeof uuid === "string" && uuid.length > 0), "a node was left without a uuid");
    assert.strictEqual(new Set(uuids).size, uuids.length, "a uuid is not unique");
    assert.strictEqual(soundboardsWrites, writesBefore + 1, "the migration is written right away");
    assertStoredUuids(readJson(soundboardsFile).soundboards[0], loaded[0]);
    const writtenOnce = fs.readFileSync(soundboardsFile, "utf8");

    // The next start finds the uuids and leaves the file alone.
    const second = await DataAccess.getSoundboardsFromSaveFile();
    assert.deepEqual(uuidsOf(second), uuids, "the uuids changed between two starts");
    assert.strictEqual(soundboardsWrites, writesBefore + 1, "the file was written a second time");
    assert.strictEqual(fs.readFileSync(soundboardsFile, "utf8"), writtenOnce);
});

checkAsync("4. duplicated uuids are replaced, the first occurrence keeps its own", async () => {
    writeSoundboardsFile([{
        uuid: "BOARD", name: "Board", volume: 1, keys: [], linkedFolder: null,
        sounds: [
            { ...legacySound("first"), uuid: "DUP" },
            { ...legacySound("second"), uuid: "DUP" },
            { ...legacySound("third"), uuid: "BOARD" }, // Clashes with its own soundboard.
            legacyGroup("Group", "shuffle", [{ ...legacySound("nested"), uuid: "DUP" }]),
        ],
    }]);

    const board = (await DataAccess.getSoundboardsFromSaveFile())[0];
    const [first, second, third, group] = board.getChildren();
    const nested = group.getChildren()[0];
    assert.strictEqual(board.getUuid(), "BOARD");
    assert.strictEqual(first.getUuid(), "DUP", "the first occurrence keeps the uuid");
    for (const node of [second, third, nested]) {
        assert.ok(!["BOARD", "DUP"].includes(node.getUuid()), `"${node.getName()}" kept a duplicated uuid`);
    }
    assert.strictEqual(new Set(uuidsOf([board])).size, 6, "every uuid is unique now");
    assertStoredUuids(readJson(soundboardsFile).soundboards[0], board);
});

checkAsync("4. an old file: play a variant to the end, quit without editing, the Sequence cycle continues", async () => {
    writeSoundboardsFile([legacyBoard("Legacy", [
        legacyGroup("Cycle", "sequence", [legacySound("A"), legacySound("B"), legacySound("C")]),
    ])]);
    fs.rmSync(playbackStateFile, { force: true });

    // Start 1: loading assigns the uuids and stores them.
    const first = await startApp();
    const cycle = first.soundboardsCache.soundboards[0].getChildren()[0];
    const writesAfterStart = soundboardsWrites;
    assert.ok(soundboardsWrites >= 1, "precondition: the migration was written");
    const storedAfterStart = fs.readFileSync(soundboardsFile, "utf8");

    playStarted(first, cycle.getUuid());
    assert.deepEqual(lastLaunchedNames(first), ["A"]);
    first.audioManager.stopInstance(launchIdOf(sentEvents, lastLaunch(sentEvents)[0].uuid)); // The sound ended.
    quitApp(first);

    assert.strictEqual(soundboardsWrites, writesAfterStart, "the user edited nothing");
    assert.strictEqual(fs.readFileSync(soundboardsFile, "utf8"), storedAfterStart);
    assert.ok(groupUuidsOnDisk().includes(cycle.getUuid()), "the played variant was not persisted for the group");

    // Start 2: the group has the same uuid, so the progress is restored and B follows A.
    const second = await startApp();
    const restored = second.soundboardsCache.soundboards[0].getChildren()[0];
    assert.strictEqual(restored.getUuid(), cycle.getUuid(), "the group uuid changed between the starts");
    assert.deepEqual(lastLaunchedNames(first), ["A"]);
    second.audioManager.play(restored.getUuid(), false);
    assert.deepEqual(lastLaunchedNames(second), ["B"], "the variant that already played was repeated");
    quitApp(second);
});

checkAsync("4. an old file: a Shuffle cycle interrupted by a quit continues with its remaining sounds", async () => {
    writeSoundboardsFile([legacyBoard("Legacy", [
        legacyGroup("Cycle", "shuffle", [legacySound("A"), legacySound("B"), legacySound("C")]),
    ])]);
    fs.rmSync(playbackStateFile, { force: true });

    // Start 1: the first sound is still playing when the app is quit.
    const first = await startApp();
    const cycle = first.soundboardsCache.soundboards[0].getChildren()[0];
    withRandomQueue([0.6, 0.1, 0.1], () => playStarted(first, cycle.getUuid())); // Cycle [B, C, A]: B plays.
    const played = lastLaunchedNames(first);
    quitApp(first);

    // Start 2: the cycle is restored. No new cycle is formed (no randomness), one of the two others follows.
    const second = await startApp();
    const restored = second.soundboardsCache.soundboards[0].getChildren()[0];
    withNoRandom(() => second.audioManager.play(restored.getUuid(), false));
    const next = lastLaunchedNames(second);
    assert.notDeepEqual(next, played, "the sound that already played was repeated");
    assert.ok(["A", "B", "C"].includes(next[0]));
    assert.strictEqual(restored.getProgressView().playedCount, 2, "two of three sounds are played in the cycle");
    quitApp(second);
});

checkAsync("4. a migration that cannot be written does not keep the app from starting", async () => {
    writeSoundboardsFile([legacyBoard("Legacy", [legacySound("One")])]);
    const error = console.error;
    console.error = () => { };

    try {
        const loaded = await withReplaced(fsp, "writeFile", async () => { throw new Error("disk full"); }, () =>
            DataAccess.getSoundboardsFromSaveFile());
        assert.strictEqual(loaded.length, 1);
        assert.ok(loaded[0].getUuid().length > 0, "the soundboards are usable all the same");
    } finally {
        console.error = error;
    }

    // On the next start the migration is simply done again.
    const uuids = uuidsOf(await DataAccess.getSoundboardsFromSaveFile());
    assert.strictEqual(uuids.length, 2);
    assert.ok(readJson(soundboardsFile).soundboards[0].uuid === uuids[0], "and written this time");
});

checkAsync("1. interrupted migration write (ENOSPC after partial write) leaves original intact and cleans temp file", async () => {
    writeSoundboardsFile([legacyBoard("Legacy", [
        legacySound("One"),
        legacyGroup("Cycle", "sequence", [legacySound("A"), legacySound("B")]),
    ])]);
    const originalBytes = fs.readFileSync(soundboardsFile);
    const error = console.error;
    console.error = () => { };

    try {
        await withReplaced(fsp, "writeFile", async function (file, ...rest) {
            await realWriteFile.call(this, file, "{\"soundboards\":[");
            const err = new Error("ENOSPC: no space left on device");
            err.code = "ENOSPC";
            throw err;
        }, () => DataAccess.getSoundboardsFromSaveFile());
    } finally {
        console.error = error;
    }

    assert.deepEqual(fs.readFileSync(soundboardsFile), originalBytes, "original Soundboards.json must stay byte-identical");
    const leftovers = fs.readdirSync(saveDir).filter(name => name.endsWith(".tmp"));
    assert.deepEqual(leftovers, [], "failed temp file must be removed");

    // Next start migrates cleanly.
    const migrated = await DataAccess.getSoundboardsFromSaveFile();
    const uuids = uuidsOf(migrated);
    assert.strictEqual(uuids.length, 5);
    assertStoredUuids(readJson(soundboardsFile).soundboards[0], migrated[0]);
});

// --- Review a70104b, item 1: Serialized saves and sync exit barrier. ---

checkAsync("1. serialized saves: slow first write never overwrites newer second saveSoundboards", async () => {
    const oldBoard = new Soundboard(new BaseProperties("OLD-BOARD", "Old", 1, []), null, []);
    const newBoard = new Soundboard(new BaseProperties("NEW-BOARD", "New", 1, []), null, []);

    let releaseFirstWrite;
    let firstWriteSeen = false;
    const firstWriteGate = new Promise(resolve => { releaseFirstWrite = resolve; });

    await withReplaced(fsp, "writeFile", async function (file, ...rest) {
        if (!firstWriteSeen && String(file).startsWith(`${soundboardsFile}.`)) {
            firstWriteSeen = true;
            await firstWriteGate;
        }
        return realWriteFile.call(this, file, ...rest);
    }, async () => {
        const p1 = DataAccess.saveSoundboards([oldBoard]);
        while (!firstWriteSeen) await new Promise(r => setImmediate(r));
        const p2 = DataAccess.saveSoundboards([newBoard]);
        releaseFirstWrite();
        await Promise.all([p1, p2]);
    });

    const loaded = await DataAccess.getSoundboardsFromSaveFile();
    assert.strictEqual(loaded.length, 1);
    assert.strictEqual(loaded[0].getUuid(), "NEW-BOARD", "newer save must win over delayed older save");
});

checkAsync("1. serialized saves: failed first save does not block the queued second save", async () => {
    const oldBoard = new Soundboard(new BaseProperties("FAIL-BOARD", "Fail", 1, []), null, []);
    const newBoard = new Soundboard(new BaseProperties("OK-BOARD", "Ok", 1, []), null, []);

    let failFirst = true;
    await withReplaced(fsp, "writeFile", async function (file, ...rest) {
        if (failFirst && String(file).startsWith(`${soundboardsFile}.`)) {
            failFirst = false;
            throw new Error("transient write failure");
        }
        return realWriteFile.call(this, file, ...rest);
    }, async () => {
        const p1 = DataAccess.saveSoundboards([oldBoard]).catch(err => err);
        const p2 = DataAccess.saveSoundboards([newBoard]);
        const [err1] = await Promise.all([p1, p2]);
        assert.ok(err1 instanceof Error);
    });

    const loaded = await DataAccess.getSoundboardsFromSaveFile();
    assert.strictEqual(loaded[0].getUuid(), "OK-BOARD");
});

checkAsync("1. sync exit barrier: savePlaybackStateSync prevents an in-flight async save from overwriting it", async () => {
    const oldMap = new Map([["G1", { mode: "sequence", childUuids: ["A", "B"], sequenceIndex: 0, shuffleOrder: [], shuffleIndex: 0, lastChoiceUuid: "A" }]]);
    const newMap = new Map([["G1", { mode: "sequence", childUuids: ["A", "B"], sequenceIndex: 1, shuffleOrder: [], shuffleIndex: 0, lastChoiceUuid: "B" }]]);

    let releaseAsync;
    let asyncWriteSeen = false;
    const gate = new Promise(resolve => { releaseAsync = resolve; });
    const prevWriteFile = fsp.writeFile;

    fsp.writeFile = async function (file, ...rest) {
        if (!asyncWriteSeen && String(file).startsWith(`${playbackStateFile}.`)) {
            asyncWriteSeen = true;
            await gate;
        }
        return prevWriteFile.call(this, file, ...rest);
    };

    try {
        const asyncSave = DataAccess.savePlaybackState(oldMap);
        while (!asyncWriteSeen) await new Promise(r => setImmediate(r));
        DataAccess.savePlaybackStateSync(newMap);
        releaseAsync();
        await asyncSave;
    } finally {
        fsp.writeFile = prevWriteFile;
    }

    const restored = await DataAccess.getPlaybackState();
    assert.strictEqual(restored.get("G1").lastChoiceUuid, "B", "sync exit write must not be overwritten by stale async write");
});

// --- Summary. ---

(async () => {
    await run();
    await temp.cleanup();
})();
