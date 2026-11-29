/* Run: node tests/js/timeline-unfavorite.test.js */
const assert = require('assert');

let deleted = [];
const db = {};
global.localStorage = {
    getItem(key) { return db[key] || null; },
    setItem(key, value) { db[key] = value; }
};
global.Pebble = {
    addEventListener() {},
    deleteTimelinePin(id) { deleted.push(id); }
};

const api = require('../../src/pkjs/api');

function seed(pins, teams) {
    localStorage.setItem('pushed_pins_v4', JSON.stringify(pins));
    localStorage.setItem('pushed_pin_teams_v1', JSON.stringify(teams));
    deleted = [];
}

const a = 'game-1-123';
const b = 'game-1-456';
const c = 'game-3-77';
const pins = { [a]: '2026-11-29T00:00:00.000Z',
               [b]: '2026-11-29T01:00:00.000Z',
               [c]: '2026-11-29T02:00:00.000Z' };
const teams = { [a]: ['10', '20'], [b]: ['30', '40'],
                [c]: ['50', '60'] };

seed(pins, teams);
api.removeTimelinePinsForUnfavorite(1, '10', [
    { sport: 1, teamID: '30' }, { sport: 3, teamID: '50' }
]);
assert.deepStrictEqual(deleted, [a]);
assert.deepStrictEqual(Object.keys(JSON.parse(db.pushed_pins_v4)), [b, c]);
console.log('Unfavorite deletes only matching team pins: passed');

seed(pins, teams);
api.removeTimelinePinsForUnfavorite(1, '10', [
    { sport: 1, teamID: '20' }, { sport: 1, teamID: '30' }
]);
assert.deepStrictEqual(deleted, []);
assert(Object.keys(JSON.parse(db.pushed_pins_v4)).includes(a));
console.log('Shared game stays pinned for the other favorite: passed');

seed(pins, {});
api.removeTimelinePinsForUnfavorite(1, '10', [
    { sport: 1, teamID: '30' }
]);
assert.deepStrictEqual(deleted, [a, b]);
assert(Object.keys(JSON.parse(db.pushed_pins_v4)).includes(c));
console.log('Old pins without team metadata get rebuilt safely: passed');

seed(pins, teams);
delete Pebble.deleteTimelinePin;
api.removeTimelinePinsForUnfavorite(1, '10', []);
assert.deepStrictEqual(deleted, []);
assert(Object.keys(JSON.parse(db.pushed_pins_v4)).includes(a));
console.log('Unavailable delete API preserves cache for retry: passed');
