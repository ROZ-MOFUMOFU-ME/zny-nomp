/*
 * Build a health/readiness summary from the aggregated stats object. Pure and
 * defensive so it can be unit-tested and feed a container/orchestrator probe.
 *
 * "ok" means the stats loop has produced a recent snapshot (the portal is
 * gathering data); "degraded" means no snapshot yet or a stale one (e.g. Redis
 * or the stats cycle is wedged). Served at /api/health.
 *
 * "payments" has, for each coin, the unix time its payment run last came to its
 * end, whether or not anybody was to be paid. A run that failed, or that could
 * not pay for want of funds, does not count.
 */
export function buildHealth(stats, nowMs, uptimeSec, maxStatsAgeSec) {
    stats = stats || {};
    const pools = stats.pools ? Object.keys(stats.pools).length : 0;
    const snapshotTime = typeof stats.time === 'number' ? stats.time : null; // unix seconds
    const nowSec = Math.round(nowMs / 1000);
    const statsAge =
        snapshotTime != null ? Math.max(0, nowSec - snapshotTime) : null;
    const healthy = statsAge != null && statsAge <= (maxStatsAgeSec || 900);
    const payments = {};
    for (const [coin, pool] of Object.entries(stats.pools || {})) {
        const run = Number(pool?.poolStats?.lastPaymentRun);
        if (run > 0) payments[coin] = Math.round(run / 1000);
    }
    return {
        status: healthy ? 'ok' : 'degraded',
        uptimeSeconds: Math.round(uptimeSec || 0),
        pools: pools,
        statsAgeSeconds: statsAge,
        payments,
        time: nowSec
    };
}
