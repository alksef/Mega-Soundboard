#!/usr/bin/env node
"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const scriptPath = path.join(__dirname, "..", "extract-changelog.cjs");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msb-changelog-test-"));
const samplePath = path.join(tmpDir, "CHANGELOG.md");

fs.writeFileSync(
	samplePath,
	[
		"# Changelog",
		"",
		"## [Unreleased]",
		"",
		"### Added",
		"- Draft item",
		"",
		"## [0.9.0] - 2026-12-15",
		"",
		"### Added",
		"- Shuffle mode",
		"",
		"## [0.8.0] - 2024-09-10",
		"",
		"Upstream base release.",
		"",
	].join("\n"),
	"utf8"
);

try {
	const v090 = execFileSync(process.execPath, [scriptPath, "--version", "v0.9.0", "--changelog", samplePath], {
		encoding: "utf8",
	}).trim();
	assert.equal(v090, "### Added\n- Shuffle mode");

	const v080 = execFileSync(process.execPath, [scriptPath, "--version", "0.8.0", "--changelog", samplePath], {
		encoding: "utf8",
	}).trim();
	assert.equal(v080, "Upstream base release.");

	const missing = execFileSync(process.execPath, [scriptPath, "--version", "9.9.9", "--changelog", samplePath], {
		encoding: "utf8",
	}).trim();
	assert.equal(missing, "");

	console.log("extract-changelog.test.cjs: all assertions passed");
} finally {
	fs.rmSync(tmpDir, { recursive: true, force: true });
}
