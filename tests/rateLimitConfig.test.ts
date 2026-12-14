import { describe, expect, it } from "vitest";
// load modules in the order the app does (import cycle, see
// torrentCache.test.ts)
await import("../src/db.js");
await import("../src/configuration.js");
await import("../src/logger.js");
const {
	RATE_LIMIT_MAX_WAIT_SCHEMA,
	RATE_LIMIT_MAX_WAITS_SCHEMA,
	VALIDATION_SCHEMA,
} = await import("../src/configSchema.js");

describe("rateLimitMaxWait", () => {
	it("defaults to 3 hours", () => {
		expect(RATE_LIMIT_MAX_WAIT_SCHEMA.parse(undefined)).toBe(10_800_000);
		expect(RATE_LIMIT_MAX_WAIT_SCHEMA.parse(null)).toBe(10_800_000);
	});

	it("parses durations like the other options", () => {
		expect(RATE_LIMIT_MAX_WAIT_SCHEMA.parse("7 hours")).toBe(25_200_000);
		expect(RATE_LIMIT_MAX_WAIT_SCHEMA.parse("30 minutes")).toBe(1_800_000);
	});

	it("accepts up to 24 hours", () => {
		expect(RATE_LIMIT_MAX_WAIT_SCHEMA.parse("24 hours")).toBe(86_400_000);
	});

	it.each(["30 days", "25 hours"])("refuses %j (above 24 hours)", (value) => {
		const result = RATE_LIMIT_MAX_WAIT_SCHEMA.safeParse(value);
		expect(result.success).toBe(false);
		expect(result.error?.issues[0].message).toContain("at most 24 hours");
	});

	it.each(["0", "0 hours", "-1 hours", "", "soon"])("refuses %j", (value) => {
		expect(RATE_LIMIT_MAX_WAIT_SCHEMA.safeParse(value).success).toBe(false);
	});

	it("explains a zero or negative value", () => {
		const result = RATE_LIMIT_MAX_WAIT_SCHEMA.safeParse("-1 hours");
		expect(result.error?.issues[0].message).toContain("greater than zero");
	});
});

describe("rateLimitMaxWaits", () => {
	it("defaults to 5", () => {
		expect(RATE_LIMIT_MAX_WAITS_SCHEMA.parse(undefined)).toBe(5);
		expect(RATE_LIMIT_MAX_WAITS_SCHEMA.parse(null)).toBe(5);
	});

	it("accepts integers of at least 1", () => {
		expect(RATE_LIMIT_MAX_WAITS_SCHEMA.parse(1)).toBe(1);
		expect(RATE_LIMIT_MAX_WAITS_SCHEMA.parse(12)).toBe(12);
	});

	it.each([0, -1, 1.5, "3"])("refuses %j", (value) => {
		expect(RATE_LIMIT_MAX_WAITS_SCHEMA.safeParse(value).success).toBe(
			false,
		);
	});
});

describe("VALIDATION_SCHEMA", () => {
	it("uses both schemas, so the defaults apply to the real config", () => {
		// unwrap the refinements down to the object
		type Node = {
			shape?: Record<string, unknown>;
			_def: { schema?: Node; innerType?: Node };
		};
		let schema = VALIDATION_SCHEMA as unknown as Node;
		while (!schema.shape)
			schema = (schema._def.schema ?? schema._def.innerType)!;
		expect(schema.shape.rateLimitMaxWait).toBe(RATE_LIMIT_MAX_WAIT_SCHEMA);
		expect(schema.shape.rateLimitMaxWaits).toBe(
			RATE_LIMIT_MAX_WAITS_SCHEMA,
		);
	});
});
