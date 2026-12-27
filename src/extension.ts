import * as fs from "fs";
import * as path from "path";
import * as vscode from "vscode";
import { ChangelogProvider, EntryItem } from "./changelogProvider";
import { findChangieBin, isChangieInPackageJson, listReleaseFiles, listUnreleasedFiles, readConfig, readReleases, readUnreleasedEntries, runChangie, runGitCommit, updatePackageVersionFiles, versionFromFile } from "./changie";
import { ReleasesProvider } from "./releasesProvider";
import type { ChangieConfig, KindConfig, WorkspaceInfo } from "./types";

export interface ExtensionApi {
	readonly provider: ChangelogProvider;
	readonly releasesProvider: ReleasesProvider;
}

const VERSION_OPTIONS = [
	{ label: "auto", description: "Automatically determine version from change kinds" },
	{ label: "major", description: "Increment major version (breaking changes)" },
	{ label: "minor", description: "Increment minor version (new features)" },
	{ label: "patch", description: "Increment patch version (bug fixes)" },
	{ label: "$(edit) Custom...", description: "Enter a specific version number" },
];

function isEnoentError(err: unknown): boolean {
	return err instanceof Error && (err as NodeJS.ErrnoException).code === "ENOENT";
}

// Prefer the CLI's own message over Node's "Command failed: <full command line>".
function describeError(err: unknown): string {
	const { stderr, killed } = (err ?? {}) as { stderr?: string; killed?: boolean };

	if (killed) return "the command timed out.";

	return stderr?.trim().split("\n")[0] || (err instanceof Error ? err.message : String(err));
}

// Workspace Trust: the CLI may come from the workspace's own node_modules, and
// committing runs the repository's git hooks, so neither is safe before trust.
function requireTrust(): boolean {
	if (vscode.workspace.isTrusted) return true;

	void vscode.window.showErrorMessage("Changie: trust this workspace to run changie commands.");

	return false;
}

async function handleNewEntryError(root: string, args: string[], err: unknown): Promise<void> {
	const message = `changie new failed: ${describeError(err)}`;

	// Custom choices and projects are only supported by changie's own prompts.
	if (!/prompt is disabled/i.test(message)) {
		void vscode.window.showErrorMessage(message);

		return;
	}

	const choice = await vscode.window.showErrorMessage(message, "Continue in Terminal");

	if (choice === "Continue in Terminal") {
		// Launching changie directly avoids having to shell-quote the entry body.
		vscode.window
			.createTerminal({
				name: "Changie: new",
				cwd: root,
				shellPath: findChangieBin(root, getConfiguredPath()),
				shellArgs: args,
			})
			.show();
	}
}

async function handleChangieNotFound(workspaceRoot: string): Promise<void> {
	if (isChangieInPackageJson(workspaceRoot)) {
		const choice = await vscode.window.showErrorMessage(
			"Changie CLI not found. It is listed in package.json but may not be installed — try running npm ci.",
			"Run npm ci",
		);

		if (choice === "Run npm ci") {
			const terminal = vscode.window.createTerminal({ name: "Changie: npm ci", cwd: workspaceRoot });

			terminal.show();
			terminal.sendText("npm ci");
		}
	} else {
		void vscode.window.showErrorMessage(
			"Changie CLI not found. Please install changie — see https://changie.dev for instructions.",
		);
	}
}

function bumpVersionFiles(workspaceRoot: string, version: string): boolean {
	const result = updatePackageVersionFiles(workspaceRoot, version);

	if (result.noVersionField) {
		void vscode.window.showWarningMessage(
			"Changie: package.json has no version field — skipped automatic version update.",
		);
	}

	return result.bumped;
}

function getConfiguredPath(): string | undefined {
	const config = vscode.workspace.getConfiguration("changie");
	const p = config.get<string>("executablePath", "");

	return p.length > 0 ? p : undefined;
}

function getChangieWorkspaces(): WorkspaceInfo[] {
	const folders = vscode.workspace.workspaceFolders;

	if (!folders) return [];

	const results: WorkspaceInfo[] = [];

	for (const folder of folders) {
		const root = folder.uri.fsPath;
		const config = readConfig(root);

		if (!config) continue;

		const entries = readUnreleasedEntries(root, folder.name, config);
		const releases = readReleases(root, folder.name, config);

		results.push({ root, name: folder.name, config, entries, releases });
	}
	return results;
}

async function pickWorkspace(workspaces: WorkspaceInfo[]): Promise<WorkspaceInfo | undefined> {
	if (workspaces.length === 0) {
		void vscode.window.showErrorMessage(
			"No changie configuration found. Add a .changie.yaml to your workspace.",
		);

		return undefined;
	}

	if (workspaces.length === 1) return workspaces[0];

	const picked = await vscode.window.showQuickPick(
		workspaces.map((ws) => ({ label: ws.name, description: ws.root, ws })),
		{ placeHolder: "Select workspace folder" },
	);

	return picked?.ws;
}

export async function activate(context: vscode.ExtensionContext): Promise<ExtensionApi> {
	// Resolve workspaces and set context key before creating tree views so that
	// views with 'when: changie.isConfigured' are registered by the time createTreeView runs.
	let currentWorkspaces = getChangieWorkspaces();

	await vscode.commands.executeCommand(
		"setContext",
		"changie.isConfigured",
		currentWorkspaces.length > 0,
	);

	const provider = new ChangelogProvider();
	const releasesProvider = new ReleasesProvider();

	provider.setWorkspaces(currentWorkspaces);
	releasesProvider.setWorkspaces(currentWorkspaces);

	const treeView = vscode.window.createTreeView("changie.entries", {
		treeDataProvider: provider,
		showCollapseAll: true,
	});

	context.subscriptions.push(treeView);

	const releasesView = vscode.window.createTreeView("changie.releases", {
		treeDataProvider: releasesProvider,
		showCollapseAll: true,
	});

	context.subscriptions.push(releasesView);

	const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);

	statusBar.command = "changie.newEntry";

	context.subscriptions.push(statusBar);

	function refresh(): void {
		currentWorkspaces = getChangieWorkspaces();

		provider.setWorkspaces(currentWorkspaces);
		provider.refresh();

		releasesProvider.setWorkspaces(currentWorkspaces);
		releasesProvider.refresh();

		const configured = currentWorkspaces.length > 0;

		void vscode.commands.executeCommand("setContext", "changie.isConfigured", configured);

		const total = provider.getTotalUnreleased();

		if (configured) {
			statusBar.text = total === 0 ? "$(list-unordered) No unreleased" : `$(list-unordered) ${total} unreleased`;
			statusBar.tooltip = "Changie: click to add a new changelog entry";

			statusBar.show();

			treeView.message = total === 0 ? "No unreleased changelog entries." : undefined;
		} else {
			statusBar.hide();
		}
	}

	context.subscriptions.push(
		vscode.commands.registerCommand("changie.refresh", () => {
			refresh();
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand(
			"changie.newEntry",
			async (args?: { kind?: string; body?: string; component?: string }) => {
				if (!requireTrust()) return;

				const ws = await pickWorkspace(currentWorkspaces);

				if (!ws) return;

				const component = args?.component ?? (await pickComponent(ws.config));

				if (component === undefined) return;

				const kind = args?.kind
					? (ws.config.kinds.find((k) => k.label === args.kind) ?? { label: args.kind })
					: await pickKind(ws.config);

				if (!kind) return;

				const body =
					args?.body ??
					(await vscode.window.showInputBox({
						prompt: "Describe the change",
						placeHolder: "e.g. Added support for dark mode",
						validateInput: (v) => (v.trim().length === 0 ? "Body cannot be empty" : undefined),
					}));

				if (!body?.trim()) return;

				const cliArgs = ["new", "--body", body.trim()];

				if (component) cliArgs.push("--component", component);

				if (kind.label) cliArgs.push("--kind", kind.key ?? kind.label);

				const before = new Set(listUnreleasedFiles(ws.root, ws.config));

				try {
					await runChangie(ws.root, cliArgs, getConfiguredPath());

					const cfg = vscode.workspace.getConfiguration("changie");

					if (cfg.get<boolean>("autoCommitOnNewEntry", true)) {
						const msg = cfg.get<string>("commitMessageNewEntry", "Updated changelog");
						const newEntryFiles = listUnreleasedFiles(ws.root, ws.config).filter((f) => !before.has(f));

						if (newEntryFiles.length > 0) {
							try {
								await runGitCommit(ws.root, newEntryFiles, msg);
							} catch (gitErr) {
								void vscode.window.showWarningMessage(`Changelog entry added but git commit failed: ${describeError(gitErr)}`);
							}
						}
					}

					refresh();

					void vscode.window.showInformationMessage(`Changelog entry added: ${kind.label ? `[${kind.label}] ` : ""}${body.trim()}`);
				} catch (err) {
					if (isEnoentError(err)) {
						await handleChangieNotFound(ws.root);
					} else {
						await handleNewEntryError(ws.root, cliArgs, err);
					}
				}
			},
		),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand("changie.batchRelease", async () => {
			if (!requireTrust()) return;

			const ws = await pickWorkspace(currentWorkspaces);

			if (!ws) return;

			if (ws.entries.length === 0) {
				void vscode.window.showInformationMessage("No unreleased entries to batch.");

				return;
			}

			const picked = await vscode.window.showQuickPick(VERSION_OPTIONS, {
				placeHolder: "Select version bump strategy",
			});

			if (!picked) return;

			let version = picked.label.replace(/^\$\([^)]+\)\s*/, "");

			if (version === "Custom...") {
				const custom = await vscode.window.showInputBox({
					prompt: "Enter version number",
					placeHolder: "e.g. v1.2.3",
					validateInput: (v) => (v.trim().length === 0 ? "Version cannot be empty" : undefined),
				});

				if (!custom) return;

				version = custom.trim();
			}

			try {
				const beforeReleases = new Set(listReleaseFiles(ws.root, ws.config));
				const beforeUnreleased = listUnreleasedFiles(ws.root, ws.config);

				await runChangie(ws.root, ["batch", version], getConfiguredPath());

				const newVersionFile = listReleaseFiles(ws.root, ws.config).find((f) => !beforeReleases.has(f));
				const resolvedVersion = newVersionFile ? versionFromFile(newVersionFile, ws.config) : version;
				const afterUnreleased = new Set(listUnreleasedFiles(ws.root, ws.config));
				const deletedUnreleasedFiles = beforeUnreleased.filter((f) => !afterUnreleased.has(f));

				await runChangie(ws.root, ["merge"], getConfiguredPath());

				const changieCfg = vscode.workspace.getConfiguration("changie");
				const bumped =
					changieCfg.get<boolean>("updateVersionFiles", true) &&
					bumpVersionFiles(ws.root, resolvedVersion);

				if (changieCfg.get<boolean>("autoCommitOnBatchRelease", false)) {
					const msgTemplate = changieCfg.get<string>("commitMessageBatchRelease", "Preparing release <version>");
					const msg = msgTemplate.split("<version>").join(resolvedVersion);
					const filesToStage: string[] = [
						path.join(ws.root, ws.config.changelogPath),
						...deletedUnreleasedFiles,
					];

					if (newVersionFile) {
						filesToStage.push(newVersionFile);
					}

					if (bumped) {
						filesToStage.push(
							path.join(ws.root, "package.json"),
							path.join(ws.root, "package-lock.json"),
						);
					}

					try {
						await runGitCommit(ws.root, filesToStage, msg);
					} catch (gitErr) {
						void vscode.window.showWarningMessage(`Release batched but git commit failed: ${describeError(gitErr)}`);
					}
				}

				refresh();

				const changelogUri = vscode.Uri.file(path.join(ws.root, ws.config.changelogPath));

				if (fs.existsSync(changelogUri.fsPath)) {
					await vscode.window.showTextDocument(changelogUri);
				}

				void vscode.window.showInformationMessage(
					`Batched and merged ${resolvedVersion} into ${ws.config.changelogPath}.`,
				);
			} catch (err) {
				if (isEnoentError(err)) {
					await handleChangieNotFound(ws.root);
				} else {
					void vscode.window.showErrorMessage(`changie batch/merge failed: ${describeError(err)}`);
				}
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand("changie.mergeChangelog", async () => {
			if (!requireTrust()) return;

			const ws = await pickWorkspace(currentWorkspaces);

			if (!ws) return;

			const confirmed = await vscode.window.showWarningMessage(
				`Merge all versioned entries into ${ws.config.changelogPath}?`,
				{ modal: true },
				"Merge",
			);

			if (confirmed !== "Merge") return;

			try {
				await runChangie(ws.root, ["merge"], getConfiguredPath());

				refresh();

				const changelogUri = vscode.Uri.file(path.join(ws.root, ws.config.changelogPath));

				if (fs.existsSync(changelogUri.fsPath)) {
					await vscode.window.showTextDocument(changelogUri);
				}

				void vscode.window.showInformationMessage("Changelog merged successfully.");
			} catch (err) {
				if (isEnoentError(err)) {
					await handleChangieNotFound(ws.root);
				} else {
					void vscode.window.showErrorMessage(`changie merge failed: ${describeError(err)}`);
				}
			}
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand("changie.openChangelog", async () => {
			const ws = await pickWorkspace(currentWorkspaces);

			if (!ws) return;

			const changelogUri = vscode.Uri.file(path.join(ws.root, ws.config.changelogPath));

			if (!fs.existsSync(changelogUri.fsPath)) {
				void vscode.window.showErrorMessage(`${ws.config.changelogPath} not found.`);

				return;
			}

			await vscode.window.showTextDocument(changelogUri);
		}),
	);

	context.subscriptions.push(
		vscode.commands.registerCommand("changie.deleteEntry", async (item?: EntryItem) => {
			if (!(item instanceof EntryItem)) return;

			const confirmed = await vscode.window.showWarningMessage(
				`Delete entry: "${item.entry.body}"?`,
				{ modal: true },
				"Delete",
			);

			if (confirmed !== "Delete") return;

			const resolvedFile = path.resolve(item.entry.filePath);
			const resolvedRoot = path.resolve(item.entry.workspaceRoot);

			if (!resolvedFile.startsWith(resolvedRoot + path.sep)) {
				void vscode.window.showErrorMessage("Cannot delete entry: path is outside workspace.");

				return;
			}

			try {
				fs.unlinkSync(item.entry.filePath);

				refresh();
			} catch (err) {
				void vscode.window.showErrorMessage(`Failed to delete entry: ${describeError(err)}`);
			}
		}),
	);

	const watchers = new WorkspaceWatchers(refresh);

	context.subscriptions.push(watchers);

	context.subscriptions.push(
		vscode.workspace.onDidChangeWorkspaceFolders(() => {
			watchers.rebuild();

			refresh();
		}),
	);

	context.subscriptions.push(
		vscode.workspace.onDidChangeConfiguration((event) => {
			if (event.affectsConfiguration("changie")) {
				refresh();
			}
		}),
	);

	refresh();

	return { provider, releasesProvider };
}

// Resolves to "" when the project has no components, undefined when cancelled.
async function pickComponent(config: ChangieConfig): Promise<string | undefined> {
	if (config.components.length === 0) return "";

	return vscode.window.showQuickPick(config.components, { placeHolder: "Select component" });
}

// Resolves to an empty label when the project has no kinds, because changie
// rejects --kind in that case. Resolves to undefined when cancelled.
async function pickKind(config: ChangieConfig): Promise<KindConfig | undefined> {
	if (config.kinds.length === 0) return { label: "" };

	const picked = await vscode.window.showQuickPick(
		config.kinds.map((kind) => ({ label: kind.label, config: kind })),
		{ placeHolder: "Select kind of change" },
	);

	return picked?.config;
}

const REFRESH_DELAY_MS = 100;

class WorkspaceWatchers implements vscode.Disposable {
	private watchers: vscode.FileSystemWatcher[] = [];

	private timer: NodeJS.Timeout | undefined;

	constructor(private readonly refresh: () => void) {
		this.rebuild();
	}

	rebuild(): void {
		for (const w of this.watchers) w.dispose();

		this.watchers = [];

		for (const folder of vscode.workspace.workspaceFolders ?? []) {
			// Watched even when absent, so adding a config reveals the views. A config
			// edit can also move changesDir, so the watchers are rebuilt with it.
			this.watch(folder, ".changie.{yaml,yml}", () => {
				this.rebuild();
				this.scheduleRefresh();
			});

			const config = readConfig(folder.uri.fsPath);

			if (config) {
				const dir = path.normalize(config.changesDir).split(path.sep).join("/");

				this.watch(folder, `${dir}/**`, () => this.scheduleRefresh());
			}
		}
	}

	dispose(): void {
		clearTimeout(this.timer);

		for (const w of this.watchers) w.dispose();

		this.watchers = [];
	}

	private watch(folder: vscode.WorkspaceFolder, glob: string, onEvent: () => void): void {
		const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, glob));

		watcher.onDidCreate(onEvent);
		watcher.onDidDelete(onEvent);
		watcher.onDidChange(onEvent);

		this.watchers.push(watcher);
	}

	// Batching a release touches many files at once; refresh once for all of them.
	private scheduleRefresh(): void {
		clearTimeout(this.timer);

		this.timer = setTimeout(this.refresh, REFRESH_DELAY_MS);
	}
}
