// Module hooks run on a thread of their own. This file imports nothing: on Node 22 a require() of an
// ES module fails on that thread, and the real modules behind the mocks make such a require().
const mocks = new URL('./paymentMocks.mjs', import.meta.url).href;

// Redirect only the pool's external clients. Keep the payment guard and its
// command serialization in the test, without starting Stratum's network jobs.
export function resolve(specifier, context, nextResolve) {
    if (
        specifier === 'stratum-pool' ||
        specifier === './redisUtil.js' ||
        (specifier === 'stratum-pool/lib/util.js' &&
            context.parentURL.endsWith('/libs/shareProcessor.js'))
    )
        return { url: mocks, shortCircuit: true };
    return nextResolve(specifier, context);
}
