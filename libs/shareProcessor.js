import * as StratumUtil from 'stratum-pool/lib/util.js';
import { createRedisClient, execCommands } from './redisUtil.js';

// Redis keeps the worker suffix, but the wallet pays the miner. The
// legacy 40-character mining key must decode to exactly 20 bytes.
export function payoutAddress(worker, poolAddress) {
    try {
        const address = worker.split('.')[0].trim();
        if (address.length !== 40) return address || null;
        if (!/^[0-9a-f]{40}$/i.test(address)) return null;
        // addressFromEx copies only one version byte. The Base58 decoder
        // used here rejects addresses with a longer prefix.
        StratumUtil.addressToScript(undefined, poolAddress);
        return StratumUtil.addressFromEx(poolAddress, address) || null;
    } catch {
        return null;
    }
}

// HGETALL on a missing key can yield null (old client) or an empty
// object. A block that pays keeps waiting in pending then; an orphaned or
// kicked one goes on, as it has nothing to give back. Pair the two replies
// by index before filtering so a later block never uses the missing block's
// shares or time.
export function roundsWithShares(rounds, shares, times, limit, onMissing) {
    let paying = 0;
    return rounds.filter((round, i) => {
        const missing = !shares[i] || !Object.keys(shares[i]).length;
        if (
            missing &&
            round.category !== 'orphan' &&
            round.category !== 'kicked'
        ) {
            onMissing(round);
            return false;
        }
        round.workerShares = shares[i] || {};
        round.workerTimes = times[i];
        if (round.category === 'generate' && ++paying > limit)
            round.category = 'immature';
        return true;
    });
}

export default function (logger, poolConfig, connect = createRedisClient) {
    var redisConfig = poolConfig.redis;
    var coin = poolConfig.coin.name;

    var forkId = process.env.forkId;
    var logSystem = 'Pool';
    var logComponent = coin;
    var logSubCat = 'Thread ' + (parseInt(forkId) + 1);

    var connection = connect(redisConfig, function (err) {
        logger.error(
            logSystem,
            logComponent,
            logSubCat,
            'Redis client had an error: ' + JSON.stringify(err.message)
        );
    });
    connection.on('ready', function () {
        logger.debug(
            logSystem,
            logComponent,
            logSubCat,
            'Share processing setup with redis (' +
                redisConfig.host +
                ':' +
                redisConfig.port +
                ')'
        );
    });
    connection.on('end', function () {
        logger.error(
            logSystem,
            logComponent,
            logSubCat,
            'Connection to redis database has been ended'
        );
    });
    connection
        .info()
        .then(function (response) {
            var parts = response.split('\r\n');
            var version;
            var versionString;
            for (var i = 0; i < parts.length; i++) {
                if (parts[i].indexOf(':') !== -1) {
                    var valParts = parts[i].split(':');
                    if (valParts[0] === 'redis_version') {
                        versionString = valParts[1];
                        version = parseFloat(versionString);
                        break;
                    }
                }
            }
            if (!version) {
                logger.error(
                    logSystem,
                    logComponent,
                    logSubCat,
                    'Could not detect redis version - but be super old or broken'
                );
            } else if (version < 2.6) {
                logger.error(
                    logSystem,
                    logComponent,
                    logSubCat,
                    "You're using redis version " +
                        versionString +
                        ' the minimum required version is 2.6. Follow the damn usage instructions...'
                );
            }
        })
        .catch(function () {
            logger.error(
                logSystem,
                logComponent,
                logSubCat,
                'Redis version check failed'
            );
        });

    this.handleShare = function (isValidShare, isValidBlock, shareData) {
        var redisCommands = [];

        if (isValidShare) {
            redisCommands.push([
                'hincrbyfloat',
                coin + ':shares:roundCurrent',
                shareData.worker,
                shareData.difficulty
            ]);
            redisCommands.push(['hincrby', coin + ':stats', 'validShares', 1]);
        } else {
            redisCommands.push([
                'hincrby',
                coin + ':stats',
                'invalidShares',
                1
            ]);
        }

        /* Stores share diff, worker, and unique value with a score that is the timestamp. Unique value ensures it
           doesn't overwrite an existing entry, and timestamp as score lets us query shares from last X minutes to
           generate hashrate for each worker and pool. */
        var dateNow = Date.now();
        var hashrateData = [
            isValidShare ? shareData.difficulty : -shareData.difficulty,
            shareData.worker,
            dateNow
        ];
        redisCommands.push([
            'zadd',
            coin + ':hashrate',
            (dateNow / 1000) | 0,
            hashrateData.join(':')
        ]);

        if (isValidBlock) {
            // roundCurrent is created by the valid-share hincrbyfloat above (a
            // block share is always a valid share), so renaming it within this
            // same MULTI is safe. Two solutions of one height are common where
            // blocks are easy, and only one of them pays: RENAMENX keeps the
            // round that the first one closed, and the shares since then count
            // for the next round. A RENAME here threw the first round away.
            redisCommands.push([
                'renamenx',
                coin + ':shares:roundCurrent',
                coin + ':shares:round' + shareData.height
            ]);
            // A separate EXISTS can race another host and even let a later
            // share overtake this block. Like the old pools, move both in
            // one MULTI. A missing time hash only fails that one RENAMENX.
            redisCommands.push([
                'renamenx',
                coin + ':shares:timesCurrent',
                coin + ':shares:times' + shareData.height
            ]);
            redisCommands.push([
                'sadd',
                coin + ':blocksPending',
                [
                    shareData.blockHash,
                    shareData.txHash,
                    shareData.height,
                    shareData.worker,
                    dateNow
                ].join(':')
            ]);
            redisCommands.push(['hincrby', coin + ':stats', 'validBlocks', 1]);
        } else if (shareData.blockHash) {
            redisCommands.push([
                'hincrby',
                coin + ':stats',
                'invalidBlocks',
                1
            ]);
        }

        var logMultiError = function (err) {
            var detail = (err && err.message) || String(err);
            // node-redis throws an aggregate when some MULTI commands fail; name
            // the offending command(s) instead of the opaque "N commands failed".
            if (err && Array.isArray(err.errorIndexes)) {
                const failures = err.errorIndexes.filter(function (i) {
                    const cmd = redisCommands[i];
                    return !(
                        cmd?.[0] === 'renamenx' &&
                        cmd[1] === coin + ':shares:timesCurrent' &&
                        err.replies?.[i]?.message === 'ERR no such key'
                    );
                });
                if (!failures.length && err.errorIndexes.length) return;
                detail +=
                    ' [' +
                    failures
                        .map(function (i) {
                            var cmd = redisCommands[i]
                                ? redisCommands[i].join(' ')
                                : 'cmd#' + i;
                            var reply = err.replies && err.replies[i];
                            return (
                                cmd +
                                ' -> ' +
                                ((reply && reply.message) || reply)
                            );
                        })
                        .join('; ') +
                    ']';
            }
            logger.error(
                logSystem,
                logComponent,
                logSubCat,
                'Error with share processor multi ' + detail
            );
        };

        return execCommands(connection, redisCommands).catch(logMultiError);
    };
}
