/* Run: node tests/js/persistent-history-favorites.test.js
 * Covers persistence after a simulated PKJS restart, offline fallback,
 * favorite-only history and the same-ID Timeline Final update.
 */
const assert = require('assert');
const db = new Map();
const sentPins = [];
const storedFavorites = [{sport: 1, teamID: 1000011}]; // numeric legacy input
db.set('favorites', JSON.stringify(storedFavorites));

global.localStorage = {
    getItem(key) { return db.has(key) ? db.get(key) : null; },
    setItem(key, value) { db.set(key, String(value)); }
};
global.Pebble = {
    addEventListener() {},
    getActiveWatchInfo() { return {platform: 'emery'}; },
    insertTimelinePin(pin) { sentPins.push(pin); },
    permissions: {query() { return Promise.resolve('granted'); }}
};

const actualSetInterval = global.setInterval;
const actualClearInterval = global.clearInterval;
global.setInterval = callback => {
    const handle = {};
    setImmediate(() => { callback(); setImmediate(callback); });
    return handle;
};
global.clearInterval = () => {};

const MS = 86400000;
const yesterday = new Date(Date.now() - 1.5 * MS).toISOString();
const halfDayAgo = new Date(Date.now() - 0.5 * MS).toISOString();
const justStarted = new Date(Date.now() - 10 * 60000).toISOString();
const eightDaysAgo = new Date(Date.now() - 8 * MS).toISOString();
const eightDaysAhead = new Date(Date.now() + 8 * MS).toISOString();
const twoDaysAhead = new Date(Date.now() + 2 * MS).toISOString();

function event(id, date, state, scoreA = '14', scoreB = '10') {
    return {
        id: String(id),
        competitions: [{
            id: String(id), date,
            status: {type: {name: state, shortDetail: '4th'}},
            competitors: [
                {team: {id: '11', abbreviation: 'CIN', displayName: 'Cincinnati'}, score: scoreA},
                {team: {id: '12', abbreviation: 'PIT', displayName: 'Pittsburgh'}, score: scoreB}
            ]
        }]
    };
}

let events = [];
let failed = false;
let requests = [];
global.XMLHttpRequest = class {
    open(_method, url) { this.url = url; requests.push(url); }
    send() {
        queueMicrotask(() => {
            this.readyState = 4;
            this.status = failed ? 500 : 200;
            this.responseText = JSON.stringify({events:
                !failed && this.url.includes('/football/nfl/') ? events : []});
            this.onload();
        });
    }
    abort() {}
};

let api = require('../../src/pkjs/api');
const models = require('../../src/pkjs/models');
function snapshot(sport, league, force = false) {
    return new Promise((resolve, reject) =>
        api.getDivisionSnapshot(sport, league, (games, info) =>
            resolve({games, info}), reject, force));
}
function category(sport, league, kind, force = false) {
    return new Promise((resolve, reject) =>
        api.getDivisionGames(sport, league, kind, resolve, reject, force));
}
async function flushPins() {
    await new Promise(setImmediate);
    await new Promise(setImmediate);
    await new Promise(setImmediate);
}

(async () => {
    events = [
        event(500, yesterday, 'STATUS_FINAL', '24', '17'),
        event(503, halfDayAgo, 'STATUS_FINAL', '20', '14'),
        event(501, eightDaysAgo, 'STATUS_FINAL', '31', '20'),
        event(502, eightDaysAhead, 'STATUS_SCHEDULED'),
        event(504, twoDaysAhead, 'STATUS_SCHEDULED')
    ];
    await snapshot(models.sports.NFL, 0, true);
    assert(db.has('finished_game_archive_v1'));
    const history = await category(models.sports.NFL, 0, 2);
    assert.deepStrictEqual(history.map(g => g.id), ['503', '500']);
    assert.deepStrictEqual([history[1].score1, history[1].score2].sort(),
        ['17', '24']);
    const upcoming = await category(models.sports.NFL, 0, 1);
    assert.deepStrictEqual(upcoming.map(g => g.id), ['504']);
    console.log('Seven-day windows, final-only persistence and sorting: passed');

    // Reboot the phone-side JS. A failed ESPN call must still allow confirmed
    // results from the persisted local archive to appear under Finished.
    delete require.cache[require.resolve('../../src/pkjs/api')];
    api = require('../../src/pkjs/api');
    requests = [];
    const reopenedFinal = await new Promise((resolve, reject) =>
        api.getGame('500', models.sports.NFL, resolve, reject));
    assert.strictEqual(reopenedFinal.id, '500');
    assert.strictEqual(requests.length, 1,
        'An archived final should keep its exact scoreboard URL after restart');
    assert(requests[0].includes('/football/nfl/scoreboard'));
    console.log('Archived single-game scoreboard route survives PKJS restart: passed');

    failed = true;
    const offline = await category(models.sports.NFL, 0, 2, true);
    assert.deepStrictEqual(offline.map(g => g.id), ['503', '500']);
    const partial = await snapshot(models.sports.NFL, 0, true);
    assert.strictEqual(partial.info.partial, true);
    console.log('Archive survives restart and covers an ESPN outage: passed');

    failed = false;
    events = [];
    const favoriteFinals = await category(models.sports.FAVORITES, -1, 2, true);
    assert.deepStrictEqual(favoriteFinals.map(g => g.id), ['503', '500']);
    console.log('Favorites shows only followed teams from history: passed');

    // Opening Favorites sees a recently started match. Next refresh sees
    // that *same event* as Final: update the existing pin, never duplicate it.
    events = [event(600, justStarted, 'STATUS_SCHEDULED')];
    await snapshot(models.sports.FAVORITES, -1, true);
    await flushPins();
    const firstPin = sentPins.find(p => p.id === 'game-1-600');
    assert(firstPin);
    assert(firstPin.layout.body.includes('Watch on') ||
        firstPin.layout.body.includes('Starts at'));

    events = [event(600, justStarted, 'STATUS_FINAL', '28', '21')];
    await snapshot(models.sports.FAVORITES, -1, true);
    await flushPins();
    const matchingPins = sentPins.filter(p => p.id === 'game-1-600');
    assert.strictEqual(matchingPins.length, 2);
    const finalPin = matchingPins[1];
    assert(finalPin.layout.body.includes('Final score'));
    assert(finalPin.layout.body.includes('Game Info'));
    assert(finalPin.layout.subtitle.includes('28'));
    console.log('Same Timeline pin updates with verified result and Game Info note: passed');

    events = [event(601, new Date(Date.now() + 30 * 60000).toISOString(),
        'STATUS_DELAYED')];
    await snapshot(models.sports.FAVORITES, -1, true);
    await flushPins();
    const delayedPin = sentPins.find(pin => pin.id === 'game-1-601');
    assert(delayedPin);
    assert.strictEqual(delayedPin.layout.subtitle, 'Delayed');
    assert(delayedPin.layout.body.includes('Game status: Delayed'));
    console.log('Delayed games do not get a misleading Timeline kickoff prompt: passed');
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    global.setInterval = actualSetInterval;
    global.clearInterval = actualClearInterval;
});
