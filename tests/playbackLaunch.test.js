"use strict";

/** Checks for how launches settle (review of the 2.0.0 alpha, items 5, 6 and 7). Runs against
 * the compiled out/ tree on plain Node with node:assert/strict: no Electron, no test
 * framework. The real AudioManager, SoundboardsCache and PlaybackStateCache work on a
 * temporary app data folder (tests/helpers/nodeTestHarness.js); a restart boots the app from
 * disk the way main.ts does, a quit runs its before-quit handler. The renderer is replayed by
 * hand: soundStarted / stopInstance / startFailed, each addressed by the instance id of the
 * launched copy it belongs to.
 *
 *   5. A launch that is still playing at the exit has consumed its variant: it is committed
 *      before the state is flushed. A start that failed does not consume it.
 *   6. Copies of one sound playing at the same time (directly and through a group, with
 *      Overlap) are told apart by instance id: a report of one copy never touches the other.
 *   7. Every group that chose a sound for a launch, nested ones included, gets its indicator
 *      update, its persisted progress and its rollback.
 *
 * Run: node tests/playbackLaunch.test.js (after npm run build). */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
    installMainStubs, makeTempDir, requireAppModules, withRandomQueue, withNoRandom,
    startApp, quitApp, lastLaunch, lastLaunchedUuids, launchIdOf, eventsSince, createRunner,
} = require("./helpers/nodeTestHarness");

// --- Environment. ---

const temp = makeTempDir();
const sentEvents = installMainStubs({ appDataPath: path.join(temp.dir, "app-data") });
const { Group, Sound, Soundboard, BaseProperties, DataAccess } = requireAppModules();

const playbackStateFile = path.join(temp.dir, "app-data", "MegaSoundboard", "PlaybackState.json");

// --- Fixed uuids: a sound's name equals its uuid, so launches can be asserted by name. ---

const U = {
    S1: "S1", S2: "S2", S3: "S3",
    A: "A", B: "B", C: "C",
    S: "S", T: "T",
    board: "BOARD-EXIT", boardCopies: "BOARD-COPIES", boardNested: "BOARD-NESTED",
    gSeq: "G-SEQ", gShuffle: "G-SHUFFLE",
    gCopies: "G-COPIES",
    gOuter: "G-OUTER", gInner: "G-INNER", gInnerSeq: "G-INNER-SEQ",
};

// --- Model helpers. ---

const sound = uuid => new Sound(new BaseProperties(uuid, uuid, 1, []), `C:/audio/${uuid}.mp3`);
const group = (uuid, mode, children, busyPolicy = "app") =>
    new Group(new BaseProperties(uuid, uuid, 1, []), mode, busyPolicy, children);

/** Stores a soundboard with the children and clears the playback state: the first start of a test. */
async function seedBoard(boardUuid, children) {
    const board = new Soundboard(new BaseProperties(boardUuid, "Board", 1, []), null, children);
    await DataAccess.saveSoundboards([board]);
    fs.rmSync(playbackStateFile, { force: true });
}

const find = (app, uuid) => app.soundboardsCache.find(uuid);

const readState = () => JSON.parse(fs.readFileSync(playbackStateFile, "utf8")).groups;
const viewOf = playable => {
    const view = playable.getProgressView();
    return { playedCount: view.playedCount, totalCount: view.totalCount, playedChildUuids: view.playedChildUuids };
};
const progressEvents = mark => eventsSince(sentEvents, mark, "groupProgressChanged").map(e => e.param);

/** Records which groups the playback state cache is asked to store, and still stores them. */
function trackCaptures(app) {
    const captured = [];
    const capture = app.playbackStateCache.capture.bind(app.playbackStateCache);
    app.playbackStateCache.capture = playable => {
        captured.push(playable.getUuid());
        return capture(playable);
    };
    return captured;
}

/** Launches a playable the way the renderer does: the main process starts, the renderer confirms. */
function playStarted(app, uuid) {
    app.audioManager.play(uuid, false);
    for (const sound of lastLaunch(sentEvents)) app.audioManager.soundStarted(sound.instanceId);
}

// =====================================================================================
// Checks.
// =====================================================================================

const { check, checkAsync, run } = createRunner();

// --- 5. Exit while a launch has not settled. ---

checkAsync("5. quit while a long sound plays: its variant is committed before the state is flushed", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.S1), sound(U.S2), sound(U.S3)])]);

    const first = await startApp();
    playStarted(first, U.gSeq);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.S1]);
    quitApp(first); // The sound has not ended.

    assert.strictEqual(readState()[U.gSeq].sequenceIndex, 0, "the played variant must be the persisted one");
    const second = await startApp();
    second.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.S2], "the variant that already played was repeated");
    quitApp(second);
});

checkAsync("5. quit while a looped sound plays: its variant is committed too", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.S1), sound(U.S2), sound(U.S3)])]);

    const first = await startApp({ loop: true });
    playStarted(first, U.gSeq); // A loop never ends by itself.
    quitApp(first);

    assert.strictEqual(readState()[U.gSeq].sequenceIndex, 0);
    const second = await startApp({ loop: true });
    second.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.S2]);
    quitApp(second);
});

checkAsync("5. a start that failed keeps its variant available after a restart", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.S1), sound(U.S2), sound(U.S3)])]);

    const first = await startApp();
    first.audioManager.play(U.gSeq, false);
    first.audioManager.startFailed(launchIdOf(sentEvents, U.S1));
    quitApp(first);

    assert.strictEqual(readState()[U.gSeq].sequenceIndex, -1, "a failed start must not consume the variant");
    const second = await startApp();
    second.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.S1], "the failed variant must play again");
    quitApp(second);
});

checkAsync("5. a launch the renderer never confirmed keeps its variant available after a restart", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.S1), sound(U.S2), sound(U.S3)])]);

    const first = await startApp();
    first.audioManager.play(U.gSeq, false); // Neither started nor failed: e.g. the window closed first.
    quitApp(first);

    assert.strictEqual(readState()[U.gSeq], undefined, "nothing of the unconfirmed launch reaches the disk");
    const second = await startApp();
    second.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.S1]);
    quitApp(second);
});

checkAsync("5. a sound that ended before the quit is committed as before", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.S1), sound(U.S2), sound(U.S3)])]);

    const first = await startApp();
    playStarted(first, U.gSeq);
    first.audioManager.stopInstance(launchIdOf(sentEvents, U.S1)); // Ended.
    quitApp(first);

    const second = await startApp();
    second.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.S2]);
    quitApp(second);
});

checkAsync("5. without overlap, launches stopped by the next one count, and so does the last one", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.S1), sound(U.S2), sound(U.S3)])]);

    const app = await startApp({ overlap: false });
    for (let launch = 0; launch < 3; launch++) playStarted(app, U.gSeq); // S1, S2, S3: each one replaces the previous.
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.S3]);
    quitApp(app);

    assert.strictEqual(readState()[U.gSeq].sequenceIndex, 2, "three variants were consumed");
    const second = await startApp({ overlap: false });
    second.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.S1], "the sequence wraps around");
    quitApp(second);
});

checkAsync("5. quit in the middle of a Shuffle cycle: the cycle continues with its remaining sounds", async () => {
    await seedBoard(U.board, [group(U.gShuffle, "shuffle", [sound(U.S1), sound(U.S2), sound(U.S3)])]);

    const first = await startApp();
    withRandomQueue([0.6, 0.1, 0.1], () => playStarted(first, U.gShuffle)); // Forms the cycle and plays its first sound.
    const [played] = lastLaunchedUuids(sentEvents);
    quitApp(first);

    const second = await startApp();
    assert.deepEqual(viewOf(find(second, U.gShuffle)), { playedCount: 1, totalCount: 3, playedChildUuids: [played] });
    withNoRandom(() => second.audioManager.play(U.gShuffle, false)); // Restored cycle: no new shuffle is formed.
    const [next] = lastLaunchedUuids(sentEvents);
    assert.notStrictEqual(next, played, "the sound that already played must not be repeated");
    assert.ok([U.S1, U.S2, U.S3].includes(next));
    assert.deepEqual(viewOf(find(second, U.gShuffle)), { playedCount: 2, totalCount: 3, playedChildUuids: [played, next] });
    quitApp(second);
});

// --- 6. Several copies of one sound. ---

/** A sequence group [S, T] and two copies of S playing at once: S launched directly, then
 * through the group (its first child). */
async function startTwoCopies({ busyPolicy = "app" } = {}) {
    await seedBoard(U.boardCopies, [group(U.gCopies, "sequence", [sound(U.S), sound(U.T)], busyPolicy)]);
    const app = await startApp();
    app.audioManager.play(U.S, false);
    const directId = launchIdOf(sentEvents, U.S);
    app.audioManager.soundStarted(directId);
    app.audioManager.play(U.gCopies, false);
    const groupId = launchIdOf(sentEvents, U.S);
    assert.notStrictEqual(groupId, directId, "each copy has an instance id of its own");
    return { app, directId, groupId };
}

checkAsync("6. the group's copy ends first: only that copy stops, the group progress is committed", async () => {
    const { app, directId, groupId } = await startTwoCopies();
    const captured = trackCaptures(app);

    const mark = sentEvents.length;
    app.audioManager.stopInstance(groupId);

    assert.deepEqual(app.audioManager.playingInstances, [U.S], "the direct copy keeps playing");
    assert.strictEqual(app.audioManager.getPlayingInstanceCount(U.S), 1);
    assert.deepEqual(eventsSince(sentEvents, mark, "stop"), [], "the sound is not reported as stopped");
    assert.deepEqual(captured, [U.gCopies], "the settled launch commits its group");

    app.audioManager.stopInstance(directId);
    assert.deepEqual(app.audioManager.playingInstances, []);
    assert.deepEqual(eventsSince(sentEvents, mark, "stop").map(e => e.param), [U.S]);
    assert.deepEqual(captured, [U.gCopies], "the direct copy has no group progress to commit");
    quitApp(app);
});

checkAsync("6. the direct copy ends first: it does not settle the group's launch", async () => {
    const { app, directId, groupId } = await startTwoCopies();
    const captured = trackCaptures(app);

    const mark = sentEvents.length;
    app.audioManager.stopInstance(directId);

    assert.deepEqual(app.audioManager.playingInstances, [U.S], "the group's copy keeps playing");
    assert.deepEqual(eventsSince(sentEvents, mark, "stop"), [], "the sound is not reported as stopped");
    assert.deepEqual(captured, [], "the group launch is still pending, its variant not committed by a foreign copy");
    assert.strictEqual(app.keybinds.released, 0, "PTT keys stay held while a copy plays");

    app.audioManager.stopInstance(groupId);
    assert.deepEqual(captured, [U.gCopies]);
    quitApp(app);
});

checkAsync("6. skipWhenPlaying: the group is free again once its own copy ended, not the direct one", async () => {
    const { app, directId, groupId } = await startTwoCopies({ busyPolicy: "skipWhenPlaying" });
    app.audioManager.soundStarted(groupId);

    app.audioManager.stopInstance(groupId); // Only the group's copy ended; S still plays directly.
    assert.deepEqual(app.audioManager.playingInstances, [U.S]);

    const mark = sentEvents.length;
    app.audioManager.play(U.gCopies, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.T], "the group must launch again: it is not busy anymore");
    assert.strictEqual(eventsSince(sentEvents, mark, "play").length, 1);
    quitApp(app);
});

checkAsync("6. skipWhenPlaying: the group stays busy while its own copy plays, the direct one ended", async () => {
    const { app, directId, groupId } = await startTwoCopies({ busyPolicy: "skipWhenPlaying" });
    app.audioManager.soundStarted(groupId);

    app.audioManager.stopInstance(directId);
    assert.deepEqual(app.audioManager.playingInstances, [U.S]);

    const mark = sentEvents.length;
    app.audioManager.play(U.gCopies, false);
    assert.deepEqual(eventsSince(sentEvents, mark, "play"), [], "the group skips the launch while it is busy");
    assert.strictEqual(eventsSince(sentEvents, mark, "groupProgressChanged").length, 0, "and does not consume a variant");
    assert.deepEqual(viewOf(find(app, U.gCopies)), { playedCount: 1, totalCount: 2, playedChildUuids: [] });

    app.audioManager.stopInstance(groupId);
    app.audioManager.play(U.gCopies, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.T]);
    quitApp(app);
});

checkAsync("6. the group's copy fails to start while the direct copy plays: rolled back, the other one untouched", async () => {
    const { app, directId, groupId } = await startTwoCopies();
    const captured = trackCaptures(app);

    const mark = sentEvents.length;
    app.audioManager.startFailed(groupId);

    assert.deepEqual(viewOf(find(app, U.gCopies)), { playedCount: 0, totalCount: 2, playedChildUuids: [] },
        "the failed launch is rolled back");
    assert.ok(progressEvents(mark).some(p => p.groupUuid === U.gCopies), "the renderer learns about the rollback");
    assert.deepEqual(captured, [U.gCopies]);
    assert.deepEqual(app.audioManager.playingInstances, [U.S], "the direct copy keeps playing");
    assert.deepEqual(eventsSince(sentEvents, mark, "stop"), [], "the sound is not reported as stopped");
    assert.strictEqual(app.keybinds.released, 0, "PTT keys stay held");

    app.audioManager.play(U.gCopies, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.S], "the failed variant plays again");
    quitApp(app);
});

checkAsync("6. the direct copy fails to start while the group's copy plays: no group progress is touched", async () => {
    const { app, directId } = await startTwoCopies();
    const captured = trackCaptures(app);
    app.audioManager.soundStarted(launchIdOf(sentEvents, U.S));

    const mark = sentEvents.length;
    app.audioManager.startFailed(directId);

    assert.deepEqual(eventsSince(sentEvents, mark, "groupProgressChanged"), [], "nothing is rolled back");
    assert.deepEqual(captured, []);
    assert.deepEqual(viewOf(find(app, U.gCopies)), { playedCount: 1, totalCount: 2, playedChildUuids: [] });
    assert.deepEqual(app.audioManager.playingInstances, [U.S], "the group's copy keeps playing");
    assert.deepEqual(eventsSince(sentEvents, mark, "stop"), []);
    quitApp(app);
});

checkAsync("6. reports that match no launched copy are ignored, a repeated one changes nothing", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.S1), sound(U.S2)])]);
    const app = await startApp();
    const captured = trackCaptures(app);
    app.audioManager.play(U.gSeq, false);
    const id = launchIdOf(sentEvents, U.S1);

    app.audioManager.stopInstance("no-such-instance");
    app.audioManager.startFailed("no-such-instance");
    app.audioManager.soundStarted("no-such-instance");
    assert.deepEqual(app.audioManager.playingInstances, [U.S1], "an unknown report must not stop anything");
    assert.deepEqual(captured, []);

    app.audioManager.stopInstance(id);
    app.audioManager.stopInstance(id); // Delivered twice.
    assert.deepEqual(captured, [U.gSeq], "the launch is committed once");
    quitApp(app);
});

// --- 7. Groups nested in the launched group. ---

/** A sequence group [inner, C]; the inner group holds A and B. */
async function seedNested(innerMode, innerUuid = U.gInner) {
    await seedBoard(U.boardNested, [group(U.gOuter, "sequence", [group(innerUuid, innerMode, [sound(U.A), sound(U.B)]), sound(U.C)])]);
}

checkAsync("7. indicators: the launch updates the nested group as well as the launched one", async () => {
    await seedNested("shuffle");
    const app = await startApp();
    const mark = sentEvents.length;

    withRandomQueue([0.9], () => app.audioManager.play(U.gOuter, false)); // Inner cycle [A, B]: A plays.

    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.A]);
    const progress = progressEvents(mark);
    assert.ok(progress.some(p => p.groupUuid === U.gOuter && p.playedCount === 1 && p.totalCount === 2),
        "the launched group reports its progress");
    assert.ok(progress.some(p => p.groupUuid === U.gInner && p.playedCount === 1 && p.totalCount === 2),
        "the nested group must report its progress too");
    quitApp(app);
});

checkAsync("7. persistence: after a quit both groups continue where they were (Shuffle inside Sequence)", async () => {
    await seedNested("shuffle");
    const first = await startApp();
    withRandomQueue([0.9], () => playStarted(first, U.gOuter)); // Outer -> inner -> A.
    quitApp(first);

    assert.ok(U.gOuter in readState() && U.gInner in readState(), "the progress of both groups must be persisted");
    const second = await startApp();
    second.audioManager.play(U.gOuter, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.C], "the outer group moves on to its second child");
    withNoRandom(() => second.audioManager.play(U.gInner, false)); // The inner cycle must be restored as it was.
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.B], "the inner group continues its cycle instead of starting a new one");
    quitApp(second);
});

checkAsync("7. persistence: after a quit both groups continue where they were (Sequence inside Sequence)", async () => {
    await seedNested("sequence", U.gInnerSeq);
    const first = await startApp();
    playStarted(first, U.gOuter); // Outer -> inner -> A.
    quitApp(first);

    const second = await startApp();
    second.audioManager.play(U.gInnerSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.B], "the inner sequence goes on with B");
    second.audioManager.play(U.gOuter, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.C], "the outer sequence goes on with its second child");
    quitApp(second);
});

checkAsync("7. stopping the launched group explicitly commits the nested group too", async () => {
    await seedNested("shuffle");
    const app = await startApp();
    withRandomQueue([0.9], () => playStarted(app, U.gOuter));

    app.audioManager.stop(U.gOuter);
    app.playbackStateCache.flushSync();

    assert.ok(U.gOuter in readState() && U.gInner in readState());
    quitApp(app);
});

checkAsync("7. rollback: a failed start takes the launch back in every group that chose a sound", async () => {
    await seedNested("shuffle");
    const app = await startApp();
    const captured = trackCaptures(app);
    withRandomQueue([0.9], () => app.audioManager.play(U.gOuter, false)); // Outer -> inner -> A.

    const mark = sentEvents.length;
    app.audioManager.startFailed(launchIdOf(sentEvents, U.A));

    assert.deepEqual(viewOf(find(app, U.gOuter)), { playedCount: 0, totalCount: 2, playedChildUuids: [] },
        "the outer group is back in front of the inner one");
    assert.deepEqual(viewOf(find(app, U.gInner)), { playedCount: 0, totalCount: 2, playedChildUuids: [] },
        "the inner group must not keep A as played");
    const rolledBack = progressEvents(mark).map(p => p.groupUuid);
    assert.ok(rolledBack.includes(U.gOuter) && rolledBack.includes(U.gInner), "the renderer learns about both rollbacks");
    assert.ok(captured.includes(U.gOuter) && captured.includes(U.gInner), "both states are persisted");

    // The same choice is offered again: the outer group picks the inner one, which starts its cycle over.
    withRandomQueue([0.9], () => app.audioManager.play(U.gOuter, false));
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.A], "the failed variant must not be skipped");
    quitApp(app);
});

checkAsync("7. rollback: the rolled-back state of both groups is what a restart finds", async () => {
    await seedNested("shuffle");
    const first = await startApp();
    withRandomQueue([0.9], () => first.audioManager.play(U.gOuter, false));
    first.audioManager.startFailed(launchIdOf(sentEvents, U.A));
    quitApp(first);

    assert.strictEqual(readState()[U.gOuter].sequenceIndex, -1);
    assert.deepEqual(readState()[U.gInner], {
        mode: "shuffle", childUuids: [U.A, U.B], sequenceIndex: -1,
        shuffleOrder: [], shuffleIndex: 0, lastChoiceUuid: null,
    }, "the inner group must be persisted as not started yet");
    const second = await startApp();
    withRandomQueue([0.9], () => second.audioManager.play(U.gOuter, false));
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.A]);
    quitApp(second);
});

checkAsync("7. rollback: a manual reset of the inner group is kept, the outer one is still rolled back", async () => {
    await seedNested("shuffle");
    const app = await startApp();
    withRandomQueue([0.9], () => app.audioManager.play(U.gOuter, false)); // A pending launch.
    withNoRandom(() => find(app, U.gInner).resetProgress()); // The user reset the inner group meanwhile.

    const mark = sentEvents.length;
    app.audioManager.startFailed(launchIdOf(sentEvents, U.A));

    const notified = progressEvents(mark).map(p => p.groupUuid);
    assert.deepEqual(notified, [U.gOuter], "only the group without a newer change is rolled back");
    assert.deepEqual(viewOf(find(app, U.gOuter)), { playedCount: 0, totalCount: 2, playedChildUuids: [] });
    quitApp(app);
});

checkAsync("7. rollback: a newer launch of the outer group does not protect the inner one", async () => {
    await seedNested("shuffle");
    const app = await startApp();
    withRandomQueue([0.9], () => app.audioManager.play(U.gOuter, false)); // Launch 1: outer -> inner -> A.
    const firstLaunchId = launchIdOf(sentEvents, U.A);
    app.audioManager.play(U.gOuter, false); // Launch 2: the outer group moves on to C.

    const mark = sentEvents.length;
    app.audioManager.startFailed(firstLaunchId);

    assert.deepEqual(viewOf(find(app, U.gOuter)), { playedCount: 2, totalCount: 2, playedChildUuids: [] },
        "the newer consumption of the outer group stays");
    assert.deepEqual(viewOf(find(app, U.gInner)), { playedCount: 0, totalCount: 2, playedChildUuids: [] },
        "the inner group did not take part in the newer launch: its failed choice is taken back");
    quitApp(app);
});

// --- Review b457c6e, item 3: Overlap confirmed vs unconfirmed launches. ---

checkAsync("3. overlap: unconfirmed second Sequence launch is not committed on quit while first plays", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.A), sound(U.B), sound(U.C)])]);
    const first = await startApp({ overlap: true });

    first.audioManager.play(U.gSeq, false); // Launch 1: A, confirmed.
    first.audioManager.soundStarted(launchIdOf(sentEvents, U.A));

    first.audioManager.play(U.gSeq, false); // Launch 2: B, NOT confirmed yet.
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.B]);

    quitApp(first);

    const second = await startApp();
    second.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.B], "B was never confirmed, so B must play next");
    quitApp(second);
});

checkAsync("3. overlap: unconfirmed second Shuffle launch is not committed on quit while first plays", async () => {
    await seedBoard(U.board, [group(U.gShuffle, "shuffle", [sound(U.A), sound(U.B), sound(U.C)])]);
    const first = await startApp({ overlap: true });

    withRandomQueue([0.1, 0.2], () => first.audioManager.play(U.gShuffle, false)); // Launch 1: confirmed.
    const firstUuid = lastLaunchedUuids(sentEvents)[0];
    first.audioManager.soundStarted(launchIdOf(sentEvents, firstUuid));

    withNoRandom(() => first.audioManager.play(U.gShuffle, false)); // Launch 2: unconfirmed.
    const secondUuid = lastLaunchedUuids(sentEvents)[0];
    assert.notStrictEqual(secondUuid, firstUuid);

    quitApp(first);

    const second = await startApp();
    const restored = find(second, U.gShuffle);
    assert.strictEqual(restored.getProgressView().playedCount, 1, "only the confirmed launch must be persisted");
    assert.deepEqual(restored.getProgressView().playedChildUuids, [firstUuid]);
    quitApp(second);
});

checkAsync("3. overlap: late end of first launch never overwrites confirmed second launch", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.A), sound(U.B), sound(U.C)])]);
    const first = await startApp({ overlap: true });

    first.audioManager.play(U.gSeq, false); // Launch 1: A
    const idA = launchIdOf(sentEvents, U.A);
    first.audioManager.soundStarted(idA);

    first.audioManager.play(U.gSeq, false); // Launch 2: B
    const idB = launchIdOf(sentEvents, U.B);
    first.audioManager.soundStarted(idB);

    // B finishes first, then A finishes later.
    first.audioManager.stopInstance(idB);
    first.audioManager.stopInstance(idA);
    quitApp(first);

    const second = await startApp();
    second.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.C], "confirmed B must stay persisted when A ends later");
    quitApp(second);
});

// --- Review b457c6e, item 4: Partial failure in Combine keeps independent branches. ---

checkAsync("4. combine: partial failure of sibling X keeps confirmed nested Sequence A (started A -> failed X -> stop A)", async () => {
    await seedBoard(U.boardNested, [
        group(U.gOuter, "combine", [
            group(U.gInnerSeq, "sequence", [sound(U.A), sound(U.B), sound(U.C)]),
            sound(U.S),
        ]),
    ]);
    const first = await startApp();

    first.audioManager.play(U.gOuter, false);
    const idA = launchIdOf(sentEvents, U.A);
    const idS = launchIdOf(sentEvents, U.S);

    first.audioManager.soundStarted(idA);
    first.audioManager.startFailed(idS);
    first.audioManager.stopInstance(idA);
    quitApp(first);

    const second = await startApp();
    second.audioManager.play(U.gOuter, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.B, U.S], "A succeeded, so B must follow");
    quitApp(second);
});

checkAsync("4. combine: partial failure in reverse order (failed X -> started A -> stop A)", async () => {
    await seedBoard(U.boardNested, [
        group(U.gOuter, "combine", [
            group(U.gInnerSeq, "sequence", [sound(U.A), sound(U.B), sound(U.C)]),
            sound(U.S),
        ]),
    ]);
    const first = await startApp();

    first.audioManager.play(U.gOuter, false);
    const idA = launchIdOf(sentEvents, U.A);
    const idS = launchIdOf(sentEvents, U.S);

    first.audioManager.startFailed(idS);
    first.audioManager.soundStarted(idA);
    first.audioManager.stopInstance(idA);
    quitApp(first);

    const second = await startApp();
    second.audioManager.play(U.gOuter, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.B, U.S]);
    quitApp(second);
});

checkAsync("4. combine with two nested Sequences: one fails, one succeeds, and full failure rolls back both", async () => {
    await seedBoard(U.boardNested, [
        group(U.gOuter, "combine", [
            group(U.gSeq, "sequence", [sound(U.A), sound(U.B)]),
            group(U.gInnerSeq, "sequence", [sound(U.S), sound(U.T)]),
        ]),
    ]);
    const first = await startApp();

    // Launch 1: A fails, S succeeds -> gSeq rolls back (A next), gInnerSeq commits (T next).
    first.audioManager.play(U.gOuter, false);
    first.audioManager.startFailed(launchIdOf(sentEvents, U.A));
    const idS = launchIdOf(sentEvents, U.S);
    first.audioManager.soundStarted(idS);
    first.audioManager.stopInstance(idS);

    // Launch 2: both A and T fail -> both branches roll back.
    first.audioManager.play(U.gOuter, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.A, U.T]);
    first.audioManager.startFailed(launchIdOf(sentEvents, U.A));
    first.audioManager.startFailed(launchIdOf(sentEvents, U.T));
    quitApp(first);

    const second = await startApp();
    second.audioManager.play(U.gOuter, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.A, U.T]);
    quitApp(second);
});

// --- Review a70104b, item 3: Two failed unconfirmed Overlap launches must not skip first variant. ---

checkAsync("3. overlap multi-failure (Sequence): failed A then failed B restores A on restart", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.A), sound(U.B), sound(U.C)])]);
    const first = await startApp({ overlap: true });

    first.audioManager.play(U.gSeq, false); // A (unconfirmed)
    const idA = launchIdOf(sentEvents, U.A);
    first.audioManager.play(U.gSeq, false); // B (unconfirmed)
    const idB = launchIdOf(sentEvents, U.B);

    first.audioManager.startFailed(idA);
    first.audioManager.startFailed(idB);
    quitApp(first);

    const second = await startApp({ overlap: true });
    second.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.A], "A must not be skipped after both A and B failed");
    quitApp(second);
});

checkAsync("3. overlap multi-failure (Sequence): failed B then failed A restores A on restart", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.A), sound(U.B), sound(U.C)])]);
    const first = await startApp({ overlap: true });

    first.audioManager.play(U.gSeq, false); // A (unconfirmed)
    const idA = launchIdOf(sentEvents, U.A);
    first.audioManager.play(U.gSeq, false); // B (unconfirmed)
    const idB = launchIdOf(sentEvents, U.B);

    first.audioManager.startFailed(idB);
    first.audioManager.startFailed(idA);
    assert.strictEqual(find(first, U.gSeq).getProgressView().playedCount, 0,
        "reverse-order failure must restore 0/3 in memory before exit");
    first.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.A], "next in-memory launch must be A");
    first.audioManager.startFailed(launchIdOf(sentEvents, U.A));
    quitApp(first);

    const second = await startApp({ overlap: true });
    second.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.A]);
    quitApp(second);
});

checkAsync("3. overlap multi-failure (Sequence): failed B while A is unconfirmed, quit before A confirms -> A plays next", async () => {
    await seedBoard(U.board, [group(U.gSeq, "sequence", [sound(U.A), sound(U.B), sound(U.C)])]);
    const first = await startApp({ overlap: true });

    first.audioManager.play(U.gSeq, false); // A (unconfirmed)
    first.audioManager.play(U.gSeq, false); // B (unconfirmed)
    first.audioManager.startFailed(launchIdOf(sentEvents, U.B));
    quitApp(first);

    const second = await startApp({ overlap: true });
    second.audioManager.play(U.gSeq, false);
    assert.deepEqual(lastLaunchedUuids(sentEvents), [U.A]);
    quitApp(second);
});

checkAsync("3. overlap multi-failure (Shuffle): failed 1st and 2nd in both orders keeps 0/3 played", async () => {
    for (const reverse of [false, true]) {
        await seedBoard(U.board, [group(U.gShuffle, "shuffle", [sound(U.A), sound(U.B), sound(U.C)])]);
        const first = await startApp({ overlap: true });

        withRandomQueue([0.1, 0.2], () => first.audioManager.play(U.gShuffle, false));
        const id1 = lastLaunch(sentEvents)[0].instanceId;
        withNoRandom(() => first.audioManager.play(U.gShuffle, false));
        const id2 = lastLaunch(sentEvents)[0].instanceId;

        if (reverse) {
            first.audioManager.startFailed(id2);
            first.audioManager.startFailed(id1);
        } else {
            first.audioManager.startFailed(id1);
            first.audioManager.startFailed(id2);
        }
        assert.strictEqual(find(first, U.gShuffle).getProgressView().playedCount, 0,
            "Shuffle must restore 0/3 in memory before exit");
        quitApp(first);

        const second = await startApp({ overlap: true });
        assert.strictEqual(find(second, U.gShuffle).getProgressView().playedCount, 0,
            "neither failed unconfirmed launch may be persisted");
        quitApp(second);
    }
});

checkAsync("3. groupLaunches history is pruned after settle and rollback", async () => {
    for (const mode of ["sequence", "shuffle"]) {
        const gUuid = mode === "sequence" ? U.gSeq : U.gShuffle;
        await seedBoard(U.board, [group(gUuid, mode, [sound(U.A), sound(U.B), sound(U.C)])]);
        const app = await startApp({ overlap: true });
        const g = find(app, gUuid);

        for (let i = 0; i < 100; i++) {
            playStarted(app, gUuid);
            app.audioManager.stopAll();
        }
        assert.strictEqual(app.audioManager.pendingLaunches.length, 0);
        assert.strictEqual(app.audioManager.groupLaunches.get(g), undefined,
            `settled launches must not accumulate in groupLaunches (${mode})`);

        // Series of failures also prunes history once all roll back.
        app.audioManager.play(gUuid, false);
        const id1 = lastLaunch(sentEvents)[0].instanceId;
        app.audioManager.play(gUuid, false);
        const id2 = lastLaunch(sentEvents)[0].instanceId;
        app.audioManager.startFailed(id2);
        app.audioManager.startFailed(id1);
        assert.strictEqual(app.audioManager.pendingLaunches.length, 0);
        assert.strictEqual(app.audioManager.groupLaunches.get(g), undefined,
            `rolled-back launches must not accumulate in groupLaunches (${mode})`);

        // Mixed scenario: failed A before B confirms, then B confirms & ends, then 100 cycles.
        app.audioManager.play(gUuid, false);
        const idFailA = lastLaunch(sentEvents)[0].instanceId;
        app.audioManager.play(gUuid, false);
        const idOkB = lastLaunch(sentEvents)[0].instanceId;
        app.audioManager.startFailed(idFailA);
        app.audioManager.soundStarted(idOkB);
        app.audioManager.stopInstance(idOkB);
        for (let i = 0; i < 100; i++) {
            playStarted(app, gUuid);
            app.audioManager.stopAll();
        }
        assert.strictEqual(app.audioManager.pendingLaunches.length, 0);
        assert.strictEqual(app.audioManager.groupLaunches.get(g), undefined,
            `failed launch before confirmed launch must not retain groupLaunches (${mode})`);

        // Reverse mixed order: B confirms & ends, then late startFailed(A).
        app.audioManager.play(gUuid, false);
        const idLateFailA = lastLaunch(sentEvents)[0].instanceId;
        app.audioManager.play(gUuid, false);
        const idFirstOkB = lastLaunch(sentEvents)[0].instanceId;
        app.audioManager.soundStarted(idFirstOkB);
        app.audioManager.stopInstance(idFirstOkB);
        const countAfterB = g.getProgressView().playedCount;
        app.audioManager.startFailed(idLateFailA);
        assert.strictEqual(g.getProgressView().playedCount, countAfterB,
            `late startFailed(A) must not roll back settled B (${mode})`);
        assert.strictEqual(app.audioManager.pendingLaunches.length, 0);
        assert.strictEqual(app.audioManager.groupLaunches.get(g), undefined,
            `late startFailed(A) after settled B must prune groupLaunches (${mode})`);

        quitApp(app);
    }
});

// --- Review 8ea4850, item 1: Failure before resetGroupProgress must not block rollback after reset. ---

checkAsync("1. overlap failure before reset does not block rollback of failed launch after reset (Sequence & Shuffle)", async () => {
    for (const mode of ["sequence", "shuffle"]) {
        const gUuid = mode === "sequence" ? U.gSeq : U.gShuffle;
        for (const reverseFailOrder of [false, true]) {
            await seedBoard(U.board, [group(gUuid, mode, [sound(U.A), sound(U.B), sound(U.C)])]);
            const app = await startApp({ overlap: true });
            const g = find(app, gUuid);

            app.audioManager.play(gUuid, false);
            const idA1 = lastLaunch(sentEvents)[0].instanceId;

            await app.soundboardsCache.resetGroupProgress(gUuid);

            app.audioManager.play(gUuid, false);
            const chosenAfterReset = lastLaunchedUuids(sentEvents)[0];
            const idA2 = lastLaunch(sentEvents)[0].instanceId;
            assert.notStrictEqual(idA1, idA2);

            if (reverseFailOrder) {
                app.audioManager.startFailed(idA2);
                app.audioManager.startFailed(idA1);
            } else {
                app.audioManager.startFailed(idA1);
                app.audioManager.startFailed(idA2);
            }

            assert.strictEqual(g.getProgressView().playedCount, 0,
                `${mode} (reverse=${reverseFailOrder}): post-reset failed launch must roll back to 0/3`);
            if (mode === "sequence") {
                app.audioManager.play(gUuid, false);
                assert.deepEqual(lastLaunchedUuids(sentEvents), [chosenAfterReset],
                    "next launch after rollback must repeat A");
            }
            quitApp(app);
        }

        // Successful A2 with late failure of pre-reset A1 keeps A2's progress.
        await seedBoard(U.board, [group(gUuid, mode, [sound(U.A), sound(U.B), sound(U.C)])]);
        const app = await startApp({ overlap: true });
        const g = find(app, gUuid);
        app.audioManager.play(gUuid, false);
        const idA1 = lastLaunch(sentEvents)[0].instanceId;

        await app.soundboardsCache.resetGroupProgress(gUuid);

        app.audioManager.play(gUuid, false);
        const idA2 = lastLaunch(sentEvents)[0].instanceId;
        app.audioManager.soundStarted(idA2);
        app.audioManager.stopInstance(idA2);
        app.audioManager.startFailed(idA1);

        assert.strictEqual(g.getProgressView().playedCount, 1,
            `${mode}: late failure of pre-reset A1 must not roll back successful A2`);
        if (mode === "sequence") {
            app.audioManager.play(gUuid, false);
            assert.deepEqual(lastLaunchedUuids(sentEvents), [U.B]);
        }
        quitApp(app);
    }
});

// --- Review c5774d7, item 1: Failures before and after a committed middle launch must keep it. ---

checkAsync("1. overlap: failed A and C around confirmed B keep B's progress in both failure orders (Sequence & Shuffle)", async () => {
    for (const mode of ["sequence", "shuffle"]) {
        const gUuid = mode === "sequence" ? U.gSeq : U.gShuffle;
        for (const reverseFailOrder of [false, true]) {
            await seedBoard(U.board, [group(gUuid, mode, [sound(U.A), sound(U.B), sound(U.C)])]);
            const first = await startApp({ overlap: true });
            const g = find(first, gUuid);

            if (mode === "shuffle") {
                withRandomQueue([0.1, 0.2], () => first.audioManager.play(gUuid, false));
            } else {
                first.audioManager.play(gUuid, false);
            }
            const uuid1 = lastLaunchedUuids(sentEvents)[0];
            const id1 = launchIdOf(sentEvents, uuid1);

            withNoRandom(() => first.audioManager.play(gUuid, false));
            const uuid2 = lastLaunchedUuids(sentEvents)[0];
            const id2 = launchIdOf(sentEvents, uuid2);

            withNoRandom(() => first.audioManager.play(gUuid, false));
            const uuid3 = lastLaunchedUuids(sentEvents)[0];
            const id3 = launchIdOf(sentEvents, uuid3);

            // Middle launch B confirms and settles.
            first.audioManager.soundStarted(id2);
            first.audioManager.stopInstance(id2);

            if (reverseFailOrder) {
                first.audioManager.startFailed(id3);
                first.audioManager.startFailed(id1);
            } else {
                first.audioManager.startFailed(id1);
                first.audioManager.startFailed(id3);
            }

            assert.strictEqual(g.getProgressView().playedCount, 2,
                `${mode} (reverse=${reverseFailOrder}): confirmed B must stay in memory before exit`);
            if (mode === "shuffle") {
                assert.ok(g.getProgressView().playedChildUuids.includes(uuid2),
                    "confirmed B's uuid must stay played in Shuffle before exit");
            }
            quitApp(first);

            const second = await startApp({ overlap: true });
            const restored = find(second, gUuid);
            assert.strictEqual(restored.getProgressView().playedCount, 2,
                `${mode} (reverse=${reverseFailOrder}): confirmed B must stay after restart`);
            if (mode === "sequence") {
                second.audioManager.play(gUuid, false);
                assert.deepEqual(lastLaunchedUuids(sentEvents), [U.C], "next after B must be C");
            } else {
                assert.ok(restored.getProgressView().playedChildUuids.includes(uuid2),
                    "confirmed B's uuid must stay played in Shuffle after restart");
            }
            quitApp(second);
        }
    }
});

// --- Review c5774d7, item 2: Long-playing A + 100 failed B launches keep history bounded. ---

checkAsync("2. long-playing A with 100 failed B launches keeps groupLaunches bounded and cleans up after A stops", async () => {
    for (const mode of ["sequence", "shuffle"]) {
        const gUuid = mode === "sequence" ? U.gSeq : U.gShuffle;
        await seedBoard(U.board, [group(gUuid, mode, [sound(U.A), sound(U.B), sound(U.C)])]);
        const app = await startApp({ overlap: true });
        const g = find(app, gUuid);

        if (mode === "shuffle") {
            withRandomQueue([0.1, 0.2], () => app.audioManager.play(gUuid, false));
        } else {
            app.audioManager.play(gUuid, false);
        }
        const idA = lastLaunch(sentEvents)[0].instanceId;
        app.audioManager.soundStarted(idA);

        for (let i = 0; i < 100; i++) {
            withNoRandom(() => app.audioManager.play(gUuid, false));
            const idB = lastLaunch(sentEvents)[0].instanceId;
            app.audioManager.startFailed(idB);
        }

        assert.strictEqual(app.audioManager.pendingLaunches.length, 1);
        assert.strictEqual(app.audioManager.groupLaunches.get(g).length, 1,
            `only active A may remain in groupLaunches (${mode})`);

        app.audioManager.stopInstance(idA);
        assert.strictEqual(app.audioManager.pendingLaunches.length, 0);
        assert.strictEqual(app.audioManager.groupLaunches.get(g), undefined,
            `groupLaunches must be deleted once A stops (${mode})`);

        quitApp(app);
    }
});

// --- Review release-1fd0c79, item 3: Renaming a group must not persist an unconfirmed launch. ---

checkAsync("3. editPlayable rename while unconfirmed launch is pending does not persist unconfirmed cursor (Sequence & Shuffle)", async () => {
    for (const mode of ["sequence", "shuffle"]) {
        const gUuid = mode === "sequence" ? U.gSeq : U.gShuffle;

        // Case A: no prior confirmed launch -> rename -> quit without soundStarted -> 0/3 after restart.
        await seedBoard(U.board, [group(gUuid, mode, [sound(U.A), sound(U.B), sound(U.C)])]);
        const first = await startApp({ overlap: true });
        if (mode === "shuffle") {
            withRandomQueue([0.1, 0.2], () => first.audioManager.play(gUuid, false));
        } else {
            first.audioManager.play(gUuid, false);
        }
        const g = find(first, gUuid);
        await first.soundboardsCache.editPlayable({ ...g.asData(), name: "Renamed" });
        quitApp(first);

        const second = await startApp({ overlap: true });
        const restored = find(second, gUuid);
        assert.strictEqual(restored.getName(), "Renamed");
        assert.strictEqual(restored.getProgressView().playedCount, 0,
            `${mode} (no prior confirmed): rename must not persist unconfirmed cursor`);
        if (mode === "sequence") {
            second.audioManager.play(gUuid, false);
            assert.deepEqual(lastLaunchedUuids(sentEvents), [U.A]);
        }
        quitApp(second);

        // Case B: prior confirmed A, then unconfirmed B -> rename -> quit without confirming B -> 1/3 (B next).
        await seedBoard(U.board, [group(gUuid, mode, [sound(U.A), sound(U.B), sound(U.C)])]);
        const third = await startApp({ overlap: true });
        if (mode === "shuffle") {
            withRandomQueue([0.1, 0.2], () => third.audioManager.play(gUuid, false));
        } else {
            third.audioManager.play(gUuid, false);
        }
        const uuidConfirmed = lastLaunchedUuids(sentEvents)[0];
        third.audioManager.soundStarted(launchIdOf(sentEvents, uuidConfirmed));

        withNoRandom(() => third.audioManager.play(gUuid, false)); // Unconfirmed 2nd launch.
        const g3 = find(third, gUuid);
        await third.soundboardsCache.editPlayable({ ...g3.asData(), name: "Renamed Again" });
        quitApp(third);

        const fourth = await startApp({ overlap: true });
        const restored4 = find(fourth, gUuid);
        assert.strictEqual(restored4.getProgressView().playedCount, 1,
            `${mode} (with prior confirmed): rename must keep only confirmed 1/3`);
        if (mode === "sequence") {
            fourth.audioManager.play(gUuid, false);
            assert.deepEqual(lastLaunchedUuids(sentEvents), [U.B]);
        } else {
            assert.deepEqual(restored4.getProgressView().playedChildUuids, [uuidConfirmed]);
        }
        quitApp(fourth);
    }
});

// --- Summary. ---

(async () => {
    await run();
    await temp.cleanup();
})();
