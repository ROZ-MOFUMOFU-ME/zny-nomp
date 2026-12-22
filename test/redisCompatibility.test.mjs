import { test } from 'node:test';
import assert from 'node:assert/strict';
import ShareProcessor, {
    payoutAddress,
    roundsWithShares
} from '../libs/shareProcessor.js';
import { networkRateStats } from '../libs/statsUtil.js';

const block = {
    height: 21,
    worker: 'addr.rig',
    difficulty: 1.25,
    blockHash: 'abc',
    txHash: 'def'
};

function recorder(failed = []) {
    const batches = [];
    const executions = [];
    const errors = [];
    const connection = {
        on() {},
        async info() {
            return 'redis_version:7.0.0\r\n';
        },
        getMasterNode() {},
        multi() {
            const commands = [];
            batches.push(commands);
            return {
                addCommand(readonly, command) {
                    assert.equal(readonly, false);
                    commands.push(command);
                },
                async exec() {
                    executions.push(commands.slice());
                    const replies = commands.map(([name, key]) =>
                        failed.some(([cmd, k]) => cmd === name && k === key)
                            ? new Error('ERR no such key')
                            : 1
                    );
                    const errorIndexes = replies.flatMap((r, i) =>
                        r instanceof Error ? [i] : []
                    );
                    if (errorIndexes.length)
                        throw Object.assign(new Error('MULTI failed'), {
                            replies,
                            errorIndexes
                        });
                    return replies;
                }
            };
        }
    };
    const processor = new ShareProcessor(
        { error: (...args) => errors.push(args.at(-1)) },
        { coin: { name: 'c' } },
        () => connection
    );
    return { processor, batches, executions, errors };
}

test('one EXEC saves the legacy block and both snapshots', async (t) => {
    const { processor, batches, executions, errors } = recorder();
    t.mock.method(Date, 'now', () => 1700000000123);
    await processor.handleShare(true, true, block);
    assert.deepEqual(errors, []);
    assert.equal(batches.length, 1);
    assert.equal(executions.length, 1);
    assert.deepEqual(executions[0], [
        ['hincrbyfloat', 'c:shares:roundCurrent', 'addr.rig', '1.25'],
        ['hincrby', 'c:stats', 'validShares', '1'],
        ['zadd', 'c:hashrate', '1700000000', '1.25:addr.rig:1700000000123'],
        ['renamenx', 'c:shares:roundCurrent', 'c:shares:round21'],
        ['renamenx', 'c:shares:timesCurrent', 'c:shares:times21'],
        ['sadd', 'c:blocksPending', 'abc:def:21:addr.rig:1700000000123'],
        ['hincrby', 'c:stats', 'validBlocks', '1']
    ]);
});

test('invalid shares update stats and negative hashrate', async () => {
    const { processor, executions } = recorder();
    await processor.handleShare(false, false, {
        worker: block.worker,
        difficulty: block.difficulty
    });
    const [commands] = executions;
    assert.equal(commands.length, 2);
    assert.deepEqual(commands[0], ['hincrby', 'c:stats', 'invalidShares', '1']);
    assert.match(commands[1][3], /^-1\.25:addr\.rig:\d+$/);
});

test('only a missing time hash is ignored in MULTI errors', async () => {
    const time = ['renamenx', 'c:shares:timesCurrent'];
    const first = recorder([time]);
    await first.processor.handleShare(true, true, block);
    assert.deepEqual(first.errors, []);
    const both = recorder([time, ['renamenx', 'c:shares:roundCurrent']]);
    await both.processor.handleShare(true, true, block);
    assert.equal(both.errors.length, 1);
    assert.match(both.errors[0], /renamenx c:shares:roundCurrent/);
    assert.doesNotMatch(both.errors[0], /timesCurrent|hincrbyfloat/);

    const add = recorder([['hincrbyfloat', 'c:shares:roundCurrent']]);
    await add.processor.handleShare(true, true, block);
    assert.match(add.errors[0], /hincrbyfloat c:shares:roundCurrent/);
    assert.doesNotMatch(add.errors[0], /rename/);
});

test('a second solution of a height keeps the round of the first one', async () => {
    const { processor, executions, errors } = recorder();
    const share = (worker, difficulty) =>
        processor.handleShare(true, false, { worker, difficulty });
    await share('a.1', 3);
    await share('b.1', 5);
    await processor.handleShare(true, true, { ...block, worker: 'a.1' });
    await share('b.1', 0.5);
    const twin = { ...block, worker: 'a.1', blockHash: 'abd' };
    await processor.handleShare(true, true, twin);
    await share('b.1', 2);
    await processor.handleShare(true, true, { ...twin, height: 22 });
    assert.deepEqual(errors, []);

    // what Redis makes of the commands
    const hashes = {};
    const pending = [];
    for (const [name, key, ...rest] of executions.flat()) {
        if (name === 'hincrbyfloat') {
            hashes[key] ??= {};
            hashes[key][rest[0]] = (hashes[key][rest[0]] ?? 0) + +rest[1];
        } else if (name.startsWith('rename') && hashes[key]) {
            if (name === 'renamenx' && hashes[rest[0]]) continue;
            hashes[rest[0]] = hashes[key];
            delete hashes[key];
        } else if (name === 'sadd') pending.push(rest[0].split(':')[2]);
    }
    assert.deepEqual(pending, ['21', '21', '22']);
    assert.deepEqual(hashes, {
        'c:shares:round21': { 'a.1': 4.25, 'b.1': 5 },
        'c:shares:round22': { 'a.1': 2.5, 'b.1': 2.5 }
    });
});

test('missing shares keep paying blocks pending, not orphans; PPLNT times and payment limit', () => {
    const rounds = [
        'generate',
        'orphan',
        'generate',
        'generate',
        'kicked',
        'immature',
        'kicked'
    ].map((category, height) => ({ category, height }));
    const missing = [];
    const kept = roundsWithShares(
        rounds,
        [null, {}, { 'a.1': '1.25' }, { b: '5' }, { c: '6' }, {}, null],
        [{ a: '90' }, null, { a: '12' }, {}, null, null, null],
        1,
        (r) => missing.push(r.height)
    );
    assert.deepEqual(missing, [0, 5]);
    assert.deepEqual(
        kept.map((r) => [r.height, r.category]),
        [
            [1, 'orphan'],
            [2, 'generate'],
            [3, 'immature'],
            [4, 'kicked'],
            [6, 'kicked']
        ]
    );
    assert.deepEqual(kept[0].workerShares, {});
    assert.deepEqual(kept[1].workerTimes, { a: '12' });
    assert.deepEqual(kept[1].workerShares, { 'a.1': '1.25' });
    assert.deepEqual(kept[3].workerShares, { c: '6' });
    assert.deepEqual(kept[4].workerShares, {});
});

test('network rate follows both writers including rollback', () => {
    const legacy = { networkSols: '5000' };
    const current = { networkHash: '3000' };
    const both = { ...legacy, ...current };
    assert.deepEqual(networkRateStats(legacy, 'ZNY'), {
        networkHash: '5000',
        networkHashString: '5.00 KH/s',
        networkSols: '5000',
        networkSolsString: '5.00 KH/s'
    });
    assert.equal(networkRateStats(both, 'ZNY').networkHash, '5000');
    assert.equal(networkRateStats(both, 'SUSU').networkSols, '3000');
    assert.equal(networkRateStats(current, 'ZNY').networkSols, '3000');
    assert.equal(networkRateStats(null, 'ZNY').networkHash, 0);
});

test('legacy worker keys use the pool prefix and reject bad hex', () => {
    const pool = '1111111111111111111114oLvT2';
    assert.equal(payoutAddress('addr.rig', pool), 'addr');
    assert.equal(payoutAddress('.rig', pool), null);
    assert.equal(payoutAddress(null, pool), null);
    assert.equal(
        payoutAddress('11'.repeat(20) + '.rig', pool),
        '12ZEw5Hcv1hTb6YUQJ69y1V7uhcoDz92PH'
    );
    assert.equal(payoutAddress('1'.repeat(39) + 'x.rig', pool), null);
    assert.equal(payoutAddress('11'.repeat(20), false), null);
    const twoBytePrefix = '11111111111111111111116iowaD';
    assert.equal(payoutAddress('11'.repeat(20), twoBytePrefix), null);
});
