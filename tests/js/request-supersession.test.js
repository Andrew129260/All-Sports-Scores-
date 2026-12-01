/* Run with: node tests/js/request-supersession.test.js
 * A manual Retry must bypass an in-flight (non-forced) category preload.
 */
const assert = require('assert');

global.localStorage = {getItem() { return null; }, setItem() {}};
global.Pebble = {
    addEventListener() {},
    getActiveWatchInfo() { return {platform: 'basalt'}; }
};

const pending = [];
global.XMLHttpRequest = class {
    open(_method, url) { this.url = url; }
    send() { pending.push(this); }
    abort() {}
};

const api = require('../../src/pkjs/api');
const results = [];
let errors = 0;
const done = source => (games, info) => results.push({source, games, info});
const error = () => { errors++; };

// UFL is a single-endpoint league, making the two in-flight requests exact.
api.getDivisionSnapshot(1, 2, done('preload'), error, false);
assert.strictEqual(pending.length, 1);
api.getDivisionSnapshot(1, 2, done('retry'), error, true);
assert.strictEqual(pending.length, 2,
    'forceRefresh must initiate a new network request');

function complete(request) {
    request.readyState = 4;
    request.status = 200;
    request.responseText = '{"events":[]}';
    request.onload();
}

complete(pending[1]);
assert.deepStrictEqual(results.map(item => item.source),
    ['preload', 'retry']);
complete(pending[0]);
assert.strictEqual(results.length, 2,
    'The superseded preload must not deliver a late second response');
assert.strictEqual(errors, 0);

api.getDivisionSnapshot(1, 2, done('first retry'), error, true);
api.getDivisionSnapshot(1, 2, done('second retry'), error, true);
assert.strictEqual(pending.length, 4);
complete(pending[3]);
assert.deepStrictEqual(results.slice(2).map(item => item.source),
    ['first retry', 'second retry']);
complete(pending[2]);
assert.strictEqual(results.length, 4,
    'An even older forced request must not complete the latest retry twice');
console.log('Forced Retry supersedes pending normal and forced preloads: passed');
