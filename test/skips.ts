import type { Reporter, TestModule } from "vitest/node";

/** In CI a skipped case is a failure, except in the test files that the job names in MAY_SKIP. */
export class Skips implements Reporter {
	onTestRunEnd(files: readonly TestModule[]) {
		if (!process.env.CI) return;
		const may = (process.env.MAY_SKIP ?? "").split(" ").map((name) => `test/${name}.test.ts`);
		for (const file of files) {
			const skipped = may.includes(file.relativeModuleId) ? [] : [...file.children.allTests("skipped")];
			for (const test of skipped) console.error(`skipped, and MAY_SKIP does not name its file: ${test.fullName}`);
			if (skipped.length) process.exitCode = 1;
		}
	}
}
