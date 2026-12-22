import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { EventEmitter } from 'node:events';
import { clients } from './paymentMocks.mjs';

register('./paymentHooks.mjs', import.meta.url);
const { default: PaymentProcessor } = await import('../libs/paymentProcessor.js');
const { default: PoolWorker } = await import('../libs/poolWorker.js');

const bad = '11'.repeat(20) + '.rig';
const good = 'miner.rig';
const block = 'abc:def:21:miner.rig:1700000000123';
const hash = 'a'.repeat(64);
const pool = {
    coin: { name: 'c' },
    address: '1111111111111111111114oLvT2',
    redis: {},
    paymentProcessing: { enabled: true, daemon: {}, minimumPayment: 1 }
};

async function run(t, balances, shares, retry = false) {
    const errors = [];
    const notes = [];
    const sends = [];
    process.env.pools = JSON.stringify({ c: pool });
    process.env.portalConfig = '{}';
    const payouts = {};
    const confirmed = [];
    const logger = {
        debug() {},
        special() {},
        warning() {},
        error: (...args) => errors.push(args.at(-1))
    };

    // One mature block worth 4 coins after the fee.
    const data = {
        'c:balances': { ...balances },
        'c:payouts': payouts,
        'c:blocksPending': [block],
        'c:payments': 0,
        'c:shares:round21': shares,
        'c:shares:times21': {}
    };
    clients.redis = {
        multi() {
            const replies = [];
            function read(key) {
                replies.push(data[key]);
                return this;
            }
            return {
                hGetAll: read,
                sMembers: read,
                zCard: read,
                exec: async () => replies
            };
        },
        async eval(script, { keys, arguments: args }) {
            assert.equal(keys[0], 'c:paymentSending');
            if (!args.length) return null; // settle
            if (args.length === 4) {
                notes.push(JSON.parse(args[1]));
                return '';
            }
            if (args.length === 6) {
                // Apply the serialized balance and round changes for the next run.
                if (args[1]) data['c:payments']++;
                for (const [cmd, key, field, value] of JSON.parse(args[3])) {
                    if (cmd === 'hincrbyfloat' && data[key]) {
                        const account = data[key];
                        account[field] = (account[field] || 0) + Number(value);
                    }
                    if (cmd === 'smove') {
                        assert.equal(field, 'c:blocksConfirmed');
                        assert.equal(data[key].shift(), value);
                        confirmed.push(value);
                    }
                    if (cmd === 'del') {
                        delete data[key];
                        delete data[field];
                    }
                }
                return '';
            }
            return 1; // check, keep or drop the note
        }
    };
    clients.wallet = {
        batchCmd(commands, done) {
            const results = {
                getblockcount: 200,
                gettransaction: {
                    details: [{ category: 'generate', amount: 4.0004 }]
                },
                getblockhash: 'abc',
                getaccount: ''
            };
            done(
                null,
                commands.map(([method]) => ({ result: results[method] }))
            );
        },
        cmd(method, params, done) {
            if (method === 'getbalance')
                return done({ data: '{"result":100.00000000,"error":null}' });
            if (method === 'listunspent')
                return done([{ response: [{ address: 'pool', amount: 100 }] }]);
            if (method === 'sendmany') {
                assert.equal(notes.length, sends.length + 1);
                sends.push(params[1]);
                if (retry && sends.length === 1)
                    return done({
                        error: { code: -6, message: 'insufficient funds' }
                    });
            }
            const results = {
                validateaddress: { ismine: true },
                getblockchaininfo: {},
                getblockcount: 200,
                getblockhash: hash,
                getblock: {
                    hash,
                    height: 200,
                    previousblockhash: hash,
                    time: Date.now() / 1000,
                    tx: [hash]
                },
                sendmany: hash,
                getbestblockhash: hash,
                listsinceblock: { transactions: [] },
                getrawmempool: []
            };
            queueMicrotask(() => done({ response: results[method] }));
        }
    };
    // Run twice without waiting for the production timer.
    let tick;
    t.mock.method(globalThis, 'setInterval', () => {});
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
        if (ms === 120000) tick = fn;
    });
    new PaymentProcessor(logger);
    await new Promise(setImmediate);
    for (let i = 0; i < 2; i++) {
        errors.length = 0;
        tick();
        await new Promise(setImmediate);
        assert.ok(errors.length > 0);
        for (const message of errors) assert.ok(message.includes(bad), message);
        assert.deepEqual(confirmed, [block]);
        assert.deepEqual(data['c:blocksPending'], []);
        assert.equal(data['c:shares:round21'], undefined);
        assert.equal(data['c:shares:times21'], undefined);
        assert.equal(data['c:payments'], sends.length ? 1 : 0);
    }
    assert.deepEqual(notes.map((note) => note.payment.amounts), sends);
    return { sends, notes, balances: data['c:balances'], payouts };
}

test('send only to the valid miner and credit the full unpaid reward', async (t) => {
    const result = await run(
        t,
        { [bad]: 3, [good]: 1 },
        { [bad]: 1, [good]: 1 }
    );
    assert.deepEqual(result.sends, [{ miner: 3 }]);
    assert.equal(result.notes.length, 1);
    const { payment } = result.notes[0];
    assert.deepEqual(payment.amounts, { miner: 3 });
    assert.deepEqual(payment.work, { miner: 1 });
    assert.deepEqual(payment.balances, {});
    assert.equal(payment.paid, 3);
    assert.deepEqual(result.payouts, { [good]: 3 });
    assert.deepEqual(result.balances, { [bad]: 5, [good]: 0 });
});

test('a zero balance with no address does not block payment', async (t) => {
    const result = await run(t, { [bad]: 0 }, { [good]: 1 });
    assert.deepEqual(result.sends, [{ miner: 4 }]);
    assert.deepEqual(result.balances, { [bad]: 0 });
    assert.deepEqual(result.payouts, { [good]: 4 });
});

test('no usable addresses: credit the reward without a payment note', async (t) => {
    const result = await run(t, { [bad]: 3 }, { [bad]: 1 });
    assert.deepEqual(result.sends, []);
    assert.deepEqual(result.notes, []);
    assert.deepEqual(result.payouts, {});
    assert.deepEqual(result.balances, { [bad]: 7 });
});

test('fee retries leave the unpaid reward intact', async (t) => {
    const result = await run(t, { [bad]: 3 }, { [good]: 1, [bad]: 1 }, true);
    assert.deepEqual(result.sends, [{ miner: 2 }, { miner: 1.998 }]);
    assert.deepEqual(result.balances, { [bad]: 5 });
});

test('a positive validateaddress cannot authorize an unpayable name', async () => {
    process.env.portalConfig = '{}';
    process.env.pools = JSON.stringify({
        c: { ...pool, validateWorkerUsername: true }
    });
    clients.redis = { on() {}, info: async () => 'redis_version:7.0.0\r\n' };
    clients.pool = Object.assign(new EventEmitter(), {
        start() {},
        daemon: {
            cmd(method, params, done) {
                assert.equal(method, 'validateaddress');
                done([{ response: { isvalid: true } }]);
            }
        }
    });
    new PoolWorker({ debug() {} });
    const authorize = (name) =>
        new Promise((resolve) =>
            clients.authorize('local', 1, name, '', (r) => resolve(r.authorized))
        );
    assert.equal(await authorize(bad), false);
    assert.equal(await authorize('x'.repeat(40)), false);
    assert.equal(await authorize(good), true);
});
