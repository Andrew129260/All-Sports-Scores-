/* Run with: node tests/js/audit-fixes.test.js
 * Focused 10.6 audit regressions: offset routing, old FIBA teams, dynamic
 * Cricket discovery, mixed-sport Finished ordering and stale BT streams.
 */
const assert = require('assert');

const memory = new Map();
global.localStorage = {
    getItem(key) { return memory.get(key) || null; },
    setItem(key, value) { memory.set(key, String(value)); }
};

let requests = [];
let scoreboardEvents = () => [];
global.Pebble = {
    addEventListener() {},
    getActiveWatchInfo() { return {platform: 'basalt'}; },
    sendAppMessage() {}
};

global.XMLHttpRequest = class {
    open(_method, url) { this.url = url; requests.push(url); }
    send() {
        queueMicrotask(() => {
            this.status = 200;
            this.readyState = 4;
            this.responseText = JSON.stringify(this.url.includes('/header?')
                ? {sports: [{leagues: [{id: 8039, abbreviation: 'INT'}]}]}
                : {events: scoreboardEvents(this.url)});
            this.onload();
        });
    }
    abort() {}
};

const api = require('../../src/pkjs/api');
const comms = require('../../src/pkjs/comms');
const storage = require('../../src/pkjs/storage');
const models = require('../../src/pkjs/models');

function favoriteRequest(sport, id) {
    const favorites = storage.storedFavorites();
    favorites.splice(0, favorites.length, {sport, teamID: id});
    requests = [];
    return new Promise((resolve, reject) => {
        api.getGames(models.sports.FAVORITES, -1, resolve, reject, true);
    });
}

async function testStreams() {
    const sent = [];
    let oldItemSuccess = null;
    global.Pebble.sendAppMessage = (dict, success, failure) => {
        sent.push(dict);
        if (dict.SEND_GAME_LIST === models.gameslistdata.INIT_ARRAY) {
            success();
        } else if (dict.REQUEST_ID === 11) {
            oldItemSuccess = success;
        } else {
            success();
        }
    };
    const mkGame = (sport, id) => ({
        sport, id, league: 'Test',
        team1: {id: '11', name: 'A', record: '1-0'},
        team2: {id: '12', name: 'B', record: '0-1'},
        startTime: new Date(), score1: '2', score2: '1',
        time: 'Final', details: 'Final'
    });

    comms.beginGameListRequest(11);
    comms.sendGameList(11, [mkGame(1, '99'), mkGame(4, '88')], 2);
    assert(oldItemSuccess);
    comms.beginGameListRequest(12);
    comms.sendGameList(12, [mkGame(4, '77')], 2);
    oldItemSuccess();
    assert.deepStrictEqual(
        sent.filter(dict => dict.REQUEST_ID === 11 &&
            dict.SEND_GAME_LIST !== models.gameslistdata.INIT_ARRAY)
            .map(dict => dict.SEND_GAME_ID), [99]);
    assert.deepStrictEqual(
        sent.filter(dict => dict.REQUEST_ID === 12 &&
            dict.SEND_GAME_LIST !== models.gameslistdata.INIT_ARRAY)
            .map(dict => dict.SEND_GAME_ID), [77]);

    sent.length = 0;
    global.Pebble.sendAppMessage = (dict, success) => {
        sent.push(dict);
        success();
    };
    comms.beginGameListRequest(13);
    comms.sendGameList(13, [mkGame(4, '66'), mkGame(1, '55')], 2);
    assert.deepStrictEqual(
        sent.filter(dict => dict.SEND_GAME_LIST !==
            models.gameslistdata.INIT_ARRAY).map(dict => dict.SEND_GAME_ID),
        [66, 55], 'Finished favorites must retain newest-first input order');

    let attempts = 0;
    global.Pebble.sendAppMessage = (dict, success, failure) => {
        if (dict.SEND_GAME_LIST === models.gameslistdata.INIT_ARRAY) {
            success();
        } else {
            attempts++;
            if (attempts === 1) failure({error: 'APP_MSG_BUSY'});
            else success();
        }
    };
    comms.beginGameListRequest(14);
    comms.sendGameList(14, [mkGame(1, '44')], 2);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.strictEqual(attempts, 2,
        'A transient Bluetooth NACK should retry the same item');

    let initAttempts = 0;
    let transmitted = 0;
    global.Pebble.sendAppMessage = (dict, success, failure) => {
        if (dict.SEND_GAME_LIST === models.gameslistdata.INIT_ARRAY) {
            initAttempts++;
            if (initAttempts === 1) failure({error: 'APP_MSG_BUSY'});
            else success();
        } else {
            transmitted++;
            success();
        }
    };
    comms.beginGameListRequest(15);
    comms.sendGameList(15, [mkGame(1, '33')], 2);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.strictEqual(initAttempts, 2,
        'INIT_ARRAY must retry a transient Bluetooth NACK');
    assert.strictEqual(transmitted, 1,
        'INIT_ARRAY retries must not transmit duplicate game items');

    let emptyAttempts = 0;
    global.Pebble.sendAppMessage = (dict, success, failure) => {
        assert.strictEqual(dict.SEND_GAME_LIST, models.gameslistdata.NO_GAMES);
        emptyAttempts++;
        if (emptyAttempts === 1) failure({error: 'APP_MSG_BUSY'});
        else success();
    };
    comms.beginGameListRequest(16);
    comms.sendGameList(16, [], 2);
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.strictEqual(emptyAttempts, 2,
        'NO_GAMES must also retry a transient Bluetooth NACK');
}

(async () => {
    const quiet = console.log;
    console.log = () => {};
    try {
        await favoriteRequest(models.sports.MLS, '15000012');
        assert(requests.length >= 1 && requests.length <= 3);
        assert(requests.every(url => url.includes('/soccer/usa.1/')));

        await favoriteRequest(models.sports.NBA, '14000015');
        assert(requests.length >= 1 && requests.length <= 3);
        assert(requests.every(url => url.includes('/basketball/fiba/')),
            '14M legacy team IDs must route to FIBA, not all basketball');

        await favoriteRequest(models.sports.MLS, '12');
        assert(requests.some(url => url.includes('/soccer/eng.1/')),
            'Offset-zero legacy IDs must retain broad league coverage');

        await favoriteRequest(models.sports.CRICKET, '26000012');
        assert(requests.some(url => url.includes('/header?')),
            'International Cricket must discover active series');
        assert(requests.some(url => url.includes('/cricket/8039/scoreboard')),
            'International Cricket must load discovered series');

        // Live Emery log: raw International team 1290547 + offset 26M
        // became 27290547 and was incorrectly routed to IPL (league 2).
        scoreboardEvents = url => url.includes('/cricket/8039/scoreboard')
            ? [{
                id: '7789',
                competitions: [{
                    id: '7789',
                    date: new Date(Date.now() + 86400000).toISOString(),
                    status: {type: {name: 'STATUS_SCHEDULED', state: 'pre'}},
                    competitors: [
                        {team: {id: '1290547', displayName: 'Cricket Team A'}},
                        {team: {id: '1290548', displayName: 'Cricket Team B'}}
                    ]
                }]
            }] : [];
        const cricketFavorite = await favoriteRequest(
            models.sports.CRICKET, '27290547');
        assert(requests.some(url => url.includes('/header?')),
            'Seven-digit Cricket team IDs must retain series discovery');
        assert(requests.some(url => url.includes('/cricket/8039/scoreboard')),
            'International favorites must not route exclusively to IPL');
        assert(cricketFavorite.some(game => game.id === '7789'),
            'Real 27290547 Cricket favorite must appear in Favorites');

        // Broad Cricket fallback intentionally also visits IPL/MLC Past
        // when Finished is opened. Those 14 requests are on demand, while
        // numeric-series ranges must never be sent again.
        requests = [];
        await new Promise((resolve, reject) =>
            api.getDivisionGames(models.sports.FAVORITES, -1, 2,
                resolve, reject, true));
        assert(requests.some(url => url.includes('/header?')),
            'Cricket Favorites Finished must retain International discovery');
        assert.strictEqual(requests.filter(url =>
            /\/cricket\/(?:8048|1528556)\/scoreboard.*dates=\d{8}(?:&|$)/
                .test(url)).length, 14,
            'Cricket Favorites Finished may query seven IPL + seven MLC days');
        assert(!requests.some(url => /dates=\d{8}-\d{8}/.test(url)),
            'Cricket favorites must never issue invalid date ranges');
        scoreboardEvents = () => [];

        // ESPN fighter/player IDs can exceed one million. Their summed
        // offsets may numerically overlap the *other* league namespace.
        scoreboardEvents = url => url.includes('/mma/ufc/scoreboard')
            ? [{
                id: '7788',
                competitions: [{
                    id: '7788',
                    date: new Date(Date.now() + 86400000).toISOString(),
                    status: {type: {name: 'STATUS_SCHEDULED', state: 'pre'}},
                    competitors: [
                        {athlete: {id: '5212849', displayName: 'Fighter B'}},
                        {athlete: {id: '4684751', displayName: 'Fighter A'}}
                    ]
                }]
            }] : [];
        const ufcFavorites = await favoriteRequest(models.sports.MMA,
            '36684751');
        assert(requests.some(url => url.includes('/mma/ufc/scoreboard')));
        assert(requests.some(url => url.includes('/mma/pfl/scoreboard')));
        assert(ufcFavorites.some(game => game.id === '7788'),
            'A UFC favorite with a 7-digit athlete ID must not disappear');
        scoreboardEvents = () => [];

        await favoriteRequest(models.sports.TENNIS, '30000001');
        assert(requests.some(url => url.includes('/tennis/atp/scoreboard')));
        assert(requests.some(url => url.includes('/tennis/wta/scoreboard')));

        await favoriteRequest(models.sports.NFL, '1000011');
        assert.strictEqual(requests.length, 3,
            'Favorites preload should use default/today/tomorrow only');
        requests = [];
        await new Promise((resolve, reject) =>
            api.getDivisionGames(models.sports.FAVORITES, -1, 2,
                resolve, reject, true));
        const lastWeek = new Date();
        lastWeek.setDate(lastWeek.getDate() - 7);
        const weekKey = String(lastWeek.getFullYear()) +
            String(lastWeek.getMonth() + 1).padStart(2, '0') +
            String(lastWeek.getDate()).padStart(2, '0');
        assert(requests.some(url => url.includes('dates=' + weekKey)),
            'Favorites Finished must query seven-day-old daily scoreboards');

        await testStreams();
    } finally {
        console.log = quiet;
    }
    console.log('Audit fixes: athlete-ID overflow, team routing, Cricket, Favorites backfill, mixed-sport ordering, superseding and control-packet retries passed');
})().catch(err => { console.error(err); process.exitCode = 1; });
