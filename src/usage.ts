import { type Answer, D1_CAP, perDay, TODAY, type Visit } from "./cache";

/**
 * US dollars at Cloudflare's list prices, read on 2026-12-24:
 * https://developers.cloudflare.com/workers/platform/pricing/
 * https://developers.cloudflare.com/d1/platform/pricing/
 * https://developers.cloudflare.com/r2/pricing/ (storage: the price from 2027 on)
 */
const PRICES = {
	read: "2026-12-24",
	million_requests: 0.3,
	million_rows: 1,
	million_puts: 4.5,
	million_r2_reads: 0.36,
	r2_gb_month: 0.0185,
	d1_gb_month: 0.75,
};
const NOTE =
	"an estimate at Cloudflare's list prices, without the plan's allowances: this month so far, and a whole month of storage at its present size; every hit is priced as a read from R2; CPU time, rows read, logs and the plan itself are left out";

interface Used {
	r2_bytes: number;
	r2_objects: number;
	puts: number;
	puts_today: number;
	requests: number;
	rows: number;
	gets: number;
	hits: number;
	refused: number;
	agreed: number;
	disagreements: number;
}

/** What the project uses, beside its limits. Reads no table that grows with the cache, since anyone with a token may ask. */
export async function usage(p: Visit): Promise<Answer> {
	const [used, today] = await p.db.batch<Record<string, unknown>>([
		p.db.prepare(`SELECT bytes AS r2_bytes, objects AS r2_objects, puts, iif(day = ${TODAY}, puts_today, 0) AS puts_today,
			requests, rows, gets, hits, refused, agreed, (SELECT count(*) FROM disagreements) AS disagreements FROM state`),
		p.db.prepare(`SELECT who, requests, rows FROM usage WHERE day = ${TODAY} ORDER BY who`),
	]);
	const state = used.results[0] as unknown as Used | undefined;
	if (!state) throw new Error("the state table has no row, run INSERT INTO state DEFAULT VALUES");
	const { r2_bytes, r2_objects, puts, puts_today, requests, rows, disagreements, ...counts } = state;
	const d1_bytes = used.meta.size_after;
	const dollars = {
		requests: (requests / 1e6) * PRICES.million_requests,
		rows: (rows / 1e6) * PRICES.million_rows,
		puts: (puts / 1e6) * PRICES.million_puts,
		r2_reads: (counts.hits / 1e6) * PRICES.million_r2_reads,
		r2_storage: (r2_bytes / 1e9) * PRICES.r2_gb_month,
		d1_storage: (d1_bytes / 1e9) * PRICES.d1_gb_month,
	};
	const total = Object.values(dollars).reduce((sum, one) => sum + one, 0);
	const text = JSON.stringify({
		...{ r2_bytes, max_bytes: p.maxBytes, r2_objects, d1_bytes, max_d1_bytes: D1_CAP },
		month: {
			...{ requests, max_requests: p.maxRequests, rows, max_rows: p.maxRows, puts, max_puts: p.maxPuts },
			...counts,
		},
		today: {
			...{ max_requests: perDay(p.maxRequests), max_rows: perDay(p.maxRows) },
			...{ puts: puts_today, max_puts: perDay(p.maxPuts), who: today.results },
		},
		disagreements,
		dollars: { ...dollars, total, prices_read: PRICES.read, note: NOTE },
	});
	return { status: 200, outcome: "usage", body: new TextEncoder().encode(text) };
}
