import stats from './stats.js';
import { createRedisClient } from './redisUtil.js';
import { parsePriceHash } from './priceProviders.js';
import { renderMetrics } from './metrics.js';
import { buildHealth } from './health.js';

export default function (logger, portalConfig, poolConfigs) {
    var _this = this;

    var portalStats = (this.stats = new stats(
        logger,
        portalConfig,
        poolConfigs
    ));

    this.liveStatConnections = {};

    // Read-only client for the price feed the priceFeed worker publishes to
    // Redis (priceFeed:prices / priceFeed:lastUpdated). Empty until enabled.
    var priceClient = createRedisClient(portalConfig.redis, function (err) {
        logger.error('API', 'prices', 'Redis error: ' + (err && err.message));
    });

    this.getPrices = function (callback) {
        priceClient
            .hGetAll('priceFeed:prices')
            .then(function (raw) {
                var prices = parsePriceHash(raw);
                return priceClient
                    .get('priceFeed:lastUpdated')
                    .then(function (ts) {
                        callback({
                            updated: ts ? parseInt(ts, 10) : null,
                            count: Object.keys(prices).length,
                            prices: prices
                        });
                    });
            })
            .catch(function (err) {
                logger.error(
                    'API',
                    'prices',
                    'Redis read failed: ' + (err && err.message)
                );
                callback({ error: 'price data unavailable' });
            });
    };

    this.handleApiRequest = function (req, res, next) {
        switch (req.params.method) {
            case 'stats':
                res.header('Content-Type', 'application/json');
                res.end(portalStats.statsString);
                return;
            case 'pool_stats':
                res.header('Content-Type', 'application/json');
                res.end(JSON.stringify(portalStats.statPoolHistory));
                return;
            case 'prices':
                res.header('Content-Type', 'application/json');
                _this.getPrices(function (data) {
                    res.end(JSON.stringify(data));
                });
                return;
            case 'metrics':
                res.header('Content-Type', 'text/plain; version=0.0.4');
                res.end(renderMetrics(portalStats.stats));
                return;
            case 'health': {
                var statsInterval =
                    portalConfig.website &&
                    portalConfig.website.stats &&
                    portalConfig.website.stats.updateInterval;
                var health = buildHealth(
                    portalStats.stats,
                    Date.now(),
                    process.uptime(),
                    statsInterval ? statsInterval * 3 : 900
                );
                res.header('Content-Type', 'application/json');
                res.status(health.status === 'ok' ? 200 : 503);
                res.end(JSON.stringify(health));
                return;
            }
            case 'blocks':
            case 'getblocksstats':
                portalStats.getBlocks(function (data) {
                    res.header('Content-Type', 'application/json');
                    res.end(JSON.stringify(data));
                });
                break;
            case 'payments':
                var poolBlocks = [];
                for (var pool in portalStats.stats.pools) {
                    poolBlocks.push({
                        name: pool,
                        pending: portalStats.stats.pools[pool].pending,
                        payments: portalStats.stats.pools[pool].payments
                    });
                }
                res.header('Content-Type', 'application/json');
                res.end(JSON.stringify(poolBlocks));
                return;
            case 'worker_stats':
                res.header('Content-Type', 'application/json');
                if (req.url.indexOf('?') > 0) {
                    var url_parms = req.url.split('?');
                    if (url_parms.length > 0) {
                        var history = {};
                        var workers = {};
                        // make sure it is just the miners address
                        var address = url_parms[1].split('.')[0];
                        //res.end(portalStats.getWorkerStats(address));
                        // nothing else: an empty one was everyone's, and
                        // Redis reads *, ? and [ as a pattern
                        if (/^[\w:-]+$/.test(address)) {
                            // get miners balance along with worker balances
                            portalStats.getBalanceByAddress(
                                address,
                                function (balances) {
                                    // get current round share total
                                    portalStats.getTotalSharesByAddress(
                                        address,
                                        function (shares) {
                                            var totalHash = parseFloat(0.0);
                                            var totalShares = shares;
                                            var networkHash = 0;
                                            for (var h in portalStats.statHistory) {
                                                for (var pool in portalStats
                                                    .statHistory[h].pools) {
                                                    for (var w in portalStats
                                                        .statHistory[h].pools[
                                                        pool
                                                    ].workers) {
                                                        if (
                                                            w.startsWith(
                                                                address
                                                            )
                                                        ) {
                                                            if (
                                                                history[w] ==
                                                                null
                                                            ) {
                                                                history[w] = [];
                                                            }
                                                            if (
                                                                portalStats
                                                                    .statHistory[
                                                                    h
                                                                ].pools[pool]
                                                                    .workers[w]
                                                                    .hashrate
                                                            ) {
                                                                history[w].push(
                                                                    {
                                                                        time: portalStats
                                                                            .statHistory[
                                                                            h
                                                                        ].time,
                                                                        hashrate:
                                                                            portalStats
                                                                                .statHistory[
                                                                                h
                                                                            ]
                                                                                .pools[
                                                                                pool
                                                                            ]
                                                                                .workers[
                                                                                w
                                                                            ]
                                                                                .hashrate
                                                                    }
                                                                );
                                                            }
                                                        }
                                                    }
                                                    // order check...
                                                    //console.log(portalStats.statHistory[h].time);
                                                }
                                            }
                                            for (var pool in portalStats.stats
                                                .pools) {
                                                for (var w in portalStats.stats
                                                    .pools[pool].workers) {
                                                    if (w.startsWith(address)) {
                                                        workers[w] =
                                                            portalStats.stats.pools[
                                                                pool
                                                            ].workers[w];
                                                        for (var b in balances.balances) {
                                                            if (
                                                                w ==
                                                                balances
                                                                    .balances[b]
                                                                    .worker
                                                            ) {
                                                                workers[
                                                                    w
                                                                ].paid =
                                                                    balances.balances[
                                                                        b
                                                                    ].paid;
                                                                workers[
                                                                    w
                                                                ].balance =
                                                                    balances.balances[
                                                                        b
                                                                    ].balance;
                                                            }
                                                        }
                                                        workers[w].balance =
                                                            workers[w]
                                                                .balance || 0;
                                                        workers[w].paid =
                                                            workers[w].paid ||
                                                            0;
                                                        totalHash +=
                                                            portalStats.stats
                                                                .pools[pool]
                                                                .workers[w]
                                                                .hashrate;
                                                        networkHash =
                                                            portalStats.stats
                                                                .pools[pool]
                                                                .poolStats
                                                                .networkHash;
                                                    }
                                                }
                                            }
                                            res.end(
                                                JSON.stringify({
                                                    miner: address,
                                                    totalHash: totalHash,
                                                    totalShares: totalShares,
                                                    networkHash: networkHash,
                                                    // its older name
                                                    networkSols: networkHash,
                                                    immature:
                                                        balances.totalImmature,
                                                    balance: balances.totalHeld,
                                                    paid: balances.totalPaid,
                                                    workers: workers,
                                                    history: history
                                                })
                                            );
                                        }
                                    );
                                }
                            );
                        } else {
                            res.end(JSON.stringify({ result: 'error' }));
                        }
                    } else {
                        res.end(JSON.stringify({ result: 'error' }));
                    }
                } else {
                    res.end(JSON.stringify({ result: 'error' }));
                }
                return;
            case 'live_stats':
                res.writeHead(200, {
                    'Content-Type': 'text/event-stream',
                    'Cache-Control': 'no-cache',
                    Connection: 'keep-alive'
                });
                res.write('\n');
                var uid = Math.random().toString();
                _this.liveStatConnections[uid] = res;
                res.flush();
                req.on('close', function () {
                    delete _this.liveStatConnections[uid];
                });
                return;
            default:
                next();
        }
    };

    this.handleAdminApiRequest = function (req, res, next) {
        switch (req.params.method) {
            case 'pools': {
                res.end(JSON.stringify({ result: poolConfigs }));
                return;
            }
            default:
                next();
        }
    };
}
