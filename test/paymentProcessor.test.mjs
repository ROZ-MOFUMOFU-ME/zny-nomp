import { test } from 'node:test';
import assert from 'node:assert/strict';
import { register } from 'node:module';
import { EventEmitter } from 'node:events';
import { clients } from './paymentMocks.mjs';

register('./paymentHooks.mjs', import.meta.url);
const { default: PaymentProcessor } =
    await import('../libs/paymentProcessor.js');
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

// `known`: what the daemon says of an address, false for one that is none, or
// how it writes it. `silent`: it does not say. `short`: how many payments are
// too much for it. `funds`: what it has. `stuck`: a payment of the books that
// the node does not take. `after`: what the second run changes in these.
async function run(t, balances, shares, options = {}) {
    let { short = 0, known, silent, funds = 100, stuck, after } = options;
    const { minimumPayment = 1 } = options;
    const done = [];
    let accepted = 0;
    const errors = [];
    const notes = [];
    const sends = [];
    const stats = {};
    process.env.pools = JSON.stringify({
        c: {
            ...pool,
            paymentProcessing: { ...pool.paymentProcessing, minimumPayment }
        }
    });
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
                // the payments of the books, for the one that is stuck
                addCommand: () => replies.push([`{"txid":"${hash}"}`]),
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
        },
        async hSet(key, field, value) {
            assert.equal(key, 'c:stats');
            stats[field] = value;
        }
    };
    const nameOf = (address) => known?.[address] ?? address;
    clients.wallet = {
        batchCmd(commands, done) {
            const results = {
                getblockcount: () => 200,
                gettransaction: () => ({
                    details: [{ category: 'generate', amount: 4.0004 }]
                }),
                getblockhash: () => 'abc',
                getaccount: () => '',
                validateaddress: (address) =>
                    silent
                        ? undefined
                        : nameOf(address) === false
                          ? { isvalid: false }
                          : { isvalid: true, address: nameOf(address) }
            };
            done(
                null,
                commands.map(([method, params]) => ({
                    result: results[method](...params)
                }))
            );
        },
        cmd(method, params, done) {
            if (method === 'getbalance')
                return done({ data: '{"result":100.00000000,"error":null}' });
            if (method === 'listunspent')
                return done([
                    { response: [{ address: 'pool', amount: funds }] }
                ]);
            if (method === 'sendmany') {
                assert.equal(notes.length, sends.length + 1);
                sends.push(params[1]);
                const names = Object.keys(params[1]).map(nameOf);
                if (names.includes(false))
                    return done({
                        error: { code: -5, message: 'Invalid address' }
                    });
                if (new Set(names).size < names.length)
                    return done({
                        error: { code: -8, message: 'duplicated address' }
                    });
                if (short-- > 0)
                    return done({
                        error: { code: -6, message: 'insufficient funds' }
                    });
                accepted++;
            }
            if (method === 'sendrawtransaction')
                return done({ error: { code: -26, message: 'no' } });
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
                listsinceblock: {
                    transactions: stuck
                        ? [{ category: 'send', confirmations: 0, txid: hash }]
                        : []
                },
                getrawmempool: [],
                gettransaction: {
                    txid: hash,
                    hex: 'ab',
                    fee: -0.001,
                    confirmations: 0,
                    walletconflicts: [],
                    details: [{ category: 'send', amount: -1 }]
                }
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
        delete stats.lastPaymentRun;
        tick();
        await new Promise(setImmediate);
        done.push(stats.lastPaymentRun > 0);
        if (i === 0 && after) ({ funds = 100, stuck } = after);
        if (silent || !confirmed.length) {
            // nobody was paid, and nothing has changed
            assert.deepEqual(data['c:blocksPending'], [block]);
            assert.deepEqual(data['c:balances'], balances);
            assert.equal(stats.lastPaymentRun, undefined);
            continue;
        }
        if (!known && !after) {
            assert.ok(errors.length > 0);
            for (const message of errors)
                assert.ok(message.includes(bad), message);
        }
        assert.deepEqual(confirmed, [block]);
        assert.deepEqual(data['c:blocksPending'], []);
        assert.equal(data['c:shares:round21'], undefined);
        assert.equal(data['c:shares:times21'], undefined);
        assert.equal(data['c:payments'], accepted);
    }
    assert.deepEqual(
        notes.map((note) => note.payment.amounts),
        sends
    );
    return { sends, notes, balances: data['c:balances'], payouts, done };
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
    const result = await run(
        t,
        { [bad]: 3 },
        { [good]: 1, [bad]: 1 },
        { short: 1 }
    );
    assert.deepEqual(result.sends, [{ miner: 2 }, { miner: 1.998 }]);
    assert.deepEqual(result.balances, { [bad]: 5 });
});

test('who is below the minimum once less is paid keeps the whole reward', async (t) => {
    const result = await run(
        t,
        { [bad]: 0 },
        { [good]: 1 },
        { short: 1, minimumPayment: 4 }
    );
    // the next run pays it: its fees are no matter then
    assert.deepEqual(result.sends, [{ miner: 4 }, { miner: 4 }]);
    assert.deepEqual(result.payouts, { [good]: 4 });
    assert.deepEqual(result.balances, { [bad]: 0, [good]: 0 });
});

test('a payment gets smaller up to four times, however often it was refused for a name', async (t) => {
    const names = { known: { nobody: false } };
    const all = { nobody: 5, miner: 4 };
    const smaller = [4, 3.996, 3.992, 3.988, 3.984].map((miner) => ({ miner }));
    const enough = await run(
        t,
        { 'nobody.rig': 5 },
        { [good]: 1 },
        { ...names, short: 4 }
    );
    assert.deepEqual(enough.sends.slice(0, 6), [all, ...smaller]);
    assert.deepEqual(enough.payouts, { [good]: 3.984 });
    const never = await run(
        t,
        { 'nobody.rig': 5 },
        { [good]: 1 },
        { ...names, short: 10 }
    );
    const each = [all, ...smaller];
    assert.deepEqual(never.sends, [...each, ...each]);
    assert.deepEqual(never.done, [false, false]);
});

test('a wallet that has just what it owes cannot pay the fee: the run is not done', async (t) => {
    const result = await run(
        t,
        {},
        { [good]: 1 },
        { funds: 4, after: { funds: 4.1 } }
    );
    assert.deepEqual(result.done, [false, true]);
    assert.deepEqual(result.sends, [{ miner: 4 }]);
});

test('a run is not done while the node does not take a payment of the books', async (t) => {
    const result = await run(
        t,
        {},
        { [good]: 1 },
        { stuck: true, after: { stuck: false } }
    );
    assert.deepEqual(result.done, [false, true]);
    assert.deepEqual(result.sends, [{ miner: 4 }]);
});

test('a name that is no address keeps its balance, and the others are paid', async (t) => {
    const result = await run(
        t,
        { 'nobody.rig': 5, [good]: 1 },
        { [good]: 1 },
        { known: { nobody: false } }
    );
    assert.deepEqual(result.sends, [
        { nobody: 5, miner: 5 },
        { miner: 5 },
        { nobody: 5 } // the next run, which holds nobody up either
    ]);
    assert.deepEqual(result.balances, { 'nobody.rig': 5, [good]: 0 });
    assert.deepEqual(result.payouts, { [good]: 5 });
});

test('one address in two spellings is paid once, what both have', async (t) => {
    const result = await run(
        t,
        { 'MINER.a': 2, [good]: 1 },
        { [good]: 1 },
        { known: { MINER: 'miner' } }
    );
    assert.deepEqual(result.sends, [{ MINER: 2, miner: 5 }, { miner: 7 }]);
    assert.deepEqual(result.payouts, { 'MINER.a': 2, [good]: 5 });
    assert.deepEqual(result.balances, { 'MINER.a': 0, [good]: 0 });
});

test('once a payment was refused, an address counts with all its spellings, also below the minimum', async (t) => {
    const result = await run(
        t,
        { 'nobody.rig': 5, 'MINER.a': 0.6, 'miner.b': 0.7 },
        { 'another.rig': 1 },
        { known: { nobody: false, MINER: 'miner' } }
    );
    assert.deepEqual(result.sends.slice(0, 2), [
        { nobody: 5, another: 4 },
        { miner: 1.3, another: 4 }
    ]);
    assert.deepEqual(result.balances, {
        'nobody.rig': 5,
        'MINER.a': 0,
        'miner.b': 0
    });
});

test('a balance below 0 is a debt, and counts against every spelling of its address', async (t) => {
    // booked by hand: read first or last, in the spelling of the other or not
    for (const debt of ['MINER.a', 'miner.a'])
        for (const last of [false, true]) {
            const result = await run(
                t,
                last
                    ? { 'miner.b': 5, [debt]: -3 }
                    : { [debt]: -3, 'miner.b': 5 },
                { 'another.rig': 1 },
                { known: { MINER: 'miner' }, short: 1 }
            );
            // 0.1 % is withheld of what they have, not of the debt
            assert.deepEqual(result.sends, [
                { miner: 2, another: 4 },
                { miner: 1.995, another: 3.996 }
            ]);
            assert.equal(result.notes[1].payment.paid, 5.991);
            assert.deepEqual(result.payouts, {
                [debt]: -3,
                'miner.b': 4.995,
                'another.rig': 3.996
            });
            assert.equal(result.balances[debt], 0);
        }
    // what is left is below the minimum: nothing is sent, and the debt stays
    const left = await run(
        t,
        { 'MINER.a': -3.5 },
        { [good]: 1 },
        { known: { MINER: 'miner' } }
    );
    assert.deepEqual(left.sends, []);
    assert.deepEqual(left.balances, { 'MINER.a': -3.5, [good]: 4 });
});

test('nobody is paid while the daemon does not say which address it refuses', async (t) => {
    const result = await run(
        t,
        { 'nobody.rig': 5, [good]: 1 },
        { [good]: 1 },
        { known: { nobody: false }, silent: true }
    );
    assert.deepEqual(result.sends, Array(2).fill({ nobody: 5, miner: 5 }));
    assert.deepEqual(result.payouts, {});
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
            clients.authorize('local', 1, name, '', (r) =>
                resolve(r.authorized)
            )
        );
    assert.equal(await authorize(bad), false);
    assert.equal(await authorize('x'.repeat(40)), false);
    assert.equal(await authorize(good), true);

    // the rig name is the miner's own text: it goes into the books and the pages
    const tracked = [];
    process.send = (message) => tracked.push(message);
    clients.redis.multi = () => ({ addCommand() {}, exec: async () => [] });
    for (const rig of ['a:b', `<i a="b" c='d'>&\\\`\n`, 'Rig_1-2 @x,=é'])
        clients.pool.emit('share', false, false, { worker: 'miner.' + rig });
    delete process.send;
    assert.deepEqual(
        tracked.map((message) => message.data.worker),
        ['miner.a-b', 'miner.-i a=-b- c=-d------', 'miner.Rig_1-2 @x,=é']
    );
});
