/* Run: node tests/js/cricket-header-retry.test.js */
const assert = require('assert');

let store = {};
global.localStorage = {
    getItem(key) { return store[key] || null; },
    setItem(key, value) { store[key] = value; }
};
global.Pebble = {
    addEventListener() {},
    getActiveWatchInfo() { return {platform: 'emery'}; }
};

// Make the test instantaneous while preserving asynchronous retry ordering.
const realSetTimeout = global.setTimeout;
global.setTimeout = function(fn, ms, ...args) {
    if (ms === 1000 || ms === 3500) {
        queueMicrotask(() => fn(...args));
        return 0;
    }
    return realSetTimeout(fn, ms, ...args);
};

const api = require('../../src/pkjs/api');
const models = require('../../src/pkjs/models');
let headerRequests = 0;
let alwaysFail = false;

function scheduledEvent() {
    const tomorrow = new Date(Date.now() + 86400000).toISOString();
    return {
        id: '88280001',
        name: 'ND-W vs AK-W',
        competitions: [{
            id: '88280001', date: tomorrow,
            status: {type: {name: 'STATUS_SCHEDULED', shortDetail: 'Tomorrow'}},
            competitors: [
                {team: {id: '10', abbreviation: 'ND-W', displayName: 'ND-W'}, score: ''},
                {team: {id: '20', abbreviation: 'AK-W', displayName: 'AK-W'}, score: ''}
            ]
        }]
    };
}

global.XMLHttpRequest = class {
    open(_method, url) { this.url = url; }
    abort() {}
    send() {
        queueMicrotask(() => {
            this.readyState = 4;
            if (this.url.includes('/scoreboard/header?')) {
                headerRequests++;
                this.status = alwaysFail || headerRequests <= 2 ? 502 : 200;
                this.responseText = JSON.stringify({sports: [{leagues: [
                    {id: '8828', abbreviation: 'International'}
                ]}]});
            } else {
                this.status = 200;
                this.responseText = JSON.stringify({events:
                    this.url.includes('/cricket/8828/scoreboard')
                        ? [scheduledEvent()] : []});
            }
            this.onload();
        });
    }
};

function load() {
    return new Promise(resolve => api.getGames(
        models.sports.CRICKET, 0,
        games => resolve({games}),
        () => resolve({error: true}),
        true // Each scenario must bypass any recently cached list.
    ));
}

(async () => {
    const recovered = await load();
    assert.strictEqual(headerRequests, 3);
    assert.deepStrictEqual(recovered.games.map(game => game.id), ['88280001']);
    assert(JSON.parse(store.cricket_series_cache_v1).length > 0);
    console.log('Two 502s recover with a third header attempt: passed');

    store = {};
    headerRequests = 0;
    alwaysFail = true;
    const unavailable = await load();
    assert.strictEqual(headerRequests, 3);
    // Version 114 added an emergency bootstrap of known Cricket series IDs.
    // A valid series response must now succeed even with no discovery cache.
    assert.deepStrictEqual(unavailable.games.map(game => game.id), ['88280001']);
    console.log('Cold discovery failure recovers through bootstrap series: passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
