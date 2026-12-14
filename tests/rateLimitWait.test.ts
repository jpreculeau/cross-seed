import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	pickRateLimitWait,
	RATE_LIMIT_WAIT_MARGIN_MS,
	RATE_LIMIT_WAIT_MAX_MS,
	RATE_LIMIT_WAIT_MAX_RETRIES,
	runWithRateLimitWait,
	type RateLimitWait,
} from "../src/rateLimitWait.js";

const NOW = 1_000_000;

describe("pickRateLimitWait", () => {
	it("waits for the nearest retryAfter and names only the indexers back then", () => {
		const { wait, tooLong } = pickRateLimitWait(
			[
				{ name: "A", retryAfter: NOW + 120_000 },
				{ name: "B", retryAfter: NOW + 60_000 },
				{ name: "C", retryAfter: NOW + 60_000 },
			],
			NOW,
		);
		expect(tooLong).toBeUndefined();
		expect(wait).toEqual({ until: NOW + 60_000, names: ["B", "C"] });
	});

	it("ignores indexers whose retryAfter is already past", () => {
		const { wait } = pickRateLimitWait(
			[{ name: "A", retryAfter: NOW - 1 }],
			NOW,
		);
		expect(wait).toBeUndefined();
	});

	it("refuses to wait past the maximum and reports it", () => {
		const { wait, tooLong } = pickRateLimitWait(
			[{ name: "A", retryAfter: NOW + RATE_LIMIT_WAIT_MAX_MS + 1 }],
			NOW,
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

	it("gives up after a bounded number of waits", async () => {
		const run = vi.fn().mockResolvedValue("skipped");
		const sleep = vi.fn().mockResolvedValue(undefined);
		const wait = { until: NOW + 1000, names: ["ExampleIndexer"] };
		const out = await runWithRateLimitWait(run, () => wait, {
			sleep,
			now: () => NOW,
			log,
		});
		expect(out).toBe("skipped");
		expect(sleep).toHaveBeenCalledTimes(RATE_LIMIT_WAIT_MAX_RETRIES);
		expect(run).toHaveBeenCalledTimes(RATE_LIMIT_WAIT_MAX_RETRIES + 1);
		expect(log.exhausted).toHaveBeenCalledTimes(1);
	});
});
