import * as assert from "assert";
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as sinon from "sinon";
import * as vscode from "vscode";
import type { ExtensionApi } from "../../src/extension";

// Runs in the fixture workspace created by runTests.ts, against the real CLI.
suite("Workspace", () => {
	let api: ExtensionApi;
	let root: string;
	let sandbox: sinon.SinonSandbox;
	let showError: sinon.SinonStub;

	const git = (...args: string[]): string => execFileSync("git", args, { cwd: root }).toString().trim();
	const labels = (): unknown[] => api.provider.getChildren().map((k) => k.label);

	async function waitFor(condition: () => boolean, what: string): Promise<void> {
		const deadline = Date.now() + 8000;

		while (!condition()) {
			if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
	}

	suiteSetup(async () => {
		const ext = vscode.extensions.getExtension<ExtensionApi>("chriswiegman.cw-changie");
		assert.ok(ext);
		api = await ext.activate();
		root = vscode.workspace.workspaceFolders![0].uri.fsPath;
	});

	setup(() => {
		sandbox = sinon.createSandbox();
		showError = sandbox.stub(vscode.window, "showErrorMessage").resolves(undefined);
		sandbox.stub(vscode.window, "showInformationMessage").resolves(undefined);
		sandbox.stub(vscode.window, "showWarningMessage").resolves(undefined);
	});

	teardown(() => {
		sandbox.restore();
	});

	test("adds entries by kind key and component, committing only the entry", async () => {
		fs.writeFileSync(path.join(root, "mine.txt"), "staged by the user");
		git("add", "mine.txt");

		await vscode.commands.executeCommand("changie.newEntry", { kind: "Security", body: "it's: fixed", component: "api" });
		await vscode.commands.executeCommand("changie.newEntry", { kind: "Added", body: "one\ntwo", component: "ui" });

		sinon.assert.notCalled(showError);
		assert.deepStrictEqual(labels(), ["Added", "Security"]);
		assert.strictEqual(git("status", "--porcelain"), "A  mine.txt");
	});

	test("deleteEntry without an item does nothing", async () => {
		await vscode.commands.executeCommand("changie.deleteEntry");
		assert.strictEqual(api.provider.getTotalUnreleased(), 2);
	});

	test("batches, bumps package.json and commits", async () => {
		sandbox.stub(vscode.window, "showQuickPick").resolves({ label: "auto" } as never);

		await vscode.commands.executeCommand("changie.batchRelease");

		sinon.assert.notCalled(showError);
		assert.strictEqual(api.provider.getTotalUnreleased(), 0);
		assert.deepStrictEqual(api.releasesProvider.getChildren().map((r) => r.label), ["v0.1.0"]);
		assert.strictEqual(JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8")).version, "0.1.0");
		assert.strictEqual(git("log", "-1", "--format=%s"), "Preparing release v0.1.0");
		assert.strictEqual(git("status", "--porcelain"), "A  mine.txt");
	});

	test("picks up config and entry changes made on disk", async () => {
		const configPath = path.join(root, ".changie.yaml");
		const config = fs.readFileSync(configPath, "utf-8");

		fs.rmSync(configPath);
		await waitFor(() => api.releasesProvider.getChildren().length === 0, "config removal");
		fs.writeFileSync(configPath, config);
		await waitFor(() => api.releasesProvider.getChildren().length === 1, "config creation");
		fs.writeFileSync(path.join(root, ".changes/unreleased/manual.yaml"), "kind: Added\nbody: manual\n");
		await waitFor(() => api.provider.getTotalUnreleased() === 1, "entry creation");
	});
});
