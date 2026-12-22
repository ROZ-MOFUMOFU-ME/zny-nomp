// Hooks registered with module.register() run on a separate thread. Keep this
// file import-free: registering paymentMocks.mjs itself as the hook module
// caused ERR_METHOD_NOT_IMPLEMENTED in resolveSync() on Node 22.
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
