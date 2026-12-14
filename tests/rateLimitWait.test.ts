import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	pickRateLimitWait,
	RATE_LIMIT_WAIT_MARGIN_MS,
	runWithRateLimitWait,
	type RateLimitWait,
} from "../src/rateLimitWait.js";

const NOW = 1_000_000;
const MAX_WAIT = 3 * 60 * 60 * 1000;
const MAX_WAITS = 5;

describe("pickRateLimitWait", () => {
	it("waits for the nearest retryAfter and names only the indexers back then", () => {
		const { wait, tooLong } = pickRateLimitWait(
			[
				{ name: "A", retryAfter: NOW + 120_000 },
				{ name: "B", retryAfter: NOW + 60_000 },
				{ name: "C", retryAfter: NOW + 60_000 },
			],
			NOW,
			MAX_WAIT,
		);
		expect(tooLong).toBeUndefined();
		expect(wait).toEqual({ until: NOW + 60_000, names: ["B", "C"] });
	});

	it("ignores indexers whose retryAfter is already past", () => {
		const { wait } = pickRateLimitWait(
			[{ name: "A", retryAfter: NOW - 1 }],
			NOW,
			MAX_WAIT,
		);
		expect(wait).toBeUndefined();
	});

	it("uses the maximum it is given", () => {
		const sixHours = 6 * 60 * 60 * 1000;
		const paused = [{ name: "A", retryAfter: NOW + sixHours }];
		expect(pickRateLimitWait(paused, NOW, 7 * 60 * 60 * 1000).wait).toEqual(
			{
				until: NOW + sixHours,
				names: ["A"],
			},
		);
		expect(pickRateLimitWait(paused, NOW, MAX_WAIT).tooLong?.until).toBe(
			NOW + sixHours,
		);
	});

	it("refuses to wait past the maximum and reports it", () => {
		const { wait, tooLong } = pickRateLimitWait(
			[{ name: "A", retryAfter: NOW + MAX_WAIT + 1 }],
			NOW,
			MAX_WAIT,
		);
		expect(wait).toBeUndefined();
		expect(tooLong?.names).toEqual(["A"]);
	});
});

describe("runWithRateLimitWait", () => {
	const log = { waiting: vi.fn(), exhausted: vi.fn() };
	beforeEach(() => vi.clearAllMocks());

	it("returns straight away when nothing is rate limited", async () => {
		const run = vi.fn().mockResolvedValue("done");
		const sleep = vi.fn();
		const out = await runWithRateLimitWait(run, () => undefined, {
			maxWaits: MAX_WAITS,
			sleep,
			now: () => NOW,
			log,
		});
		expect(out).toBe("done");
		expect(run).toHaveBeenCalledTimes(1);
		expect(sleep).not.toHaveBeenCalled();
	});

	it("sleeps until retryAfter plus a margin, then retries the same item", async () => {
		let wait: RateLimitWait | undefined;
		const run = vi
			.fn()
			.mockImplementationOnce(async () => {
				wait = { until: NOW + 60_000, names: ["ExampleIndexer"] };
				return "skipped";
			})
			.mockImplementationOnce(async () => {
				wait = undefined;
				return "searched";
			});
		const sleep = vi.fn().mockResolvedValue(undefined);
		const out = await runWithRateLimitWait(run, () => wait, {
			maxWaits: MAX_WAITS,
			sleep,
			now: () => NOW,
			log,
		});
		expect(out).toBe("searched");
		expect(run).toHaveBeenCalledTimes(2);
		expect(sleep).toHaveBeenCalledExactlyOnceWith(
			60_000 + RATE_LIMIT_WAIT_MARGIN_MS,
		);
		expect(log.waiting).toHaveBeenCalledWith(
			{ until: NOW + 60_000, names: ["ExampleIndexer"] },
			60_000 + RATE_LIMIT_WAIT_MARGIN_MS,
		);
	});

	it("gives up after the number of waits it is given", async () => {
		const run = vi.fn().mockResolvedValue("skipped");
		const sleep = vi.fn().mockResolvedValue(undefined);
		const wait = { until: NOW + 1000, names: ["ExampleIndexer"] };
		await runWithRateLimitWait(run, () => wait, {
			maxWaits: 2,
			sleep,
			now: () => NOW,
			log,
		});
		expect(sleep).toHaveBeenCalledTimes(2);
		expect(run).toHaveBeenCalledTimes(3);
	});

	it("gives up after a bounded number of waits", async () => {
		const run = vi.fn().mockResolvedValue("skipped");
		const sleep = vi.fn().mockResolvedValue(undefined);
		const wait = { until: NOW + 1000, names: ["ExampleIndexer"] };
		const out = await runWithRateLimitWait(run, () => wait, {
			maxWaits: MAX_WAITS,
			sleep,
			now: () => NOW,
			log,
		});
		expect(out).toBe("skipped");
		expect(sleep).toHaveBeenCalledTimes(MAX_WAITS);
		expect(run).toHaveBeenCalledTimes(MAX_WAITS + 1);
		expect(log.exhausted).toHaveBeenCalledTimes(1);
	});
});
