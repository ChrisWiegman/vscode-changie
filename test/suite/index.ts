import * as fs from "fs";
import * as path from "path";
import Mocha from "mocha";

export async function run(): Promise<void> {
	const mocha = new Mocha({ ui: "tdd", color: true, timeout: 10_000 });

	const testsRoot = path.resolve(__dirname, ".");
	const files = fs.readdirSync(testsRoot).filter((f) => f === `${process.env.CHANGIE_TEST_SUITE}.test.js`);

	if (files.length === 0) throw new Error("CHANGIE_TEST_SUITE does not name a test suite.");

	files.forEach((f) => mocha.addFile(path.resolve(testsRoot, f)));

	return new Promise<void>((resolve, reject) => {
		mocha.run((failures) => {
			if (failures > 0) {
				reject(new Error(`${failures} test(s) failed.`));
			} else {
				resolve();
			}
		});
	});
}
