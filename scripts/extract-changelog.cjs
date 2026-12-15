#!/usr/bin/env node
"use strict";

const fs = require("node:fs");

function parseArgs(argv) {
	const args = { version: "", changelog: "CHANGELOG.md" };
	for (let i = 2; i < argv.length; i++) {
		if (argv[i] === "--version" && i + 1 < argv.length) {
			args.version = argv[++i];
		} else if (argv[i] === "--changelog" && i + 1 < argv.length) {
			args.changelog = argv[++i];
		}
	}
	return args;
}

function extractSection(markdown, version) {
	const cleanVersion = version.replace(/^v/, "");
	const lines = markdown.split(/\r?\n/);
	const escaped = cleanVersion.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const headerRegex = new RegExp(`^##\\s+\\[?v?${escaped}\\]?(?:\\s+-\\s+.*)?\\s*$`);

	let startIdx = -1;
	for (let i = 0; i < lines.length; i++) {
		if (headerRegex.test(lines[i])) {
			startIdx = i + 1;
			break;
		}
	}
	if (startIdx === -1) return "";

	const body = [];
	for (let i = startIdx; i < lines.length; i++) {
		if (/^##\s+/.test(lines[i])) break;
		body.push(lines[i]);
	}

	return body.join("\n").trim();
}

const { version, changelog } = parseArgs(process.argv);
if (!version) {
	console.error("Usage: node scripts/extract-changelog.cjs --version <x.y.z> [--changelog CHANGELOG.md]");
	process.exit(1);
}

const content = fs.readFileSync(changelog, "utf8");
const notes = extractSection(content, version);
if (notes) {
	process.stdout.write(notes + "\n");
}
