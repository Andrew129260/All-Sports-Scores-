/* Run: node tests/js/archive-breakdown-restore.test.js
 * Opening Game Info directly after a phone JS restart must recover the
 * archived Cricket/Tennis/MMA scoreboard route without calling getGame().
 */
const assert = require('assert');

const archivedUrl =
    'https://site.api.espn.com/apis/site/v2/sports/cricket/20921/scoreboard' +
    '?dates=20261127';
const archive = {games: [{
    id: '88', sport: 7, league: 'INT', sourceLeagueIndex: 1,
    startTime: new Date(Date.now() - 2 * 86400000).toISOString(),
    firstFinalSeenAtMs: Date.now(),
    team1: {id: '26000011', name: 'A'},
    team2: {id: '26000022', name: 'B'},
    scoreboardUrl: archivedUrl,
    game: {time: 'Final', details: 'Final', score1: '115', score2: '114'}
}]};
const listeners = [];
const outgoing = [];
const requests = [];
global.localStorage = {
    getItem(key) {
        return key === 'finished_game_archive_v1'
            ? JSON.stringify(archive) : null;
    },
    setItem() {}
};
global.Pebble = {
    addEventListener(name, fn) {
        if (name === 'appmessage') listeners.push(fn);
    },
    sendAppMessage(dict, success) {
        outgoing.push(dict);
        if (success) success();
    }
};
global.XMLHttpRequest = class {
    open(_method, url) { this.url = url; requests.push(url); }
    send() {
        queueMicrotask(() => {
            this.readyState = 4;
            this.status = 503;
            this.responseText = '';
            this.onload();
        });
    }
    abort() {}
};

require('../../src/pkjs/api');
assert.strictEqual(listeners.length, 1);
listeners[0]({payload: {
    REQUEST_ID: 67, REQUEST_BREAKDOWN: 7,
    SEND_GAME_ID: 88, SEND_GAME_LEAGUE: 'INT'
}});

setImmediate(() => {
    assert.strictEqual(requests.length, 1);
    assert(requests[0].startsWith(archivedUrl),
        'Game Info should use the archived series/date after a JS restart');
    assert.strictEqual(outgoing[0].REQUEST_ID, 67);
    console.log('Archived Game Info scoreboard route survives PKJS restart: passed');
});
