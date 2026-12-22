'use strict';
/*
 * The payment that is on its way, under <coin>:paymentSending. This note is written just before the wallet is asked to pay,
 * with all that the books get for it, and it goes when they have it. As long as it is there nothing else is paid, and every
 * run first finds out what became of it. So nobody is paid twice, and no payment is missing in the books, also when the
 * answer of the node is lost, Redis fails, or the process ends in the middle. (The same idea as in namp, src/paymentSending.ts.)
 *
 *   coin     the first part of the keys in Redis
 *   node     which wallet pays: another one cannot find a payment whose answer was lost
 *   expires  true for a coin that drops a payment when no block has taken it in time (Koto: 20 blocks). The books get such a
 *            payment in a later run, when it is deep enough in the chain; until then nothing else is paid
 *   ask      (method, params) => a promise of the node's answer; its errors have the 'code' that the node gave, or the 'type'
 *            of an answer that never came ('offline': the node was never asked)
 *   redis    (script, keys, args) => a promise of what that script returns
 *   standby  true where a standby takes the place of this Redis by itself (Sentinel). There a payment is sent only when a
 *            standby has confirmed its note, and none while no standby is connected. Else nothing is waited for
 *   patience milliseconds to wait for that (5000)
 *   log      (severity, text)
 */
const { randomUUID } = require('crypto');

// This file stays open as long as the process lives. So one can see from outside which payment processes have loaded it, and
// with it the version that writes a note before it pays (ls -l /proc/<pid>/fd): roll/on-host.py goes by that.
require('fs').openSync(__filename, 'r');

// blocks: what the wallet does not have so much after its note was not sent, and what is in no block so much after the last
// one that could take it is in none for good
const FINAL = 100;

// blocks: so deep in the chain the books get a payment that can expire
const DEEP = 6;

// minutes: a node whose last block is older is catching up, and has these hundred blocks in a moment
const OLD = 30;

// seconds between the look at the chain and the payment, as the hundred blocks count from that look
const SOON = 60;

// milliseconds between two looks at what the standby of Redis has
const EVERY = 200;

// The node's errors that say that nothing was sent. Any other one may come when the wallet has the payment already, as -4 does
// ("Transaction commit failed"), and then it goes out later.
const NO = [-3, -5, -6, -8, -13, -28, -32601];

const number = (amount) => Math.round(amount * 1e8);
const isHeight = (x) => Number.isSafeInteger(x) && x >= 0;
const isHash = (x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x);
const isAddress = (x) => typeof x === 'string' && /^\S+$/.test(x);

// What is wrong with the commands for the books, as a text. Redis does not take back what a script wrote before an error, so
// all of them are looked at before a payment is sent, and once more before anything is written: only what cannot fail is run.
const CHECK = `
    local function wrong(commands)
        -- what the commands before this one leave: the kind of a key that they make or delete, and the number in a field
        local kindOf, numberIn, gone = {}, {}, {}
        local function other(key, kind)
            local is = kindOf[key] or redis.call('TYPE', key).ok
            return is ~= 'none' and is ~= kind and key .. ' is a ' .. is
        end
        local function finite(x)
            return x and x == x and math.abs(x) ~= math.huge and x
        end
        -- a number as Redis reads it, which is stricter than Lua: no spaces around it, no other way to write it, and none
        -- that is too small to be one (1e-999 is 0 here, and no number there)
        local function number(text)
            local x = finite(tonumber(string.match(text, '^%-?%d+%.?%d*$') or string.match(text, '^%-?%d+%.?%d*[eE][-+]?%d+$')))
            return x and (x ~= 0 or not string.find(string.match(text, '^[^eE]*'), '[1-9]')) and x
        end
        -- a whole number as Redis reads it (no 01, no -0), and that it can hold: fifteen digits always are
        local function whole(text)
            return (text == '0' or string.match(text, '^%-?[1-9]%d*$')) and #text < 17
        end
        local kinds = { hincrbyfloat = 'hash', hset = 'hash', hdel = 'hash', smove = 'set', zadd = 'zset', zremrangebyrank = 'zset', del = '' }
        local parts = { hincrbyfloat = 4, hset = 4, hdel = 3, smove = 4, zadd = 4, zremrangebyrank = 4 }
        for _, command in ipairs(commands) do
            -- not unpack(): a del of thousands of rounds has more parts than that can give
            local name, key, field, value = command[1], command[2], command[3], command[4]
            local kind = kinds[name]
            if not kind or not key or parts[name] and #command ~= parts[name] then return tostring(name) .. ' is no command of the books' end
            local bad = kind ~= '' and other(key, kind) or name == 'smove' and other(field, kind)
            if bad then return bad end
            if name == 'smove' and redis.call('SISMEMBER', key, value) == 0 then return value .. ' is not in ' .. key .. ' any more' end
            numberIn[key] = numberIn[key] or {}
            if name == 'hincrbyfloat' then
                local add, has = number(value), number(numberIn[key][field] or not gone[key] and redis.call('HGET', key, field) or '0')
                if not (add and has and finite(add + has)) then return key .. ' ' .. field .. ' is no number, or gets none: ' .. tostring(value) end
                numberIn[key][field] = string.format('%.17g', add + has)
            end
            if name == 'hset' then numberIn[key][field] = value end
            if name == 'hdel' then numberIn[key][field] = '0' end
            if name == 'zadd' and not number(field) then return key .. ' gets no number: ' .. tostring(field) end
            if name == 'zremrangebyrank' and not (whole(field) and whole(value)) then
                return key .. ' gets no whole numbers: ' .. tostring(field) .. ' ' .. tostring(value)
            end
            if name == 'hincrbyfloat' or name == 'hset' or name == 'zadd' then kindOf[key] = kind end
            if name == 'smove' then kindOf[field] = kind end
            if name == 'del' then for i = 2, #command do kindOf[command[i]], numberIn[command[i]], gone[command[i]] = 'none', {}, true end end
        end
    end`;

// The note of a payment, when the books are as they were when the balances were read, and can take what it brings.
const START = `${CHECK}
    if there then return ours and '' or 'another payment is on its way' end
    if redis.call('ZCARD', KEYS[2]) ~= tonumber(ARGV[3]) then return 'the books got another payment since the balances were read' end
    local bad = wrong(cjson.decode(ARGV[4]))
    if bad then return bad end
    redis.call('SET', KEYS[1], ARGV[2])
    return ''`;

// All of it or nothing. A note that is still there beside its record in the books says that an error came all the same: so
// the note is there, with the txid, from the first thing that is written to the last one.
const BOOK = `${CHECK}
    local record, time, commands, payments, note = ARGV[2], ARGV[3], cjson.decode(ARGV[4]), tonumber(ARGV[5]), ARGV[6]
    if record ~= '' and redis.call('ZSCORE', KEYS[2], record) then
        return ours and 'the record is there, but maybe not all that belongs to it: set the rest right and delete ' .. KEYS[1] or ''
    end
    -- Also when its note is gone (its Redis may have lost it): the wallet has sent it, and without the books the next run
    -- would pay the same again. Had another process made it again since, its note were there, or one more payment in the books.
    if there and not ours then return 'another payment is on its way' end
    if redis.call('ZCARD', KEYS[2]) ~= payments then return 'the books got another payment since the balances were read' end
    local bad = wrong(commands)
    if bad then return bad end
    if record ~= '' then
        redis.call('SET', KEYS[1], note)
        redis.call('ZADD', KEYS[2], time, record)
    end
    for _, command in ipairs(commands) do redis.call(unpack(command)) end
    redis.call('DEL', KEYS[1])
    return ''`;

// What one Redis says in one answer: whether it has this payment's note, which process it is, whether it is the master, how
// much it has written, and how much of that a replica has confirmed ('' while none is connected). The numbers stay texts.
const LOOK = `
    local server, replication = redis.call('INFO', 'server'), redis.call('INFO', 'replication')
    local confirmed = ''
    for state, offset in string.gmatch(replication, 'slave%d+:ip=[^,]*,port=%d+,state=(%a+),offset=(%d+)') do
        if state == 'online' and (#offset > #confirmed or #offset == #confirmed and offset > confirmed) then confirmed = offset end
    end
    return { ours and 1 or 0, string.match(server, 'run_id:(%w+)') or '', string.match(replication, 'role:(%a+)') or '',
        string.match(replication, 'master_repl_offset:(%d+)') or '', confirmed }`;

// a >= b, for whole numbers written as texts
const atLeast = (a, b) =>
    a.length > b.length || (a.length === b.length && a >= b);

// as Redis gets them; a del of very many keys in pieces that a script can pass on
const texts = (books) =>
    JSON.stringify(
        books.flatMap(([name, ...rest]) => {
            const parts = [];
            if (name.toLowerCase() === 'del')
                for (let i = 0; i < rest.length; i += 1000)
                    parts.push(['del', ...rest.slice(i, i + 1000).map(String)]);
            return parts.length
                ? parts
                : [[name.toLowerCase(), ...rest.map(String)]];
        })
    );

module.exports = function ({
    coin,
    node,
    expires,
    ask,
    redis,
    standby,
    patience = 5000,
    log
}) {
    const keys = [coin + ':paymentSending', coin + ':payments'];

    // Every payment has an id of its own: so a script may run again when its answer was lost, and of two processes that pay
    // the same coin neither takes the payment of the other for its own.
    const run = (id, script, ...args) =>
        redis(
            `local there = redis.call('GET', KEYS[1])
            local ours = there and cjson.decode(there).id == ARGV[1]
            ${script}`,
            keys,
            [id, ...args].map(String)
        );

    const drop = ({ id }) =>
        run(id, `if ours then redis.call('DEL', KEYS[1]) end`);
    // Only as it was read: another process may have found the payment meanwhile, and have written its txid there ('changed').
    // And only when the books are as they were when its balances were read, with nothing of it in them ('booked' when not):
    // after an error in the middle of BOOK a part of it is there, and making it again would pay that part twice.
    const dropAsRead = ({ id, payment, payments }, text) =>
        run(
            id,
            `if not ours or there ~= ARGV[2] then return 'changed' end
            if redis.call('ZCARD', KEYS[2]) ~= tonumber(ARGV[4]) or ARGV[3] ~= '' and redis.call('ZSCORE', KEYS[2], ARGV[3]) then return 'booked' end
            redis.call('DEL', KEYS[1])
            return ''`,
            text,
            payment.txid ? JSON.stringify(payment) : '',
            payments
        );
    // After the payment has gone out, its note gets the txid. A note that is gone by then comes back (its Redis may have lost
    // it, and without it the next run would pay the same again), unless the books have the payment already. False when the
    // note of another payment is in its place.
    const keep = async (sending) =>
        (await run(
            sending.id,
            `if there and not ours then return 0 end
            if ours or not redis.call('ZSCORE', KEYS[2], ARGV[3]) then redis.call('SET', KEYS[1], ARGV[2]) end
            return 1`,
            JSON.stringify(sending),
            JSON.stringify(sending.payment)
        )) === 1;

    // an answer of Redis that never came says nothing: what was asked for may be done, or not
    const lost = (what) => (error) => {
        throw new Error(
            `nobody knows whether ${what} (${error.message}): the next run looks`
        );
    };

    /** An answer that is not what it should be decides nothing about money: it is an error. */
    async function get(method, params, good) {
        const answer = await ask(method, params);
        if (!good(answer))
            throw new Error(
                `${method}: this is no answer: ${String(JSON.stringify(answer)).slice(0, 80)}`
            );
        return answer;
    }
    const getHash = (height) => get('getblockhash', [height], isHash);
    const getBlock = (hash, height) =>
        get(
            'getblock',
            [hash],
            (x) =>
                x &&
                x.hash === hash &&
                x.height === height &&
                Number.isFinite(x.time) &&
                Array.isArray(x.tx) &&
                x.tx.length > 0 &&
                x.tx.every(isHash) &&
                (!x.height || isHash(x.previousblockhash))
        );

    /** How high the chain is. An error while the node is catching up. */
    async function getHeight() {
        const height = await get('getblockcount', [], isHeight);
        const { time } = await getBlock(await getHash(height), height);
        const seconds = Date.now() / 1000 - time;
        if (seconds > OLD * 60)
            throw new Error(
                `the last block of the node is ${Math.round(seconds / 60)} minutes old`
            );
        return height;
    }

    /** The books get all of a run: what `books` has, and the record of its payment, if it made one. Only when they are as they
     * were when the balances were read, with `payments` in them. */
    async function write(sending) {
        const { id = '', payment, books, payments } = sending;
        const record = payment
            ? [JSON.stringify(payment), payment.time]
            : ['', 0];
        const wrong = await run(
            id,
            BOOK,
            ...record,
            texts(books),
            payments,
            payment ? JSON.stringify(sending) : ''
        ).catch(
            lost(
                payment
                    ? `the books have the payment ${payment.txid}`
                    : 'the books have this run'
            )
        );
        if (wrong)
            throw new Error(
                `the books do not get ${payment ? 'the payment ' + payment.txid : 'this run'}: ${wrong}`
            );
    }

    /** Which of these transactions the books have. Only the ids come back: a year of books is megabytes. */
    const inBooks = async (txids, since) =>
        new Set(
            await redis(
                `local asked, found = {}, {}
                for i = 2, #ARGV do asked[ARGV[i]] = true end
                for _, record in ipairs(redis.call('ZRANGEBYSCORE', KEYS[2], ARGV[1], '+inf')) do
                    local txid = string.match(record, '"txid"%s*:%s*"([^"]*)"')
                    if asked[txid or ''] then table.insert(found, txid) end
                end
                return found`,
                keys,
                // a day before the oldest one, as clocks differ
                [String((since - 86400) * 1000), ...txids]
            )
        );

    /** The txid of the payment on its way, if the wallet has it. It is known by what it pays to whom, and the books do not
     * have it: payments before it may have paid the same. */
    async function findSent({ height, payment }) {
        const since = await getHash(Math.max(height - FINAL, 0));
        // All of the list: one with something else in it does not say what was sent. Of a payment it says how much (-nan is
        // none: that comes here as 0), to whom when the wallet can tell (Koto's cannot for what it shields; an empty text is
        // no address), and whether a block can still take it (in a block and abandoned is neither)
        const isEntry = (e) =>
            e &&
            typeof e.category === 'string' &&
            (e.category !== 'send' ||
                (isHash(e.txid) &&
                    Number.isFinite(e.amount) &&
                    e.amount < 0 &&
                    Number.isFinite(e.time) &&
                    Number.isInteger(e.confirmations) &&
                    (e.address === undefined || isAddress(e.address)) &&
                    (expires
                        ? typeof e.status === 'string' &&
                          (e.status !== 'expired' || e.confirmations < 1)
                        : ['boolean', 'undefined'].includes(
                              typeof e.abandoned
                          ) && !(e.abandoned && e.confirmations > 0))));
        const { transactions } = await get(
            'listsinceblock',
            [since],
            (x) =>
                x &&
                Array.isArray(x.transactions) &&
                x.transactions.every(isEntry)
        );
        const sent = {};
        for (const entry of transactions) {
            // not what can never come any more. Koto's wallet also calls -1 what its node has not taken yet
            const alive = expires
                ? entry.status !== 'expired'
                : entry.confirmations >= 0 && !entry.abandoned;
            if (entry.category !== 'send' || !alive) continue;
            const tx = (sent[entry.txid] ??= { outputs: [], time: entry.time });
            // '?': the wallet does not show to whom
            tx.outputs.push(
                (entry.address ?? '?') + ' ' + number(-entry.amount)
            );
        }
        const txids = Object.keys(sent);
        if (!txids.length) return undefined;
        const booked = await inBooks(
            txids,
            txids.reduce(
                (least, txid) => Math.min(least, sent[txid].time),
                Infinity
            )
        );
        const unknown = txids.filter((txid) => !booked.has(txid));
        if (!unknown.length) return undefined;

        const asked = [];
        for (const miner in payment.amounts) {
            // the node may write the address in another way than the miner
            const { isvalid, address } = await get(
                'validateaddress',
                [miner],
                (x) =>
                    x &&
                    typeof x.isvalid === 'boolean' &&
                    (!x.isvalid || isAddress(x.address))
            );
            asked.push(
                (isvalid ? address : miner) +
                    ' ' +
                    number(payment.amounts[miner])
            );
        }
        const all = asked.sort().join();
        const same = unknown.filter(
            (txid) => sent[txid].outputs.sort().join() === all
        );
        // the wallet does not show what it takes for its own change, also when a miner is paid there; and what it shows without
        // an address may have gone to any of them
        const amounts = asked.map((output) => output.split(' ')[1]);
        const part = unknown.filter((txid) =>
            sent[txid].outputs.some(
                (output) =>
                    asked.includes(output) ||
                    (output.startsWith('? ') &&
                        amounts.includes(output.slice(2)))
            )
        );
        // one that pays just this, and no other one that pays some of it
        if (same.length > 1 || part.length > same.length)
            throw new Error(
                `${part.join(' and ')}: not in the books, and pays the same, a part of it, or more. ` +
                    `If this is the payment, write it as payment.txid into ${keys[0]}`
            );
        return same[0];
    }

    /** How deep in the chain the payment is: 0 is in no block. Every node can tell, not only that of the wallet. From the last
     * block down to a hundred blocks before the last one when it was made, as the chain may have changed there since. */
    async function depth({ height, payment }, now) {
        const top = await getHash(now);
        let at = 0,
            its;
        for (
            let hash = top, h = now;
            h >= Math.max(height - FINAL, 0) && !at;
            h--
        ) {
            const block = await getBlock(hash, h);
            if (block.tx.includes(payment.txid)) [at, its] = [h, hash];
            hash = block.previousblockhash;
        }
        // one chain all the way, when its last block is still where it was; then nothing is known
        if ((await getHash(now)) !== top || (at && (await getHash(at)) !== its))
            throw new Error(
                'the chain changed while the last payment was looked for: the next run looks again'
            );
        return at ? now - at + 1 : 0;
    }

    /** Why nobody knows that a standby of this Redis has the note, or '' when one has it. Every answer says by itself which
     * Redis gave it, so it does not matter over which connection it came, or whether it was asked twice: the Redis that
     * shows the note says how much it has written by then, and the standby has the note when the same Redis, still the
     * master and still with the note, says that a replica has confirmed that much. */
    async function standbyHasNot(id) {
        const until = Date.now() + patience;
        for (let server, written; ;) {
            const answer = await run(id, LOOK);
            const [ours, now, role, offset, confirmed] = Array.isArray(answer)
                ? answer.map(String)
                : [];
            if (
                !/^\w+$/.test(now ?? '') ||
                !/^\d+$/.test(offset ?? '') ||
                !/^\d*$/.test(confirmed ?? 'x')
            )
                return 'Redis did not say what its standby has';
            if (ours !== '1')
                return 'the note of the payment is gone from Redis (did its standby take over?)';
            if (role !== 'master' || (server && now !== server))
                return 'another Redis answers now than the one that had the note of the payment (a failover?), so nobody knows whether a standby has it';
            if (!server) [server, written] = [now, offset];
            // not at 0: there is a replica that has confirmed nothing yet, and a Redis that never had one has written as much
            if (confirmed && confirmed !== '0' && atLeast(confirmed, written))
                return '';
            if (Date.now() >= until)
                return `no standby of Redis confirmed the note of the payment within ${patience / 1000} seconds (is one connected?)`;
            await new Promise((resolve) => setTimeout(resolve, EVERY));
        }
    }

    /** True when no payment is on its way any more: this run can pay. */
    async function settle() {
        let text = await redis(`return redis.call('GET', KEYS[1])`, keys, []);
        if (!text) return true;
        const sending = JSON.parse(text);
        const payment = sending?.payment;
        if (
            !payment?.amounts ||
            typeof payment.amounts !== 'object' ||
            !Number.isFinite(payment.time) ||
            !isHeight(sending.height) ||
            !Array.isArray(sending.books) ||
            (payment.txid && !isHash(payment.txid))
        )
            throw new Error(
                `${keys[0]} is no note of a payment (a txid has 64 letters and digits): no payments until it is set right`
            );
        // first, so that it is not ahead of what is asked next
        const height = await getHeight();
        const top = await getHash(height);
        // it has its txid when the node has told it, when it was found, or when somebody has written it there
        if (!payment.txid) {
            if (sending.node !== node) {
                log(
                    'error',
                    `Only the wallet of ${sending.node} knows whether the last payment was sent: no payments from ${node} until ${keys[0]} is settled there`
                );
                return false;
            }
            const txid = await findSent(sending);
            if (txid) {
                payment.txid = txid;
                // also a note that is gone meanwhile (its Redis may have lost it): the next run would pay the same again
                if (!(await keep(sending))) {
                    log(
                        'warning',
                        `${keys[0]} is the note of another payment now: another process is at it, and nothing is done here`
                    );
                    return false;
                }
                text = JSON.stringify(sending);
            }
        }
        const deep = payment.txid && expires ? await depth(sending, height) : 0;
        if (payment.txid && (!expires || deep >= DEEP)) {
            await write(sending);
            log(
                'special',
                'The last payment was sent, and is in the books now; txid: ' +
                    payment.txid
            );
            return true;
        }
        if (deep) {
            log(
                'debug',
                `The last payment (${payment.txid}) is ${deep} blocks deep: the books get it at ${DEEP}, and nothing else is paid until then`
            );
            return false;
        }
        // The hundred blocks: of one that the wallet does not have, since its note; of one that it has, since the last block
        // that can take it. Only the payment itself says which one that is (nobody knows when it was really made), and when
        // it is in no block only its wallet has it.
        let [last, what] = [
            sending.height,
            'The wallet does not have the last payment'
        ];
        if (payment.txid) {
            if (sending.node !== node) {
                log(
                    'error',
                    `Only the wallet of ${sending.node} knows whether a block can still take the last payment (${payment.txid}): no payments from ${node} until then`
                );
                return false;
            }
            // what the node says by itself does not say what it is about
            const unsaid = (error) => {
                throw new Error(
                    `the wallet does not say whether a block can still take the last payment (${payment.txid}): ${error.message}. Nothing is made again until it does, see ${keys[0]}`
                );
            };
            const { confirmations, hex } = await get(
                'gettransaction',
                [payment.txid],
                (x) =>
                    x &&
                    x.txid === payment.txid &&
                    Number.isInteger(x.confirmations) &&
                    typeof x.hex === 'string'
            ).catch(unsaid);
            // the chain is changing, or one of the two is no answer
            if (confirmations > 0)
                throw new Error(
                    `the wallet has the last payment (${payment.txid}) in a block, and the chain does not: the next run looks again`
                );
            const { expiryheight } = await get(
                'decoderawtransaction',
                [hex],
                (x) => x && x.txid === payment.txid && isHeight(x.expiryheight)
            ).catch(unsaid);
            if (!expiryheight)
                throw new Error(
                    `the last payment (${payment.txid}) is in no block, and a block can take it for ever: nothing is made again by itself, see ${keys[0]}`
                );
            [last, what] = [
                expiryheight,
                `The last payment (${payment.txid}) is in no block`
            ];
        }
        if (height - last < FINAL) {
            log(
                'warning',
                `${what} yet: no payments until then, or until block ${last + FINAL}, the node is at ${height}`
            );
            return false;
        }
        // all of this was said about one chain: its last block is still where it was
        if ((await getHash(height)) !== top)
            throw new Error(
                'the chain changed while the last payment was looked for: the next run looks again'
            );
        const kept = await dropAsRead(sending, text);
        if (kept === 'booked')
            throw new Error(
                `the last payment is to be made again (${what.charAt(0).toLowerCase() + what.slice(1)}, ${FINAL} blocks later), and the books are not as they were ` +
                    `when its balances were read: they got another payment, or a part of this one before an error. Nothing is made again by itself: set the books right and delete ${keys[0]}`
            );
        if (kept !== '') {
            log(
                'warning',
                `${keys[0]} is not as this run has read it: another process has changed it, and nothing is made again here`
            );
            return false;
        }
        log('warning', `${what}, ${FINAL} blocks later: it is made again`);
        return true;
    }

    /** Pays. `payments` is how many payments the books had when the balances were read: one more has taken from these since.
     * The answer is { txid }, and the books have it (or will, see `expires`), or { refused }, and nothing was sent. When nobody
     * knows, or nothing can be sent now, it fails: no more payments in this run. `sent` is told the txid before the books are
     * written. */
    async function pay({ amounts, minConf, payment, books, payments, sent }) {
        const begun = Date.now();
        if (!Number.isFinite(payment.time))
            throw new Error('nothing was sent: the payment has no time');
        const sending = {
            id: randomUUID(),
            node,
            height: await getHeight(),
            payment,
            books,
            payments
        };
        // from the moment Redis is asked to write the note; not when it said no
        let wrong,
            why,
            mayBeThere = true;
        try {
            wrong = await run(
                sending.id,
                START,
                JSON.stringify(sending),
                payments,
                texts(books)
            );
            if (wrong) mayBeThere = false;
            // where a standby takes the place of this Redis by itself: without the note there, the same would be paid again
            else if (standby) why = await standbyHasNot(sending.id);
            // and when it has failed since the note was written, the Redis that answers now may never have got it
            else if ((await run(sending.id, `return ours and 1 or 0`)) !== 1)
                why =
                    'the note of the payment is gone from Redis (did its standby take over?)';
        } catch (error) {
            why = `Redis did not take the note of the payment, or did not say whether its standby has it (${error.message})`;
        }
        const seconds = (Date.now() - begun) / 1000;
        if (!wrong && !why && seconds > SOON)
            why = `it took ${Math.round(seconds)} seconds to get ready`;
        if (wrong || why) {
            // only its own. A note that stays is waited for like a payment whose answer was lost: better without it
            let left = '';
            if (mayBeThere)
                await drop(sending).catch((error) => {
                    left = `. Its note could not be removed either (${error.message}): if it is still there, the next runs wait for it as for a payment whose answer was lost`;
                });
            throw new Error(`nothing was sent: ${wrong || why}${left}`);
        }

        try {
            payment.txid = await get(
                'sendmany',
                ['', amounts, minConf],
                isHash
            );
        } catch (error) {
            if (
                !NO.includes(error.code) &&
                !['offline', 'unauthorized'].includes(error.type)
            )
                throw new Error(
                    `nobody knows whether the payments were sent (${error.message}): the next run looks into the wallet`
                );
            await drop(sending);
            return { refused: error };
        }
        sent(payment.txid);
        // The note gets the txid before the books get anything. When they take only a part of it, the next run knows the
        // payment by its txid; it could not find it in the wallet any more, as the record in the books hides it there.
        if (
            !(await keep(sending).catch(
                lost(
                    `the note of the payment ${payment.txid}, which was sent, has its txid`
                )
            ))
        )
            throw new Error(
                `the payment ${payment.txid} was sent, and the note of another payment is in the place of its own: ` +
                    `the books do not get it by themselves, see ${keys[0]} and ${keys[1]}`
            );
        if (!expires) await write(sending);
        return { txid: payment.txid };
    }

    return { settle, pay, write };
};
