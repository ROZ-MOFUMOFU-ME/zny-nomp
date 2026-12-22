import { createClient, createSentinel } from 'redis';

/*
 * node-redis v4+ requires an explicit connect() call and at least one
 * 'error' listener (a client without one crashes the process on the first
 * network error). Commands issued before the connection is ready are held
 * in the client's offline queue, which preserves the fire-and-forget
 * construction style the portal modules use.
 */
export function createRedisClient(redisConfig, onError) {
    if (redisConfig.sentinel) {
        return createSentinelClient(
            redisConfig,
            redisConfig.sentinel,
            onError || function () {}
        );
    }
    const options = {
        socket: {
            host: redisConfig.host,
            port: redisConfig.port
        }
    };
    if (redisConfig.password) options.password = redisConfig.password;
    const client = createClient(options);
    client.on('error', onError || function () {});
    // connect() failures also arrive on the 'error' event
    client.connect().catch(function () {});
    return client;
}

/** How long to wait before asking the Sentinels again when none answered. */
export const SENTINEL_RETRY_MS = 5000;

/*
 * Map an address Sentinel reports ("host:port") through addressMap. Only the
 * host is mapped; an unmapped host is used as reported.
 */
export function mapSentinelAddress(address, addressMap) {
    const colon = address.lastIndexOf(':');
    const mapped = addressMap[address.slice(0, colon)];
    if (mapped === undefined) return undefined;
    return { host: mapped, port: Number(address.slice(colon + 1)) };
}

function toError(err) {
    return err instanceof Error ? err : new Error(String(err));
}

/*
 * redis.sentinel = { name, nodes: [{ host, port }], addressMap?, password? }.
 * node-redis's Sentinel client asks the Sentinels for the master, connects to
 * it, and moves to the new master when Sentinel announces a switch
 * (switch-master), retrying a command that met a replica (READONLY) or a
 * dropped connection. Commands issued before the first connect finishes wait
 * for it. When no Sentinel answers that first connect, node-redis gives up and
 * tears the client down; keep asking every SENTINEL_RETRY_MS until one answers
 * or the client is closed, as a plain client would keep reconnecting.
 */
function createSentinelClient(redisConfig, sentinelConfig, onError) {
    const addressMap = sentinelConfig.addressMap || {};
    const options = {
        name: sentinelConfig.name,
        sentinelRootNodes: sentinelConfig.nodes.map(function (node) {
            return { host: String(node.host), port: Number(node.port) };
        }),
        nodeAddressMap: function (address) {
            return mapSentinelAddress(address, addressMap);
        },
        // Errors of the connections inside reach onError like a plain client's.
        passthroughClientErrorEvents: true
    };
    if (redisConfig.password)
        options.nodeClientOptions = { password: redisConfig.password };
    if (sentinelConfig.password)
        options.sentinelClientOptions = { password: sentinelConfig.password };
    const sentinel = createSentinel(options);
    sentinel.on('error', function (err) {
        onError(toError(err));
    });

    let retry;
    let stopped = false;
    const connect = function () {
        retry = undefined;
        sentinel.connect().catch(function (err) {
            onError(toError(err));
            if (stopped) return;
            retry = setTimeout(connect, SENTINEL_RETRY_MS);
            if (retry.unref) retry.unref();
        });
    };
    for (const method of ['close', 'destroy']) {
        const original = sentinel[method].bind(sentinel);
        sentinel[method] = function () {
            stopped = true;
            if (retry) clearTimeout(retry);
            return original();
        };
    }
    connect();
    return sentinel;
}

function isSentinelClient(client) {
    return typeof client.getMasterNode === 'function';
}

/*
 * Run an array of raw [command, arg, ...] tuples in a single MULTI/EXEC,
 * the calling convention the portal used with node-redis v3. Replies are
 * raw RESP values: commands like HGETALL yield a flat [field, value, ...]
 * array here, not an object (see flatRepliesToObject).
 */
export function execCommands(client, commands) {
    const multi = client.multi();
    // node-redis's Sentinel MULTI takes an isReadonly flag first; false = master.
    const sentinel = isSentinelClient(client);
    for (const args of commands) {
        if (sentinel) multi.addCommand(false, args.map(String));
        else multi.addCommand(args.map(String));
    }
    return multi.exec();
}

/* Convert a raw flat HGETALL reply ([field, value, ...]) into an object. */
export function flatRepliesToObject(reply) {
    const obj = {};
    for (let i = 0; i < reply.length; i += 2) {
        obj[reply[i]] = reply[i + 1];
    }
    return obj;
}
