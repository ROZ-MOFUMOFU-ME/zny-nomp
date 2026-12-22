import fs from 'fs';
import jsonMinify from 'node-json-minify';

/* init.js reads the configs once, and hands them to every process that it forks, also to one that it forks days later.
   Which daemons to use is read again here: so a changed config comes into use by replacing the processes one after the
   other, while the rest of them goes on serving the miners. A config that cannot be read ends the process, and init.js
   forks it again two seconds later: to work, or to pay, with the daemon of days ago would be worse. */
const again = ['daemons', 'p2p', 'paymentProcessing', 'BTCover17'];

export default function () {
    const pools = JSON.parse(process.env.pools);
    // the defaults of config.json, as init.js read them
    const defaults =
        JSON.parse(process.env.portalConfig || '{}').defaultPoolConfigs || {};
    for (const poolOptions of Object.values(pools)) {
        if (!poolOptions.fileName) continue; // not from init.js
        const now = JSON.parse(
            jsonMinify(
                fs.readFileSync('pool_configs/' + poolOptions.fileName, {
                    encoding: 'utf8'
                })
            )
        );
        // What the file does not name is the default, as in init.js, and not what the file named when init.js read
        // it: a wallet that was taken out of the file must not be paid from any more.
        for (const key of again) {
            if (key in now) poolOptions[key] = now[key];
            else if (key in defaults)
                poolOptions[key] = structuredClone(defaults[key]);
            else delete poolOptions[key];
        }
    }
    return pools;
}
