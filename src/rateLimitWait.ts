/**
 * Opt-in (waitForRateLimit): when the only thing keeping an item from being
 * searched is that suitable indexers are snoozed after a rate limit, wait for
 * the nearest retryAfter and retry the same item instead of skipping it.
 * Kept free of db/config imports so it can be unit tested with fake sleeps.
 */

/** Never wait longer than this for one retryAfter, keep skipping instead. */
export const RATE_LIMIT_WAIT_MAX_MS = 3 * 60 * 60 * 1000;
/** Added to the retryAfter so the indexer is really enabled again. */
export const RATE_LIMIT_WAIT_MARGIN_MS = 5000;
/** Waits per item before giving up and skipping it (no endless loop). */
export const RATE_LIMIT_WAIT_MAX_RETRIES = 5;

export interface RateLimitWait {
	until: number;
	names: string[];
}

export interface RateLimitWaitDeps {
	sleep: (ms: number) => Promise<void>;
	now: () => number;
	log: {
		waiting: (wait: RateLimitWait, sleepMs: number) => void;
		exhausted: (wait: RateLimitWait) => void;
	};
}

/**
 * @param paused indexers snoozed for a rate limit that would otherwise search
 * @returns the wait to do, or tooLong when the nearest retryAfter is past max
 */
export function pickRateLimitWait(
	paused: { name: string; retryAfter: number }[],
	now: number,
	maxWaitMs = RATE_LIMIT_WAIT_MAX_MS,
): { wait?: RateLimitWait; tooLong?: RateLimitWait } {
	const future = paused.filter((i) => i.retryAfter > now);
	if (!future.length) return {};
	const until = Math.min(...future.map((i) => i.retryAfter));
	const candidate = {
		until,
		names: future.filter((i) => i.retryAfter === until).map((i) => i.name),
	};
	return candidate.until - now > maxWaitMs
		? { tooLong: candidate }
		: { wait: candidate };
}

/**
 * Run an item; while it reports a rate limit wait, sleep and run it again,
 * at most RATE_LIMIT_WAIT_MAX_RETRIES times.
 */
export async function runWithRateLimitWait<T>(
	run: () => Promise<T>,
	getWait: () => RateLimitWait | undefined,
	deps: RateLimitWaitDeps,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		const result = await run();
		const wait = getWait();
		if (!wait) return result;
		if (attempt >= RATE_LIMIT_WAIT_MAX_RETRIES) {
			deps.log.exhausted(wait);
			return result;
		}
		const sleepMs =
			Math.max(0, wait.until - deps.now()) + RATE_LIMIT_WAIT_MARGIN_MS;
		deps.log.waiting(wait, sleepMs);
		await deps.sleep(sleepMs);
	}
}
