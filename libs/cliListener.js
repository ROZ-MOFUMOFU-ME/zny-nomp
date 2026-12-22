import { EventEmitter } from 'events';
import net from 'net';

var listener = function listener(port) {
    var _this = this;

    var emitLog = function (text) {
        _this.emit('log', text);
    };

    this.start = function () {
        net.createServer(function (c) {
            var data = '';
            c.on('data', function (d) {
                data += d;
                if (data.slice(-1) !== '\n') return;
                // This runs in the master: what is thrown here ends the whole pool.
                try {
                    var message = JSON.parse(data);
                    _this.emit(
                        'command',
                        message.command,
                        message.params || [],
                        message.options || {},
                        function (reply) {
                            c.end(reply);
                        }
                    );
                } catch (e) {
                    emitLog(
                        'CLI command failed (' +
                            e.message +
                            '): ' +
                            data.trim().slice(0, 200)
                    );
                    c.end('failed: ' + e.message);
                }
            });
            c.on('error', function () {});
        }).listen(port, '127.0.0.1', function () {
            emitLog('CLI listening on port ' + port);
        });
    };
};

listener.prototype.__proto__ = EventEmitter.prototype;

export default listener;
