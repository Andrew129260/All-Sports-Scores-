/* Run with: node tests/js/division-category.test.js
 * Exercises the new division preload independently of CloudPebble's cold boot.
 */
const assert = require('assert');

global.Pebble = {
    addEventListener() {},
    getActiveWatchInfo() { return {platform: 'emery'}; }
};
global.localStorage = {getItem() { return null; }, setItem() {}};

const api = require('../../src/pkjs/api');
const models = require('../../src/pkjs/models');
let requests = [];
let responder = () => ({events: []});

global.XMLHttpRequest = class {
    open(_method, url) { this.url = url; requests.push(url); }
    send() {
        const result = responder(this.url);
        queueMicrotask(() => {
            this.readyState = 4;
            this.status = result.status || 200;
            this.responseText = JSON.stringify(result);
            this.onload();
        });
    }
    abort() {}
};

function event(id, category) {
    const age = category === 0 ? 0 : category === 1 ? -1 : 0.5;
    const status = category === 0 ? 'STATUS_IN_PROGRESS' :
        category === 1 ? 'STATUS_SCHEDULED' : 'STATUS_FINAL';
    return {
        id: String(id),
        competitions: [{
            id: String(id),
            date: new Date(Date.now() - age * 86400000).toISOString(),
            status: {type: {name: status, shortDetail: '4th'}},
            competitors: [
                {team: {id: '11', abbreviation: 'AAA', displayName: 'Team AAA'}, score: '12'},
                {team: {id: '12', abbreviation: 'BBB', displayName: 'Team BBB'}, score: '18'}
            ]
        }]
    };
}

function snapshot(sport, league, force = false) {
    return new Promise((resolve, reject) =>
        api.getDivisionSnapshot(sport, league, (games, info) =>
            resolve({games, info}), reject, force));
}
function category(sport, league, type, force = false) {
    return new Promise((resolve, reject) =>
        api.getDivisionGames(sport, league, type, resolve, reject, force));
}

(async function() {
    const events = [
        ...Array.from({length: 12}, (_, i) => event(1000 + i, 0)),
        ...Array.from({length: 180}, (_, i) => event(2000 + i, 1)),
        ...Array.from({length: 180}, (_, i) => event(3000 + i, 2))
    ];
    responder = () => ({events});

    // Preload and a very fast category selection share the same in-flight
    // request; NFL needs three feeds, not two independent sets of three.
    const [first, live] = await Promise.all([
        snapshot(models.sports.NFL, 0),
        category(models.sports.NFL, 0, 0)
    ]);
    assert.strictEqual(requests.length, 3);
    assert.strictEqual(live.length, 12);
    assert(first.info.updatedAtMs > 0);
    assert.strictEqual(first.games.filter(g => g.details === 'LIVE').length, 12);
    assert.strictEqual(first.games.filter(g => g.time === 'Final').length, 150);
    assert.strictEqual(first.games.length, 312);

    const at = first.info.updatedAtMs;
    const upcoming = await category(models.sports.NFL, 0, 1);
    const finished = await category(models.sports.NFL, 0, 2);
    const cached = await snapshot(models.sports.NFL, 0);
    // One default/today/tomorrow preload, then six upcoming dates and seven
    // historical dates only because those folders were explicitly opened.
    assert.strictEqual(requests.length, 16);
    assert.strictEqual(upcoming.length, 150);
    assert.strictEqual(finished.length, 150);
    assert.strictEqual(cached.info.updatedAtMs, at);
    assert.strictEqual(cached.info.cached, true);
    console.log('Preload, status filtering, 450-item balanced cache and timestamp: passed');

    // The original direct path and its 150-game cap remain unchanged.
    const oldPath = await new Promise((resolve, reject) =>
        api.getGames(models.sports.NFL, 0, resolve, reject, false));
    assert.strictEqual(oldPath.length, 150);
    assert.strictEqual(requests.length, 16);
    console.log('Existing getGames contract and cap: passed');

    // Tennis past is fetched lazily only on Finished Games selection.
    requests = [];
    const oldFinal = event(9001, 2);
    oldFinal.competitions[0].date =
        new Date(Date.now() - 4 * 86400000).toISOString();
    responder = url => ({events: url.includes('dates=')
        ? [oldFinal] : [event(9002, 0)]});
    const atp = await snapshot(models.sports.TENNIS, 0, true);
    assert.strictEqual(atp.games.length, 1);
    assert.strictEqual(requests.length, 1);
    await category(models.sports.TENNIS, 0, 0);
    assert.strictEqual(requests.length, 1);
    const atpFinals = await category(models.sports.TENNIS, 0, 2);
    assert(requests.length > 1);
    assert(atpFinals.some(g => g.id === '9001'));
    console.log('Tennis Past only loads from Finished Games: passed');

    requests = [];
    responder = () => ({events: []});
    await snapshot(models.sports.TENNIS, 2, true);
    assert.strictEqual(requests.length, 1);
    assert(requests[0].includes('/tennis/wta/scoreboard'));
    console.log('Hidden Past folders preserve original WTA endpoint index: passed');

    requests = [];
    responder = () => ({events: []});
    const empty = await snapshot(models.sports.NFL, 2, true);
    assert.strictEqual(empty.games.length, 0);
    assert(empty.info.updatedAtMs > 0);
    assert.strictEqual(requests.length, 1);
    console.log('Valid empty league remains No Games, with honest timestamp: passed');

    requests = [];
    responder = () => ({status: 500, events: []});
    await assert.rejects(snapshot(models.sports.NFL, 3, true));
    assert.strictEqual(requests.length, 1);
    console.log('Wholly failed league becomes a network error: passed');
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
