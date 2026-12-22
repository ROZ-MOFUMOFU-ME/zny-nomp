// Redirect only the pool's external clients. Keep the payment guard and its
// command serialization in the test, without starting Stratum's network jobs.
export function resolve(specifier, context, nextResolve) {
    if (
        specifier === 'stratum-pool' ||
        specifier === './redisUtil.js' ||
        (specifier === 'stratum-pool/lib/util.js' &&
            context.parentURL.endsWith('/libs/shareProcessor.js'))
    )
        return { url: import.meta.url, shortCircuit: true };
    return nextResolve(specifier, context);
}

// Simulate a converter that throws even after the prefix check succeeded.
export { addressToScript } from 'stratum-pool/lib/util.js';
export function addressFromEx() {
    throw new Error('conversion failed');
}

export { execCommands } from '../libs/redisUtil.js';
export const clients = {};
export const daemon = {
    interface: function () {
        return clients.wallet;
    }
};
export const createRedisClient = () => clients.redis;
export const createPool = (options, authorize) => {
    clients.authorize = authorize;
    return clients.pool;
};
