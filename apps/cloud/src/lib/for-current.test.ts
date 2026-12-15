import { describe, expect, it } from "vitest";
import { forCurrent } from "./for-current";

describe("forCurrent", () => {
	it("keeps a result whose key is still current", async () => {
		expect(await forCurrent("a", () => "a", async () => 1)).toBe(1);
	});

	it("drops a result that settles after the key changed (a vault switch mid-refresh)", async () => {
		let now = "a";
		let release: (v: number) => void = () => {};
		const pending = forCurrent("a", () => now, () => new Promise<number>((r) => (release = r)));
		now = "b"; // the user moved to vault B while A's graph was loading
		release(16);
		expect(await pending).toBeNull();
	});
});
