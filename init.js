import fs from 'fs';
import path from 'path';
import os from 'os';
import cluster from 'cluster';
import extend from 'extend';
import { createRedisClient, execCommands } from './libs/redisUtil.js';
import PoolLogger from './libs/logUtil.js';
import CliListener from './libs/cliListener.js';
import PoolWorker from './libs/poolWorker.js';
import PaymentProcessor from './libs/paymentProcessor.js';
import Website from './libs/website.js';
import ProfitSwitch from './libs/profitSwitch.js';
import PriceFeed from './libs/priceFeed.js';
import algos from 'stratum-pool/lib/algoProperties.js';
import daemonModule from 'stratum-pool/lib/daemon.js';
import jsonMinify from 'node-json-minify';

// Set JSON.minify for backward compatibility
JSON.minify = JSON.minify || jsonMinify;

// Determine config file name: prefer config.json, else fallback to config_example.json
const configFileName = fs.existsSync('config.json')
    ? 'config.json'
    : fs.existsSync('config_example.json')
      ? 'config_example.json'
      : null;

if (!configFileName) {
    console.log(
        'config.json file does not exist. Read the installation/setup instructions.'
    );
    process.exit(0);
}

// Load portal configuration from determined file
const portalConfig = JSON.parse(
    JSON.minify(fs.readFileSync(configFileName, { encoding: 'utf8' }))
);

// Allow the Redis connection to be overridden by environment variables so the
// same config works inside a container (e.g. docker-compose points it at the
// "redis" service). Overrides both the portal-level redis and the
// defaultPoolConfigs redis that pools inherit.
if (
    process.env.REDIS_HOST ||
    process.env.REDIS_PORT ||
    process.env.REDIS_PASSWORD !== undefined
) {
    const applyRedisEnv = function (redis) {
        if (!redis) return;
        if (process.env.REDIS_HOST) redis.host = process.env.REDIS_HOST;
        if (process.env.REDIS_PORT)
            redis.port = parseInt(process.env.REDIS_PORT, 10);
        if (process.env.REDIS_PASSWORD !== undefined)
            redis.password = process.env.REDIS_PASSWORD;
    };
    applyRedisEnv(portalConfig.redis);
    if (portalConfig.defaultPoolConfigs)
        applyRedisEnv(portalConfig.defaultPoolConfigs.redis);
}

let poolConfigs;

const logger = new PoolLogger({
    logLevel: portalConfig.logLevel,
    logColors: portalConfig.logColors
});

// Main initialization function
async function init() {
    try {
        await import('newrelic');
        if (cluster.isMaster) {
            logger.debug('NewRelic', 'Monitor', 'New Relic initiated');
        }
    } catch (_e) {
        // ignore
    }

    //Try to give process ability to handle 100k concurrent connections
    try {
        const posix = await import('posix');
        try {
            posix.setrlimit('nofile', { soft: 100000, hard: 100000 });
        } catch (_e) {
            if (cluster.isMaster) {
                logger.warning(
                    'POSIX',
                    'Connection Limit',
                    '(Safe to ignore) Must be ran as root to increase resource limits'
                );
            }
        } finally {
            // Find out which user used sudo through the environment variable
            const uid = parseInt(process.env.SUDO_UID);
            // Set our server's uid to that user
            if (uid) {
                process.setuid(uid);
                logger.debug(
                    'POSIX',
                    'Connection Limit',
                    'Raised to 100K concurrent connections, now running as non-root user: ' +
                        process.getuid()
                );
            }
        }
    } catch (_e) {
        if (cluster.isMaster) {
            logger.debug(
                'POSIX',
                'Connection Limit',
                '(Safe to ignore) POSIX module not installed and resource (connection) limit was not raised'
            );
        }
    }

    if (cluster.isWorker) {
        switch (process.env.workerType) {
            case 'pool':
                new PoolWorker(logger);
                break;
            case 'paymentProcessor':
                new PaymentProcessor(logger);
                break;
            case 'website':
                new Website(logger);
                break;
            case 'profitSwitch':
                new ProfitSwitch(logger);
                break;
            case 'priceFeed':
                new PriceFeed(logger);
                break;
        }
        return;
    }

    poolConfigs = buildPoolConfigs();
    spawnPoolWorkers();
    startPaymentProcessor();
    // the website shows Luck, which needs each chain's block time
    measureBlockTimes().then(startWebsite);
    startProfitSwitch();
    startPriceFeed();
    startCliListener();
}

/* A coin file that names no blockTime gets the chain's own: the average spacing of its last 1,000 blocks, asked from the
   first of the pool's daemons. Luck is worked out with it, so a coin whose blocks do not come at their nominal spacing
   (a difficulty at its floor, for one) should name none. A PoS/PoW chain is not measured: its PoS blocks would shorten
   the result. A daemon that does not answer within ten seconds leaves it open, and Luck is then worked out with 90 s. */
const BLOCK_TIME_SPAN = 1000;
const measureBlockTime = async function (daemonConfig) {
    const daemon = new daemonModule.interface(
        [Object.assign({}, daemonConfig)],
        function () {}
    );
    const ask = function (method, params) {
        return new Promise(function (resolve, reject) {
            daemon.cmd(
                method,
                params,
                function (result) {
                    if (result.error)
                        reject(
                            new Error(
                                method +
                                    ': ' +
                                    (result.error.message ||
                                        JSON.stringify(result.error))
                            )
                        );
                    else resolve(result.response);
                },
                true
            );
        });
    };
    const difficulty = await ask('getdifficulty', []);
    if (
        difficulty !== null &&
        typeof difficulty === 'object' &&
        'proof-of-stake' in difficulty
    )
        throw new Error(
            'a PoS/PoW chain: write the spacing of its PoW blocks as blockTime into the coin file'
        );
    const height = Number(await ask('getblockcount', []));
    const blocks = Math.min(BLOCK_TIME_SPAN, height - 1);
    if (!(blocks >= 10))
        throw new Error('the chain has only ' + height + ' blocks');
    const timeAt = async function (h) {
        return Number(
            (await ask('getblock', [await ask('getblockhash', [h])])).time
        );
    };
    const seconds =
        ((await timeAt(height)) - (await timeAt(height - blocks))) / blocks;
    if (!Number.isFinite(seconds) || seconds <= 0)
        throw new Error('the block times do not add up');
    return { seconds: Math.round(seconds * 10) / 10, blocks };
};
const measureBlockTimes = async function () {
    await Promise.all(
        Object.keys(poolConfigs).map(async function (coin) {
            const pool = poolConfigs[coin];
            if (
                Number(pool.coin.blockTime) > 0 ||
                !Array.isArray(pool.daemons) ||
                !pool.daemons[0]
            )
                return;
            let timer;
            try {
                const measured = await Promise.race([
                    measureBlockTime(pool.daemons[0]),
                    new Promise(function (_resolve, reject) {
                        timer = setTimeout(
                            reject,
                            10000,
                            new Error('no answer in ten seconds')
                        );
                    })
                ]);
                pool.coin.blockTime = measured.seconds;
                logger.debug(
                    'Master',
                    coin,
                    'Block time ' +
                        measured.seconds +
                        ' s (the last ' +
                        measured.blocks +
                        ' blocks)'
                );
            } catch (e) {
                logger.warning(
                    'Master',
                    coin,
                    'Block time not measured (' +
                        e.message +
                        '); Luck is worked out with 90 s'
                );
            } finally {
                clearTimeout(timer);
            }
        })
    );
};

//Read all pool configs from pool_configs and join them with their coin profile
const buildPoolConfigs = function () {
    const configs = {};
    const configDir = 'pool_configs/';

    const poolConfigFiles = [];

    /* Get filenames of pool config json files that are enabled */
    fs.readdirSync(configDir).forEach(function (file) {
        if (
            !fs.existsSync(configDir + file) ||
            path.extname(configDir + file) !== '.json'
        )
            return;
        const poolOptions = JSON.parse(
            JSON.minify(fs.readFileSync(configDir + file, { encoding: 'utf8' }))
        );
        if (!poolOptions.enabled) return;
        poolOptions.fileName = file;
        poolConfigFiles.push(poolOptions);
    });

    /* Ensure no pool uses any of the same ports as another pool */
    for (let i = 0; i < poolConfigFiles.length; i++) {
        const ports = Object.keys(poolConfigFiles[i].ports);
        for (let f = 0; f < poolConfigFiles.length; f++) {
            if (f === i) continue;
            const portsF = Object.keys(poolConfigFiles[f].ports);
            for (let g = 0; g < portsF.length; g++) {
                if (ports.indexOf(portsF[g]) !== -1) {
                    logger.error(
                        'Master',
                        poolConfigFiles[f].fileName,
                        'Has same configured port of ' +
                            portsF[g] +
                            ' as ' +
                            poolConfigFiles[i].fileName
                    );
                    process.exit(1);
                    return;
                }
            }

            if (poolConfigFiles[f].coin === poolConfigFiles[i].coin) {
                logger.error(
                    'Master',
                    poolConfigFiles[f].fileName,
                    'Pool has same configured coin file coins/' +
                        poolConfigFiles[f].coin +
                        ' as ' +
                        poolConfigFiles[i].fileName +
                        ' pool'
                );
                process.exit(1);
                return;
            }
        }
    }

    poolConfigFiles.forEach(function (poolOptions) {
        poolOptions.coinFileName = poolOptions.coin;

        const coinFilePath = 'coins/' + poolOptions.coinFileName;
        if (!fs.existsSync(coinFilePath)) {
            logger.error(
                'Master',
                poolOptions.coinFileName,
                'could not find file: ' + coinFilePath
            );
            return;
        }

        const coinProfile = JSON.parse(
            JSON.minify(fs.readFileSync(coinFilePath, { encoding: 'utf8' }))
        );
        poolOptions.coin = coinProfile;
        poolOptions.coin.name = poolOptions.coin.name.toLowerCase();
        if (coinProfile.mainnet) {
            poolOptions.coin.mainnet.bip32.public = Buffer.from(
                coinProfile.mainnet.bip32.public,
                'hex'
            ).readUInt32LE(0);
            poolOptions.coin.mainnet.pubKeyHash = Buffer.from(
                coinProfile.mainnet.pubKeyHash,
                'hex'
            ).readUInt8(0);
            poolOptions.coin.mainnet.scriptHash = Buffer.from(
                coinProfile.mainnet.scriptHash,
                'hex'
            ).readUInt8(0);
        }
        if (coinProfile.testnet) {
            poolOptions.coin.testnet.bip32.public = Buffer.from(
                coinProfile.testnet.bip32.public,
                'hex'
            ).readUInt32LE(0);
            poolOptions.coin.testnet.pubKeyHash = Buffer.from(
                coinProfile.testnet.pubKeyHash,
                'hex'
            ).readUInt8(0);
            poolOptions.coin.testnet.scriptHash = Buffer.from(
                coinProfile.testnet.scriptHash,
                'hex'
            ).readUInt8(0);
        }

        if (poolOptions.coin.name in configs) {
            logger.error(
                'Master',
                poolOptions.fileName,
                'coins/' +
                    poolOptions.coinFileName +
                    ' has same configured coin name ' +
                    poolOptions.coin.name +
                    ' as coins/' +
                    configs[poolOptions.coin.name].coinFileName +
                    ' used by pool config ' +
                    configs[poolOptions.coin.name].fileName
            );

            process.exit(1);
            return;
        }

        for (const option in portalConfig.defaultPoolConfigs) {
            if (!(option in poolOptions)) {
                const toCloneOption = portalConfig.defaultPoolConfigs[option];
                let clonedOption = {};
                if (toCloneOption.constructor === Object)
                    extend(true, clonedOption, toCloneOption);
                else clonedOption = toCloneOption;
                poolOptions[option] = clonedOption;
            }
        }

        if (!poolOptions.blockIdentifier || poolOptions.blockIdentifier == '')
            if (portalConfig.website && portalConfig.website.stratumHost)
                poolOptions.blockIdentifier = portalConfig.website.stratumHost;
        logger.debug(
            'Master',
            coinProfile.name,
            'blockIdentifier: ' + poolOptions.blockIdentifier
        );

        configs[poolOptions.coin.name] = poolOptions;

        if (!(coinProfile.algorithm in algos)) {
            logger.error(
                'Master',
                coinProfile.name,
                'Cannot run a pool for unsupported algorithm "' +
                    coinProfile.algorithm +
                    '"'
            );
            delete configs[poolOptions.coin.name];
        }
    });
    return configs;
};

function roundTo(n, digits) {
    if (digits === undefined) {
        digits = 0;
    }
    const multiplicator = Math.pow(10, digits);
    n = parseFloat((n * multiplicator).toFixed(11));
    const test = Math.round(n) / multiplicator;
    return +test.toFixed(digits);
}

const _lastStartTimes = [];
const _lastShareTimes = [];

const spawnPoolWorkers = function () {
    let redisConfig;
    let connection;

    Object.keys(poolConfigs).forEach(function (coin) {
        const pcfg = poolConfigs[coin];
        if (!Array.isArray(pcfg.daemons) || pcfg.daemons.length < 1) {
            logger.error(
                'Master',
                coin,
                'No daemons configured so a pool cannot be started for this coin.'
            );
            delete poolConfigs[coin];
        } else if (!connection) {
            redisConfig = pcfg.redis;
            connection = createRedisClient(redisConfig, function (err) {
                logger.error(
                    'PPLNT',
                    coin,
                    'Redis error: ' + JSON.stringify(err.message)
                );
            });
            connection.on('ready', function () {
                logger.debug(
                    'PPLNT',
                    coin,
                    'TimeShare processing setup with redis (' +
                        redisConfig.host +
                        ':' +
                        redisConfig.port +
                        ')'
                );
            });
        }
    });

    if (Object.keys(poolConfigs).length === 0) {
        logger.warning(
            'Master',
            'PoolSpawner',
            'No pool configs exists or are enabled in pool_configs folder. No pools spawned.'
        );
        process.exit(0);
    }

    const serializedConfigs = JSON.stringify(poolConfigs);

    const numForks = (function () {
        if (!portalConfig.clustering || !portalConfig.clustering.enabled)
            return 1;
        if (portalConfig.clustering.forks === 'auto') return os.cpus().length;
        if (
            !portalConfig.clustering.forks ||
            isNaN(portalConfig.clustering.forks)
        )
            return 1;
        return portalConfig.clustering.forks;
    })();

    const poolWorkers = {};

    const createPoolWorker = function (forkId) {
        const worker = cluster.fork({
            workerType: 'pool',
            forkId: forkId,
            pools: serializedConfigs,
            portalConfig: JSON.stringify(portalConfig)
        });
        worker.forkId = forkId;
        worker.type = 'pool';
        poolWorkers[forkId] = worker;
        worker
            .on('exit', function (_code, _signal) {
                logger.error(
                    'Master',
                    'PoolSpawner',
                    'Fork ' + forkId + ' died, spawning replacement worker...'
                );
                setTimeout(function () {
                    createPoolWorker(forkId);
                }, 2000);
            })
            .on('message', function (msg) {
                switch (msg.type) {
                    case 'banIP':
                        Object.keys(cluster.workers).forEach(function (id) {
                            if (cluster.workers[id].type === 'pool') {
                                cluster.workers[id].send({
                                    type: 'banIP',
                                    ip: msg.ip
                                });
                            }
                        });
                        break;
                    case 'shareTrack':
                        // pplnt time share tracking of workers
                        if (msg.isValidShare && !msg.isValidBlock) {
                            const now = Date.now();
                            let lastShareTime = now;
                            const _lastStartTime = now;
                            const workerAddress = msg.data.worker.split('.')[0];

                            // if needed, initialize PPLNT objects for coin
                            if (!_lastShareTimes[msg.coin]) {
                                _lastShareTimes[msg.coin] = {};
                            }
                            if (!_lastStartTimes[msg.coin]) {
                                _lastStartTimes[msg.coin] = {};
                            }

                            // did they just join in this round?
                            if (
                                !_lastShareTimes[msg.coin][workerAddress] ||
                                !_lastStartTimes[msg.coin][workerAddress]
                            ) {
                                _lastShareTimes[msg.coin][workerAddress] = now;
                                _lastStartTimes[msg.coin][workerAddress] = now;
                                logger.debug(
                                    'PPLNT',
                                    msg.coin,
                                    'Thread ' + msg.thread,
                                    workerAddress + ' joined.'
                                );
                            }
                            // grab last times from memory objects
                            if (
                                _lastShareTimes[msg.coin][workerAddress] !=
                                    null &&
                                _lastShareTimes[msg.coin][workerAddress] > 0
                            ) {
                                lastShareTime =
                                    _lastShareTimes[msg.coin][workerAddress];
                                const _lastStartTime =
                                    _lastStartTimes[msg.coin][workerAddress];
                            }

                            const redisCommands = [];

                            // if its been less than 15 minutes since last share was submitted
                            const timeChangeSec = roundTo(
                                Math.max(now - lastShareTime, 0) / 1000,
                                4
                            );
                            //var timeChangeTotal = roundTo(Math.max(now - lastStartTime, 0) / 1000, 4);
                            if (timeChangeSec < 900) {
                                // loyal miner keeps mining :)
                                redisCommands.push([
                                    'hincrbyfloat',
                                    msg.coin + ':shares:timesCurrent',
                                    workerAddress,
                                    timeChangeSec
                                ]);
                                //logger.debug('PPLNT', msg.coin, 'Thread '+msg.thread, workerAddress+':{totalTimeSec:'+timeChangeTotal+', timeChangeSec:'+timeChangeSec+'}');
                                execCommands(connection, redisCommands).catch(
                                    function (err) {
                                        logger.error(
                                            'PPLNT',
                                            msg.coin,
                                            'Thread ' + msg.thread,
                                            'Error with time share processor call to redis ' +
                                                JSON.stringify(err.message)
                                        );
                                    }
                                );
                            } else {
                                // they just re-joined the pool
                                _lastStartTimes[msg.coin][workerAddress] = now;
                                logger.debug(
                                    'PPLNT',
                                    msg.coin,
                                    'Thread ' + msg.thread,
                                    workerAddress + ' re-joined.'
                                );
                            }

                            // track last time share
                            _lastShareTimes[msg.coin][workerAddress] = now;
                        }
                        if (msg.isValidBlock) {
                            // reset pplnt share times for next round
                            _lastShareTimes[msg.coin] = {};
                            _lastStartTimes[msg.coin] = {};
                        }
                        break;
                }
            });
    };

    let i = 0;
    const spawnInterval = setInterval(function () {
        createPoolWorker(i);
        i++;
        if (i === numForks) {
            clearInterval(spawnInterval);
            logger.debug(
                'Master',
                'PoolSpawner',
                'Spawned ' +
                    Object.keys(poolConfigs).length +
                    ' pool(s) on ' +
                    numForks +
                    ' thread(s)'
            );
        }
    }, 250);
};

const startCliListener = function () {
    const cliPort = portalConfig.cliPort;

    const listener = new CliListener(cliPort);
    listener
        .on('log', function (text) {
            logger.debug('Master', 'CLI', text);
        })
        .on('command', function (command, params, options, reply) {
            // every command is for a coin; without its name the pool workers died
            if (
                ['blocknotify', 'coinswitch', 'reloadpool'].includes(command) &&
                typeof params[0] !== 'string'
            ) {
                reply(command + ': no coin name');
                return;
            }
            switch (command) {
                case 'blocknotify':
                    Object.keys(cluster.workers).forEach(function (id) {
                        cluster.workers[id].send({
                            type: 'blocknotify',
                            coin: params[0],
                            hash: params[1]
                        });
                    });
                    reply('Pool workers notified');
                    break;
                case 'coinswitch':
                    processCoinSwitchCommand(params, options, reply);
                    break;
                case 'reloadpool':
                    Object.keys(cluster.workers).forEach(function (id) {
                        cluster.workers[id].send({
                            type: 'reloadpool',
                            coin: params[0]
                        });
                    });
                    reply('reloaded pool ' + params[0]);
                    break;
                default:
                    reply('unrecognized command "' + command + '"');
                    break;
            }
        })
        .start();
};

const processCoinSwitchCommand = function (params, options, reply) {
    const logSystem = 'CLI';
    const logComponent = 'coinswitch';

    const replyError = function (msg) {
        reply(msg);
        logger.error(logSystem, logComponent, msg);
    };

    if (!params[0]) {
        replyError('Coin name required');
        return;
    }

    if (!params[1] && !options.algorithm) {
        replyError(
            'If switch key is not provided then algorithm options must be specified'
        );
        return;
    } else if (params[1] && !portalConfig.switching[params[1]]) {
        replyError('Switch key not recognized: ' + params[1]);
        return;
    } else if (
        options.algorithm &&
        !Object.keys(portalConfig.switching).filter(function (s) {
            return portalConfig.switching[s].algorithm === options.algorithm;
        })[0]
    ) {
        replyError(
            'No switching options contain the algorithm ' + options.algorithm
        );
        return;
    }

    const messageCoin = params[0].toLowerCase();
    const newCoin = Object.keys(poolConfigs).filter(function (p) {
        return p.toLowerCase() === messageCoin;
    })[0];

    if (!newCoin) {
        replyError(
            'Switch message to coin that is not recognized: ' + messageCoin
        );
        return;
    }

    const switchNames = [];

    if (params[1]) {
        switchNames.push(params[1]);
    } else {
        for (const name in portalConfig.switching) {
            if (
                portalConfig.switching[name].enabled &&
                portalConfig.switching[name].algorithm === options.algorithm
            )
                switchNames.push(name);
        }
    }

    switchNames.forEach(function (name) {
        if (
            poolConfigs[newCoin].coin.algorithm !==
            portalConfig.switching[name].algorithm
        ) {
            replyError(
                'Cannot switch a ' +
                    portalConfig.switching[name].algorithm +
                    ' algo pool to coin ' +
                    newCoin +
                    ' with ' +
                    poolConfigs[newCoin].coin.algorithm +
                    ' algo'
            );
            return;
        }

        Object.keys(cluster.workers).forEach(function (id) {
            cluster.workers[id].send({
                type: 'coinswitch',
                coin: newCoin,
                switchName: name
            });
        });
    });

    reply('Switch message sent to pool workers');
};

const startPaymentProcessor = function () {
    let enabledForAny = false;
    for (const pool in poolConfigs) {
        const p = poolConfigs[pool];
        const enabled =
            p.enabled && p.paymentProcessing && p.paymentProcessing.enabled;
        if (enabled) {
            enabledForAny = true;
            break;
        }
    }

    if (!enabledForAny) return;

    const worker = cluster.fork({
        workerType: 'paymentProcessor',
        pools: JSON.stringify(poolConfigs),
        portalConfig: JSON.stringify(portalConfig)
    });
    worker.on('exit', function (_code, _signal) {
        logger.error(
            'Master',
            'Payment Processor',
            'Payment processor died, spawning replacement...'
        );
        setTimeout(function () {
            startPaymentProcessor();
        }, 2000);
    });
};

const startWebsite = function () {
    if (!portalConfig.website.enabled) return;

    const worker = cluster.fork({
        workerType: 'website',
        pools: JSON.stringify(poolConfigs),
        portalConfig: JSON.stringify(portalConfig)
    });
    worker.on('exit', function (_code, _signal) {
        logger.error(
            'Master',
            'Website',
            'Website process died, spawning replacement...'
        );
        setTimeout(function () {
            startWebsite();
        }, 2000);
    });
};

const startProfitSwitch = function () {
    if (!portalConfig.profitSwitch || !portalConfig.profitSwitch.enabled) {
        //logger.error('Master', 'Profit', 'Profit auto switching disabled');
        return;
    }

    const worker = cluster.fork({
        workerType: 'profitSwitch',
        pools: JSON.stringify(poolConfigs),
        portalConfig: JSON.stringify(portalConfig)
    });
    worker.on('exit', function (_code, _signal) {
        logger.error(
            'Master',
            'Profit',
            'Profit switching process died, spawning replacement...'
        );
        setTimeout(function () {
            startProfitSwitch();
        }, 2000);
    });
};

const startPriceFeed = function () {
    if (!portalConfig.priceFeed || !portalConfig.priceFeed.enabled) {
        return;
    }

    const worker = cluster.fork({
        workerType: 'priceFeed',
        pools: JSON.stringify(poolConfigs),
        portalConfig: JSON.stringify(portalConfig)
    });
    worker.on('exit', function (_code, _signal) {
        logger.error(
            'Master',
            'PriceFeed',
            'Price feed process died, spawning replacement...'
        );
        setTimeout(function () {
            startPriceFeed();
        }, 2000);
    });
};

// Start the application
init().catch(console.error);
