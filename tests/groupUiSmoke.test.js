"use strict";

/** Electron Chromium smoke test for the group UI (roadmap 003). Launches a hidden
 * BrowserWindow with the built out/res/index.html and a stubbed IPC bridge
 * (tests/helpers/groupUiSmokePreload.js: window.actions / window.addListener /
 * window.getInitialContent answer from a fixed fixture, no real IPC), then drives
 * the real bundle in the real Chromium renderer and checks:
 *   - clean load (no uncaught errors / console errors),
 *   - ms-grouprow / ms-groupsurfacedrag / ms-groupdrag-ghost registration and
 *     construction (no "Illegal constructor"), including a real header drag start,
 *   - the Create Group draft (Enter and the draft + button) calling createEmptyGroup
 *     and rendering an expanded GroupRow,
 *   - ConfirmModal on every non-empty group deletion path (row menu, GroupModal
 *     Remove, nested group x), with cancel keeping the group/editor intact,
 *   - filtered group drag-and-drop: the drop line and the copyOrMovePlayable index
 *     address the full backend order (hidden rows keep their place), drops on the
 *     dragged row, after a neighbour, up, down, append and out-of-section,
 *   - search finding a group by the names inside it (direct and nested) while the
 *     group is collapsed and was never loaded: right after load, after a panel
 *     switch, and after add / move / remove / rename, without touching the
 *     saved expansion state,
 *   - name order following a rename at once (inline rename and the Edit modal),
 *     the manual order coming back on the switch to it, and the focus and the
 *     active filter kept while the rows are re-sorted,
 *   - the sidebar resizer updating #panel-left and persisting to localStorage
 *     (uiLayoutPrefs) across a reload,
 *   - section separator / section title / ms-soundboard icon rendering.
 *
 * Dual mode: plain Node spawns Electron with this same file as the app entry;
 * under Electron it becomes the main process script.
 *
 * Run: node tests/groupUiSmoke.test.js (after npm run build). */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const INDEX_HTML = path.join(ROOT, "out", "res", "index.html");
const PRELOAD = path.join(__dirname, "helpers", "groupUiSmokePreload.js");

if (!process.versions.electron) {
	// --- Plain Node: spawn Electron with this file, propagate the exit code. ---
	if (!fs.existsSync(INDEX_HTML)) {
		console.error("not ok - out/res/index.html is missing. Run `npm run build` first.");
		process.exit(1);
	}
	const { spawnSync } = require("node:child_process");
	const electronBinary = require("electron"); // Plain Node resolves this to the binary path.
	const result = spawnSync(electronBinary, [__filename], { stdio: "inherit", windowsHide: true });
	process.exit(result.status === null ? 1 : result.status);
}

// --- Electron main process harness. ---

const { app, BrowserWindow } = require("electron");

/** The assertions run inside the page via executeJavaScript: the bundle and the
 * custom elements only exist there. Must stay fully self-contained (it is
 * stringified, no closure over this module). */
async function pageSuite() {
	const results = [];
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const tick = async () => { await sleep(30); };
	const assert = (cond, msg) => { if (!cond) throw new Error(msg || "assertion failed"); };
	const $ = (sel) => document.querySelector(sel);
	const $$ = (sel) => Array.from(document.querySelectorAll(sel));
	const smoke = window.__smoke;
	const callsOf = (name) => smoke.calls.filter((c) => c.name === name);
	const lastCallArgs = (name) => {
		const c = callsOf(name).pop();
		return c ? c.args : null;
	};
	const mouse = (el, type, x, y) => {
		el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }));
	};
	const rowByName = (name) => $$("ms-grouprow").find((r) => r.group && r.group.name === name) || null;
	const visibleModalByTitle = (title) => $$(".modal").find((m) => {
		const win = m.querySelector(".modal-window");
		const heading = m.querySelector(".modal-header h1");
		return win && !win.classList.contains("hidden") && heading && heading.textContent === title;
	}) || null;
	const modalButton = (modal, label) =>
		Array.from(modal.querySelectorAll(".modal-footer button")).find((b) => b.textContent === label) || null;
	const prefs = () => JSON.parse(localStorage.getItem("uiLayoutPrefs") || "{}");
	/** The saved expansion state of a group: undefined until something expanded or collapsed it. */
	const groupPref = (uuid) => (prefs().groups || {})[uuid];
	const groupsTitle = () => {
		const el = $("ms-soundlist .groups-section .section-title");
		return el ? el.textContent : null;
	};

	async function check(name, fn) {
		try {
			await fn();
			results.push({ name, ok: true });
		} catch (err) {
			results.push({ name, ok: false, error: String((err && err.message) || err) });
		}
	}

	// --- 1. Load and registration ---

	await check("load: no uncaught page errors on load", () => {
		assert(smoke.errors.length === 0, "page errors: " + smoke.errors.join(" | "));
	});
	await check("load: group custom elements are registered", () => {
		for (const tag of ["ms-grouprow", "ms-groupsurfacedrag", "ms-groupdrag-ghost", "ms-soundlist", "ms-soundboard"]) {
			assert(typeof customElements.get(tag) === "function", tag + " is not registered");
		}
	});
	await check("load: two-section list renders counters and the existing group", () => {
		assert($("ms-soundlist .sounds-section .section-title").textContent === "Sounds (1)",
			"sounds title: " + $("ms-soundlist .sounds-section .section-title").textContent);
		assert(groupsTitle() === "Groups (1)", "groups title: " + groupsTitle());
		assert(rowByName("Existing Group"), "Existing Group row missing");
		assert(!$(".group-draft-input"), "no draft should be open after load");
	});
	await check("search: a never-expanded group is found by the names inside it right after load", async () => {
		const row = rowByName("Existing Group");
		assert(row && !row.expanded && !row.childrenLoaded, "precondition: the group must be collapsed and unloaded");
		await tick(); // The names are read from the main process after the rows are built.
		// "two": a direct sound; "nested": a direct subgroup; "three": a sound inside that subgroup.
		for (const query of ["two", "nested", "three"]) {
			$("ms-soundlist").filter(query);
			assert(row.style.display !== "none", "Existing Group is hidden by the filter " + query + " before it was ever expanded");
		}
		$("ms-soundlist").filter("nothing-matches-this");
		assert(row.style.display === "none", "Existing Group is shown by a filter nothing matches");
		$("ms-soundlist").filter("");
		assert(row.style.display !== "none", "Existing Group stays hidden after the filter is cleared");
		assert(!row.expanded && !row.childrenLoaded, "the search expanded the group or loaded its items");
		assert(groupPref("g-1") === undefined, "the search saved an expansion state");
		assert(callsOf("getContainerItems").every((c) => c.args[0] !== "g-1"), "the search loaded the group items for display");
	});
	await check("load: ms-soundboard .icon renders graphic_eq on a non-linked board", () => {
		const board = $("ms-soundboard");
		const icon = board && board.querySelector(".icon");
		assert(icon, ".icon element missing");
		assert(icon.classList.contains("icon"), "icon lacks the .icon class");
		assert(icon.textContent.trim() === "graphic_eq", "icon text: " + icon.textContent);
		assert(!board.classList.contains("linked"), "non-linked board has .linked class");
	});
	await check("load: .section-separator exists and has no more_horiz icon", () => {
		const sep = $("ms-soundlist .section-separator");
		assert(sep, ".section-separator missing");
		assert(sep.textContent.indexOf("more_horiz") === -1, "separator contains a more_horiz icon");
		assert(sep.children.length === 0, "separator has child elements");
	});

	// --- 2. GroupRow direct construction and drag start ---

	await check("grouprow: new GroupRow(...) succeeds without Illegal constructor", () => {
		const GroupRow = customElements.get("ms-grouprow");
		const row = new GroupRow(
			{ uuid: "g-direct", name: "Direct Row", volume: 1, keys: [], isGroup: true, mode: "combine", busyPolicy: "app" },
			false, false, true);
		assert(row instanceof GroupRow, "instanceof GroupRow failed");
		const header = row.querySelector(".group-header");
		assert(header && header.tagName === "MS-GROUPSURFACEDRAG",
			"header is not a registered ms-groupsurfacedrag: " + (header && header.tagName));
		window.__directRow = row;
	});
	await check("grouprow: direct row renders expanded with the empty-state body", async () => {
		const row = window.__directRow;
		document.body.append(row);
		await tick();
		assert(row.expanded === true, "row should be expanded (initialExpanded=true)");
		assert(!row.querySelector(".group-body").hidden, "expanded body is hidden");
		assert(row.querySelector(".group-empty"), "empty-state message missing");
		assert(prefs().groups["g-direct"].expanded === true, "expanded pref not persisted");
	});
	await check("drag: header drag start creates a GroupDragGhost", async () => {
		const row = window.__directRow;
		row.setGroupDragEnabled(true);
		const header = row.querySelector(".group-header");
		const rect = header.getBoundingClientRect();
		const x = rect.left + rect.width / 2;
		const y = rect.top + rect.height / 2;
		mouse(header, "mousedown", x, y);
		mouse(document, "mousemove", x + 30, y + 10);
		await tick();
		const ghost = document.querySelector("body > .group-drag-ghost");
		assert(ghost, "no ghost appended to body");
		assert(ghost.tagName === "MS-GROUPDRAG-GHOST", "ghost tag: " + ghost.tagName);
		assert(ghost.payload && ghost.payload.isGroupDrag === true, "ghost payload is not a group drag");
		assert(row.classList.contains("drag-source"), "source row is not marked drag-source");
		window.__dragPos = { x: x + 30, y: y + 10 };
	});
	await check("drag: GroupDragGhost is directly constructible", () => {
		const Ghost = customElements.get("ms-groupdrag-ghost");
		const ghost = new Ghost({
			playable: { uuid: "g-1", name: "Existing Group", volume: 1, keys: [], isGroup: true },
			sourceParentUuid: "",
			isGroupDrag: true,
			inCopyMode: false,
		});
		assert(ghost instanceof Ghost, "instanceof Ghost failed");
		assert(ghost.payload.isGroupDrag === true, "payload lost");
	});
	await check("drag: mouseup ends the drag cleanly", async () => {
		const row = window.__directRow;
		const pos = window.__dragPos;
		mouse(document, "mouseup", pos.x, pos.y);
		await tick();
		assert(!document.querySelector("body > .group-drag-ghost"), "ghost was not removed on mouseup");
		assert(!row.classList.contains("drag-source"), "drag-source not cleared");
		row.remove();
		delete window.__directRow;
	});

	// --- 3. Sidebar resizer ---

	await check("sidebar: dragging #sidebar-resizer updates #panel-left width", async () => {
		const panel = $("#panel-left");
		const resizer = $("#sidebar-resizer");
		assert(resizer, "#sidebar-resizer missing");
		const before = panel.offsetWidth;
		assert(before === 280, "unexpected default width: " + before);
		const rect = resizer.getBoundingClientRect();
		const x = rect.left + rect.width / 2;
		const y = rect.top + rect.height / 2;
		mouse(resizer, "mousedown", x, y);
		mouse(window, "mousemove", x + 100, y);
		mouse(window, "mouseup", x + 100, y);
		await tick();
		assert(panel.style.width === "380px", "style.width: " + panel.style.width);
		assert(Math.abs(panel.offsetWidth - 380) <= 2, "offsetWidth: " + panel.offsetWidth);
	});
	await check("sidebar: width persisted to localStorage (uiLayoutPrefs)", () => {
		assert(prefs().app.sidebarWidth === 380, "stored sidebarWidth: " + prefs().app.sidebarWidth);
	});

	// --- 4. Create Group draft ---

	const createGroupButton = () => $('ms-soundlist .groups-section .section-header button[title="Create group"]');
	await check("create: + opens a draft with the suggested name", async () => {
		createGroupButton().click();
		await tick();
		const input = $(".group-draft-input");
		assert(input, "draft input missing");
		assert(input.value === "New Group", "suggested name: " + input.value);
	});
	await check("create: Enter calls createEmptyGroup and renders an expanded GroupRow", async () => {
		const input = $(".group-draft-input");
		input.value = "My Group";
		input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		await tick();
		await tick();
		const args = lastCallArgs("createEmptyGroup");
		assert(callsOf("createEmptyGroup").length === 1, "createEmptyGroup calls: " + callsOf("createEmptyGroup").length);
		assert(args && args[0] === "sb-1" && args[1] === "My Group" && args[2] === "shuffle",
			"createEmptyGroup args: " + JSON.stringify(args));
		const row = rowByName("My Group");
		assert(row, "no GroupRow rendered for the created group");
		assert(row.expanded === true, "created row is not expanded");
		assert(!row.querySelector(".group-body").hidden, "created row body hidden");
		assert(row.querySelector(".group-empty"), "created row body not rendered");
		assert(!$(".group-draft-input"), "draft was not removed");
		assert(groupsTitle() === "Groups (2)", "groups title: " + groupsTitle());
		assert(prefs().groups["g-new-1"].expanded === true, "expanded pref not persisted for the new group");
	});
	await check("create: draft + button creates the group and opens the picker", async () => {
		createGroupButton().click();
		await tick();
		const input = $(".group-draft-input");
		assert(input && input.value === "New Group", "suggested name: " + (input && input.value));
		const addButton = $(".group-draft-add");
		const rect = addButton.getBoundingClientRect();
		// The handler is on mousedown (it must win over the input's blur).
		mouse(addButton, "mousedown", rect.left + 2, rect.top + 2);
		await tick();
		await tick();
		assert(callsOf("createEmptyGroup").length === 2, "createEmptyGroup calls: " + callsOf("createEmptyGroup").length);
		assert(lastCallArgs("createEmptyGroup")[1] === "New Group", "second name: " + lastCallArgs("createEmptyGroup")[1]);
		assert(callsOf("browseSounds").length >= 1, "file picker was not opened");
		assert(callsOf("addSounds").length === 0, "addSounds called with an empty picker result");
		assert(rowByName("New Group"), "no GroupRow rendered for the second created group");
		assert(!$(".group-draft-input"), "draft was not removed");
		assert(groupsTitle() === "Groups (3)", "groups title: " + groupsTitle());
	});

	// --- 5. Nested group x button ---

	async function openRowMenu(row, label) {
		row.querySelector(".menu").click();
		await tick();
		const menu = $(".group-context-menu");
		if (!menu) throw new Error("group menu did not open");
		// Items render an icon <i> plus a label <span>: match the span only.
		const item = Array.from(menu.querySelectorAll(".group-context-menu-item"))
			.find((b) => {
				const span = b.querySelector("span");
				return span && span.textContent.trim() === label;
			});
		if (!item) throw new Error('menu item "' + label + '" missing');
		return item;
	}
	await check("delete: nested group x opens ConfirmModal for a non-empty group", async () => {
		const parent = rowByName("Existing Group");
		if (!parent.expanded) {
			parent.querySelector(".toggle").click();
			await tick();
			await tick();
		}
		const nested = parent.querySelector('.child-row[data-uuid="g-2"]');
		assert(nested && nested.classList.contains("nested-group"), "nested group row missing");
		nested.querySelector(".child-remove").click();
		await tick();
		const modal = visibleModalByTitle("Delete Group");
		assert(modal, "ConfirmModal did not open");
		assert(modalButton(modal, "cancel"), "cancel button missing");
	});
	await check("delete: cancelling the nested x ConfirmModal keeps the group", async () => {
		const modal = visibleModalByTitle("Delete Group");
		modalButton(modal, "cancel").click();
		await tick();
		await tick();
		assert(callsOf("deletePlayable").length === 0, "deletePlayable was called on cancel");
		const nested = rowByName("Existing Group").querySelector('.child-row[data-uuid="g-2"]');
		assert(nested && nested.isConnected, "nested group row was removed on cancel");
		assert(!visibleModalByTitle("Delete Group"), "ConfirmModal still open after cancel");
	});
	await check("delete: confirming the nested x calls deletePlayable", async () => {
		const nested = rowByName("Existing Group").querySelector('.child-row[data-uuid="g-2"]');
		nested.querySelector(".child-remove").click();
		await tick();
		const modal = visibleModalByTitle("Delete Group");
		assert(modal, "ConfirmModal did not open on second attempt");
		modalButton(modal, "Delete").click();
		await tick();
		await tick();
		assert(callsOf("deletePlayable").length === 1 && lastCallArgs("deletePlayable")[0] === "g-2",
			"deletePlayable calls: " + JSON.stringify(callsOf("deletePlayable").map((c) => c.args)));
		// The main process would now broadcast the removal; mimic it.
		smoke.emit("playableRemoved", smoke.findData("g-2"));
		await tick();
		assert(!rowByName("Existing Group").querySelector('.child-row[data-uuid="g-2"]'), "nested row still rendered");
	});

	// --- 6. GroupModal Remove button ---

	await check("delete: GroupModal Remove opens ConfirmModal on top of the editor", async () => {
		const item = await openRowMenu(rowByName("Existing Group"), "Edit");
		item.click();
		await tick();
		await tick();
		const editor = visibleModalByTitle("Edit Group");
		assert(editor, "GroupModal did not open");
		const removeButton = modalButton(editor, "remove");
		assert(removeButton, "remove button missing");
		removeButton.click();
		await tick();
		await tick();
		const confirm = visibleModalByTitle("Delete Group");
		assert(confirm, "ConfirmModal did not open for a non-empty group");
	});
	await check("delete: cancelling GroupModal Remove keeps the editor intact", async () => {
		const confirm = visibleModalByTitle("Delete Group");
		modalButton(confirm, "cancel").click();
		await tick();
		await tick();
		assert(visibleModalByTitle("Edit Group"), "editor was closed by a cancelled deletion");
		assert(callsOf("deletePlayable").length === 1, "deletePlayable was called on cancel");
		modalButton(visibleModalByTitle("Edit Group"), "close").click();
		await tick();
		assert(!visibleModalByTitle("Edit Group"), "editor did not close on Close");
	});

	// --- 7. Row menu Delete ---

	await check("delete: row menu Delete opens ConfirmModal; cancel keeps the group", async () => {
		const item = await openRowMenu(rowByName("Existing Group"), "Delete");
		item.click();
		await tick();
		await tick();
		const modal = visibleModalByTitle("Delete Group");
		assert(modal, "ConfirmModal did not open");
		modalButton(modal, "cancel").click();
		await tick();
		await tick();
		assert(callsOf("deletePlayable").length === 1, "deletePlayable was called on cancel");
		assert(rowByName("Existing Group") && rowByName("Existing Group").isConnected, "group row removed on cancel");
	});
	await check("delete: row menu Delete confirm calls deletePlayable and removes the row", async () => {
		const item = await openRowMenu(rowByName("Existing Group"), "Delete");
		item.click();
		await tick();
		const modal = visibleModalByTitle("Delete Group");
		assert(modal, "ConfirmModal did not open on second attempt");
		modalButton(modal, "Delete").click();
		await tick();
		await tick();
		assert(callsOf("deletePlayable").length === 2 && lastCallArgs("deletePlayable")[0] === "g-1",
			"deletePlayable calls: " + JSON.stringify(callsOf("deletePlayable").map((c) => c.args)));
		smoke.emit("playableRemoved", smoke.findData("g-1"));
		await tick();
		await tick();
		assert(!rowByName("Existing Group"), "group row was not removed");
		assert(groupsTitle() === "Groups (2)", "groups title: " + groupsTitle());
	});

	// --- 8. Filtered group drag reorder ---

	const visibleRowNames = () =>
		$$("ms-grouprow").filter((r) => r.style.display !== "none").map((r) => r.group.name);
	const groupsSectionRect = () => $("ms-soundlist .groups-section").getBoundingClientRect();
	const rowPoint = (row, heightFraction) => {
		const r = row.getBoundingClientRect();
		return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height * heightFraction) };
	};
	const assertLastMove = (uuid, index) => {
		const calls = callsOf("copyOrMovePlayable");
		const last = calls[calls.length - 1];
		assert(last, "copyOrMovePlayable was not called");
		const a = last.args;
		assert(a[0] === uuid && a[1] === "sb-1" && a[2] === true && a[3] === index,
			"copyOrMovePlayable args: " + JSON.stringify(a) + ' expected [' + uuid + ', "sb-1", true, ' + index + ']');
	};
	/** Drags a group row by its header to the page point `to` and drops there. `observe`
	 * runs after the pointer arrives (while the insert line is shown) and must not throw:
	 * the drag is always finished, so a failure cannot leak the ghost into later checks. */
	async function dragGroupTo(row, to, observe) {
		const header = row.querySelector(".group-header");
		const rect = header.getBoundingClientRect();
		const from = { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
		mouse(header, "mousedown", from.x, from.y);
		mouse(document, "mousemove", from.x + 10, from.y + 10);
		await tick();
		mouse(document, "mousemove", to.x, to.y);
		await tick();
		let failure = null;
		try {
			if (observe) await observe();
		} catch (err) {
			failure = err;
		}
		mouse(document, "mouseup", to.x, to.y);
		await tick();
		await tick();
		if (failure) throw failure;
	}
	/** Captures the insert line state at the drop position: the element it sits before
	 * (null = end of the list) or false when no line is shown. */
	const observeInsertLine = (slot) => () => {
		const line = $(".groups-list > .drop-line");
		slot.line = line ? (line.nextElementSibling || null) : false;
	};

	await check("fdnd: three extra groups append to the root in backend order", async () => {
		const mk = (uuid, name) => ({ uuid, name, volume: 1, keys: [], isGroup: true, mode: "shuffle", busyPolicy: "app" });
		for (const [uuid, name] of [["g-fa", "Alpha Group"], ["g-fb", "Beta Group"], ["g-fc", "Gamma Group"]]) {
			smoke.emit("playablesAdded", { playables: [{ playable: mk(uuid, name), isPlaying: false }], parentUuid: "sb-1" });
		}
		await tick();
		await tick();
		assert(rowByName("Alpha Group") && rowByName("Beta Group") && rowByName("Gamma Group"), "rows missing");
		assert(groupsTitle() === "Groups (5)", "groups title: " + groupsTitle());
		// Root backend order: [s-1, My Group, New Group, Alpha, Beta, Gamma].
		assert(visibleRowNames().join("|") === "My Group|New Group|Alpha Group|Beta Group|Gamma Group",
			"initial order: " + visibleRowNames().join("|"));
	});
	await check("fdnd: filter leaves Alpha, Beta and Gamma visible", () => {
		$("ms-soundlist").filter("a Group");
		const names = visibleRowNames();
		assert(names.join("|") === "Alpha Group|Beta Group|Gamma Group", "visible after filter: " + names.join("|"));
	});
	await check("fdnd: drop on the dragged row itself shows the line and keeps its place", async () => {
		const row = rowByName("Alpha Group");
		const slot = {};
		await dragGroupTo(row, rowPoint(row, 0.25), observeInsertLine(slot));
		assert(slot.line === row, "insert line missing over the dragged row or not before it: " + slot.line);
		assertLastMove("g-fa", 3); // backend index of Alpha: inserting before itself is a no-op
		assert(!$(".groups-list > .drop-line"), "insert line was not cleared on drop");
	});
	await check("fdnd: drop right after a visible neighbour targets the full backend index", async () => {
		const beta = rowByName("Beta Group");
		const gamma = rowByName("Gamma Group");
		const slot = {};
		await dragGroupTo(gamma, rowPoint(beta, 0.75), observeInsertLine(slot));
		assert(slot.line === gamma, "insert line missing or not before Gamma: " + slot.line);
		assertLastMove("g-fc", 5); // Gamma's own backend index: order preserved, not rank 2 among visible rows
	});
	await check("fdnd: dragging a filtered row up anchors above the first visible group", async () => {
		const alpha = rowByName("Alpha Group");
		const beta = rowByName("Beta Group");
		const slot = {};
		await dragGroupTo(beta, rowPoint(alpha, 0.25), observeInsertLine(slot));
		assert(slot.line === alpha, "insert line missing or not before Alpha: " + slot.line);
		assertLastMove("g-fb", 3); // before Alpha in the full order; hidden groups stay above
	});
	await check("fdnd: dropping between two visible rows lands between them in the full order", async () => {
		const alpha = rowByName("Alpha Group");
		const beta = rowByName("Beta Group");
		const gamma = rowByName("Gamma Group");
		const slot = {};
		await dragGroupTo(gamma, rowPoint(alpha, 0.75), observeInsertLine(slot));
		assert(slot.line === beta, "insert line missing or not before Beta: " + slot.line);
		assertLastMove("g-fc", 4); // Gamma between Alpha and Beta
	});
	await check("fdnd: dropping below the last visible row appends after every group", async () => {
		const alpha = rowByName("Alpha Group");
		const gamma = rowByName("Gamma Group");
		const section = groupsSectionRect();
		const to = {
			x: Math.round(section.left + section.width / 2),
			y: Math.round(Math.min(section.bottom - 5, gamma.getBoundingClientRect().bottom + 15)),
		};
		const slot = {};
		await dragGroupTo(alpha, to, observeInsertLine(slot));
		assert(slot.line === null, "insert line missing or not at the end of the list: " + slot.line);
		assertLastMove("g-fa", 5); // backend length 6 minus the extracted source at index 3
	});
	await check("fdnd: dropping outside the groups section is ignored", async () => {
		const beta = rowByName("Beta Group");
		const soundsRect = $("ms-soundlist .sounds-section").getBoundingClientRect();
		const before = callsOf("copyOrMovePlayable").length;
		const slot = {};
		const to = {
			x: Math.round(soundsRect.left + soundsRect.width / 2),
			y: Math.round(soundsRect.top + soundsRect.height / 2),
		};
		await dragGroupTo(beta, to, observeInsertLine(slot));
		assert(slot.line === false, "insert line shown outside the groups section");
		assert(callsOf("copyOrMovePlayable").length === before,
			"copyOrMovePlayable was called for an out-of-section drop");
	});
	await check("fdnd: clearing the filter restores every row without a leftover ghost", async () => {
		$("ms-soundlist").filter("");
		await tick();
		assert(visibleRowNames().join("|") === "My Group|New Group|Alpha Group|Beta Group|Gamma Group",
			"order after unfiltering: " + visibleRowNames().join("|"));
		assert(!$(".groups-list > .drop-line"), "insert line left behind");
		assert(!document.querySelector("body > .group-drag-ghost"), "drag ghost left behind");
	});

	// --- 9. Search across panel switches and content edits ---

	const list = () => $("ms-soundlist");
	const soundboard = window.getInitialContent().soundboards[0];
	const mkSound = (uuid, name) => ({ uuid, name, volume: 1, keys: [], isGroup: false, path: "C:\\audio\\" + uuid + ".wav" });
	const mkGroup = (uuid, name) => ({ uuid, name, volume: 1, keys: [], isGroup: true, mode: "shuffle", busyPolicy: "app" });
	const namesReadOf = () => callsOf("getContainerNames").map((c) => c.args[0]);
	/** The search must find a group without expanding it, without loading its items and
	 * without saving an expansion state for it. */
	const assertNeverOpened = (name) => {
		const row = rowByName(name);
		assert(row, name + " row missing");
		assert(!row.expanded && !row.childrenLoaded, name + " was expanded or loaded by the search");
		assert(groupPref(row.group.uuid) === undefined, "an expansion state was saved for " + name);
		assert(callsOf("getContainerItems").every((c) => c.args[0] !== row.group.uuid), "the items of " + name + " were loaded for display");
	};
	// The filter "kitten" stays active from this check on: Search Group A holds "Kitten Meow",
	// Search Group B and Search Group C are empty.
	await check("search: a group announced with existing content is found by it", async () => {
		// A panel switch rebuilds the list from the fixture: the rows added by hand above go away.
		smoke.emit("currentSoundboardChanged", soundboard);
		await tick();
		await tick();
		assert(groupsTitle() === "Groups (0)", "groups title after the panel switch: " + groupsTitle());
		// The content is in the model before the group is announced, as for a copy.
		smoke.setChildren("g-sa", [mkSound("s-kitten", "Kitten Meow")]);
		smoke.addPlayables("sb-1", [mkGroup("g-sa", "Search Group A"), mkGroup("g-sb", "Search Group B"), mkGroup("g-sc", "Search Group C")]);
		await tick();
		await tick();
		assert(groupsTitle() === "Groups (3)", "groups title after the additions: " + groupsTitle());
		// An event carries the group, not its descendants: they are read from the main process.
		assert(namesReadOf().includes("g-sa"), "the content of the announced group was not read");
		list().filter("kitten");
		assert(visibleRowNames().join("|") === "Search Group A", 'visible for "kitten": ' + visibleRowNames().join("|"));
		assertNeverOpened("Search Group A");
	});
	await check("search: the active filter is applied to the rows rebuilt on a panel switch", async () => {
		smoke.emit("currentSoundboardChanged", soundboard);
		await tick();
		await tick();
		assert(groupsTitle() === "Groups (3)", "groups title after the panel switch: " + groupsTitle());
		// B and C do not match: the new rows must not show up unfiltered.
		assert(visibleRowNames().join("|") === "Search Group A",
			'visible for "kitten" after the panel switch: ' + visibleRowNames().join("|"));
		assert(namesReadOf()[namesReadOf().length - 1] === "sb-1", "the names of the soundboard were not read again");
		assertNeverOpened("Search Group A");
	});
	await check("search: a sound added to a collapsed group makes the group found", async () => {
		smoke.addPlayables("g-sb", [mkSound("s-kitten-2", "Kitten Purr")]);
		await tick();
		await tick();
		assert(visibleRowNames().join("|") === "Search Group A|Search Group B",
			'visible for "kitten" after the addition: ' + visibleRowNames().join("|"));
		assertNeverOpened("Search Group B");
	});
	await check("search: moving the sound to another group moves the match", async () => {
		smoke.movePlayable("s-kitten-2", "g-sc", 0);
		await tick();
		await tick();
		assert(visibleRowNames().join("|") === "Search Group A|Search Group C",
			'visible for "kitten" after the move: ' + visibleRowNames().join("|"));
		assertNeverOpened("Search Group C");
	});
	await check("search: removing the sound hides the group again", async () => {
		smoke.removePlayable("s-kitten-2");
		await tick();
		await tick();
		assert(visibleRowNames().join("|") === "Search Group A",
			'visible for "kitten" after the removal: ' + visibleRowNames().join("|"));
	});
	await check("search: renaming a sound inside a group updates the match", async () => {
		smoke.addPlayables("g-sb", [mkSound("s-kitten-2", "Kitten Purr")]);
		await tick();
		await tick();
		assert(visibleRowNames().join("|") === "Search Group A|Search Group B", "precondition: B is found by its sound");
		smoke.renamePlayable("s-kitten-2", "Dog Bark");
		await tick();
		await tick();
		assert(visibleRowNames().join("|") === "Search Group A",
			'the group is still found by the former name of its sound: ' + visibleRowNames().join("|"));
		smoke.renamePlayable("s-kitten-2", "Kitten Bark");
		await tick();
		await tick();
		assert(visibleRowNames().join("|") === "Search Group A|Search Group B",
			'the group is not found by the new name of its sound: ' + visibleRowNames().join("|"));
		assertNeverOpened("Search Group B");
	});
	await check("search: renaming a group updates the match by its own name", async () => {
		smoke.renamePlayable("g-sc", "Kitten Group");
		await tick();
		await tick();
		assert(visibleRowNames().join("|") === "Search Group A|Search Group B|Kitten Group",
			'the group is not found by its new name: ' + visibleRowNames().join("|"));
		smoke.renamePlayable("g-sc", "Search Group C");
		await tick();
		await tick();
		assert(visibleRowNames().join("|") === "Search Group A|Search Group B",
			'the group is still found by its former name: ' + visibleRowNames().join("|"));
	});
	await check("search: expanding and collapsing a found group does not change the result", async () => {
		const row = rowByName("Search Group A");
		row.querySelector(".toggle").click();
		await tick();
		await tick();
		assert(row.expanded && row.childrenLoaded, "the group was not expanded");
		assert(visibleRowNames().join("|") === "Search Group A|Search Group B",
			'visible for "kitten" once expanded: ' + visibleRowNames().join("|"));
		row.querySelector(".toggle").click();
		await tick();
		await tick();
		assert(!row.expanded, "the group was not collapsed");
		assert(visibleRowNames().join("|") === "Search Group A|Search Group B",
			'visible for "kitten" once collapsed: ' + visibleRowNames().join("|"));
	});
	await check("search: a moved group is still found by its content", async () => {
		smoke.addPlayables("sb-1", [mkGroup("g-sd", "Search Group D")]);
		smoke.addPlayables("g-sd", [mkSound("s-kitten-3", "Kitten Hiss")]);
		await tick();
		await tick();
		assert(visibleRowNames().join("|") === "Search Group A|Search Group B|Search Group D",
			"precondition: D is found by its sound: " + visibleRowNames().join("|"));
		// A move is announced as a removal followed by an addition: the content must survive it.
		smoke.movePlayable("g-sd", "sb-1", 0);
		await tick();
		await tick();
		assert(visibleRowNames().join("|") === "Search Group D|Search Group A|Search Group B",
			'visible for "kitten" after the group moved to the top: ' + visibleRowNames().join("|"));
		assertNeverOpened("Search Group D");
		// Out of the way of the checks below.
		smoke.removePlayable("g-sd");
		await tick();
		await tick();
		assert(visibleRowNames().join("|") === "Search Group A|Search Group B",
			'visible for "kitten" after the group is gone: ' + visibleRowNames().join("|"));
	});
	await check("search: clearing the filter shows every group again", async () => {
		list().filter("");
		await tick();
		assert(visibleRowNames().join("|") === "Search Group A|Search Group B|Search Group C",
			"visible without a filter: " + visibleRowNames().join("|"));
	});

	// --- 10. Name order follows a rename ---

	const sortModeButton = () => $('ms-soundlist .groups-section .section-header button[title^="Groups are"]');
	/** Every group row in DOM order, the rows hidden by a filter included. */
	const rowOrder = () => $$("ms-soundlist .groups-list > ms-grouprow").map((r) => r.group.name).join("|");
	const sortModePref = () => {
		const stored = prefs().soundboards || {};
		return stored["sb-1"] ? stored["sb-1"].groupsSortMode : undefined;
	};
	/** The name order is a view of the renderer: it must never ask the backend to reorder. */
	const reorderCalls = () => callsOf("copyOrMovePlayable").length + callsOf("sortSoundboard").length;
	/** Renames a group from its row menu: "Rename" types the new name into the inline
	 * input, "Edit" into the Name field of the editor. The main process broadcast of
	 * the edit is left to the caller (smoke.renamePlayable). */
	async function renameThrough(action, row, newName) {
		const item = await openRowMenu(row, action);
		item.click();
		await tick();
		if (action === "Rename") {
			const input = row.querySelector(".group-name-input");
			assert(input, "inline rename input missing");
			assert(document.activeElement === input, "inline rename input is not focused");
			input.value = newName;
			input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
		} else {
			const editor = visibleModalByTitle("Edit Group");
			assert(editor, "GroupModal did not open");
			const input = editor.querySelector("ms-textfield input");
			assert(input, "Name field missing");
			input.value = newName;
			input.dispatchEvent(new Event("input", { bubbles: true }));
			modalButton(editor, "Save").click();
		}
		await tick();
		const args = lastCallArgs("editPlayable");
		assert(args && args[0].uuid === row.group.uuid && args[0].name === newName,
			"editPlayable args: " + JSON.stringify(args));
	}
	await check("namesort: three groups load in manual order and the sort button switches to name order", async () => {
		// A fresh list from the fixture. Sort A and Sort B hold a "Kitten" sound each and
		// Sort C is empty, so the search "kitten" tells them apart in the filter check.
		smoke.setChildren("sb-1", [mkSound("s-1", "Sound One"), mkGroup("g-na", "Sort A"), mkGroup("g-nb", "Sort B"), mkGroup("g-nc", "Sort C")]);
		smoke.setChildren("g-na", [mkSound("s-ka", "Kitten One")]);
		smoke.setChildren("g-nb", [mkSound("s-kb", "Kitten Two")]);
		smoke.setChildren("g-nc", []);
		smoke.emit("currentSoundboardChanged", soundboard);
		await tick();
		await tick();
		assert(groupsTitle() === "Groups (3)", "groups title after the panel switch: " + groupsTitle());
		assert(rowOrder() === "Sort A|Sort B|Sort C", "manual order: " + rowOrder());
		assert(sortModePref() === undefined, "precondition: a sort mode is already saved");
		sortModeButton().click();
		await tick();
		assert(sortModePref() === "name", "sort mode not saved: " + sortModePref());
		assert(sortModeButton().title === "Groups are sorted by name (switch to manual order)",
			"sort button title: " + sortModeButton().title);
		assert(rowOrder() === "Sort A|Sort B|Sort C", "name order: " + rowOrder());
	});
	await check("namesort: an inline rename moves the group to its new place at once", async () => {
		const row = rowByName("Sort A");
		const reorders = reorderCalls();
		await renameThrough("Rename", row, "Sort Z");
		// The main process broadcasts the edit. Checked without waiting: the re-sort
		// is part of handling the event, not of a later tick.
		smoke.renamePlayable("g-na", "Sort Z");
		assert(rowOrder() === "Sort B|Sort C|Sort Z", "order after the inline rename: " + rowOrder());
		assert(rowByName("Sort Z") === row, "the row was rebuilt instead of renamed");
		await tick();
		assert(rowOrder() === "Sort B|Sort C|Sort Z", "order once the event handlers are done: " + rowOrder());
		assert(reorderCalls() === reorders, "the name order asked the backend to reorder");
	});
	await check("namesort: switching to manual order restores the sequence from before the rename", async () => {
		sortModeButton().click();
		await tick();
		assert(rowOrder() === "Sort Z|Sort B|Sort C", "manual order: " + rowOrder());
		assert(sortModePref() === "manual", "sort mode not saved: " + sortModePref());
		sortModeButton().click();
		await tick();
		assert(rowOrder() === "Sort B|Sort C|Sort Z", "name order again: " + rowOrder());
	});
	await check("namesort: an Edit modal rename moves the group to its new place at once", async () => {
		// Sort Z -> Sort A takes the row from the end to the front, Sort A -> Sort Z back.
		await renameThrough("Edit", rowByName("Sort Z"), "Sort A");
		smoke.renamePlayable("g-na", "Sort A");
		assert(rowOrder() === "Sort A|Sort B|Sort C", "order after the modal rename: " + rowOrder());
		await renameThrough("Edit", rowByName("Sort A"), "Sort Z");
		smoke.renamePlayable("g-na", "Sort Z");
		assert(rowOrder() === "Sort B|Sort C|Sort Z", "order after the second modal rename: " + rowOrder());
		await tick();
		sortModeButton().click();
		await tick();
		assert(rowOrder() === "Sort Z|Sort B|Sort C", "manual order after the modal renames: " + rowOrder());
		sortModeButton().click();
		await tick();
		assert(rowOrder() === "Sort B|Sort C|Sort Z", "name order again: " + rowOrder());
	});
	await check("namesort: re-sorting keeps the focus inside the rows", async () => {
		// Sort B -> Sort D takes Sort C from the second place to the first: every row
		// moves while the toggle of Sort C holds the focus.
		const toggle = rowByName("Sort C").querySelector(".toggle");
		toggle.focus();
		assert(document.activeElement === toggle, "precondition: the toggle did not take the focus");
		smoke.renamePlayable("g-nb", "Sort D");
		assert(rowOrder() === "Sort C|Sort D|Sort Z", "order after the rename: " + rowOrder());
		assert(document.activeElement === toggle, "the focus was dropped while the rows were re-sorted");
		assert(toggle.isConnected, "the focused toggle is not rendered anymore");
	});
	await check("namesort: a rename that keeps the name order does not move the rows", async () => {
		// Sort C -> Sort C2 stays ahead of Sort D: nothing to re-sort, so nothing may move.
		const mutations = [];
		const observer = new MutationObserver((records) => mutations.push(...records));
		observer.observe($("ms-soundlist .groups-list"), { childList: true });
		smoke.renamePlayable("g-nc", "Sort C2");
		await tick();
		observer.disconnect();
		assert(rowOrder() === "Sort C2|Sort D|Sort Z", "order after the rename: " + rowOrder());
		assert(rowByName("Sort C2").querySelector(".group-name").textContent === "Sort C2", "the row kept its former name");
		assert(mutations.length === 0, "the rows were moved although their order did not change: " + mutations.length);
	});
	await check("namesort: re-sorting keeps the active filter", async () => {
		// "kitten" is found in Sort D (Kitten Two) and Sort Z (Kitten One); Sort C2 is empty.
		list().filter("kitten");
		assert(visibleRowNames().join("|") === "Sort D|Sort Z",
			'precondition, visible for "kitten": ' + visibleRowNames().join("|"));
		// Sort Z -> Sort A: first by name and still found by its sound; Sort C2 stays hidden.
		smoke.renamePlayable("g-na", "Sort A");
		assert(rowOrder() === "Sort A|Sort C2|Sort D", "order after the rename: " + rowOrder());
		await tick();
		assert(visibleRowNames().join("|") === "Sort A|Sort D",
			'visible for "kitten" after the rename: ' + visibleRowNames().join("|"));
		assert(rowByName("Sort C2").style.display === "none", "the filter was lost by the re-sort");
		list().filter("");
		await tick();
		assert(visibleRowNames().join("|") === "Sort A|Sort C2|Sort D",
			"visible without a filter: " + visibleRowNames().join("|"));
	});

	// --- 11. MultiSoundModal drop import & full-failure handling (review-release-1fd0c79, P1 #2 & P2 #4) ---

	await check("multisound: MultiSoundModal opens for two dropped WAVs, supports Close, Move sounds, Add, and handles full failure", async () => {
		const waitFor = async (pred, label) => {
			for (let i = 0; i < 40; i++) {
				if (pred()) return;
				await tick();
			}
			throw new Error("timeout waiting for " + (typeof label === "function" ? label() : label));
		};
		const origGetValid = window.actions.getValidSoundPaths;
		const origGetData = window.actions.getSoundDataFromPaths;
		const origAddSounds = window.actions.addSounds;
		const origGetPathForFile = window.getPathForFile;
		const rejections = [];
		const onRejection = (e) => rejections.push(String(e && e.reason || e));
		window.addEventListener("unhandledrejection", onRejection);

		try {
			let validCalls = 0;
			let dataCalls = 0;
			window.getPathForFile = (f) => f && f.name ? `C:/fake/${f.name}` : "";
			window.actions.getValidSoundPaths = async (paths) => { validCalls++; return paths; };
			window.actions.getSoundDataFromPaths = async (paths) => {
				dataCalls++;
				return paths.map((p, i) => ({
					uuid: "drop-tmp-" + i,
					name: p.split("/").pop().replace(/\.wav$/i, ""),
					path: p,
					volume: 1,
					keys: [],
				}));
			};

			const dropTarget = document.getElementById("droparea-addSoundboard");
			assert(dropTarget, "ms-filedroparea drop target missing");
			const fakeFiles = [{ name: "one.wav" }, { name: "two.wav" }];
			const dropEvent = new Event("drop", { bubbles: true, cancelable: true });
			Object.defineProperty(dropEvent, "dataTransfer", { value: { files: fakeFiles, items: fakeFiles } });

			// 1) Open via drop -> Close returns null without calling addSounds.
			let addCalls = 0;
			window.actions.addSounds = async () => { addCalls++; return "sb-1"; };
			await waitFor(() => $$(".modal").length === 0, "modals cleared");
			dropTarget.dispatchEvent(dropEvent);
			await waitFor(() => !!visibleModalByTitle("Adding 2 sounds"),
				() => `open 1 (valid=${validCalls}, data=${dataCalls}, modals=${$$(".modal").length})`);
			const modal1 = visibleModalByTitle("Adding 2 sounds");
			assert(modal1 && modal1.isConnected, "MultiSoundModal must be connected in DOM");
			const closeBtn = modalButton(modal1, "close");
			assert(closeBtn, "Close button missing");
			closeBtn.click();
			await waitFor(() => $$(".modal").length === 0, "close 1");
			assert(addCalls === 0, "Close must not call addSounds");

			// 2) Re-open via drop -> toggle Move sounds -> Add calls addSounds with move=true.
			let recordedAdd = null;
			window.actions.addSounds = async (sounds, dest, move) => {
				recordedAdd = { count: sounds.length, dest, move };
				return { status: "saved", containerUuid: "sb-1" };
			};
			dropTarget.dispatchEvent(dropEvent);
			await waitFor(() => !!visibleModalByTitle("Adding 2 sounds"), "open 2");
			const modal2 = visibleModalByTitle("Adding 2 sounds");
			const toggler = modal2.querySelector("ms-toggler");
			assert(toggler, "Move sounds toggler missing");
			toggler.click();
			const addBtn2 = modalButton(modal2, "add");
			assert(addBtn2, "Add button missing");
			addBtn2.click();
			await waitFor(() => $$(".modal").length === 0, "close 2");
			assert(recordedAdd && recordedAdd.count === 2 && recordedAdd.move === true,
				"expected addSounds(2, move=true), got " + JSON.stringify(recordedAdd));

			// 3) Full import failure: emits soundsAddFailed + returns moveFailed -> 0 unhandledrejections, 1 error modal, modal stays open.
			window.actions.addSounds = async () => {
				smoke.emit("soundsAddFailed", ["one: EBUSY"]);
				return { status: "moveFailed" };
			};
			dropTarget.dispatchEvent(dropEvent);
			await waitFor(() => !!visibleModalByTitle("Adding 2 sounds"), "open 3");
			const modal3 = visibleModalByTitle("Adding 2 sounds");
			const addBtn3 = modalButton(modal3, "add");
			addBtn3.click();
			await waitFor(() => !!visibleModalByTitle("Could not add sounds"), "error modal");
			await tick();
			assert(rejections.length === 0, "unexpected unhandledrejection: " + rejections.join("; "));
			assert($$(".modal .modal-window:not(.hidden)").length === 2, "expected only MultiSoundModal + 1 error modal");
			assert(modal3.isConnected, "MultiSoundModal must stay open on failure for retry");

			// Clean up open modals from sub-case 3.
			const errModal = visibleModalByTitle("Could not add sounds");
			errModal.querySelector(".modal-footer button").click();
			await waitFor(() => !visibleModalByTitle("Could not add sounds"), "close error modal");
			modalButton(modal3, "close").click();
			await waitFor(() => $$(".modal").length === 0, "close 3");

			// 4) Unexpected IPC rejection without soundsAddFailed -> shows error modal (0 unhandledrejections).
			window.actions.addSounds = async () => {
				throw new Error("Error invoking remote method 'addSounds': Error: IPC disconnected");
			};
			dropTarget.dispatchEvent(dropEvent);
			await waitFor(() => !!visibleModalByTitle("Adding 2 sounds"), "open 4");
			const modal4 = visibleModalByTitle("Adding 2 sounds");
			modalButton(modal4, "add").click();
			await waitFor(() => !!visibleModalByTitle("Could not add sounds"), "unexpected ipc error modal");
			await tick();
			assert(rejections.length === 0, "unexpected unhandledrejection on IPC error: " + rejections.join("; "));
			visibleModalByTitle("Could not add sounds").querySelector(".modal-footer button").click();
			await waitFor(() => !visibleModalByTitle("Could not add sounds"), "close unexpected error modal");
			modalButton(modal4, "close").click();
			await waitFor(() => $$(".modal").length === 0, "close 4");

			// 5) Partial move failure (soundsAddFailed) + saveFailed on new soundboard -> shows BOTH notifications,
			// preserves created containerUuid, and retry calls saveSoundboards() only (not addSounds).
			let addCalls5 = 0;
			let saveCalls5 = 0;
			let switchedToSb = null;
			const origSetCurrent = window.actions.setCurrentSoundboard;
			window.actions.setCurrentSoundboard = (id) => { switchedToSb = id; };
			window.actions.addSounds = async () => {
				addCalls5++;
				smoke.emit("soundsAddFailed", ["one: EBUSY"]);
				return { status: "saveFailed", containerUuid: "sb-created-5", error: "ENOSPC" };
			};
			window.actions.saveSoundboards = async () => { saveCalls5++; };
			try {
				dropTarget.dispatchEvent(dropEvent);
				await waitFor(() => !!visibleModalByTitle("Adding 2 sounds"), "open 5");
				const modal5 = visibleModalByTitle("Adding 2 sounds");
				modalButton(modal5, "add").click();
				await waitFor(() => !!visibleModalByTitle("Could not add sounds") && !!visibleModalByTitle("Could not save soundboards"),
					"both move and save error modals");
				await tick();
				assert(rejections.length === 0, "unexpected unhandledrejection on save error: " + rejections.join("; "));
				assert(addCalls5 === 1 && saveCalls5 === 0);
				visibleModalByTitle("Could not save soundboards").querySelector(".modal-footer button").click();
				await waitFor(() => !visibleModalByTitle("Could not save soundboards"), "close save error modal");
				visibleModalByTitle("Could not add sounds").querySelector(".modal-footer button").click();
				await waitFor(() => !visibleModalByTitle("Could not add sounds"), "close partial move error modal");

				// Retry Add: must call saveSoundboards() only and return preserved containerUuid ("sb-created-5").
				modalButton(modal5, "add").click();
				await waitFor(() => $$(".modal").length === 0, "close 5 after retry");
				assert(addCalls5 === 1 && saveCalls5 === 1,
					`retry must call saveSoundboards only (add=${addCalls5}, save=${saveCalls5})`);
				assert(switchedToSb === "sb-created-5",
					`retry must return preserved containerUuid, got ${switchedToSb}`);
			} finally {
				window.actions.setCurrentSoundboard = origSetCurrent;
			}
		} finally {
			window.removeEventListener("unhandledrejection", onRejection);
			window.actions.getValidSoundPaths = origGetValid;
			window.actions.getSoundDataFromPaths = origGetData;
			window.actions.addSounds = origAddSounds;
			window.getPathForFile = origGetPathForFile;
		}
	});

	// --- 12. Session health ---

	await check("session: no uncaught page errors during the whole run", () => {
		assert(smoke.errors.length === 0, "page errors: " + smoke.errors.join(" | "));
	});

	return { results };
}

/** Polls until the page has booted (stub bridge + events + initial counters). */
async function waitForReady(webContents, timeoutMs) {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const ready = await webContents.executeJavaScript(
			"!!(window.__smoke && window.events && document.querySelector('ms-soundlist .groups-section .section-title'))", true)
			.catch(() => false);
		if (ready) {
			const counters = await webContents.executeJavaScript(
				"document.querySelector('ms-soundlist .sounds-section .section-title').textContent + '|' + " +
				"document.querySelector('ms-soundlist .groups-section .section-title').textContent", true);
			if (counters === "Sounds (1)|Groups (1)") return;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	throw new Error("renderer did not become ready within " + timeoutMs + "ms");
}

async function run() {
	const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-smoke-"));
	app.setPath("userData", userDataDir); // Fresh localStorage: no real profile is touched.
	app.on("will-quit", () => { try { fs.rmSync(userDataDir, { recursive: true, force: true }); } catch { /* ignore */ } });

	await app.whenReady();

	const win = new BrowserWindow({
		show: false, // Hidden window: the assertions run against the real offscreen renderer.
		width: 1280,
		height: 800,
		webPreferences: {
			preload: PRELOAD,
			contextIsolation: false,
			nodeIntegration: false,
			sandbox: false,
			backgroundThrottling: false, // Keep timers/transitions running while hidden.
		},
	});

	const consoleErrors = [];
	const wc = win.webContents;
	wc.on("console-message", (...cbArgs) => {
		// Electron 32 legacy signature: (event, level, message, line, sourceId).
		const level = typeof cbArgs[1] === "number" ? cbArgs[1] : cbArgs[0].level;
		const message = typeof cbArgs[1] === "number" ? cbArgs[2] : cbArgs[0].message;
		if (level >= 3) consoleErrors.push(String(message));
	});
	let fatal = null;
	wc.on("preload-error", (_e, p, err) => { fatal = "preload error (" + p + "): " + err; });
	wc.on("render-process-gone", (_e, details) => { fatal = "renderer gone: " + details.reason; });

	const results = [];
	const fail = (name, error) => results.push({ name, ok: false, error });

	try {
		await win.loadFile(INDEX_HTML);
		await waitForReady(wc, 20000);
	} catch (err) {
		fail("load: page booted", String(err && err.message || err));
		return finish(results, consoleErrors, fatal);
	}

	const suite = await wc.executeJavaScript("(" + pageSuite.toString() + ")();", true)
		.catch((err) => ({ results: [{ name: "page suite crashed", ok: false, error: String(err && err.message || err) }] }));
	results.push(...suite.results);

	// Reload: the sidebar width must be restored from uiLayoutPrefs.
	try {
		const loaded = new Promise((r) => wc.once("did-finish-load", r));
		wc.reload();
		await loaded;
		await new Promise((r) => setTimeout(r, 300));
		await waitForReady(wc, 20000);
		const post = await wc.executeJavaScript(
			"(() => { const panel = document.getElementById('panel-left'); return {" +
			"styleWidth: panel.style.width," +
			"stored: (JSON.parse(localStorage.getItem('uiLayoutPrefs') || '{}').app || {}).sidebarWidth," +
			"errors: window.__smoke.errors.length }; })()", true);
		if (post.styleWidth === "380px" && post.stored === 380) {
			results.push({ name: "reload: sidebar width restored from uiLayoutPrefs", ok: true });
		} else {
			results.push({ name: "reload: sidebar width restored from uiLayoutPrefs", ok: false,
				error: "styleWidth=" + post.styleWidth + " stored=" + post.stored });
		}
		if (post.errors === 0) {
			results.push({ name: "reload: re-initializes without page errors", ok: true });
		} else {
			results.push({ name: "reload: re-initializes without page errors", ok: false,
				error: "page errors after reload: " + post.errors });
		}
	} catch (err) {
		fail("reload: sidebar width restored from uiLayoutPrefs", String(err && err.message || err));
	}

	return finish(results, consoleErrors, fatal);
}

function finish(results, consoleErrors, fatal) {
	if (fatal) results.push({ name: "renderer: no fatal errors", ok: false, error: fatal });
	if (consoleErrors.length === 0) {
		results.push({ name: "renderer: no console errors on load and during the run", ok: true });
	} else {
		results.push({ name: "renderer: no console errors on load and during the run", ok: false,
			error: consoleErrors.slice(0, 5).join(" | ") });
	}

	let passed = 0;
	let index = 1;
	for (const r of results) {
		if (r.ok) passed++;
		console.log((r.ok ? "ok " : "not ok ") + (index++) + " - " + r.name + (r.ok ? "" : "\n  # " + r.error));
	}
	console.log("");
	console.log(passed + "/" + results.length + " checks passed");
	app.exit(passed === results.length ? 0 : 1);
}

run().catch((err) => {
	console.error("not ok - harness crashed: " + ((err && err.stack) || err));
	app.exit(1);
});
