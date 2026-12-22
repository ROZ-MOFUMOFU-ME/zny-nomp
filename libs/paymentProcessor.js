import request from 'axios';
import { createRedisClient, execCommands } from './redisUtil.js';
import { payoutAddress, roundsWithShares } from './shareProcessor.js';
import async from 'async';
import os from 'os';
import paymentSending from './paymentSending.cjs';
import * as Stratum from 'stratum-pool';
import currentPools from './currentPools.js';

export default function (logger) {
    var poolConfigs = currentPools();

    var enabledPools = [];

    Object.keys(poolConfigs).forEach(function (coin) {
        var poolOptions = poolConfigs[coin];
        if (
            poolOptions.paymentProcessing &&
            poolOptions.paymentProcessing.enabled
        )
            enabledPools.push(coin);
    });

    async.filter(
        enabledPools,
        function (coin, callback) {
            SetupForPool(logger, poolConfigs[coin], function (setupResults) {
                callback(null, setupResults);
            });
        },
        function (err, results) {
            results.forEach(function (coin) {
                var poolOptions = poolConfigs[coin];
                var processingConfig = poolOptions.paymentProcessing;
                var logSystem = 'Payments';
                var logComponent = coin;

                logger.debug(
                    logSystem,
                    logComponent,
                    'Payment processing setup with daemon (' +
                        processingConfig.daemon.user +
                        '@' +
                        processingConfig.daemon.host +
                        ':' +
                        processingConfig.daemon.port +
                        ') and redis (' +
                        poolOptions.redis.host +
                        ':' +
                        poolOptions.redis.port +
                        ')'
                );
            });
        }
    );
}

function SetupForPool(logger, poolOptions, setupFinished) {
    var coin = poolOptions.coin.name;
    var processingConfig = poolOptions.paymentProcessing;

    var logSystem = 'Payments';
    var logComponent = coin;

    // default tx fee
    var txFee = 1000;

    var opidCount = 0;
    var opids = [];

    // zcash team recommends 10 confirmations for safety from orphaned blocks
    var minConfShield = Math.max(processingConfig.minConf || 10, 1); // Don't allow 0 conf transactions.
    var minConfPayout = Math.max(processingConfig.minConf || 10, 1);
    if (minConfPayout < 3) {
        logger.warning(
            logSystem,
            logComponent,
            logComponent + ' minConf of 3 is recommended.'
        );
    }

    // minimum paymentInterval of 60 seconds
    var paymentIntervalSecs = Math.max(
        processingConfig.paymentInterval || 120,
        30
    );
    if (parseInt(processingConfig.paymentInterval) < 120) {
        logger.warning(
            logSystem,
            logComponent,
            ' minimum paymentInterval of 120 seconds recommended.'
        );
    }

    var maxBlocksPerPayment = Math.max(
        processingConfig.maxBlocksPerPayment || 3,
        1
    );

    // pplnt - pay per last N time shares
    var pplntEnabled = processingConfig.paymentMode === 'pplnt' || false;
    var pplntTimeQualify = processingConfig.pplnt || 0.51; // 51%

    var getMarketStats = poolOptions.coin.getMarketStats === true;
    var requireShielding = poolOptions.coin.requireShielding === true;
    // whether this coin's payments expire: the node says it, see txExpiry(). Set once, by the setup that went well.
    var txExpires;
    var fee = parseFloat(poolOptions.coin.txfee) || parseFloat(0.0004);
    var maxUnshieldAmount = processingConfig.maxUnshieldAmount || 100.0;
    logger.debug(
        logSystem,
        logComponent,
        'maxUnshieldAmount: ' + maxUnshieldAmount
    );

    logger.debug(
        logSystem,
        logComponent,
        logComponent + ' requireShielding: ' + requireShielding
    );
    logger.debug(
        logSystem,
        logComponent,
        logComponent + ' minConf: ' + minConfShield
    );
    logger.debug(
        logSystem,
        logComponent,
        logComponent + ' payments txfee reserve: ' + fee
    );
    logger.debug(
        logSystem,
        logComponent,
        logComponent + ' maxBlocksPerPayment: ' + maxBlocksPerPayment
    );
    logger.debug(
        logSystem,
        logComponent,
        logComponent +
            ' PPLNT: ' +
            pplntEnabled +
            ', time period: ' +
            pplntTimeQualify
    );

    var daemon = new Stratum.daemon.interface(
        [processingConfig.daemon],
        function (severity, message) {
            logger[severity](logSystem, logComponent, message);
        }
    );
    var redisClient = createRedisClient(poolOptions.redis, function (err) {
        logger.error(
            logSystem,
            logComponent,
            'Redis client had an error: ' + JSON.stringify(err.message)
        );
    });

    var magnitude;
    var minPaymentSatoshis;
    var coinPrecision;

    var paymentInterval;
    // the note of the payment that is on its way (libs/paymentSending.cjs); made when the setup knows txExpires
    var sending;
    var makeSending = function () {
        return paymentSending({
            coin: coin,
            node:
                os.hostname() +
                ' ' +
                processingConfig.daemon.host +
                ':' +
                processingConfig.daemon.port,
            expires: txExpires,
            ask: function (method, params) {
                return new Promise(function (resolve, reject) {
                    daemon.cmd(
                        method,
                        params,
                        function (result) {
                            var error = result.error;
                            if (!error) return resolve(result.response);
                            reject(
                                Object.assign(
                                    new Error(
                                        method +
                                            ': ' +
                                            (error.message ||
                                                JSON.stringify(error))
                                    ),
                                    { code: error.code, type: error.type }
                                )
                            );
                        },
                        true
                    );
                });
            },
            redis: function (script, keys, args) {
                return redisClient.eval(script, {
                    keys: keys,
                    arguments: args
                });
            },
            // with Sentinel a standby takes the place of this Redis by itself: no payment before it has the note
            standby: Boolean(poolOptions.redis.sentinel),
            log: function (severity, text) {
                logger[severity](logSystem, logComponent, text);
            }
        });
    };

    function validateAddress(callback) {
        var cmd = 'validateaddress';
        if (poolOptions.BTCover17) cmd = 'getaddressinfo';
        if (poolOptions.address != false) {
            daemon.cmd(
                cmd,
                [poolOptions.address],
                function (result) {
                    if (result.error) {
                        logger.error(
                            logSystem,
                            logComponent,
                            'Error with payment processing daemon ' +
                                JSON.stringify(result.error)
                        );
                        callback(true);
                    } else if (!result.response || !result.response.ismine) {
                        logger.error(
                            logSystem,
                            logComponent,
                            'Daemon does not own pool address - payment processing can not be done with this daemon, ' +
                                JSON.stringify(result.response)
                        );
                        callback(true);
                    } else {
                        callback();
                    }
                },
                true
            );
        } else callback();
    }
    function validateTAddress(callback) {
        daemon.cmd(
            'validateaddress',
            [poolOptions.tAddress],
            function (result) {
                if (result.error) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Error with payment processing daemon ' +
                            JSON.stringify(result.error)
                    );
                    callback(true);
                } else if (!result.response || !result.response.ismine) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Daemon does not own pool address - payment processing can not be done with this daemon, ' +
                            JSON.stringify(result.response)
                    );
                    callback(true);
                } else {
                    callback();
                }
            },
            true
        );
    }
    function validateZAddress(callback) {
        daemon.cmd(
            'z_validateaddress',
            [poolOptions.zAddress],
            function (result) {
                if (result.error) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Error with payment processing daemon ' +
                            JSON.stringify(result.error)
                    );
                    callback(true);
                } else if (!result.response || !result.response.ismine) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Daemon does not own pool address - payment processing can not be done with this daemon, ' +
                            JSON.stringify(result.response)
                    );
                    callback(true);
                } else {
                    callback();
                }
            },
            true
        );
    }
    function getBalance(callback) {
        daemon.cmd(
            'getbalance',
            [],
            function (result) {
                if (result.error) {
                    return callback(true);
                }
                try {
                    var d = result.data
                        .split('result":')[1]
                        .split(',')[0]
                        .split('.')[1];
                    magnitude = parseInt('10' + new Array(d.length).join('0'));
                    minPaymentSatoshis = parseInt(
                        processingConfig.minimumPayment * magnitude
                    );
                    coinPrecision = magnitude.toString().length - 1;
                } catch (e) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Error detecting number of satoshis in a coin, cannot do payment processing. Tried parsing: ' +
                            result.data
                    );
                    return callback(true);
                }
                callback();
            },
            true,
            true
        );
    }

    /* Do this coin's payments expire? A node of the Zcash family names its network upgrades, and since Overwinter every
       transaction that its wallet makes has a height at which it ends: a payment that no block took by then never arrives.
       The other nodes know no upgrades, and what their wallets send stays good. The node is asked, not the settings: to take
       the one kind for the other is what the payment guard cannot make up for.
       The answer goes to the callback ({ expires }), and nowhere else: a setup that failed is done again, and what
       the node says late to the first one must not change what the second one found. */
    function txExpiry(callback) {
        daemon.cmd(
            'getblockchaininfo',
            [],
            function (result) {
                if (result.error && result.error.code === -32601) {
                    // an old node that does not know the question knows no upgrades either
                    return callback(null, { expires: false });
                }
                if (result.error || !result.response) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Error with payment processing daemon ' +
                            JSON.stringify(result.error)
                    );
                    return callback(true);
                }
                var upgrades = result.response.upgrades;
                callback(null, {
                    expires:
                        Boolean(upgrades) &&
                        typeof upgrades === 'object' &&
                        Object.keys(upgrades).some(function (id) {
                            return (
                                upgrades[id] &&
                                upgrades[id].name === 'Overwinter'
                            );
                        })
                });
            },
            true
        );
    }

    function asyncComplete(err, results) {
        if (err) {
            // the node may still be loading: again, until it is there
            setTimeout(setup, 60000);
            return;
        }
        if (paymentInterval) {
            //clearInterval(paymentInterval);
            clearTimeout(paymentInterval);
        }
        if (!sending) {
            // txExpiry is the last one of the setup
            txExpires = results[results.length - 1].expires;
            sending = makeSending();
            logger.debug(
                logSystem,
                logComponent,
                logComponent + ' payments expire: ' + txExpires
            );
        }
        paymentInterval = setTimeout(
            processPayments,
            paymentIntervalSecs * 1000
        );
        //paymentInterval = setInterval(processPayments, paymentIntervalSecs * 1000);
        //setTimeout(processPayments, 100);
        setupFinished(true);
    }

    function setup() {
        if (requireShielding === true) {
            async.parallel(
                [
                    validateAddress,
                    validateTAddress,
                    validateZAddress,
                    getBalance,
                    txExpiry
                ],
                asyncComplete
            );
        } else {
            async.parallel(
                [validateAddress, getBalance, txExpiry],
                asyncComplete
            );
        }
    }
    setup();

    //get t_address coinbalance
    function listUnspent(addr, notAddr, minConf, displayBool, callback) {
        if (addr !== null) {
            var args = [minConf, 99999999, [addr]];
        } else {
            addr = 'Payout wallet';
            var args = [minConf, 99999999];
        }
        daemon.cmd('listunspent', args, function (result) {
            if (!result || result.error || result[0].error) {
                logger.error(
                    logSystem,
                    logComponent,
                    'Error with RPC call listunspent ' +
                        addr +
                        ' ' +
                        JSON.stringify(result[0].error)
                );
                callback(true);
            } else {
                var tBalance = parseFloat(0);
                if (
                    result[0].response != null &&
                    result[0].response.length > 0
                ) {
                    for (
                        var i = 0, len = result[0].response.length;
                        i < len;
                        i++
                    ) {
                        if (
                            result[0].response[i].address &&
                            result[0].response[i].address !== notAddr
                        ) {
                            tBalance += parseFloat(
                                result[0].response[i].amount || 0
                            );
                        }
                    }
                    tBalance = coinsRound(tBalance);
                }
                if (displayBool === true) {
                    logger.special(
                        logSystem,
                        logComponent,
                        addr + ' balance of ' + tBalance
                    );
                }
                callback(null, coinsToSatoshies(tBalance), minConf);
            }
        });
    }

    // get z_address coinbalance
    function listUnspentZ(addr, minConf, displayBool, callback) {
        daemon.cmd('z_getbalance', [addr, minConf], function (result) {
            if (!result || result.error || result[0].error) {
                logger.error(
                    logSystem,
                    logComponent,
                    'Error with RPC call z_getbalance ' +
                        addr +
                        ' ' +
                        JSON.stringify(result[0].error)
                );
                callback = function () {};
                callback(true);
            } else {
                var zBalance = parseFloat(0);
                if (result[0].response != null) {
                    zBalance = coinsRound(result[0].response);
                }
                if (displayBool === true) {
                    logger.special(
                        logSystem,
                        logComponent,
                        addr.substring(0, 14) +
                            '...' +
                            addr.substring(addr.length - 14) +
                            ' balance: ' +
                            zBalance.toFixed(8)
                    );
                }
                callback(null, coinsToSatoshies(zBalance), minConf);
            }
        });
    }

    //send t_address balance to z_address
    function sendTToZ(callback, tBalance, minConf) {
        if (callback === true) return;
        // `x === NaN` is ALWAYS false in JS, so the old guard never fired and a
        // non-finite balance (daemon answering RPC with -28 "Rescanning..." so the
        // balance never resolves) reached z_sendmany as amount=NaN -> daemon -3
        // "Amount is not a number". Guard for any non-finite balance and skip.
        if (typeof tBalance !== 'number' || !isFinite(tBalance)) {
            logger.error(
                logSystem,
                logComponent,
                'tBalance is not a finite number (' +
                    tBalance +
                    ') for sendTToZ - skipping (daemon warming up / rescanning?)'
            );
            return;
        }
        if (tBalance - txFee <= 0) return;

        // do not allow more than a single z_sendmany operation at a time
        if (opidCount > 0) {
            logger.warning(
                logSystem,
                logComponent,
                'sendTToZ is waiting, too many z_sendmany operations already in progress.'
            );
            return;
        }

        var amount = satoshisToCoins(tBalance - txFee);
        var params = [
            poolOptions.address,
            [{ address: poolOptions.zAddress, amount: amount }],
            minConf,
            satoshisToCoins(txFee)
        ];
        daemon.cmd('z_sendmany', params, function (result) {
            //Check if payments failed because wallet doesn't have enough coins to pay for tx fees
            if (
                !result ||
                result.error ||
                result[0].error ||
                !result[0].response
            ) {
                logger.error(
                    logSystem,
                    logComponent,
                    'Error trying to shield balance ' +
                        amount +
                        ' ' +
                        JSON.stringify(result[0].error)
                );
                callback = function () {};
                callback(true);
            } else {
                var opid = result.response || result[0].response;
                opidCount++;
                opids.push(opid);
                logger.special(
                    logSystem,
                    logComponent,
                    'Shield balance ' + amount + ' ' + opid
                );
                callback = function () {};
                callback(null);
            }
        });
    }

    // send z_address balance to t_address
    function sendZToT(callback, zBalance, minConf) {
        if (callback === true) return;
        // Same broken `=== NaN` guard: a non-finite z balance (daemon rescanning
        // -> RPC -28) reached z_sendmany as amount=NaN. Guard properly and skip.
        if (typeof zBalance !== 'number' || !isFinite(zBalance)) {
            logger.error(
                logSystem,
                logComponent,
                'zBalance is not a finite number (' +
                    zBalance +
                    ') for sendZToT - skipping (daemon warming up / rescanning?)'
            );
            return;
        }
        if (zBalance - txFee <= 0) return;

        // do not allow more than a single z_sendmany operation at a time
        if (opidCount > 0) {
            logger.warning(
                logSystem,
                logComponent,
                'sendZToT is waiting, too many z_sendmany operations already in progress.'
            );
            return;
        }

        var amount = satoshisToCoins(zBalance - txFee);
        // unshield no more than 100 KOTO at a time
        if (amount > maxUnshieldAmount) amount = maxUnshieldAmount;

        var params = [
            poolOptions.zAddress,
            [{ address: poolOptions.tAddress, amount: amount }],
            minConf,
            satoshisToCoins(txFee)
        ];
        daemon.cmd('z_sendmany', params, function (result) {
            //Check if payments failed because wallet doesn't have enough coins to pay for tx fees
            if (
                !result ||
                result.error ||
                result[0].error ||
                !result[0].response
            ) {
                logger.error(
                    logSystem,
                    logComponent,
                    'Error trying to send z_address coin balance to payout t_address.' +
                        JSON.stringify(result[0].error)
                );
                callback = function () {};
                callback(true);
            } else {
                var opid = result.response || result[0].response;
                opidCount++;
                opids.push(opid);
                logger.special(
                    logSystem,
                    logComponent,
                    'Unshield funds for payout ' + amount + ' ' + opid
                );
                callback = function () {};
                callback(null);
            }
        });
    }

    function cacheMarketStats() {
        var marketStatsUpdate = [];
        var coin = logComponent.replace('_testnet', '').toLowerCase();
        if (coin == 'zen') coin = 'zencash';

        request(
            'https://api.coinmarketcap.com/v1/ticker/' + coin + '/',
            function (error, response, body) {
                if (error) {
                    logger.error(
                        logSystem,
                        logComponent,
                        'Error with http request to https://api.coinmarketcap.com/ ' +
                            JSON.stringify(error)
                    );
                    return;
                }
                if (response && response.statusCode) {
                    if (response.statusCode == 200) {
                        if (body) {
                            var data = JSON.parse(body);
                            if (data.length > 0) {
                                marketStatsUpdate.push([
                                    'hset',
                                    logComponent + ':stats',
                                    'coinmarketcap',
                                    JSON.stringify(data)
                                ]);
                                execCommands(
                                    redisClient,
                                    marketStatsUpdate
                                ).catch(function (err) {
                                    logger.error(
                                        logSystem,
                                        logComponent,
                                        'Error with redis during call to cacheMarketStats() ' +
                                            JSON.stringify(err.message)
                                    );
                                });
                            }
                        }
                    } else {
                        logger.error(
                            logSystem,
                            logComponent,
                            'Error, unexpected http status code during call to cacheMarketStats() ' +
                                JSON.stringify(response.statusCode)
                        );
                    }
                }
            }
        );
    }

    function cacheNetworkStats() {
        var params = null;
        daemon.cmd('getmininginfo', params, function (result) {
            if (
                !result ||
                result.error ||
                result[0].error ||
                !result[0].response
            ) {
                logger.error(
                    logSystem,
                    logComponent,
                    'Error with RPC call getmininginfo ' +
                        JSON.stringify(result[0].error)
                );
                return;
            }

            var coin = logComponent;
            var finalRedisCommands = [];

            if (result[0].response.blocks !== null) {
                finalRedisCommands.push([
                    'hset',
                    coin + ':stats',
                    'networkBlocks',
                    result[0].response.blocks
                ]);
            }
            if (
                result[0].response.difficulty !== null &&
                typeof result[0].response.difficulty == 'object'
            ) {
                finalRedisCommands.push([
                    'hset',
                    coin + ':stats',
                    'networkDiff',
                    result[0].response.difficulty['proof-of-work']
                ]);
            } else if (result[0].response.difficulty !== null) {
                finalRedisCommands.push([
                    'hset',
                    coin + ':stats',
                    'networkDiff',
                    result[0].response.difficulty
                ]);
            }
            const rate = result[0].response.networkhashps;
            if (rate != null) {
                // Old Bitzeny websites read only networkSols.
                finalRedisCommands.push(
                    ['hset', coin + ':stats', 'networkHash', rate],
                    ['hset', coin + ':stats', 'networkSols', rate]
                );
            }

            daemon.cmd(
                poolOptions.coin.getInfo ? 'getinfo' : 'getnetworkinfo',
                params,
                function (result) {
                    if (
                        !result ||
                        result.error ||
                        result[0].error ||
                        !result[0].response
                    ) {
                        logger.error(
                            logSystem,
                            logComponent,
                            'Error with RPC call getinfo or getnetworkinfo ' +
                                JSON.stringify(result[0].error)
                        );
                        return;
                    }

                    if (result[0].response.connections !== null) {
                        finalRedisCommands.push([
                            'hset',
                            coin + ':stats',
                            'networkConnections',
                            result[0].response.connections
                        ]);
                    }
                    if (result[0].response.version !== null) {
                        finalRedisCommands.push([
                            'hset',
                            coin + ':stats',
                            'networkVersion',
                            result[0].response.version
                        ]);
                    }
                    if (result[0].response.protocolversion !== null) {
                        finalRedisCommands.push([
                            'hset',
                            coin + ':stats',
                            'networkProtocolVersion',
                            result[0].response.protocolversion
                        ]);
                    }
                    if (
                        result[0].response.subversion !== null &&
                        result[0].response.subversion !== undefined
                    ) {
                        finalRedisCommands.push([
                            'hset',
                            coin + ':stats',
                            'networkSubVersion',
                            result[0].response.subversion
                        ]);
                    }
                    if (finalRedisCommands.length <= 0) return;

                    execCommands(redisClient, finalRedisCommands).catch(
                        function (error) {
                            logger.error(
                                logSystem,
                                logComponent,
                                'Error with redis during call to cacheNetworkStats() ' +
                                    JSON.stringify(error.message)
                            );
                        }
                    );
                }
            );
        });
    }

    // run shielding process every x minutes
    var shieldIntervalState = 0; // do not send ZtoT and TtoZ and same time, this results in operation failed!
    var shielding_interval =
        Math.max(parseInt(poolOptions.walletInterval || 1), 1) * 60 * 1000; // run every x minutes
    // shielding not required for some equihash coins
    if (requireShielding === true) {
        var shieldInterval = setInterval(function () {
            shieldIntervalState++;
            switch (shieldIntervalState) {
                case 1:
                    listUnspent(
                        poolOptions.address,
                        null,
                        minConfShield,
                        false,
                        sendTToZ
                    );
                    break;
                default:
                    listUnspentZ(
                        poolOptions.zAddress,
                        minConfShield,
                        false,
                        sendZToT
                    );
                    shieldIntervalState = 0;
                    break;
            }
        }, shielding_interval);
    }

    // network stats caching every 58 seconds
    var stats_interval = 58 * 1000;
    var statsInterval = setInterval(function () {
        // update network stats using coin daemon
        cacheNetworkStats();
    }, stats_interval);

    // market stats caching every 5 minutes
    if (getMarketStats === true) {
        var market_stats_interval = 300 * 1000;
        var marketStatsInterval = setInterval(function () {
            // update market stats using coinmarketcap
            cacheMarketStats();
        }, market_stats_interval);
    }

    // check operation statuses every 57 seconds
    var opid_interval = 57 * 1000;
    // shielding not required for some equihash coins
    if (requireShielding === true) {
        var checkOpids = function () {
            clearTimeout(opidTimeout);
            var checkOpIdSuccessAndGetResult = function (ops) {
                var batchRPC = [];
                // if there are no op-ids
                if (ops.length == 0) {
                    // and we think there is
                    if (opidCount !== 0) {
                        // clear them!
                        opidCount = 0;
                        opids = [];
                        logger.warning(
                            logSystem,
                            logComponent,
                            'Clearing operation ids due to empty result set.'
                        );
                    }
                }
                // loop through op-ids checking their status
                ops.forEach(function (op, i) {
                    // check operation id status
                    if (op.status == 'success' || op.status == 'failed') {
                        // clear operation id result
                        var opid_index = opids.indexOf(op.id);
                        if (opid_index > -1) {
                            // clear operation id count
                            batchRPC.push(['z_getoperationresult', [[op.id]]]);
                            opidCount--;
                            opids.splice(opid_index, 1);
                        }
                        // log status to console
                        if (op.status == 'failed') {
                            if (op.error) {
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Shielding operation failed ' +
                                        op.id +
                                        ' ' +
                                        op.error.code +
                                        ', ' +
                                        op.error.message
                                );
                            } else {
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Shielding operation failed ' + op.id
                                );
                            }
                        } else {
                            logger.special(
                                logSystem,
                                logComponent,
                                'Shielding operation success ' +
                                    op.id +
                                    '  txid: ' +
                                    op.result.txid
                            );
                        }
                    } else if (op.status == 'executing') {
                        logger.special(
                            logSystem,
                            logComponent,
                            'Shielding operation in progress ' + op.id
                        );
                    }
                });
                // if there are no completed operations
                if (batchRPC.length <= 0) {
                    opidTimeout = setTimeout(checkOpids, opid_interval);
                    return;
                }
                // clear results for completed operations
                daemon.batchCmd(batchRPC, function (error, results) {
                    if (error || !results) {
                        opidTimeout = setTimeout(checkOpids, opid_interval);
                        logger.error(
                            logSystem,
                            logComponent,
                            'Error with RPC call z_getoperationresult ' +
                                JSON.stringify(error)
                        );
                        return;
                    }
                    // check result execution_secs vs pool_config
                    results.forEach(function (result, i) {
                        if (
                            result.result[i] &&
                            parseFloat(result.result[i].execution_secs || 0) >
                                shielding_interval
                        ) {
                            logger.warning(
                                logSystem,
                                logComponent,
                                'Warning, walletInverval shorter than opid execution time of ' +
                                    result.result[i].execution_secs +
                                    ' secs.'
                            );
                        }
                    });
                    // keep checking operation ids
                    opidTimeout = setTimeout(checkOpids, opid_interval);
                });
            };
            // check for completed operation ids
            daemon.cmd(
                'z_getoperationstatus',
                null,
                function (result) {
                    var err = false;
                    if (result.error) {
                        err = true;
                        logger.error(
                            logSystem,
                            logComponent,
                            'Error with RPC call z_getoperationstatus ' +
                                JSON.stringify(result.error)
                        );
                    } else if (result.response) {
                        checkOpIdSuccessAndGetResult(result.response);
                    } else {
                        err = true;
                        logger.error(
                            logSystem,
                            logComponent,
                            'No response from z_getoperationstatus RPC call.'
                        );
                    }
                    if (err === true) {
                        opidTimeout = setTimeout(checkOpids, opid_interval);
                        if (opidCount !== 0) {
                            opidCount = 0;
                            opids = [];
                            logger.warning(
                                logSystem,
                                logComponent,
                                'Clearing operation ids due to RPC call errors.'
                            );
                        }
                    }
                },
                true,
                true
            );
        };
        var opidTimeout = setTimeout(checkOpids, opid_interval);
    }

    function roundTo(n, digits) {
        if (digits === undefined) {
            digits = 0;
        }
        var multiplicator = Math.pow(10, digits);
        n = parseFloat((n * multiplicator).toFixed(11));
        var test = Math.round(n) / multiplicator;
        return +test.toFixed(digits);
    }

    var satoshisToCoins = function (satoshis) {
        return roundTo(satoshis / magnitude, coinPrecision);
    };

    var coinsToSatoshies = function (coins) {
        return Math.round(coins * magnitude);
    };

    function coinsRound(number) {
        return roundTo(number, coinPrecision);
    }

    function checkForDuplicateBlockHeight(rounds, height) {
        var count = 0;
        for (var i = 0; i < rounds.length; i++) {
            if (rounds[i].height == height) count++;
        }
        return count > 1;
    }

    /* Deal with numbers in smallest possible units (satoshis) as much as possible. This greatly helps with accuracy
       when rounding and whatnot. When we are storing numbers for only humans to see, store in whole coin units. */

    // A block that is not on the chain now can come back: until this is true it
    // stays pending, with its shares.
    function isFinal(round, daemonHeight) {
        return daemonHeight - round.height >= 100;
    }

    // What the books get for a run, beside the record of a payment
    function booksOf(workers, rounds) {
        var totalPaid = parseFloat(0);

        var immatureUpdateCommands = [];
        var balanceUpdateCommands = [];
        var workerPayoutsCommand = [];

        // update worker paid/balance stats
        for (var w in workers) {
            var worker = workers[w];
            // update balances
            if ((worker.balanceChange || 0) !== 0) {
                balanceUpdateCommands.push([
                    'hincrbyfloat',
                    coin + ':balances',
                    w,
                    satoshisToCoins(worker.balanceChange)
                ]);
            }
            // update payouts (a debt takes off what was booked by hand for
            // the payment that made it)
            if ((worker.sent || 0) !== 0) {
                workerPayoutsCommand.push([
                    'hincrbyfloat',
                    coin + ':payouts',
                    w,
                    coinsRound(worker.sent)
                ]);
                totalPaid = coinsRound(totalPaid + worker.sent);
            }
            // update immature balances
            if ((worker.immature || 0) > 0) {
                immatureUpdateCommands.push([
                    'hset',
                    coin + ':immature',
                    w,
                    worker.immature
                ]);
            } else {
                immatureUpdateCommands.push(['hset', coin + ':immature', w, 0]);
            }
        }

        var movePendingCommands = [];
        var roundsToDelete = [];
        var orphanMergeCommands = [];

        var confirmsUpdate = [];
        var confirmsToDelete = [];

        var moveSharesToCurrent = function (r) {
            var workerShares = r.workerShares;
            if (workerShares != null) {
                logger.warning(
                    logSystem,
                    logComponent,
                    'Moving shares from orphaned block ' +
                        r.height +
                        ' to current round.'
                );
                Object.keys(workerShares).forEach(function (worker) {
                    orphanMergeCommands.push([
                        'hincrbyfloat',
                        coin + ':shares:roundCurrent',
                        worker,
                        workerShares[worker]
                    ]);
                });
            }
        };

        rounds.forEach(function (r) {
            switch (r.category) {
                case 'kicked':
                case 'orphan':
                    confirmsToDelete.push([
                        'hdel',
                        coin + ':blocksPendingConfirms',
                        r.blockHash
                    ]);
                    movePendingCommands.push([
                        'smove',
                        coin + ':blocksPending',
                        coin + ':blocksKicked',
                        r.serialized
                    ]);
                    if (r.canDeleteShares) {
                        moveSharesToCurrent(r);
                        roundsToDelete.push(coin + ':shares:round' + r.height);
                        roundsToDelete.push(coin + ':shares:times' + r.height);
                    }
                    return;
                case 'immature':
                    confirmsUpdate.push([
                        'hset',
                        coin + ':blocksPendingConfirms',
                        r.blockHash,
                        r.confirmations || 0
                    ]);
                    return;
                case 'generate':
                    confirmsToDelete.push([
                        'hdel',
                        coin + ':blocksPendingConfirms',
                        r.blockHash
                    ]);
                    movePendingCommands.push([
                        'smove',
                        coin + ':blocksPending',
                        coin + ':blocksConfirmed',
                        r.serialized
                    ]);
                    // the capped index of the newest confirmed
                    // blocks that stats reads
                    movePendingCommands.push(
                        [
                            'zadd',
                            coin + ':blocksConfirmedRecent',
                            parseInt(r.serialized.split(':')[2], 10) || 0,
                            r.serialized
                        ],
                        [
                            'zremrangebyrank',
                            coin + ':blocksConfirmedRecent',
                            0,
                            -51
                        ]
                    );
                    roundsToDelete.push(coin + ':shares:round' + r.height);
                    roundsToDelete.push(coin + ':shares:times' + r.height);
                    return;
            }
        });

        var finalRedisCommands = [];

        if (movePendingCommands.length > 0)
            finalRedisCommands = finalRedisCommands.concat(movePendingCommands);

        if (orphanMergeCommands.length > 0)
            finalRedisCommands = finalRedisCommands.concat(orphanMergeCommands);

        if (immatureUpdateCommands.length > 0)
            finalRedisCommands = finalRedisCommands.concat(
                immatureUpdateCommands
            );

        if (balanceUpdateCommands.length > 0)
            finalRedisCommands = finalRedisCommands.concat(
                balanceUpdateCommands
            );

        if (workerPayoutsCommand.length > 0)
            finalRedisCommands =
                finalRedisCommands.concat(workerPayoutsCommand);

        if (roundsToDelete.length > 0)
            finalRedisCommands.push(['del'].concat(roundsToDelete));

        if (confirmsUpdate.length > 0)
            finalRedisCommands = finalRedisCommands.concat(confirmsUpdate);

        if (confirmsToDelete.length > 0)
            finalRedisCommands = finalRedisCommands.concat(confirmsToDelete);

        if (totalPaid !== 0)
            finalRedisCommands.push([
                'hincrbyfloat',
                coin + ':stats',
                'totalPaid',
                totalPaid
            ]);

        return finalRedisCommands;
    }

    /*
     * Payments that the books call paid and that never went out. sendmany answers with a txid as soon as the wallet has made
     * the transaction, also when its own node then refuses to pass it on ("absurdly-high-fee": a fee over -maxtxfee, 0.1 coins
     * by default), and a node forgets a transaction that is in no block for two weeks. Nobody gets those coins. So at the end of
     * each run the node gets such transactions again, as they are: the same txid with the same inputs, nobody is paid twice.
     * Only those that are in the books: what becomes of a payment that is not there yet is for sending.settle().
     * Whatever fails here is logged, and the payments go on. Calls back with false when something did: then a payment of the
     * books may still not be out.
     */
    function sendAgain(done) {
        var over = false;
        var allOut = true;
        function end() {
            if (over) return;
            over = true;
            clearTimeout(limit);
            done(allOut);
        }
        function failed(what, result) {
            allOut = false;
            logger.error(
                logSystem,
                logComponent,
                'Could not look for payments that did not go out: ' +
                    what +
                    ' ' +
                    JSON.stringify(result && result.error)
            );
            end();
        }
        // a node that takes the question and never answers
        var limit = setTimeout(function () {
            failed('no answer for 60 seconds');
        }, 60000);

        function sendOne(txid, time, next) {
            // the books get a payment right after the wallet made it; the wallet's clock follows its peers, up to 70 minutes off
            execCommands(redisClient, [
                [
                    'zrangebyscore',
                    coin + ':payments',
                    (time - 7200) * 1000,
                    (time + 7200) * 1000
                ]
            ]).then(
                function (replies) {
                    if (over) return;
                    var entries = replies[0];
                    if (
                        !entries.some(function (entry) {
                            // the payment of this txid, not a record that has these letters somewhere
                            try {
                                return JSON.parse(entry).txid === txid;
                            } catch (e) {
                                return false;
                            }
                        })
                    ) {
                        logger.warning(
                            logSystem,
                            logComponent,
                            'The wallet has the transaction ' +
                                txid +
                                ', which is in no block and not in the books: it is left alone'
                        );
                        return next();
                    }
                    daemon.cmd(
                        'gettransaction',
                        [txid],
                        function (tx) {
                            if (over) return;
                            var t = tx && tx.response;
                            // all of it, or it is not looked at: the list of the transactions that are in conflict
                            // with it (every wallet here has it) tells whether the wallet still stands for it
                            if (
                                !t ||
                                t.txid !== txid ||
                                !t.hex ||
                                !Array.isArray(t.walletconflicts) ||
                                !Array.isArray(t.details) ||
                                !t.details.every(function (d) {
                                    return (
                                        d !== null &&
                                        typeof d === 'object' &&
                                        !Array.isArray(d)
                                    );
                                })
                            ) {
                                allOut = false;
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Payment ' +
                                        txid +
                                        ' is in no block, and the wallet does not show it: ' +
                                        JSON.stringify(tx && tx.error)
                                );
                                return next();
                            }
                            // a block came while the two lists were read
                            if (t.confirmations > 0) return next();
                            // Only one that the wallet still stands for. When another transaction has taken its coins
                            // (below 0, or in conflict), or somebody has given it up meanwhile, these miners may have
                            // been paid in another way already.
                            if (
                                t.confirmations !== 0 ||
                                t.walletconflicts.length > 0 ||
                                t.details.some(function (d) {
                                    return d.abandoned === true;
                                })
                            ) {
                                logger.warning(
                                    logSystem,
                                    logComponent,
                                    'Payment ' +
                                        txid +
                                        ' is in no block, and the wallet has given it up or has another transaction for its coins: it is left alone'
                                );
                                return next();
                            }
                            var pays = t.details.reduce(function (sum, d) {
                                return d.category === 'send'
                                    ? sum + Math.abs(d.amount)
                                    : sum;
                            }, 0);
                            // a high fee is what this is for, but not any fee
                            if (!(Math.abs(t.fee) <= pays * 0.01)) {
                                allOut = false;
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Payment ' +
                                        txid +
                                        ' is in no block, and its fee of ' +
                                        t.fee +
                                        ' is more than 1 % of the ' +
                                        pays +
                                        ' it pays: look at it'
                                );
                                return next();
                            }
                            // true: also with a fee over -maxtxfee
                            daemon.cmd(
                                'sendrawtransaction',
                                [t.hex, true],
                                function (sent) {
                                    if (!sent || sent.error) {
                                        allOut = false;
                                        logger.error(
                                            logSystem,
                                            logComponent,
                                            'Payment ' +
                                                txid +
                                                ' is in no block, and the node does not take it: ' +
                                                JSON.stringify(
                                                    sent && sent.error
                                                )
                                        );
                                    } else
                                        logger.special(
                                            logSystem,
                                            logComponent,
                                            'Sent again a payment that had not gone out; txid: ' +
                                                txid
                                        );
                                    if (!over) next();
                                },
                                true,
                                true
                            );
                        },
                        true,
                        true
                    );
                },
                function (error) {
                    if (!over)
                        failed('the payments in redis', {
                            error: String(error)
                        });
                }
            );
        }

        daemon.cmd(
            'getbestblockhash',
            [],
            function (tip) {
                if (over) return;
                if (!tip || tip.error || !tip.response)
                    return failed('getbestblockhash', tip);
                // since the newest block: only what is in no block
                daemon.cmd(
                    'listsinceblock',
                    [tip.response],
                    function (since) {
                        if (over) return;
                        if (
                            !since ||
                            since.error ||
                            !since.response ||
                            !Array.isArray(since.response.transactions)
                        )
                            return failed('listsinceblock', since);
                        daemon.cmd(
                            'getrawmempool',
                            [],
                            function (pool) {
                                if (over) return;
                                if (
                                    !pool ||
                                    pool.error ||
                                    !Array.isArray(pool.response)
                                )
                                    return failed('getrawmempool', pool);
                                var known = new Set(pool.response),
                                    missing = new Map();
                                since.response.transactions.forEach(
                                    function (t) {
                                        if (
                                            t.category === 'send' &&
                                            t.confirmations === 0 &&
                                            t.abandoned !== true &&
                                            !known.has(t.txid)
                                        )
                                            missing.set(t.txid, t.time);
                                    }
                                );
                                async.eachSeries(
                                    Array.from(missing),
                                    function (entry, next) {
                                        sendOne(entry[0], entry[1], next);
                                    },
                                    end
                                );
                            },
                            true,
                            true
                        );
                    },
                    true,
                    true
                );
            },
            true,
            true
        );
    }

    var processPayments = function () {
        var startPaymentProcess = Date.now();

        var timeSpentRPC = 0;
        var timeSpentRedis = 0;

        var startTimeRedis;
        var startTimeRPC;

        var startRedisTimer = function () {
            startTimeRedis = Date.now();
        };
        var endRedisTimer = function () {
            timeSpentRedis += Date.now() - startTimeRedis;
        };

        var startRPCTimer = function () {
            startTimeRPC = Date.now();
        };
        var endRPCTimer = function () {
            timeSpentRPC += Date.now() - startTimeRPC;
        };

        // how many payments the books had when this run read the balances
        var paymentsBefore;
        // the wallet has less than it owes: this run pays nobody
        var shortOfFunds = false;

        async.waterfall(
            [
                /*
                First - what became of the last payment, if its answer was lost. Nothing is paid until that is known.
            */
                function (callback) {
                    sending.settle().then(
                        function (settled) {
                            callback(settled ? null : true);
                        },
                        function (error) {
                            logger.error(
                                logSystem,
                                logComponent,
                                'No payments in this run: ' + error.message
                            );
                            callback(true);
                        }
                    );
                },
                /*
                Step 1 - build workers and rounds objects from redis
                         * removes duplicate block submissions from redis
            */
                function (callback) {
                    startRedisTimer();
                    redisClient
                        .multi()
                        .hGetAll(coin + ':balances')
                        .sMembers(coin + ':blocksPending')
                        .zCard(coin + ':payments')
                        .exec()
                        .then(
                            function (results) {
                                endRedisTimer();
                                paymentsBefore = results[2];
                                // build workers object from :balances
                                var workers = {};
                                for (var w in results[0]) {
                                    workers[w] = {
                                        balance: coinsToSatoshies(
                                            parseFloat(results[0][w])
                                        )
                                    };
                                }
                                // build rounds object from :blocksPending
                                var rounds = results[1].map(function (r) {
                                    var details = r.split(':');
                                    return {
                                        blockHash: details[0],
                                        txHash: details[1],
                                        height: details[2],
                                        minedby: details[3],
                                        time: details[4],
                                        duplicate: false,
                                        serialized: r
                                    };
                                });
                                /* sort rounds by block hieght to pay in order */
                                rounds.sort(function (a, b) {
                                    return a.height - b.height;
                                });
                                // find duplicate blocks by height
                                // this can happen when two or more solutions are submitted at the same block height
                                var duplicateFound = false;
                                for (var i = 0; i < rounds.length; i++) {
                                    if (
                                        checkForDuplicateBlockHeight(
                                            rounds,
                                            rounds[i].height
                                        ) === true
                                    ) {
                                        rounds[i].duplicate = true;
                                        duplicateFound = true;
                                    }
                                }
                                // handle duplicates if needed
                                if (duplicateFound) {
                                    var dups = rounds.filter(function (round) {
                                        return round.duplicate;
                                    });
                                    logger.warning(
                                        logSystem,
                                        logComponent,
                                        'Duplicate pending blocks found: ' +
                                            JSON.stringify(dups)
                                    );
                                    // attempt to find the invalid duplicates
                                    var rpcDupCheck = dups.map(function (r) {
                                        return ['getblock', [r.blockHash]];
                                    });
                                    // how far the daemon has come
                                    rpcDupCheck.unshift(['getblockcount', []]);
                                    startRPCTimer();
                                    daemon.batchCmd(
                                        rpcDupCheck,
                                        function (error, blocks) {
                                            endRPCTimer();
                                            if (error || !blocks) {
                                                logger.error(
                                                    logSystem,
                                                    logComponent,
                                                    'Error with duplicate block check rpc call getblock ' +
                                                        JSON.stringify(error)
                                                );
                                                // without it, no payment run came after this one
                                                callback(true);
                                                return;
                                            }
                                            var daemonHeight =
                                                blocks.shift().result;
                                            var waiting = 0;
                                            // look for the invalid duplicate block
                                            var validBlocks = {}; // hashtable for unique look up
                                            var invalidBlocks = []; // array for redis work
                                            blocks.forEach(function (block, i) {
                                                if (
                                                    !isFinal(
                                                        dups[i],
                                                        daemonHeight
                                                    )
                                                ) {
                                                    waiting++;
                                                    return;
                                                }
                                                if (block && block.result) {
                                                    // invalid duplicate submit blocks have negative confirmations
                                                    if (
                                                        block.result
                                                            .confirmations <= 0
                                                    ) {
                                                        logger.warning(
                                                            logSystem,
                                                            logComponent,
                                                            'Remove invalid duplicate block ' +
                                                                block.result
                                                                    .height +
                                                                ' > ' +
                                                                block.result
                                                                    .hash
                                                        );
                                                        // move from blocksPending to blocksDuplicate...
                                                        invalidBlocks.push([
                                                            'smove',
                                                            coin +
                                                                ':blocksPending',
                                                            coin +
                                                                ':blocksDuplicate',
                                                            dups[i].serialized
                                                        ]);
                                                    } else {
                                                        // block must be valid, make sure it is unique
                                                        if (
                                                            validBlocks.hasOwnProperty(
                                                                dups[i]
                                                                    .blockHash
                                                            )
                                                        ) {
                                                            // not unique duplicate block
                                                            logger.warning(
                                                                logSystem,
                                                                logComponent,
                                                                'Remove non-unique duplicate block ' +
                                                                    block.result
                                                                        .height +
                                                                    ' > ' +
                                                                    block.result
                                                                        .hash
                                                            );
                                                            // move from blocksPending to blocksDuplicate...
                                                            invalidBlocks.push([
                                                                'smove',
                                                                coin +
                                                                    ':blocksPending',
                                                                coin +
                                                                    ':blocksDuplicate',
                                                                dups[i]
                                                                    .serialized
                                                            ]);
                                                        } else {
                                                            // keep unique valid block
                                                            validBlocks[
                                                                dups[
                                                                    i
                                                                ].blockHash
                                                            ] =
                                                                dups[
                                                                    i
                                                                ].serialized;
                                                            logger.debug(
                                                                logSystem,
                                                                logComponent,
                                                                'Keep valid duplicate block ' +
                                                                    block.result
                                                                        .height +
                                                                    ' > ' +
                                                                    block.result
                                                                        .hash
                                                            );
                                                        }
                                                    }
                                                } else if (
                                                    block &&
                                                    block.error &&
                                                    block.error.code === -5
                                                ) {
                                                    // Block not found, move to blocksDuplicate
                                                    logger.warning(
                                                        logSystem,
                                                        logComponent,
                                                        'Remove invalid duplicate block: ' +
                                                            dups[i].blockHash
                                                    );
                                                    invalidBlocks.push([
                                                        'smove',
                                                        coin + ':blocksPending',
                                                        coin +
                                                            ':blocksDuplicate',
                                                        dups[i].serialized
                                                    ]);
                                                }
                                            });
                                            // no block of a height is on the chain: the first one goes
                                            // the way of every lost block, which gives the shares back
                                            dups.forEach(function (r) {
                                                var same = dups.filter(
                                                    function (d) {
                                                        return (
                                                            d.height ===
                                                            r.height
                                                        );
                                                    }
                                                );
                                                var lost = invalidBlocks.filter(
                                                    function (command) {
                                                        return same.some(
                                                            function (d) {
                                                                return (
                                                                    d.serialized ===
                                                                    command[3]
                                                                );
                                                            }
                                                        );
                                                    }
                                                );
                                                if (
                                                    same[0] === r &&
                                                    lost.length === same.length
                                                ) {
                                                    r.duplicate = false;
                                                    invalidBlocks.splice(
                                                        invalidBlocks.indexOf(
                                                            lost[0]
                                                        ),
                                                        1
                                                    );
                                                }
                                            });
                                            // filter out all duplicates to prevent double payments
                                            rounds = rounds.filter(
                                                function (round) {
                                                    return !round.duplicate;
                                                }
                                            );
                                            // if we detected the invalid duplicates, move them
                                            if (invalidBlocks.length > 0) {
                                                // move invalid duplicate blocks in redis
                                                startRedisTimer();
                                                execCommands(
                                                    redisClient,
                                                    invalidBlocks
                                                ).then(
                                                    function () {
                                                        endRedisTimer();
                                                        // continue payments normally
                                                        callback(
                                                            null,
                                                            workers,
                                                            rounds
                                                        );
                                                    },
                                                    function (error) {
                                                        endRedisTimer();
                                                        logger.error(
                                                            logSystem,
                                                            logComponent,
                                                            'Error could not move invalid duplicate blocks in redis ' +
                                                                JSON.stringify(
                                                                    error.message
                                                                )
                                                        );
                                                        // continue payments normally
                                                        callback(
                                                            null,
                                                            workers,
                                                            rounds
                                                        );
                                                    }
                                                );
                                            } else {
                                                // notify pool owner that we are unable to find the invalid duplicate blocks, manual intervention required...
                                                if (!waiting)
                                                    logger.error(
                                                        logSystem,
                                                        logComponent,
                                                        'Unable to detect invalid duplicate blocks, duplicate block payments on hold.'
                                                    );
                                                // continue payments normally
                                                callback(null, workers, rounds);
                                            }
                                        }
                                    );
                                } else {
                                    // no duplicates, continue payments normally
                                    callback(null, workers, rounds);
                                }
                            },
                            function (error) {
                                endRedisTimer();
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Could not get blocks from redis ' +
                                        JSON.stringify(error.message)
                                );
                                callback(true);
                            }
                        );
                },

                /*
                Step 2 - check if mined block coinbase tx are ready for payment
                         * adds block reward to rounds object
                         * adds block confirmations count to rounds object
            */
                function (workers, rounds, callback) {
                    // get pending block tx details
                    var batchRPCcommand = rounds.map(function (r) {
                        return ['gettransaction', [r.txHash]];
                    });
                    // which block its chain has at the height of each of them
                    rounds.forEach(function (r) {
                        batchRPCcommand.push([
                            'getblockhash',
                            [parseInt(r.height)]
                        ]);
                    });
                    // how far the daemon has come: first, so that it is not
                    // ahead of the answers
                    batchRPCcommand.unshift(['getblockcount', []]);
                    // get account address (not implemented at this time)
                    batchRPCcommand.push(['getaccount', [poolOptions.address]]);

                    startRPCTimer();
                    daemon.batchCmd(
                        batchRPCcommand,
                        function (error, txDetails) {
                            endRPCTimer();
                            if (error || !txDetails) {
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Check finished - daemon rpc error with batch gettransactions ' +
                                        JSON.stringify(error)
                                );
                                callback(true);
                                return;
                            }

                            var daemonHeight = txDetails.shift().result;
                            var chain = txDetails.splice(
                                rounds.length,
                                rounds.length
                            );

                            var addressAccount = '';

                            // check for transaction errors and generated coins
                            txDetails.forEach(function (tx, i) {
                                if (i === txDetails.length - 1) {
                                    if (
                                        tx.result &&
                                        tx.result.toString().length > 0
                                    ) {
                                        addressAccount = tx.result.toString();
                                    }
                                    return;
                                }
                                var round = rounds[i];
                                // update confirmations for round
                                //round.confirmations = parseInt((tx.result.confirmations || 0));
                                // look for transaction errors
                                if (tx.error && tx.error.code === -5) {
                                    logger.warning(
                                        logSystem,
                                        logComponent,
                                        'Daemon reports invalid transaction: ' +
                                            round.txHash
                                    );
                                    round.category = 'kicked';
                                    return;
                                } else if (tx.error || !tx.result) {
                                    logger.error(
                                        logSystem,
                                        logComponent,
                                        'Odd error with gettransaction ' +
                                            round.txHash +
                                            ' ' +
                                            JSON.stringify(tx)
                                    );
                                    return;
                                } else if (
                                    !tx.result.details ||
                                    (tx.result.details &&
                                        tx.result.details.length === 0)
                                ) {
                                    logger.warning(
                                        logSystem,
                                        logComponent,
                                        'Daemon reports no details for transaction: ' +
                                            round.txHash
                                    );
                                    round.category = 'kicked';
                                    return;
                                }
                                // update confirmations for round
                                round.confirmations = parseInt(
                                    tx.result.confirmations || 0
                                );
                                // get the coin base generation tx
                                var generationTx = tx.result.details.filter(
                                    function (tx) {
                                        return (
                                            tx.address === poolOptions.address
                                        );
                                    }
                                )[0];
                                if (
                                    !generationTx &&
                                    tx.result.details.length === 1
                                ) {
                                    generationTx = tx.result.details[0];
                                }
                                if (!generationTx) {
                                    logger.error(
                                        logSystem,
                                        logComponent,
                                        'Missing output details to pool address for transaction ' +
                                            round.txHash
                                    );
                                    return;
                                }
                                // get transaction category for round
                                round.category = generationTx.category;
                                // get reward for newly generated blocks
                                if (
                                    round.category === 'generate' ||
                                    round.category === 'immature'
                                ) {
                                    round.reward = coinsRound(
                                        parseFloat(
                                            generationTx.amount ||
                                                generationTx.value
                                        )
                                    );
                                }
                            });

                            var canDeleteShares = function (r) {
                                for (var i = 0; i < rounds.length; i++) {
                                    var compareR = rounds[i];
                                    if (
                                        compareR.height === r.height &&
                                        compareR.category !== 'kicked' &&
                                        compareR.category !== 'orphan' &&
                                        compareR.serialized !== r.serialized
                                    ) {
                                        return false;
                                    }
                                }
                                return true;
                            };

                            rounds = rounds.filter(function (r, i) {
                                switch (r.category) {
                                    case 'orphan':
                                    case 'kicked':
                                        // it stays pending until then, and as
                                        // long as the chain has it
                                        if (
                                            !isFinal(r, daemonHeight) ||
                                            chain[i].error
                                        )
                                            return false;
                                        if (chain[i].result === r.blockHash) {
                                            logger.error(
                                                logSystem,
                                                logComponent,
                                                'Block ' +
                                                    r.height +
                                                    ' is on the chain, but the wallet does not know its reward: ' +
                                                    r.txHash
                                            );
                                            return false;
                                        }
                                        r.canDeleteShares = canDeleteShares(r);
                                    case 'immature':
                                    case 'generate':
                                        return true;
                                    default:
                                        return false;
                                }
                            });

                            // continue to next step in waterfall
                            callback(null, workers, rounds, addressAccount);
                        }
                    );
                },

                /*
                Step 3 - lookup shares and calculate rewards
                         * pull pplnt times from redis
                         * pull shares from redis
                         * calculate rewards
                         * pplnt share reductions if needed
            */
                function (workers, rounds, addressAccount, callback) {
                    // pplnt times lookup
                    var timesMulti = redisClient.multi();
                    rounds.forEach(function (r) {
                        timesMulti.hGetAll(coin + ':shares:times' + r.height);
                    });
                    startRedisTimer();
                    timesMulti.exec().then(
                        function (allWorkerTimes) {
                            endRedisTimer();
                            // shares lookup
                            var sharesMulti = redisClient.multi();
                            rounds.forEach(function (r) {
                                sharesMulti.hGetAll(
                                    coin + ':shares:round' + r.height
                                );
                            });
                            startRedisTimer();
                            sharesMulti.exec().then(
                                function (allWorkerShares) {
                                    endRedisTimer();

                                    rounds = roundsWithShares(
                                        rounds,
                                        allWorkerShares,
                                        allWorkerTimes,
                                        maxBlocksPerPayment,
                                        function (round) {
                                            logger.error(
                                                logSystem,
                                                logComponent,
                                                'No shares, keeping block pending: ' +
                                                    round.height +
                                                    ' ' +
                                                    round.blockHash
                                            );
                                        }
                                    );

                                    // error detection
                                    var err = null;
                                    var performPayment = false;

                                    var notAddr = null;
                                    if (requireShielding === true) {
                                        notAddr = poolOptions.address;
                                    }

                                    // calculate what the pool owes its miners
                                    var feeSatoshi = coinsToSatoshies(fee);
                                    var totalOwed = parseInt(0);
                                    for (var i = 0; i < rounds.length; i++) {
                                        // only pay generated blocks, not orphaned, kicked, immature
                                        if (rounds[i].category == 'generate') {
                                            totalOwed =
                                                totalOwed +
                                                coinsToSatoshies(
                                                    rounds[i].reward
                                                ) -
                                                feeSatoshi;
                                        }
                                    }
                                    // also include balances owed
                                    for (var w in workers) {
                                        var worker = workers[w];
                                        totalOwed =
                                            totalOwed + (worker.balance || 0);
                                    }
                                    // check if we have enough tAddress funds to begin payment processing
                                    listUnspent(
                                        null,
                                        notAddr,
                                        minConfPayout,
                                        false,
                                        function (error, tBalance) {
                                            if (error) {
                                                logger.error(
                                                    logSystem,
                                                    logComponent,
                                                    'Error checking pool balance before processing payments.'
                                                );
                                                return callback(true);
                                            } else if (
                                                // just enough does not pay the fee
                                                totalOwed > 0 &&
                                                tBalance <= totalOwed
                                            ) {
                                                logger.error(
                                                    logSystem,
                                                    logComponent,
                                                    'Insufficient funds (' +
                                                        satoshisToCoins(
                                                            tBalance
                                                        ) +
                                                        ') to process payments (' +
                                                        satoshisToCoins(
                                                            totalOwed
                                                        ) +
                                                        '); possibly waiting for txs.'
                                                );
                                                shortOfFunds = true;
                                                performPayment = false;
                                            } else if (tBalance > totalOwed) {
                                                performPayment = true;
                                            }
                                            // just in case...
                                            if (totalOwed <= 0) {
                                                performPayment = false;
                                            }
                                            // if we can not perform payment
                                            if (performPayment === false) {
                                                // convert category generate to immature
                                                rounds = rounds.filter(
                                                    function (r) {
                                                        switch (r.category) {
                                                            case 'orphan':
                                                            case 'kicked':
                                                            case 'immature':
                                                                return true;
                                                            case 'generate':
                                                                r.category =
                                                                    'immature';
                                                                return true;
                                                            default:
                                                                return false;
                                                        }
                                                    }
                                                );
                                            }

                                            // handle rounds
                                            rounds.forEach(function (round) {
                                                var workerShares =
                                                    round.workerShares;
                                                var workerTimes =
                                                    round.workerTimes;

                                                switch (round.category) {
                                                    case 'kicked':
                                                    case 'orphan':
                                                        break;

                                                    /* calculate immature balances */
                                                    case 'immature':
                                                        var feeSatoshi =
                                                            coinsToSatoshies(
                                                                fee
                                                            );
                                                        var immature =
                                                            coinsToSatoshies(
                                                                round.reward
                                                            );
                                                        var totalShares =
                                                            parseFloat(0);
                                                        var sharesLost =
                                                            parseFloat(0);

                                                        // adjust block immature .. tx fees
                                                        immature = Math.round(
                                                            immature -
                                                                feeSatoshi
                                                        );

                                                        // find most time spent in this round by single worker
                                                        var maxTime = 0;
                                                        for (var workerAddress in workerTimes) {
                                                            if (
                                                                maxTime <
                                                                parseFloat(
                                                                    workerTimes[
                                                                        workerAddress
                                                                    ]
                                                                )
                                                            )
                                                                maxTime =
                                                                    parseFloat(
                                                                        workerTimes[
                                                                            workerAddress
                                                                        ]
                                                                    );
                                                        }
                                                        // total up shares for round
                                                        for (var workerAddress in workerShares) {
                                                            var worker =
                                                                (workers[
                                                                    workerAddress
                                                                ] =
                                                                    workers[
                                                                        workerAddress
                                                                    ] || {});
                                                            var shares =
                                                                parseFloat(
                                                                    workerShares[
                                                                        workerAddress
                                                                    ] || 0
                                                                );
                                                            // if pplnt mode
                                                            if (
                                                                pplntEnabled ===
                                                                    true &&
                                                                maxTime > 0
                                                            ) {
                                                                var tshares =
                                                                    shares;
                                                                var lost =
                                                                    parseFloat(
                                                                        0
                                                                    );
                                                                var address =
                                                                    workerAddress.split(
                                                                        '.'
                                                                    )[0];
                                                                if (
                                                                    workerTimes[
                                                                        address
                                                                    ] != null &&
                                                                    parseFloat(
                                                                        workerTimes[
                                                                            address
                                                                        ]
                                                                    ) > 0
                                                                ) {
                                                                    var timePeriod =
                                                                        roundTo(
                                                                            parseFloat(
                                                                                workerTimes[
                                                                                    address
                                                                                ] ||
                                                                                    1
                                                                            ) /
                                                                                maxTime,
                                                                            2
                                                                        );
                                                                    if (
                                                                        timePeriod >
                                                                            0 &&
                                                                        timePeriod <
                                                                            pplntTimeQualify
                                                                    ) {
                                                                        var lost =
                                                                            shares -
                                                                            shares *
                                                                                timePeriod;
                                                                        sharesLost +=
                                                                            lost;
                                                                        shares =
                                                                            Math.max(
                                                                                shares -
                                                                                    lost,
                                                                                0
                                                                            );
                                                                    }
                                                                }
                                                            }
                                                            worker.roundShares =
                                                                shares;
                                                            totalShares +=
                                                                shares;
                                                        }

                                                        //console.log('--IMMATURE DEBUG--------------');
                                                        //console.log('performPayment: '+performPayment);
                                                        //console.log('blockHeight: '+round.height);
                                                        //console.log('blockReward: '+Math.round(immature));
                                                        //console.log('blockConfirmations: '+round.confirmations);

                                                        // calculate rewards for round
                                                        var totalAmount = 0;
                                                        for (var workerAddress in workerShares) {
                                                            var worker =
                                                                (workers[
                                                                    workerAddress
                                                                ] =
                                                                    workers[
                                                                        workerAddress
                                                                    ] || {});
                                                            var percent =
                                                                parseFloat(
                                                                    worker.roundShares
                                                                ) / totalShares;
                                                            // calculate workers immature for this round
                                                            var workerImmatureTotal =
                                                                Math.round(
                                                                    immature *
                                                                        percent
                                                                );
                                                            worker.immature =
                                                                (worker.immature ||
                                                                    0) +
                                                                workerImmatureTotal;
                                                            totalAmount +=
                                                                workerImmatureTotal;
                                                        }

                                                        //console.log('----------------------------');
                                                        break;

                                                    /* calculate reward balances */
                                                    case 'generate':
                                                        var feeSatoshi =
                                                            coinsToSatoshies(
                                                                fee
                                                            );
                                                        var reward =
                                                            coinsToSatoshies(
                                                                round.reward
                                                            );
                                                        var totalShares =
                                                            parseFloat(0);
                                                        var sharesLost =
                                                            parseFloat(0);

                                                        // adjust block reward .. tx fees
                                                        reward = Math.round(
                                                            reward - feeSatoshi
                                                        );

                                                        // find most time spent in this round by single worker
                                                        maxTime = 0;
                                                        for (var workerAddress in workerTimes) {
                                                            if (
                                                                maxTime <
                                                                parseFloat(
                                                                    workerTimes[
                                                                        workerAddress
                                                                    ]
                                                                )
                                                            )
                                                                maxTime =
                                                                    parseFloat(
                                                                        workerTimes[
                                                                            workerAddress
                                                                        ]
                                                                    );
                                                        }
                                                        // total up shares for round
                                                        for (var workerAddress in workerShares) {
                                                            var worker =
                                                                (workers[
                                                                    workerAddress
                                                                ] =
                                                                    workers[
                                                                        workerAddress
                                                                    ] || {});
                                                            var shares =
                                                                parseFloat(
                                                                    workerShares[
                                                                        workerAddress
                                                                    ] || 0
                                                                );
                                                            // if pplnt mode
                                                            if (
                                                                pplntEnabled ===
                                                                    true &&
                                                                maxTime > 0
                                                            ) {
                                                                var tshares =
                                                                    shares;
                                                                var lost =
                                                                    parseFloat(
                                                                        0
                                                                    );
                                                                var address =
                                                                    workerAddress.split(
                                                                        '.'
                                                                    )[0];
                                                                if (
                                                                    workerTimes[
                                                                        address
                                                                    ] != null &&
                                                                    parseFloat(
                                                                        workerTimes[
                                                                            address
                                                                        ]
                                                                    ) > 0
                                                                ) {
                                                                    var timePeriod =
                                                                        roundTo(
                                                                            parseFloat(
                                                                                workerTimes[
                                                                                    address
                                                                                ] ||
                                                                                    1
                                                                            ) /
                                                                                maxTime,
                                                                            2
                                                                        );
                                                                    if (
                                                                        timePeriod >
                                                                            0 &&
                                                                        timePeriod <
                                                                            pplntTimeQualify
                                                                    ) {
                                                                        var lost =
                                                                            shares -
                                                                            shares *
                                                                                timePeriod;
                                                                        sharesLost +=
                                                                            lost;
                                                                        shares =
                                                                            Math.max(
                                                                                shares -
                                                                                    lost,
                                                                                0
                                                                            );
                                                                        logger.warning(
                                                                            logSystem,
                                                                            logComponent,
                                                                            'PPLNT: Reduced shares for ' +
                                                                                workerAddress +
                                                                                ' round:' +
                                                                                round.height +
                                                                                ' maxTime:' +
                                                                                maxTime +
                                                                                'sec timePeriod:' +
                                                                                roundTo(
                                                                                    timePeriod,
                                                                                    6
                                                                                ) +
                                                                                ' shares:' +
                                                                                tshares +
                                                                                ' lost:' +
                                                                                lost +
                                                                                ' new:' +
                                                                                shares
                                                                        );
                                                                    }
                                                                    if (
                                                                        timePeriod >
                                                                        1.0
                                                                    ) {
                                                                        err = true;
                                                                        logger.error(
                                                                            logSystem,
                                                                            logComponent,
                                                                            'Time share period is greater than 1.0 for ' +
                                                                                workerAddress +
                                                                                ' round:' +
                                                                                round.height +
                                                                                ' blockHash:' +
                                                                                round.blockHash
                                                                        );
                                                                        return;
                                                                    }
                                                                    worker.timePeriod =
                                                                        timePeriod;
                                                                }
                                                            }
                                                            worker.roundShares =
                                                                shares;
                                                            worker.totalShares =
                                                                parseFloat(
                                                                    worker.totalShares ||
                                                                        0
                                                                ) + shares;
                                                            totalShares +=
                                                                shares;
                                                        }

                                                        //console.log('--REWARD DEBUG--------------');
                                                        //console.log('performPayment: '+performPayment);
                                                        //console.log('blockHeight: '+round.height);
                                                        //console.log('blockReward: ' + Math.round(reward));
                                                        //console.log('blockConfirmations: '+round.confirmations);

                                                        // calculate rewards for round
                                                        var totalAmount = 0;
                                                        for (var workerAddress in workerShares) {
                                                            var worker =
                                                                (workers[
                                                                    workerAddress
                                                                ] =
                                                                    workers[
                                                                        workerAddress
                                                                    ] || {});
                                                            var percent =
                                                                parseFloat(
                                                                    worker.roundShares
                                                                ) / totalShares;
                                                            if (percent > 1.0) {
                                                                err = true;
                                                                logger.error(
                                                                    logSystem,
                                                                    logComponent,
                                                                    'Share percent is greater than 1.0 for ' +
                                                                        workerAddress +
                                                                        ' round:' +
                                                                        round.height +
                                                                        ' blockHash:' +
                                                                        round.blockHash
                                                                );
                                                                return;
                                                            }
                                                            // calculate workers reward for this round
                                                            var workerRewardTotal =
                                                                Math.round(
                                                                    reward *
                                                                        percent
                                                                );
                                                            worker.reward =
                                                                (worker.reward ||
                                                                    0) +
                                                                workerRewardTotal;
                                                            totalAmount +=
                                                                workerRewardTotal;
                                                        }

                                                        //console.log('----------------------------');
                                                        break;
                                                }
                                            });

                                            // if there was no errors
                                            if (err === null) {
                                                callback(
                                                    null,
                                                    workers,
                                                    rounds,
                                                    addressAccount
                                                );
                                            } else {
                                                // some error, stop waterfall
                                                callback(true);
                                            }
                                        }
                                    ); // end funds check
                                },
                                function () {
                                    endRedisTimer();
                                    callback(
                                        'Check finished - redis error with multi get rounds share'
                                    );
                                }
                            ); // end share lookup
                        },
                        function () {
                            endRedisTimer();
                            callback(
                                'Check finished - redis error with multi get rounds time'
                            );
                        }
                    ); // end time lookup
                },

                /*
               Step 4 - Generate RPC commands to send payments
               When deciding the sent balance, it the difference should be -1*amount they had in db,
               If not sending the balance, the differnce should be +(the amount they earned this round)
            */
                function (workers, rounds, addressAccount, callback) {
                    // one more for each time that the rewards are decreased
                    var tries = 1;
                    // what the daemon calls the addresses, once it has refused a
                    // payment: null for one that is none
                    var payees = null;
                    var trySend = function (withholdPercent) {
                        // What an entry gives its address: its balance and its
                        // reward, less what is withheld for the fee. A debt
                        // (below 0) counts whole.
                        var toSendOf = function (worker) {
                            return Math.round(
                                Math.min(worker.balance, 0) +
                                    (Math.max(worker.balance, 0) +
                                        worker.reward) *
                                        (1 - withholdPercent)
                            );
                        };
                        var addressAmounts = {};
                        var balanceAmounts = {};
                        var shareAmounts = {};
                        var timePeriods = {};
                        var minerTotals = {};
                        var totalSent = 0;
                        var totalShares = 0;

                        // total up miner's balances
                        for (var w in workers) {
                            var worker = workers[w];
                            totalShares += worker.totalShares || 0;
                            worker.balance = worker.balance || 0;
                            worker.reward = worker.reward || 0;
                            // get miner payout totals
                            var toSendSatoshis = toSendOf(worker);
                            var address = payoutAddress(w, poolOptions.address);
                            if (payees && address in payees)
                                address = payees[address];
                            worker.address = address;
                            if (!address) {
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Keeping balance: cannot determine payout address for worker ' +
                                        w
                                );
                                continue;
                            }
                            // An entry below 0 is a debt: a payment that was
                            // booked by hand. It counts against the other
                            // entries of the address, here and in the amount.
                            minerTotals[address] =
                                (minerTotals[address] || 0) + toSendSatoshis;
                        }
                        // now process each workers balance, and pay the miner
                        for (var w in workers) {
                            var worker = workers[w];
                            var address = worker.address;
                            if (!address) {
                                // Keep the full reward even on a retry for fees.
                                worker.sent = 0;
                                worker.balanceChange = worker.reward;
                                continue;
                            }
                            var toSendSatoshis = toSendOf(worker);
                            // if miners total is enough, go ahead and add this worker balance
                            if (minerTotals[address] >= minPaymentSatoshis) {
                                totalSent += toSendSatoshis;
                                // send funds
                                worker.sent = satoshisToCoins(toSendSatoshis);
                                worker.balanceChange =
                                    Math.min(worker.balance, toSendSatoshis) *
                                    -1;
                                addressAmounts[address] = coinsRound(
                                    (addressAmounts[address] || 0) + worker.sent
                                );
                            } else {
                                // add to balance, not enough minerals: all of
                                // it, also when less is paid for the fees
                                worker.sent = 0;
                                worker.balanceChange = worker.reward;
                                // track balance changes
                                if (worker.balanceChange > 0) {
                                    if (
                                        balanceAmounts[address] != null &&
                                        balanceAmounts[address] > 0
                                    ) {
                                        balanceAmounts[address] = coinsRound(
                                            balanceAmounts[address] +
                                                satoshisToCoins(
                                                    worker.balanceChange
                                                )
                                        );
                                    } else {
                                        balanceAmounts[address] =
                                            satoshisToCoins(
                                                worker.balanceChange
                                            );
                                    }
                                }
                            }
                            // track share work
                            if (worker.totalShares > 0) {
                                if (
                                    shareAmounts[address] != null &&
                                    shareAmounts[address] > 0
                                ) {
                                    shareAmounts[address] += worker.totalShares;
                                } else {
                                    shareAmounts[address] = worker.totalShares;
                                }
                            }
                        }

                        // if no payouts...continue to next set of callbacks
                        if (Object.keys(addressAmounts).length === 0) {
                            callback(null, booksOf(workers, rounds));
                            return;
                        }

                        // do final rounding of payments per address
                        // this forces amounts to be valid (0.12345678)
                        for (var a in addressAmounts) {
                            addressAmounts[a] = coinsRound(addressAmounts[a]);
                        }

                        // POINT OF NO RETURN! GOOD LUCK!
                        // WE ARE SENDING PAYMENT CMD TO DAEMON

                        // perform the sendmany operation .. addressAccount
                        var rpccallTracking =
                            'sendmany "" ' + JSON.stringify(addressAmounts);

                        sending
                            .pay({
                                amounts: addressAmounts,
                                minConf: minConfPayout,
                                payment: {
                                    time: Date.now(),
                                    txid: '',
                                    shares: totalShares,
                                    paid: satoshisToCoins(totalSent),
                                    miners: Object.keys(addressAmounts).length,
                                    blocks: rounds
                                        .filter(function (r) {
                                            return r.category == 'generate';
                                        })
                                        .map(function (r) {
                                            return parseInt(r.height);
                                        }),
                                    amounts: addressAmounts,
                                    balances: balanceAmounts,
                                    work: shareAmounts
                                },
                                books: booksOf(workers, rounds),
                                payments: paymentsBefore,
                                sent: function (txid) {
                                    // it worked, congrats on your pools payout ;)
                                    logger.special(
                                        logSystem,
                                        logComponent,
                                        'Sent ' +
                                            satoshisToCoins(totalSent) +
                                            ' to ' +
                                            Object.keys(addressAmounts).length +
                                            ' miners; txid: ' +
                                            txid
                                    );

                                    if (withholdPercent > 0) {
                                        logger.warning(
                                            logSystem,
                                            logComponent,
                                            'Had to withhold ' +
                                                withholdPercent * 100 +
                                                '% of reward from miners to cover transaction fees. ' +
                                                'Fund pool wallet with coins to prevent this from happening'
                                        );
                                    }
                                }
                            })
                            .then(
                                function (result) {
                                    // nothing is left to write: the books have it, or it has its note
                                    if (result.txid) return callback(null, []);

                                    var error = result.refused;
                                    // check if it is because we don't have enough funds; only try up to XX times (Max, 0.5%)
                                    if (
                                        error.code === -6 &&
                                        error.message.includes(
                                            'insufficient funds'
                                        ) &&
                                        tries < 5
                                    ) {
                                        // we thought we had enough funds to send payments, but apparently not...
                                        // try decreasing payments by a small percent to cover unexpected tx fees?
                                        var higherPercent =
                                            withholdPercent + 0.001; // 0.1%
                                        logger.warning(
                                            logSystem,
                                            logComponent,
                                            'Insufficient funds (??) for payments (' +
                                                satoshisToCoins(totalSent) +
                                                '), decreasing rewards by ' +
                                                (higherPercent * 100).toFixed(
                                                    1
                                                ) +
                                                '% and retrying'
                                        );
                                        tries++;
                                        trySend(higherPercent);
                                        return;
                                    }
                                    logger.warning(
                                        logSystem,
                                        logComponent,
                                        rpccallTracking
                                    );
                                    logger.error(
                                        logSystem,
                                        logComponent,
                                        'Error sending payments ' +
                                            error.message
                                    );
                                    // One name that is no address (-5), or one
                                    // address in two spellings (-8), and the daemon
                                    // refuses the payments of everyone, run after run.
                                    if (
                                        !payees &&
                                        [-5, -8].includes(error.code)
                                    ) {
                                        askPayees(function (answers) {
                                            if (!answers) return callback(true);
                                            payees = answers;
                                            trySend(withholdPercent);
                                        });
                                        return;
                                    }
                                    // payment failed, prevent updates to redis
                                    callback(true);
                                },
                                function (error) {
                                    logger.error(
                                        logSystem,
                                        logComponent,
                                        'No payments in this run: ' +
                                            error.message
                                    );
                                    callback(true);
                                }
                            );
                    };

                    // Asks the daemon about the addresses of all workers, also of
                    // those below the minimum: together with another spelling they
                    // may reach it. Calls back with what it calls each of them, or
                    // with nothing when that changes nothing (or it did not say).
                    var askPayees = function (done) {
                        var addresses = Array.from(
                            new Set(
                                Object.keys(workers).map(function (w) {
                                    return payoutAddress(
                                        w,
                                        poolOptions.address
                                    );
                                })
                            )
                        ).filter(Boolean);
                        startRPCTimer();
                        daemon.batchCmd(
                            addresses.map(function (address) {
                                return ['validateaddress', [address]];
                            }),
                            function (error, answers) {
                                endRPCTimer();
                                var known = {};
                                var asked =
                                    !error &&
                                    Array.isArray(answers) &&
                                    answers.length === addresses.length &&
                                    answers.every(function (answer, i) {
                                        var result = answer && answer.result;
                                        if (
                                            !result ||
                                            typeof result.isvalid !== 'boolean'
                                        )
                                            return false;
                                        known[addresses[i]] = result.isvalid
                                            ? result.address || addresses[i]
                                            : null;
                                        return true;
                                    });
                                done(
                                    asked &&
                                        addresses.some(function (address) {
                                            return known[address] !== address;
                                        })
                                        ? known
                                        : null
                                );
                            }
                        );
                    };

                    // attempt to send any owed payments. A debt has to count
                    // against every spelling of its address, so with one in the
                    // books the daemon is asked before the first try.
                    var inDebt = Object.keys(workers).some(function (w) {
                        return (
                            workers[w].balance < 0 &&
                            payoutAddress(w, poolOptions.address)
                        );
                    });
                    if (!inDebt) return trySend(0);
                    askPayees(function (answers) {
                        payees = answers;
                        trySend(0);
                    });
                },

                /*
                    Step 5 - the books of a run that paid nobody
                */
                function (books, callback) {
                    if (books.length === 0) {
                        callback();
                        return;
                    }

                    startRedisTimer();
                    sending
                        .write({ books: books, payments: paymentsBefore })
                        .then(
                            function () {
                                endRedisTimer();
                                callback();
                            },
                            function (error) {
                                endRedisTimer();
                                // all of them or none: the next run starts from what Redis has
                                logger.error(
                                    logSystem,
                                    logComponent,
                                    'Could not write the books of this run: ' +
                                        error.message
                                );
                                callback(true);
                            }
                        );
                }
            ],
            function (error) {
                var finish = function (allOut) {
                    // when a run last came to its end with nothing wrong, for
                    // whoever watches the payments (/api/health)
                    if (!error && !shortOfFunds && allOut)
                        redisClient
                            .hSet(coin + ':stats', 'lastPaymentRun', Date.now())
                            .catch(function () {});
                    paymentInterval = setTimeout(
                        processPayments,
                        paymentIntervalSecs * 1000
                    );

                    var paymentProcessTime = Date.now() - startPaymentProcess;
                    logger.debug(
                        logSystem,
                        logComponent,
                        'Finished interval - time spent: ' +
                            paymentProcessTime +
                            'ms total, ' +
                            timeSpentRedis +
                            'ms redis, ' +
                            timeSpentRPC +
                            'ms daemon RPC'
                    );
                };
                // a payment that expires cannot be sent again: sending.settle() makes it anew when it is over
                if (txExpires) finish(true);
                else sendAgain(finish);
            }
        );
    };
}
