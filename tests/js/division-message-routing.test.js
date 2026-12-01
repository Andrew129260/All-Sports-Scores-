/* Run with: node tests/js/division-message-routing.test.js
 * Verify PKJS AppMessage routes without a real Pebble emulator.
 */
const assert = require('assert');

const listeners = {};
const sent = [];
global.Pebble = {
    addEventListener(name, fn) { listeners[name] = fn; },
    sendAppMessage(message) { sent.push(message); },
    getActiveWatchInfo() { return {platform: 'basalt'}; }
};
global.localStorage = {
    getItem(key) {
        return key === 'favorites'
            ? JSON.stringify([{sport: 1, teamID: '123'}]) : null;
    },
    setItem() {}
};

const api = require('../../src/pkjs/api');
const comms = require('../../src/pkjs/comms');
const calls = [];
api.getDivisionSnapshot = (sport, league, onLoad) => {
    calls.push(['preload', sport, league]);
    onLoad([], {updatedAtMs: 1795900000123, partial: false});
};
api.getDivisionGames = (sport, league, category, onLoad, onError, force) => {
    calls.push(['category', sport, league, category, force]);
    onLoad([]);
};
api.getGames = (sport, league, onLoad, onError, force) => {
    calls.push(['legacy', sport, league, force]);
    onLoad([]);
};
comms.sendGameList = (id, games) => calls.push(['send', id, games.length]);

require('../../src/pkjs/index');

listeners.appmessage({payload: {
    REQUEST_ID: 100001, PRELOAD_LEAGUE: 1, LEAGUE_INDEX: 0
}});
assert.deepStrictEqual(calls[0], ['preload', 1, 0]);
assert.strictEqual(sent[0].REQUEST_ID, 100001);
assert.strictEqual(sent[0].PRELOAD_RESULT, 1);
assert.strictEqual(sent[0].PRELOAD_UPDATED_AT, 1795900000);

listeners.appmessage({payload: {
    REQUEST_ID: 5, LOAD_GAMES: 1, LEAGUE_INDEX: 0,
    GAME_CATEGORY: 2, FORCE_REFRESH: 1
}});
assert.deepStrictEqual(calls[1], ['category', 1, 0, 2, true]);
assert.deepStrictEqual(calls[2], ['send', 5, 0]);

listeners.appmessage({payload: {
    REQUEST_ID: 6, LOAD_GAMES: 0, LEAGUE_INDEX: -1,
    GAME_CATEGORY: -1, FORCE_REFRESH: 0
}});
assert.deepStrictEqual(calls[3], ['legacy', 0, -1, false]);
assert.deepStrictEqual(calls[4], ['send', 6, 0]);

// Saved teams: Favorites uses the three-folder snapshot route.
listeners.appmessage({payload: {
    REQUEST_ID: 7, PRELOAD_LEAGUE: 0, LEAGUE_INDEX: -1
}});
assert.deepStrictEqual(calls[5], ['preload', 0, -1]);
assert.strictEqual(sent[1].PRELOAD_RESULT, 1);

// No saved teams: skip ESPN and tell watch to show "No Favorites" instead.
require('../../src/pkjs/storage').storedFavorites().splice(0);
listeners.appmessage({payload: {
    REQUEST_ID: 8, PRELOAD_LEAGUE: 0, LEAGUE_INDEX: -1
}});
assert.strictEqual(calls.length, 6);
assert.deepStrictEqual(sent[2], {
    REQUEST_ID: 8, PRELOAD_RESULT: 3, PRELOAD_UPDATED_AT: 0
});

console.log('Preload, category, Favorites with/without saved teams: passed');
