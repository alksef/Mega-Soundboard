"use strict";

/** Checks for importing sounds with file moves (review of the 2.0.0 alpha, items 1 and 2).
 * Runs against the compiled out/ tree on plain Node with node:assert/strict: no Electron,
 * no test framework. The real SoundboardsCache and DataAccess work on temporary directories
 * (tests/helpers/nodeTestHarness.js gives DataAccess a stubbed app data path), so every
 * check reads its result back from disk. A file is locked through Windows PowerShell
 * (tests/helpers/fileLock.js); on other platforms those checks are skipped.
 *
 *   1. A moved file never replaces an existing one: the name gets a counter instead, also for
 *      same-named files of one batch and of imports running in parallel.
 *   2. A batch import survives a file that cannot be moved: the other sounds are imported
 *      and persisted, the failed ones are reported.
 *
 * Run: node tests/soundImport.test.js (after npm run build). */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
    MSStub, out, installMainStubs, makeTempDir, requireAppModules,
    eventsSince, createRunner,
} = require("./helpers/nodeTestHarness");
const { lockFile } = require("./helpers/fileLock");

// --- Environment. ---

const temp = makeTempDir();
const sentEvents = installMainStubs({ appDataPath: path.join(temp.dir, "app-data") });

const { Soundboard, BaseProperties, SoundboardsCache, DataAccess } = requireAppModules();
const Utils = require(out("main", "utils", "utils.js")).default;
const fsp = fs.promises;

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

/** A failing file system error, like the ones Node raises. */
function fsError(code, syscall) {
    return Object.assign(new Error(`${code}: simulated for the test, ${syscall}`), { code });
}

function write(file, content) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
}

const read = file => fs.readFileSync(file, "utf8");
const listDir = dir => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);

/** An import environment of its own below the temp root: a soundboard inside a cache, a
 * sounds location that does not exist yet, and a writer for source files. */
function makeImportEnv(name) {
    const base = path.join(temp.dir, name);
    const sounds = path.join(base, "sounds");
    const board = new Soundboard(new BaseProperties(`BOARD-${name}`, `Board ${name}`, 1, []), null, []);
    const cache = new SoundboardsCache([board]);
    MSStub.instance = {
        soundboardsCache: cache,
        settingsCache: { settings: { soundsLocation: sounds } },
        playbackStateCache: { capture: () => { } },
        audioManager: { getPlayingInstanceCount: () => 0 },
    };
    return {
        base, sounds, board, cache,
        file: (relativePath, content) => write(path.join(base, relativePath), content),
    };
}

/** The data the renderer sends for a file: the name it shows, and the path of the file. */
function soundData(name, file, uuid = `S-${name}`) {
    return { uuid, name, volume: 1, keys: [], isGroup: false, path: file };
}

/** The imported sound with the specified name. */
function imported(board, name) {
    const sound = board.getChildren().find(c => c.getName() === name);
    assert.ok(sound, `sound "${name}" was not imported`);
    return sound;
}

/** The reasons reported through soundsAddFailed since the mark, one per failed file. */
const failureReports = mark => eventsSince(sentEvents, mark, "soundsAddFailed").flatMap(e => e.param);

// =====================================================================================
// Checks.
// =====================================================================================

const { check, checkAsync, run } = createRunner();

// --- 1. Overwrite protection. ---

checkAsync("1. two different sound.mp3 join a folder that already holds a third: all three keep their content", async () => {
    const env = makeImportEnv("two-into-one");
    env.file("sounds/sound.mp3", "third");
    const first = env.file("source-a/sound.mp3", "first");
    const second = env.file("source-b/sound.mp3", "second");

    await env.cache.addSounds([soundData("first", first), soundData("second", second)], env.board.uuid, true);

    assert.deepEqual(listDir(env.sounds), ["sound (1).mp3", "sound (2).mp3", "sound.mp3"]);
    assert.strictEqual(read(path.join(env.sounds, "sound.mp3")), "third", "the existing file must keep its content");
    // Which of the two parallel moves gets "(1)" is not specified: each record must point at its own file.
    assert.strictEqual(read(imported(env.board, "first").path), "first");
    assert.strictEqual(read(imported(env.board, "second").path), "second");
    assert.notStrictEqual(imported(env.board, "first").path, imported(env.board, "second").path);
    assert.ok(!fs.existsSync(first) && !fs.existsSync(second), "the sources were moved away");
    assert.deepEqual(failureReports(0), [], "nothing failed");

    // After a restart the records still reference the right files.
    const restarted = (await DataAccess.getSoundboardsFromSaveFile())[0];
    assert.strictEqual(read(imported(restarted, "first").path), "first");
    assert.strictEqual(read(imported(restarted, "second").path), "second");
    assert.strictEqual(read(path.join(env.sounds, "sound.mp3")), "third");
});

checkAsync("1. an existing file is never replaced, even when it appears after the free-name check", async () => {
    const env = makeImportEnv("late-comer");
    env.file("sounds/clip.mp3", "another program wrote this");
    const source = env.file("source/clip.mp3", "the imported sound");

    // The name shows as free when it is checked (taken in between by another program).
    await withReplaced(Utils, "isPathAccessible", async () => false, () =>
        env.cache.addSounds([soundData("clip", source)], env.board.uuid, true));

    assert.strictEqual(read(path.join(env.sounds, "clip.mp3")), "another program wrote this");
    assert.strictEqual(read(imported(env.board, "clip").path), "the imported sound");
    assert.strictEqual(path.basename(imported(env.board, "clip").path), "clip (1).mp3");
    assert.ok(!fs.existsSync(source), "the source was moved away");
});

checkAsync("1. across devices (EXDEV) the copy fallback moves the file and keeps the protection", async () => {
    const env = makeImportEnv("exdev");
    env.file("sounds/clip.mp3", "another program wrote this");
    const source = env.file("source/clip.mp3", "the imported sound");

    await withReplaced(fsp, "link", async () => { throw fsError("EXDEV", "link"); }, () =>
        withReplaced(Utils, "isPathAccessible", async () => false, () =>
            env.cache.addSounds([soundData("clip", source)], env.board.uuid, true)));

    const moved = imported(env.board, "clip").path;
    assert.strictEqual(path.basename(moved), "clip (1).mp3", "the copy refuses to replace the existing file");
    assert.strictEqual(read(moved), "the imported sound");
    assert.strictEqual(fs.statSync(moved).nlink, 1, "a plain copy, not a link");
    assert.strictEqual(read(path.join(env.sounds, "clip.mp3")), "another program wrote this");
    assert.ok(!fs.existsSync(source), "the original was deleted after the copy");
});

checkAsync("1. a file system without hard links (FAT, exFAT) falls back to copying", async () => {
    const env = makeImportEnv("no-hard-links");
    const source = env.file("source/clip.mp3", "the imported sound");

    await withReplaced(fsp, "link", async () => { throw fsError("EPERM", "link"); }, () =>
        env.cache.addSounds([soundData("clip", source)], env.board.uuid, true));

    assert.strictEqual(read(imported(env.board, "clip").path), "the imported sound");
    assert.strictEqual(path.basename(imported(env.board, "clip").path), "clip.mp3", "a free name is kept as is");
    assert.ok(!fs.existsSync(source), "the source was moved away");
});

checkAsync("1. imports running in parallel never pick the same name", async () => {
    const env = makeImportEnv("parallel");
    const sources = [
        env.file("a/clip.mp3", "a"),
        env.file("b/clip.mp3", "b"),
        env.file("c/clip.mp3", "c"),
    ];

    // Two imports overlap: one batch of two files and a second one, started while the first runs.
    await Promise.all([
        env.cache.addSounds([soundData("a", sources[0]), soundData("b", sources[1])], env.board.uuid, true),
        env.cache.addSounds([soundData("c", sources[2])], env.board.uuid, true),
    ]);

    assert.deepEqual(listDir(env.sounds), ["clip (1).mp3", "clip (2).mp3", "clip.mp3"]);
    const paths = env.board.getChildren().map(c => c.path);
    assert.strictEqual(new Set(paths).size, 3, "every record has a path of its own");
    for (const name of ["a", "b", "c"]) assert.strictEqual(read(imported(env.board, name).path), name);
    await DataAccess.saveSoundboards(env.cache.soundboards);
});

checkAsync("1. a file that already is in the sounds location is imported in place", async () => {
    const env = makeImportEnv("in-place");
    const local = env.file("sounds/local.mp3", "already here");
    const elsewhere = env.file("source/remote.mp3", "comes from outside");

    await env.cache.addSounds([soundData("local", local), soundData("remote", elsewhere)], env.board.uuid, true);

    assert.strictEqual(imported(env.board, "local").path, local, "the file is neither renamed nor duplicated");
    assert.strictEqual(imported(env.board, "remote").path, path.join(env.sounds, "remote.mp3"));
    assert.deepEqual(listDir(env.sounds), ["local.mp3", "remote.mp3"]);

    if (process.platform === "win32") {
        // Another spelling of the same folder (upper case, trailing separator) is the same location.
        MSStub.instance.settingsCache.settings.soundsLocation = env.sounds.toUpperCase() + path.sep;
        const local = env.file("sounds/again.mp3", "in place");
        await env.cache.addSounds([soundData("again", local)], env.board.uuid, true);
        assert.strictEqual(imported(env.board, "again").path, local, "still recognized as its own location");
        assert.deepEqual(listDir(env.sounds), ["again.mp3", "local.mp3", "remote.mp3"], "no counter copy was made");
    }
});

checkAsync("1. a locked source is neither moved nor copied", async () => {
    const env = makeImportEnv("locked-source");
    const source = env.file("source/locked.mp3", "held by another program");
    env.file("sounds/present.mp3", "already imported");
    const lock = await lockFile(source);
    if (!lock) return;

    try {
        const mark = sentEvents.length;
        await assert.rejects(env.cache.addSounds([soundData("locked", source)], env.board.uuid, true), /locked\.mp3/);
        assert.strictEqual(failureReports(mark).length, 1, "the failure is reported");
        assert.deepEqual(listDir(env.sounds), ["present.mp3"], "nothing is left behind in the sounds location");
        assert.strictEqual(read(source), "held by another program", "the original stays where it was");
        assert.strictEqual(env.board.getChildren().length, 0, "nothing is imported without its file");
    } finally {
        await lock.release();
    }

    // Once the other program is done, the same import goes through.
    await env.cache.addSounds([soundData("locked", source)], env.board.uuid, true);
    assert.strictEqual(read(imported(env.board, "locked").path), "held by another program");
});

// --- 2. Batch import with a file that cannot be moved. ---

checkAsync("2. a batch of a free and a locked file: the free one is imported and persisted, the locked one reported", async () => {
    const env = makeImportEnv("batch-locked");
    const free = env.file("source/free.mp3", "free");
    const locked = env.file("source/locked.mp3", "locked");
    const lock = await lockFile(locked);
    if (!lock) return;

    try {
        const mark = sentEvents.length;
        const container = await env.cache.addSounds(
            [soundData("free", free), soundData("locked", locked)], env.board.uuid, true);
        assert.strictEqual(container.getUuid(), env.board.uuid, "the import does not fail as a whole");

        assert.deepEqual(env.board.getChildren().map(c => c.getName()), ["free"], "only the movable sound is imported");
        assert.strictEqual(read(imported(env.board, "free").path), "free");
        assert.ok(!fs.existsSync(free), "the free file was moved");
        assert.ok(fs.existsSync(locked) && read(locked) === "locked", "the locked file stayed where it was");
        assert.deepEqual(listDir(env.sounds), ["free.mp3"], "no stray copy of the locked file");

        const reports = failureReports(mark);
        assert.strictEqual(reports.length, 1, "one report per file that could not be moved");
        assert.ok(reports[0].startsWith("locked: "), `the report names the sound: ${reports[0]}`);
        if (process.platform === "win32") assert.match(reports[0], /EBUSY/, "the reason is the file system error");

        // After a restart the soundboard holds the imported sound, pointing at an existing file.
        const restarted = (await DataAccess.getSoundboardsFromSaveFile())[0];
        assert.deepEqual(restarted.getChildren().map(c => c.getName()), ["free"]);
        assert.strictEqual(read(imported(restarted, "free").path), "free");
    } finally {
        await lock.release();
    }

    // The locked file can be imported afterwards; it lands next to the first one.
    await env.cache.addSounds([soundData("locked", locked)], env.board.uuid, true);
    assert.strictEqual(read(imported(env.board, "locked").path), "locked");
});

checkAsync("2. when every move fails the import is rejected, every file is reported and nothing is imported", async () => {
    const env = makeImportEnv("batch-all-fail");
    const kept = env.file("source/kept.mp3", "kept"); // Imported earlier, without moving its file.
    await env.cache.addSounds([soundData("kept", kept)], env.board.uuid, false);
    const before = env.board.getChildren().length;
    const locked = env.file("source/locked.mp3", "locked");
    const missing = path.join(env.base, "source", "deleted-in-the-meantime.mp3");
    const lock = await lockFile(locked);
    if (!lock) return;

    try {
        const mark = sentEvents.length;

        await assert.rejects(
            env.cache.addSounds([soundData("locked", locked), soundData("missing", missing)], env.board.uuid, true),
            error => {
                assert.match(error.message, /^locked: .*\nmissing: /, "the rejection lists every failed file");
                return true;
            });

        assert.strictEqual(env.board.getChildren().length, before, "no sound is imported without its file");
        assert.strictEqual(failureReports(mark).length, 2, "one report per file, sent together");
        assert.deepEqual(listDir(env.sounds), []);
    } finally {
        await lock.release();
    }
});

checkAsync("2. a failed import does not create the soundboard it asked for on demand", async () => {
    const env = makeImportEnv("on-demand-board");
    const before = env.cache.soundboards.length;
    const locked = env.file("source/locked.mp3", "locked");
    const lock = await lockFile(locked);
    if (!lock) return;

    try {
        const mark = sentEvents.length;
        await assert.rejects(env.cache.addSounds([soundData("locked", locked)], null, true), /locked/);
        assert.strictEqual(env.cache.soundboards.length, before, "no empty soundboard is left behind");
        assert.deepEqual(eventsSince(sentEvents, mark, "soundboardAdded"), [], "the interface is not told about one either");
    } finally {
        await lock.release();
    }

    // With a movable file the on-demand soundboard is created and receives the sound.
    const container = await env.cache.addSounds([soundData("locked", locked)], null, true);
    assert.strictEqual(env.cache.soundboards.length, before + 1);
    assert.strictEqual(container.getChildren().length, 1);
});

checkAsync("2. a source file that vanished is reported without cancelling the rest of the batch", async () => {
    const env = makeImportEnv("vanished");
    const present = env.file("source/present.mp3", "present");
    const vanished = path.join(env.base, "source", "vanished.mp3");

    const mark = sentEvents.length;
    await env.cache.addSounds([soundData("vanished", vanished), soundData("present", present)], env.board.uuid, true);

    assert.deepEqual(env.board.getChildren().map(c => c.getName()), ["present"]);
    assert.strictEqual(read(imported(env.board, "present").path), "present");
    const reports = failureReports(mark);
    assert.strictEqual(reports.length, 1);
    assert.ok(reports[0].startsWith("vanished: "), `the report names the sound: ${reports[0]}`);
});

checkAsync("2. an import that does not move files keeps the original paths", async () => {
    const env = makeImportEnv("no-move");
    const source = env.file("source/clip.mp3", "stays");

    const mark = sentEvents.length;
    await env.cache.addSounds([soundData("clip", source)], env.board.uuid, false);

    assert.strictEqual(imported(env.board, "clip").path, source);
    assert.strictEqual(read(source), "stays");
    assert.deepEqual(listDir(env.sounds), [], "the sounds location is not even created");
    assert.deepEqual(failureReports(mark), []);
});

// --- Summary. ---

(async () => {
    await run();
    await temp.cleanup();
})();
