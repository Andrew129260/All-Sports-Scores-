/* Run: node tests/js/preload-retry.test.js
 * Verify a watch-initiated Retry forces a new phone snapshot and transient
 * Bluetooth busy failures on PRELOAD_RESULT have a bounded retry.
 */
const assert = require('assert');
const listeners = {};
const sent = [];
global.localStorage = {getItem() {return null;}, setItem() {}};
global.Pebble = {
    addEventListener(name, fn) { listeners[name] = fn; },
    sendAppMessage(payload, success, failure) {
        sent.push(payload);
        if (sent.length === 1) {
            failure({error: 'APP_MSG_BUSY'});
        } else if (success) {
            success();
        }
    }
};

const api = require('../../src/pkjs/api');
let forced = null;
api.getDivisionSnapshot = (_sport, _league, onLoad, _onError, forceRefresh) => {
    forced = forceRefresh;
    onLoad([], {updatedAtMs: 0, partial: false});
};
require('../../src/pkjs/index');

listeners.appmessage({payload: {
    REQUEST_ID: 44, PRELOAD_LEAGUE: 1, LEAGUE_INDEX: 2, FORCE_REFRESH: 1
}});
assert.strictEqual(forced, true,
    'A watch-initiated Retry must not reuse a stale preload');

setTimeout(() => {
    assert.strictEqual(sent.length, 2);
    assert.deepStrictEqual(sent[1], sent[0]);
    assert.strictEqual(sent[1].PRELOAD_RESULT, 1);
    console.log('Preload forced Retry and status-packet Bluetooth retry: passed');
}, 250);
