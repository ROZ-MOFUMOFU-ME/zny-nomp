import fs from 'node:fs';
import net from 'node:net';
import jsonMinify from 'node-json-minify';

var defaultPort = 17117;
var defaultHost = '127.0.0.1';

function validPort(value) {
    return (
        (typeof value === 'number' || typeof value === 'string') &&
        /^\d+$/.test(value) &&
        Number(value) >= 1 &&
        Number(value) <= 65535
    );
}

function configuredPort() {
    try {
        const file = new URL('../config.json', import.meta.url);
        const { cliPort } = JSON.parse(
            jsonMinify(fs.readFileSync(file, 'utf8'))
        );
        if (validPort(cliPort)) return Number(cliPort);
    } catch {
        // Parsing errors can include other parts of the configuration.
    }
    return defaultPort;
}

var args = process.argv.slice(2);
var params = [];
var options = {};

for (var i = 0; i < args.length; i++) {
    if (args[i].indexOf('-') === 0 && args[i].indexOf('=') !== -1) {
        var s = args[i].substr(1).split('=');
        if (s[0] === 'port' && (s.length !== 2 || !validPort(s[1]))) {
            console.error('Invalid -port: expected an integer from 1 to 65535');
            process.exit(1);
        }
        options[s[0]] = s[1];
    } else params.push(args[i]);
}

var command = params.shift();
var port = options.port || configuredPort();
var host = options.host || defaultHost;

var client = net
    .connect(port, host, function () {
        client.write(
            JSON.stringify({
                command: command,
                params: params,
                options: options
            }) + '\n'
        );
    })
    .on('error', function (error) {
        if (error.code === 'ECONNREFUSED')
            console.log(
                'Could not connect to NOMP instance at ' + host + ':' + port
            );
        else console.log('Socket error ' + JSON.stringify(error));
    })
    .on('data', function (data) {
        console.log(data.toString());
    })
    .on('close', function () {});
