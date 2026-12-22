import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';

let run = 0;
async function invoke(t, config, ...args) {
    const original = process.argv;
    t.after(() => {
        process.argv = original;
    });
    process.argv = ['node', 'cli.js', 'blocknotify', 'coin', 'hash', ...args];
    const file = new URL('../config.json', import.meta.url);
    const reads = [];
    const read = fs.readFileSync;
    t.mock.method(fs, 'readFileSync', (path, ...options) => {
        if (path.href !== file.href) return read(path, ...options);
        reads.push(path.href);
        if (config === undefined) throw new Error('missing');
        return config;
    });
    const output = [];
    t.mock.method(console, 'log', (...parts) => output.push(parts.join(' ')));
    const socket = new EventEmitter();
    let connection, send, payload;
    socket.write = (line) => {
        payload = JSON.parse(line);
    };
    t.mock.method(net, 'connect', (port, host, callback) => {
        connection = { port, host };
        send = callback;
        return socket;
    });
    await import('../scripts/cli.js?run=' + ++run);
    send();
    socket.emit('error', { code: 'ECONNREFUSED' });
    const explicit = args.some((arg) => arg.startsWith('-port='));
    assert.deepEqual(reads, explicit ? [] : [file.href]);
    assert.deepEqual(output, [
        'Could not connect to NOMP instance at ' +
            connection.host +
            ':' +
            connection.port
    ]);
    assert.equal(payload.command, 'blocknotify');
    assert.deepEqual(payload.params, ['coin', 'hash']);
    return { ...connection, options: payload.options };
}

test('explicit CLI port takes precedence without opening config', async (t) => {
    const result = await invoke(
        t,
        '{"cliPort":17121}',
        '-port=18111',
        '-host=local'
    );
    assert.deepEqual(result, {
        host: 'local',
        port: '18111',
        options: { port: '18111', host: 'local' }
    });
});

test('CLI uses only top-level cliPort relative to cli.js', async (t) => {
    const result = await invoke(
        t,
        `{ // "cliPort": 1000
          "other": {"cliPort": 2000}, "cliPort": 17121, "host": "unused"
        }`
    );
    assert.deepEqual(result, { host: '127.0.0.1', port: 17121, options: {} });
});

test('a host override still uses the configured port', async (t) => {
    const result = await invoke(t, '{"cliPort":17121}', '-host=local');
    assert.deepEqual(result, {
        host: 'local',
        port: 17121,
        options: { host: 'local' }
    });
});

for (const [config, expected] of [
    ['{"cliPort":"17122"}', 17122],
    [undefined, 17117],
    ['{"other":"private", broken}', 17117],
    ['{"other":{"cliPort":17121}}', 17117],
    ['{"cliPort":65536}', 17117],
    ['{"cliPort":0}', 17117],
    ['{"cliPort":1.5}', 17117],
    ['{"cliPort":"17121x"}', 17117],
    ['{"cliPort":true}', 17117]
]) {
    test('CLI port for ' + config, async (t) => {
        assert.equal((await invoke(t, config)).port, expected);
    });
}

for (const port of ['1', '65535']) {
    test('explicit CLI port accepts ' + port, async (t) => {
        assert.equal((await invoke(t, undefined, '-port=' + port)).port, port);
    });
}

for (const port of ['', 'abc', '1.5', '12x', '12=3', '-1', '0', '65536']) {
    test('CLI rejects -port=' + port + ' before connecting', async (t) => {
        const exit = new Error('exit');
        const stop = t.mock.method(process, 'exit', () => {
            throw exit;
        });
        const error = t.mock.method(console, 'error', () => {});
        await assert.rejects(
            invoke(t, '{"cliPort":17121}', '-port=' + port),
            exit
        );
        assert.equal(stop.mock.calls[0].arguments[0], 1);
        assert.match(error.mock.calls[0].arguments[0], /-port/);
        assert.equal(net.connect.mock.callCount(), 0);
    });
}
