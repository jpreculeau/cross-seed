import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import type { RuntimeConfig } from "../src/runtimeConfig.js";
import type { SearcheeWithLabel } from "../src/searchee.js";

// Real wiring: indexers in a temporary sqlite db, mocked fetch and sleep.
const waitMock = vi.hoisted(() => vi.fn());
vi.mock("../src/utils.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/utils.js")>()),
	wait: waitMock,
}));

const TEST_ROOT = await mkdtemp(join(tmpdir(), "cross-seed-ratewait-tests-"));
const INDEXER_URL = "https://indexer.example/api";
const EMPTY_FEED = `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title></channel></rss>`;

const fetchMock = vi.fn();
const PREV_CONFIG_DIR = process.env.CONFIG_DIR;
let env: Awaited<ReturnType<typeof createEnv>>;

async function createEnv() {
	process.env.CONFIG_DIR = await mkdtemp(join(TEST_ROOT, "config-"));
	vi.resetModules();
	const { db } = await import("../src/db.js");
	const { createAppDirHierarchy } = await import("../src/configuration.js");
	const { initializeLogger, Label } = await import("../src/logger.js");
	const { setRuntimeConfig } = await import("../src/runtimeConfig.js");
	const { IndexerStatus } = await import("../src/indexers.js");
	const pipeline = await import("../src/pipeline.js");
	createAppDirHierarchy();
	await db.migrate.latest();
	initializeLogger({ verbose: false });
	const configure = (config: Partial<RuntimeConfig>) =>
		setRuntimeConfig({
			torznab: [INDEXER_URL],
			delay: 0,
			searchLimit: 0,
			sonarr: [],
			radarr: [],
			blockList: [],
			fuzzySizeThreshold: 0.02,
			includeSingleEpisodes: true,
			includeNonVideos: false,
			waitForRateLimit: false,
			rateLimitMaxWait: 3 * 60 * 60 * 1000,
			rateLimitMaxWaits: 5,
			...config,
		} as RuntimeConfig);
	return { db, Label, IndexerStatus, pipeline, configure };
}

function searchee(title: string): SearcheeWithLabel {
	return {
		title,
		name: title,
		files: [{ name: `${title}.mkv`, path: `${title}.mkv`, length: 1 }],
		length: 1,
		label: env.Label.SEARCH,
	};
}

async function setIndexer(status: string, retryAfter: number) {
	const updated = await env
		.db("indexer")
		.where({ url: INDEXER_URL })
		.update({ status, retry_after: retryAfter });
	if (updated) return;
	await env.db("indexer").insert({
		url: INDEXER_URL,
		apikey: "key",
		name: "ExampleIndexer",
		active: true,
		status,
		retry_after: retryAfter,
		search_cap: true,
		tv_search_cap: true,
		movie_search_cap: true,
		music_search_cap: false,
		audio_search_cap: false,
		book_search_cap: false,
		tv_id_caps: "{}",
		movie_id_caps: "{}",
		cat_caps: JSON.stringify({
			tv: true,
			movie: true,
			anime: false,
			xxx: false,
			audio: false,
			book: false,
			additional: false,
		}),
		limits_caps: JSON.stringify({ default: 100, max: 100 }),
	});
}

beforeAll(async () => {
	env = await createEnv();
	vi.stubGlobal("fetch", fetchMock);
});
afterAll(async () => {
	try {
		await env?.db.destroy();
	} finally {
		vi.unstubAllGlobals();
		if (PREV_CONFIG_DIR === undefined) delete process.env.CONFIG_DIR;
		else process.env.CONFIG_DIR = PREV_CONFIG_DIR;
		await rm(TEST_ROOT, { recursive: true, force: true });
	}
});
beforeEach(() => {
	waitMock.mockReset();
	fetchMock.mockReset();
	fetchMock.mockImplementation(
		async () => new Response(EMPTY_FEED, { status: 200 }),
	);
});

async function indexerId(): Promise<number> {
	return (await env.db("indexer").where({ url: INDEXER_URL }).first()).id;
}

/** Simulates the pause ending while the search sleeps. */
function sleepEndsPause() {
	waitMock.mockImplementation(async () => {
		await env.db("indexer").update({ retry_after: Date.now() - 1 });
	});
}

describe("waitForRateLimit in the bulk search", () => {
	it("skips the item without waiting when the option is off", async () => {
		await setIndexer(env.IndexerStatus.RATE_LIMITED, Date.now() + 60_000);
		env.configure({ waitForRateLimit: false });
		await env.pipeline.findMatchesBatch(
			[searchee("Off.Show.S01E01")],
			new Set(),
		);
		expect(waitMock).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("waits for the pause to end, then searches the same item", async () => {
		await setIndexer(env.IndexerStatus.RATE_LIMITED, Date.now() + 60_000);
		env.configure({ waitForRateLimit: true });
		sleepEndsPause();
		await env.pipeline.findMatchesBatch(
			[searchee("On.Show.S01E01")],
			new Set(),
		);
		expect(waitMock).toHaveBeenCalledTimes(1);
		const ms = waitMock.mock.calls[0][0] as number;
		expect(ms).toBeGreaterThan(64_000);
		expect(ms).toBeLessThanOrEqual(65_000);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(String(fetchMock.mock.calls[0][0])).toContain("On");
	});

	it("does not wait for an indexer paused for another reason", async () => {
		await setIndexer(env.IndexerStatus.UNKNOWN_ERROR, Date.now() + 60_000);
		env.configure({ waitForRateLimit: true });
		await env.pipeline.findMatchesBatch(
			[searchee("Err.Show.S01E01")],
			new Set(),
		);
		expect(waitMock).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("waits for a 6 hour pause when rateLimitMaxWait is 7 hours", async () => {
		await setIndexer(
			env.IndexerStatus.RATE_LIMITED,
			Date.now() + 6 * 60 * 60 * 1000,
		);
		env.configure({
			waitForRateLimit: true,
			rateLimitMaxWait: 7 * 60 * 60 * 1000,
		});
		sleepEndsPause();
		await env.pipeline.findMatchesBatch(
			[searchee("Six.Show.S01E01")],
			new Set(),
		);
		expect(waitMock).toHaveBeenCalledTimes(1);
		expect(waitMock.mock.calls[0][0]).toBeGreaterThan(6 * 60 * 60 * 1000);
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("skips a 6 hour pause when rateLimitMaxWait is 3 hours", async () => {
		await setIndexer(
			env.IndexerStatus.RATE_LIMITED,
			Date.now() + 6 * 60 * 60 * 1000,
		);
		env.configure({
			waitForRateLimit: true,
			rateLimitMaxWait: 3 * 60 * 60 * 1000,
		});
		await env.pipeline.findMatchesBatch(
			[searchee("Skip.Show.S01E01")],
			new Set(),
		);
		expect(waitMock).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("stops after rateLimitMaxWaits waits on one item", async () => {
		await setIndexer(env.IndexerStatus.RATE_LIMITED, Date.now() + 60_000);
		env.configure({ waitForRateLimit: true, rateLimitMaxWaits: 2 });
		// the pause never ends
		await env.pipeline.findMatchesBatch(
			[searchee("Stuck.Show.S01E01")],
			new Set(),
		);
		expect(waitMock).toHaveBeenCalledTimes(2);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("does not wait when the pause is further away than the maximum", async () => {
		await setIndexer(
			env.IndexerStatus.RATE_LIMITED,
			Date.now() + 4 * 60 * 60 * 1000,
		);
		env.configure({ waitForRateLimit: true });
		await env.pipeline.findMatchesBatch(
			[searchee("Far.Show.S01E01")],
			new Set(),
		);
		expect(waitMock).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("searchLimit", () => {
	it("does not wait for an indexer that already reached it", async () => {
		await setIndexer(env.IndexerStatus.RATE_LIMITED, Date.now() + 60_000);
		env.configure({ waitForRateLimit: true, searchLimit: 1 });
		const result = await env.pipeline.findOnOtherSites(
			searchee("Limit.Show.S01E01"),
			new Set(),
			new Map([[await indexerId(), 1]]),
			{ q: null, indexerCandidates: [], lastSearch: 0 },
			"",
			true,
		);
		expect(result).toEqual({ searchedIndexers: 0, matches: 0 });
		expect(waitMock).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});

describe("webhook searches", () => {
	it("never wait, even with the option on", async () => {
		await setIndexer(env.IndexerStatus.RATE_LIMITED, Date.now() + 60_000);
		env.configure({ waitForRateLimit: true });
		const dir = await mkdtemp(join(TEST_ROOT, "data-"));
		const file = join(dir, "Hook.Show.S01E01.mkv");
		await writeFile(file, "x");
		const found = await env.pipeline.searchForLocalTorrentByCriteria(
			{ path: file },
			{ configOverride: {}, ignoreCrossSeeds: false },
		);
		expect(found).toBe(0);
		// it got as far as findOnOtherSites (which records the searchee)
		expect(
			await env
				.db("searchee")
				.where("name", "like", "Hook.Show%")
				.first(),
		).toBeTruthy();
		expect(waitMock).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});
});
