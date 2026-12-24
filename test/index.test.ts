import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import pkg from "../package.json";

describe("worker", () => {
	it("answers /healthz with the version", async () => {
		const response = await exports.default.fetch("https://example.com/healthz");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ version: pkg.version });
	});

	it("answers 404 for anything else", async () => {
		const response = await exports.default.fetch("https://example.com/other");
		expect(response.status).toBe(404);
	});
});
