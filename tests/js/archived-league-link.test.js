/* Run: node tests/js/archived-league-link.test.js
 * A final discovered from hidden Int'l Past through Favorites must appear
 * offline under Cricket -> International -> Finished Games as well.
 */
const assert = require('assert');
const now = Date.now();
const persisted = {games: [{
    id: '999', sport: 7, league: 'INT', sourceLeagueIndex: 1,
    startTime: new Date(now - 2 * 86400000).toISOString(),
    firstFinalSeenAtMs: now,
    team1: {id: '26000011', name: 'A'},
    team2: {id: '26000022', name: 'B'},
    game: {time: 'Final', details: 'Final', score1: '115', score2: '114'}
}]};
global.localStorage = {
    getItem(key) {
        return key === 'finished_game_archive_v1'
            ? JSON.stringify(persisted) : null;
    },
    setItem() {}
};
global.Pebble = {
    addEventListener() {},
    getActiveWatchInfo() { return {platform: 'basalt'}; }
};
global.XMLHttpRequest = class {
    open(_method, url) { this.url = url; }
    send() {
        queueMicrotask(() => {
            this.readyState = 4;
            this.status = 200;
            this.responseText = JSON.stringify(this.url.includes('/header?')
                ? {sports: [{leagues: [{id: 8039, abbreviation: 'INT'}]}]}
                : {events: []});
            this.onload();
        });
    }
    abort() {}
};

const api = require('../../src/pkjs/api');
api.getDivisionGames(7, 0, 2, games => {
    assert(games.some(game => game.id === '999'),
        'Visible International Finished must include archived hidden-Past results');
    console.log('Hidden-Past finals remain in the visible Finished category: passed');
}, () => {
    throw new Error('Unexpected network error while loading cached finals');
}, true);
