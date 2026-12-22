// What the hooks in paymentHooks.mjs put in place of the pool's external clients.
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
