import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { runTests } from "@vscode/test-electron";
import { findChangieBin } from "../src/changie";

function sanitizeLaunchEnv(): void {
	delete process.env.ELECTRON_RUN_AS_NODE;
	delete process.env.VSCODE_CLI;
}

function createFixtureWorkspace(changieBin: string): string {
	const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "changie-ws-")));
	const write = (name: string, content: string): void => {
		fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
		fs.writeFileSync(path.join(root, name), content);
	};
	const git = (...args: string[]): void => {
		execFileSync("git", args, { cwd: root });
	};

	write(".changie.yaml", [
		"changesDir: .changes",
		"unreleasedDir: unreleased",
		"headerPath: header.tpl.md",
		"changelogPath: CHANGELOG.md",
		"versionExt: md",
		"versionFormat: '## {{.Version}}'",
		"kindFormat: '### {{.Kind}}'",
		"changeFormat: '* {{.Body}}'",
		"components:",
		"- api",
		"- ui",
		"kinds:",
		"- label: Added",
		"  auto: minor",
		"- key: sec",
		"  label: Security",
		"  auto: patch",
		"",
	].join("\n"));
	write(".changes/header.tpl.md", "# Changelog\n");
	write(".changes/unreleased/.gitkeep", "");
	write("package.json", "{\n  \"version\": \"0.0.1\"\n}\n");
	write(".vscode/settings.json", JSON.stringify({
		"changie.executablePath": changieBin,
		"changie.autoCommitOnBatchRelease": true,
	}));
	git("init");
	git("config", "user.email", "test@test.com");
	git("config", "user.name", "Test");
	git("config", "commit.gpgsign", "false");
	git("add", ".");
	git("commit", "-m", "first");

	return root;
}

async function main(): Promise<void> {
	sanitizeLaunchEnv();

	const extensionDevelopmentPath = path.resolve(__dirname, "../../");
	const extensionTestsPath = path.resolve(__dirname, "./suite/index");

	const run = (suite: string, launchArgs: string[] = []): Promise<number> =>
		runTests({
			extensionDevelopmentPath,
			extensionTestsPath,
			launchArgs,
			extensionTestsEnv: { CHANGIE_TEST_SUITE: suite },
		});

	await run("extension");

	const workspace = createFixtureWorkspace(findChangieBin(extensionDevelopmentPath));

	try {
		await run("workspace", [workspace]);
	} finally {
		fs.rmSync(workspace, { recursive: true, force: true });
	}
}

main().catch((err: unknown) => {
	console.error("Failed to run tests:", err);
	process.exit(1);
});
