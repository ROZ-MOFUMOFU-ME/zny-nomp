// Unit tests for the pool configs that a forked process reads again.
// Run: node --test test/currentPools.test.mjs
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import currentPools from '../libs/currentPools.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pools-'));
fs.mkdirSync(path.join(dir, 'pool_configs'));
process.chdir(dir);
after(() => {
    process.chdir(os.tmpdir());
    fs.rmSync(dir, { recursive: true, force: true });
});
const write = (file) =>
    fs.writeFileSync('pool_configs/coin.json', JSON.stringify(file));
// what init.js made of the file as it was at the start, and of the defaults
const env = (pool, defaultPoolConfigs) => {
    process.env.pools = JSON.stringify({
        coin: { fileName: 'coin.json', address: 'A', ...pool }
    });
    process.env.portalConfig = JSON.stringify({ defaultPoolConfigs });
};
const atStart = {
    daemons: [{ host: 'old', port: 1 }],
    paymentProcessing: { enabled: true, daemon: { host: 'old', port: 1 } },
    p2p: { enabled: true, host: 'old' },
    BTCover17: true
};

test('what the file names now is used, the rest stays', () => {
    env(atStart, {});
    write({
        address: 'B',
        daemons: [{ host: 'new', port: 2 }],
        paymentProcessing: { enabled: true, daemon: { host: 'new', port: 2 } },
        p2p: { enabled: false },
        BTCover17: false
    });
    assert.deepEqual(currentPools().coin, {
        fileName: 'coin.json',
        address: 'A',
        daemons: [{ host: 'new', port: 2 }],
        paymentProcessing: { enabled: true, daemon: { host: 'new', port: 2 } },
        p2p: { enabled: false },
        BTCover17: false
    });
});

test('what the file names no longer is the default again, not the value of the start', () => {
    env(atStart, {
        paymentProcessing: { enabled: false },
        p2p: { enabled: false }
    });
    write({ daemons: [{ host: 'new', port: 2 }] });
    assert.deepEqual(currentPools().coin, {
        fileName: 'coin.json',
        address: 'A',
        daemons: [{ host: 'new', port: 2 }],
        paymentProcessing: { enabled: false },
        p2p: { enabled: false }
    });
});

test('without a default it is gone: no wallet of the start is left to pay from', () => {
    env(atStart, {});
    write({ enabled: true });
    assert.deepEqual(currentPools().coin, {
        fileName: 'coin.json',
        address: 'A'
    });
});

test('a config that is not from a file is left as it is', () => {
    process.env.pools = JSON.stringify({ coin: { daemons: [1] } });
    assert.deepEqual(currentPools(), { coin: { daemons: [1] } });
});

test('a file that cannot be read is an error', () => {
    env(atStart, {});
    fs.writeFileSync('pool_configs/coin.json', '{ "daemons": [');
    assert.throws(() => currentPools());
    fs.rmSync('pool_configs/coin.json');
    assert.throws(() => currentPools());
});
