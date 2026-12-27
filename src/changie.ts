import { execFile } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { promisify } from "util";
import type { ChangeEntry, ChangieConfig, KindConfig, ReleaseEntry, ReleaseInfo } from "./types";

const execFileAsync = promisify(execFile);

// Group shown for changes in projects that do not configure any kinds.
const UNKINDED = "Changes";

// Fail rather than hang if the CLI never returns (e.g. it is waiting for input).
const CLI_TIMEOUT_MS = 60_000;

const DOUBLE_QUOTE_ESCAPES: Record<string, string> = {
	0: "\0",
	a: "\x07",
	b: "\b",
	e: "\x1b",
	f: "\f",
	n: "\n",
	r: "\r",
	t: "\t",
	v: "\v",
};

function parseScalar(raw: string): string {
	const value = raw.trim();
	const single = value.match(/^'((?:[^']|'')*)'\s*(?:#.*)?$/);

	if (single) return single[1].replace(/''/g, "'");

	const double = value.match(/^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/);

	if (double) {
		return double[1].replace(
			/\\(?:x([\da-fA-F]{2})|u([\da-fA-F]{4})|U([\da-fA-F]{8})|(.))/g,
			(match, x?: string, u?: string, U?: string, char?: string) => {
				if (char !== undefined) return DOUBLE_QUOTE_ESCAPES[char] ?? char;

				const code = parseInt(x ?? u ?? U ?? "", 16);

				return code <= 0x10ffff ? String.fromCodePoint(code) : match;
			},
		);
	}

	return value.replace(/(?:^|\s+)#.*$/, "");
}

function indentOf(line: string): number {
	return line.length - line.trimStart().length;
}

// Joins the lines of a `|` (literal) or `>` (folded) block scalar.
function parseBlockScalar(lines: string[], folded: boolean): string {
	const indent = indentOf(lines.find((l) => l.trim().length > 0) ?? "");
	const body = lines.map((l) => l.slice(indent)).join("\n").trimEnd();

	return folded
		? body.replace(/\n+/g, (breaks) => (breaks.length === 1 ? " " : breaks.slice(1)))
		: body;
}

export function parseSimpleYaml(content: string): Record<string, string> {
	const result: Record<string, string> = {};
	const lines = content.split(/\r?\n/);

	for (let i = 0; i < lines.length; i++) {
		const match = lines[i].match(/^([\w-]+):(?:\s+(.*))?$/);

		if (!match) continue;

		const value = match[2] ?? "";
		const block = value.match(/^([|>])[-+\d]*\s*(?:#.*)?$/);

		if (!block) {
			result[match[1]] = parseScalar(value);

			continue;
		}

		const blockLines: string[] = [];

		while (i + 1 < lines.length && (lines[i + 1].trim() === "" || /^\s/.test(lines[i + 1]))) {
			blockLines.push(lines[++i]);
		}

		result[match[1]] = parseBlockScalar(blockLines, block[1] === ">");
	}

	return result;
}

// Returns the raw text of each item in a top-level list, dedented so that an
// item's own properties start at column zero.
function parseListItems(content: string, key: string): string[] {
	const lines = content.split(/\r?\n/);
	const start = lines.findIndex((l) => new RegExp(`^${key}:\\s*(?:#.*)?$`).test(l));

	if (start === -1) return [];

	const items: string[][] = [];

	let listIndent = -1;
	let itemIndent = 0;

	for (const line of lines.slice(start + 1)) {
		if (line.trim() === "" || line.trimStart().startsWith("#")) continue;

		const indent = indentOf(line);
		const dash = line.match(/^\s*-\s+/);

		if (dash && (listIndent === -1 || indent === listIndent)) {
			listIndent = indent;
			itemIndent = dash[0].length;

			items.push([line.slice(itemIndent)]);
		} else if (listIndent === -1 || indent <= listIndent) {
			break;
		} else {
			items[items.length - 1].push(line.slice(Math.min(indent, itemIndent)));
		}
	}

	return items.map((item) => item.join("\n"));
}

export function parseKindsFromConfig(content: string): KindConfig[] {
	const kinds: KindConfig[] = [];

	for (const item of parseListItems(content, "kinds")) {
		const { key, label } = parseSimpleYaml(item);

		if (key) {
			kinds.push({ key, label: label || key });
		} else if (label) {
			kinds.push({ label });
		}
	}

	return kinds;
}

export function parseComponentsFromConfig(content: string): string[] {
	return parseListItems(content, "components").map(parseScalar).filter((c) => c.length > 0);
}

function isWithinDirectory(parent: string, childRelative: string): boolean {
	const resolvedParent = path.resolve(parent);
	const resolvedChild = path.resolve(parent, childRelative);

	return resolvedChild === resolvedParent || resolvedChild.startsWith(resolvedParent + path.sep);
}

export function findConfigPath(workspaceRoot: string): string | undefined {
	for (const name of [".changie.yaml", ".changie.yml"]) {
		const p = path.join(workspaceRoot, name);

		if (fs.existsSync(p)) return p;
	}

	return undefined;
}

export function readConfig(workspaceRoot: string): ChangieConfig | undefined {
	const configPath = findConfigPath(workspaceRoot);

	if (!configPath) return undefined;

	let content: string;

	try {
		content = fs.readFileSync(configPath, "utf-8");
	} catch {
		return undefined;
	}

	const parsed = parseSimpleYaml(content);
	const changesDir = parsed.changesDir || ".changes";
	const unreleasedDir = parsed.unreleasedDir || "unreleased";
	const changelogPath = parsed.changelogPath || "CHANGELOG.md";

	if (
		!isWithinDirectory(workspaceRoot, changesDir) ||
		!isWithinDirectory(workspaceRoot, path.join(changesDir, unreleasedDir)) ||
		!isWithinDirectory(workspaceRoot, changelogPath)
	) {
		return undefined;
	}

	return {
		changesDir,
		unreleasedDir,
		changelogPath,
		versionExt: parsed.versionExt || "md",
		kinds: parseKindsFromConfig(content),
		components: parseComponentsFromConfig(content),
	};
}

export function listUnreleasedFiles(workspaceRoot: string, config: ChangieConfig): string[] {
	const dir = path.join(workspaceRoot, config.changesDir, config.unreleasedDir);

	try {
		return fs
			.readdirSync(dir)
			.filter((f) => f.endsWith(".yaml") || f.endsWith(".yml"))
			.map((f) => path.join(dir, f));
	} catch {
		return [];
	}
}

export function listReleaseFiles(workspaceRoot: string, config: ChangieConfig): string[] {
	const dir = path.join(workspaceRoot, config.changesDir);

	try {
		return fs
			.readdirSync(dir)
			.filter((f) => /^v?\d/.test(f) && f.endsWith(`.${config.versionExt}`))
			.map((f) => path.join(dir, f));
	} catch {
		return [];
	}
}

// Changie names each release file after its version, so the file name is
// reliable no matter how the project customizes versionFormat.
export function versionFromFile(filePath: string, config: ChangieConfig): string {
	return path.basename(filePath, `.${config.versionExt}`);
}

export function readUnreleasedEntries(
	workspaceRoot: string,
	workspaceName: string,
	config: ChangieConfig,
): ChangeEntry[] {
	const entries: ChangeEntry[] = [];

	for (const filePath of listUnreleasedFiles(workspaceRoot, config)) {
		try {
			const content = fs.readFileSync(filePath, "utf-8");
			const data = parseSimpleYaml(content);

			entries.push({
				// Fragments store the kind's key when it has one; show its label.
				kind: config.kinds.find((k) => k.key === data.kind)?.label ?? (data.kind || UNKINDED),
				body: data.body ?? "",
				time: data.time,
				filePath,
				workspaceRoot,
				workspaceName,
			});
		} catch {
			// skip malformed files
		}
	}

	return entries;
}

function parseReleaseFile(
	content: string,
	version: string,
	filePath: string,
	workspaceRoot: string,
	workspaceName: string,
): ReleaseInfo {
	const lines = content.split(/\r?\n/);
	const header = lines.find((l) => /^##\s/.test(l)) ?? "";
	const date = header.match(/\d{4}-\d{2}-\d{2}/)?.[0] ?? "";
	const entries: ReleaseEntry[] = [];

	let currentKind = UNKINDED;

	for (const line of lines) {
		const kindMatch = line.match(/^###\s+(.+)/);

		if (kindMatch) {
			currentKind = kindMatch[1].trim();

			continue;
		}

		const entryMatch = line.match(/^[*+-]\s+(.+)/);

		if (entryMatch) {
			entries.push({ kind: currentKind, body: entryMatch[1].trim() });
		}
	}

	return { version, date, filePath, workspaceRoot, workspaceName, entries };
}

export function readReleases(
	workspaceRoot: string,
	workspaceName: string,
	config: ChangieConfig,
): ReleaseInfo[] {
	const releases: ReleaseInfo[] = [];

	for (const filePath of listReleaseFiles(workspaceRoot, config)) {
		try {
			const content = fs.readFileSync(filePath, "utf-8");
			const version = versionFromFile(filePath, config);

			releases.push(parseReleaseFile(content, version, filePath, workspaceRoot, workspaceName));
		} catch {
			// skip malformed files
		}
	}

	return releases.sort((a, b) => compareVersions(b.version, a.version));
}

export function compareVersions(a: string, b: string): number {
	const [aCore, aPre] = splitPrerelease(a);
	const [bCore, bPre] = splitPrerelease(b);
	const core = aCore.localeCompare(bCore, undefined, { numeric: true });

	if (core !== 0) return core;

	// A prerelease precedes the release it leads up to.
	if (!aPre || !bPre) return Number(!aPre) - Number(!bPre);

	return aPre.localeCompare(bPre, undefined, { numeric: true });
}

function splitPrerelease(version: string): [string, string] {
	const [, core, pre] = normalizeVersion(version).match(/^([^-+]*)(?:-([^+]*))?/) ?? [];

	return [core ?? "", pre ?? ""];
}

function isExecutable(filePath: string): boolean {
	try {
		fs.accessSync(filePath, fs.constants.X_OK);

		return true;
	} catch {
		return false;
	}
}

export function findChangieBin(workspaceRoot: string, configuredPath?: string): string {
	if (configuredPath) return configuredPath;

	// Prefer the native binary inside the npm package. The .bin entry is a Node
	// script, which fails when node is not on VS Code's PATH, and on Windows it is
	// a .cmd shim that execFile cannot run.
	const ext = process.platform === "win32" ? ".exe" : "";
	const native = path.join(
		workspaceRoot, "node_modules", "changie", "npm", "dist", `${process.platform}-${process.arch}${ext}`,
	);

	if (isExecutable(native)) return native;

	const local = path.join(workspaceRoot, "node_modules", ".bin", "changie");

	if (fs.existsSync(local)) return local;

	// VS Code on macOS/Linux may not inherit the user's shell PATH, so check
	// common install locations for changie (a Go binary).
	const commonPaths = [
		path.join(os.homedir(), "go", "bin", "changie"),
		"/opt/homebrew/bin/changie",
		"/usr/local/bin/changie",
		path.join(os.homedir(), ".local", "bin", "changie"),
	];

	for (const p of commonPaths) {
		if (fs.existsSync(p)) return p;
	}

	return "changie";
}

export async function runChangie(
	workspaceRoot: string,
	args: string[],
	configuredPath?: string,
): Promise<string> {
	const bin = findChangieBin(workspaceRoot, configuredPath);
	const extraPaths = [
		path.join(os.homedir(), "go", "bin"),
		"/opt/homebrew/bin",
		"/usr/local/bin",
		path.join(os.homedir(), ".local", "bin"),
	];
	const env = {
		...process.env,
		// Tells changie to fail on missing values instead of prompting forever.
		CI: "true",
		PATH: [...extraPaths, process.env.PATH ?? ""].join(path.delimiter),
	};
	// A non-zero exit rejects. Output on stderr alone may just be a warning.
	const { stdout } = await execFileAsync(bin, args, {
		cwd: workspaceRoot,
		env,
		timeout: CLI_TIMEOUT_MS,
	});

	return stdout;
}

export async function runGitCommit(
	workspaceRoot: string,
	filePaths: string[],
	message: string,
): Promise<void> {
	const options = {
		cwd: workspaceRoot,
		// Treat paths literally, even when they contain glob characters.
		env: { ...process.env, GIT_LITERAL_PATHSPECS: "1" },
	};

	// `git add` fails outright if any path is ignored, or missing and untracked
	// (such as an entry that was batched before ever being committed).
	const { stdout } = await execFileAsync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...filePaths],
		options,
	);
	const known = [...new Set(stdout.split("\0").filter((f) => f.length > 0))];

	if (known.length === 0) throw new Error("no files to commit");

	await execFileAsync("git", ["add", "--", ...known], options);

	// Naming the paths keeps anything else the user has staged out of this commit.
	await execFileAsync("git", ["commit", "-m", message, "--", ...known], options);
}

export function isChangieInPackageJson(workspaceRoot: string): boolean {
	const pkgPath = path.join(workspaceRoot, "package.json");

	if (!fs.existsSync(pkgPath)) return false;

	try {
		const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf-8")) as Record<string, unknown>;
		const deps = {
			...((pkg.dependencies as Record<string, string> | undefined) ?? {}),
			...((pkg.devDependencies as Record<string, string> | undefined) ?? {}),
		};

		return "changie" in deps;
	} catch {
		return false;
	}
}

export function normalizeVersion(v: string): string {
	return v.replace(/^v/, "");
}

export interface VersionBumpResult {
	bumped: boolean;
	noVersionField: boolean;
}

// Edits the text rather than re-serializing so the file keeps its formatting.
// Nested objects can have their own "version", so check which one was changed.
function replaceTopLevelVersion(content: string, version: string): string | undefined {
	for (const match of content.matchAll(/("version"\s*:\s*)"[^"]*"/g)) {
		const end = match.index + match[0].length;
		const candidate = `${content.slice(0, match.index)}${match[1]}"${version}"${content.slice(end)}`;

		if ((JSON.parse(candidate) as Record<string, unknown>).version === version) return candidate;
	}

	return undefined;
}

export function updatePackageVersionFiles(
	workspaceRoot: string,
	version: string,
): VersionBumpResult {
	const semver = normalizeVersion(version);

	// Reject versions that would break JSON structure or contain control characters
	if (!/^\d/.test(semver) || /["\\\r\n]/.test(semver)) {
		return { bumped: false, noVersionField: false };
	}

	const pkgPath = path.join(workspaceRoot, "package.json");

	if (!fs.existsSync(pkgPath)) return { bumped: false, noVersionField: false };

	let pkgContent: string;
	let pkg: Record<string, unknown>;

	try {
		pkgContent = fs.readFileSync(pkgPath, "utf-8");
		pkg = JSON.parse(pkgContent) as Record<string, unknown>;
	} catch {
		return { bumped: false, noVersionField: false };
	}

	if (typeof pkg.version !== "string") {
		return { bumped: false, noVersionField: true };
	}

	if (pkg.version !== semver) {
		const updatedPkg = replaceTopLevelVersion(pkgContent, semver);

		if (updatedPkg === undefined) return { bumped: false, noVersionField: false };

		fs.writeFileSync(pkgPath, updatedPkg);
	}

	const lockPath = path.join(workspaceRoot, "package-lock.json");

	if (fs.existsSync(lockPath)) {
		try {
			const lockContent = fs.readFileSync(lockPath, "utf-8");
			const lock = JSON.parse(lockContent) as Record<string, unknown>;

			let changed = false;

			if (typeof lock.version === "string") {
				lock.version = semver;
				changed = true;
			}

			const packages = lock.packages as Record<string, Record<string, unknown>> | undefined;

			if (packages?.[""] && typeof packages[""].version === "string") {
				packages[""].version = semver;

				changed = true;
			}

			if (changed) {
				const indentMatch = lockContent.match(/^{\r?\n([ \t]+)/);
				const indent = indentMatch ? indentMatch[1] : "  ";

				fs.writeFileSync(lockPath, JSON.stringify(lock, null, indent) + "\n");
			}
		} catch {
			// skip malformed lock file
		}
	}

	return { bumped: true, noVersionField: false };
}
