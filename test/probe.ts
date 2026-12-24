// Runs the tests other than the race once for each probe in mutations.ts. They must fail each time.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { otherProbes, probes } from "./mutations.ts";

const tmp = mkdtempSync(join(tmpdir(), "probe-"));
const report = join(tmp, "report.json");
const missed: string[] = [];
for (const probe of ["", ...Object.keys(probes), ...Object.keys(otherProbes)]) {
	const { status, stdout, stderr } = spawnSync(
		"node_modules/.bin/vitest",
		[
			"run",
			"test/app.test.ts",
			"test/identity.test.ts",
			"test/result.test.ts",
			"--reporter=json",
			`--outputFile=${report}`,
		],
		{ env: { ...process.env, PROBE: probe }, encoding: "utf8" },
	);
	let failed: string[];
	try {
		const { testResults } = JSON.parse(readFileSync(report, "utf8")) as {
			testResults: { assertionResults: { status: string; title: string }[] }[];
		};
		failed = testResults
			.flatMap((file) => file.assertionResults)
			.filter((one) => one.status === "failed")
			.map((one) => one.title);
	} catch {
		throw new Error(`no result for "${probe}": ${stdout}${stderr}`);
	}
	if (probe ? !failed.length : status !== 0) missed.push(probe || "the source as it is");
	rmSync(report);
	console.log(`${probe || "no probe"}: ${failed.length ? `red in ${failed.length}: ${failed[0]}` : "green"}`);
}
rmSync(tmp, { recursive: true });
if (missed.length) {
	console.error(`not as it must be: ${missed.join(", ")}`);
	process.exit(1);
}
