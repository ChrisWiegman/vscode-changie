import * as vscode from "vscode";
import type { ChangeEntry, WorkspaceInfo } from "./types";

export class KindItem extends vscode.TreeItem {
	readonly entries: EntryItem[];

	constructor(kind: string, entries: EntryItem[]) {
		super(kind, vscode.TreeItemCollapsibleState.Expanded);
		this.entries = entries;
		this.contextValue = "kind";
		this.iconPath = new vscode.ThemeIcon("symbol-property");
		this.description = `${entries.length}`;
	}
}

export class EntryItem extends vscode.TreeItem {
	readonly entry: ChangeEntry;

	constructor(entry: ChangeEntry) {
		// Tree rows are a single line; the tooltip has the full text.
		super(entry.body.split("\n")[0] || "(empty)", vscode.TreeItemCollapsibleState.None);

		this.entry = entry;
		this.contextValue = "entry";
		this.iconPath = new vscode.ThemeIcon("note");
		this.tooltip = new vscode.MarkdownString(
			`**${entry.kind}**\n\n${entry.body}\n\n*${entry.workspaceName}*`,
		);
		this.command = {
			command: "vscode.open",
			title: "Open Entry",
			arguments: [vscode.Uri.file(entry.filePath)],
		};
		this.resourceUri = vscode.Uri.file(entry.filePath);
	}
}

export type TreeNode = KindItem | EntryItem;

function groupByKind(entries: ChangeEntry[]): Map<string, ChangeEntry[]> {
	const map = new Map<string, ChangeEntry[]>();

	for (const entry of entries) {
		const existing = map.get(entry.kind) ?? [];

		existing.push(entry);

		map.set(entry.kind, existing);
	}

	return map;
}

export class ChangelogProvider implements vscode.TreeDataProvider<TreeNode> {
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<
		TreeNode | undefined | null | void
	>();

	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	private workspaces: WorkspaceInfo[] = [];

	setWorkspaces(workspaces: WorkspaceInfo[]): void {
		this.workspaces = workspaces;
	}

	refresh(): void {
		this._onDidChangeTreeData.fire();
	}

	getTreeItem(element: TreeNode): vscode.TreeItem {
		return element;
	}

	getChildren(element?: TreeNode): TreeNode[] {
		if (element instanceof KindItem) {
			return element.entries;
		}

		if (element instanceof EntryItem) {
			return [];
		}

		return this.buildRootItems();
	}

	private buildRootItems(): TreeNode[] {
		const allEntries = this.workspaces.flatMap((ws) => ws.entries);

		if (allEntries.length === 0) return [];

		// Follow the order kinds are configured in; unconfigured kinds go last.
		const kindOrder = [
			...new Set(this.workspaces.flatMap((ws) => ws.config.kinds.map((k) => k.label))),
		];
		const rank = (kind: string): number =>
			kindOrder.includes(kind) ? kindOrder.indexOf(kind) : kindOrder.length;
		const byKind = [...groupByKind(allEntries)].sort(([a], [b]) => rank(a) - rank(b));
		const items: KindItem[] = [];

		for (const [kind, entries] of byKind) {
			const sources = this.workspaces.filter((ws) =>
				entries.some((e) => e.workspaceRoot === ws.root),
			);

			for (const ws of sources) {
				const entryItems = entries
					.filter((e) => e.workspaceRoot === ws.root)
					.map((e) => new EntryItem(e));

				items.push(new KindItem(sources.length > 1 ? `${kind} (${ws.name})` : kind, entryItems));
			}
		}

		return items;
	}

	getTotalUnreleased(): number {
		return this.workspaces.reduce((sum, ws) => sum + ws.entries.length, 0);
	}
}
