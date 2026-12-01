/* Run with: node tests/js/emery-finished-backfill.test.js
 * Emulator follow-up: overnight Finished rollover and bounded Cricket lookup.
 */
const assert = require('assert');

const memory = new Map();
global.localStorage = {
    getItem(key) { return memory.get(key) || null; },
    setItem(key, value) { memory.set(key, String(value)); }
};
global.Pebble = {
    addEventListener() {},
    getActiveWatchInfo() { return {platform: 'emery'}; }
};

const api = require('../../src/pkjs/api');
const models = require('../../src/pkjs/models');
const storage = require('../../src/pkjs/storage');

const cricketStatusLogs = [];
const normalLog = console.log;
console.log = function(...args) {
    if (String(args[0]).startsWith('[CRICKET PAST STATUS]')) {
        cricketStatusLogs.push(String(args[0]));
    }
    normalLog(...args);
};

let requests = [];
let headerStatus = 200;
let headerLeagues = [
    {id: 1554057, abbreviation: 'ILT20'},
    {id: 1561011, abbreviation: 'TOUR'}
];
let cricketCalendarMode = 'valid';
let cricketDatedInFlight = 0;
let maxCricketDatedInFlight = 0;
let cricketPastDeadlinesArmed = 0;
const DAY_MS = 24 * 60 * 60 * 1000;

const realSetTimeout = global.setTimeout;
global.setTimeout = function(callback, delay, ...args) {
    if (delay === 55000) cricketPastDeadlinesArmed++;
    return realSetTimeout(callback, delay, ...args);
};

function dayKey(daysAgo) {
    const day = new Date();
    day.setDate(day.getDate() - daysAgo);
    return String(day.getFullYear()) +
        String(day.getMonth() + 1).padStart(2, '0') +
        String(day.getDate()).padStart(2, '0');
}

function calendarEntry(key, variant) {
    const iso = key.slice(0, 4) + '-' + key.slice(4, 6) + '-' +
        key.slice(6) + 'T00:00:00Z';
    return variant === 0 ? iso : variant === 1 ? {date: iso} :
        {value: key};
}

function gameEvent(id, daysAgo, final) {
    return {
        id: String(id),
        competitions: [{
            id: String(id),
            date: new Date(Date.now() - daysAgo * DAY_MS).toISOString(),
            status: {type: {name: final ? 'STATUS_FINAL' :
                'STATUS_SCHEDULED', state: final ? 'post' : 'pre',
                completed: final}},
            competitors: [
                {team: {id: '10', abbreviation: 'AAA', displayName: 'Team A'},
                    score: final ? '2' : ''},
                {team: {id: '20', abbreviation: 'BBB', displayName: 'Team B'},
                    score: final ? '1' : ''}
            ]
        }]
    };
}

function eventLevelFinal(id, daysAgo, emptyCompetitionStatus = false) {
    // Real ESPN feeds can put the status on the parent event instead of the
    // individual competition. A missing competition status is not Scheduled.
    const event = gameEvent(id, daysAgo, true);
    event.status = event.competitions[0].status;
    if (emptyCompetitionStatus) event.competitions[0].status = {};
    else delete event.competitions[0].status;
    return event;
}

function stateOnlyCricketEvent(id, daysAgo, state, statusOnParent = false) {
    // Live ESPN Cricket can omit both name and completed, leaving only state.
    const event = gameEvent(id, daysAgo, state === 'post');
    const status = {type: {state}};
    if (statusOnParent) {
        event.status = status;
        delete event.competitions[0].status;
    } else {
        event.competitions[0].status = status;
    }
    return event;
}

function responseFor(url) {
    if (url.includes('/header?')) {
        if (headerStatus !== 200) return {status: headerStatus};
        return {sports: [{leagues: headerLeagues}]};
    }

    // Only the explicit dated backfill contains the previous day's results.
    if (/\/soccer\/usa\.1\/scoreboard/.test(url)) {
        return {events: url.includes('dates=')
            ? [gameEvent(5101, 2, true)] : [gameEvent(5102, -1, false)]};
    }
    if (/\/soccer\/eng\.1\/scoreboard/.test(url)) {
        return {events: url.includes('dates=')
            ? [gameEvent(5151, 2, true)] : [gameEvent(5152, -1, false)]};
    }
    if (/\/rugby\/270557\/scoreboard/.test(url)) {
        return {events: url.includes('dates=')
            ? [gameEvent(5201, 2, true)] : [gameEvent(5202, -1, false)]};
    }
    if (/\/mma\/ufc\/scoreboard/.test(url)) {
        return {events: url.includes('dates=')
            ? [gameEvent(5301, 2, true)] : [gameEvent(5302, -1, false)]};
    }
    if (/\/cricket\/\d+\/scoreboard/.test(url)) {
        // Real numeric-series ranges returned HTTP 404 in CloudPebble.
        if (/dates=\d{8}-\d{8}/.test(url)) return {status: 404};
        const single = /dates=(\d{8})(?:&|$)/.exec(url);
        if (single) {
            return {events: single[1] === dayKey(3)
                ? [gameEvent(5401, 3, true), eventLevelFinal(5403, 3),
                    eventLevelFinal(5404, 3, true),
                    stateOnlyCricketEvent(5405, 3, 'post'),
                    stateOnlyCricketEvent(5406, 3, 'post', true),
                    stateOnlyCricketEvent(5407, 3, 'pre')] : []};
        }
        // Covers ISO strings, object entries and YYYYMMDD values.
        const calendar = Array.from({length: 7}, (_, i) =>
            calendarEntry(dayKey(i + 1), i % 3));
        return {
            leagues: cricketCalendarMode === 'missing' ? [] : [{
                calendarType: 'day',
                calendarIsWhitelist: cricketCalendarMode !== 'blacklist',
                calendar
            }],
            events: [gameEvent(5402, -1, false)]
        };
    }
    return {events: []};
}

global.XMLHttpRequest = class {
    open(_method, url) { this.url = url; requests.push(url); }
    send() {
        const datedCricket = /\/cricket\/\d+\/scoreboard.*dates=\d{8}(?:&|$)/
            .test(this.url);
        if (datedCricket) {
            cricketDatedInFlight++;
            maxCricketDatedInFlight = Math.max(
                maxCricketDatedInFlight, cricketDatedInFlight);
        }
        queueMicrotask(() => {
            const response = responseFor(this.url);
            this.status = response.status || 200;
            this.readyState = 4;
            this.responseText = JSON.stringify(response);
            if (datedCricket) cricketDatedInFlight--;
            this.onload();
        });
    }
    abort() {}
};

function snapshot(sport, league) {
    return new Promise((resolve, reject) =>
        api.getDivisionSnapshot(sport, league, resolve, reject, true));
}
function finished(sport, league) {
    return new Promise((resolve, reject) =>
        api.getDivisionGames(sport, league, 2, resolve, reject, true));
}

(async () => {
    // A fast preload never expands a Soccer scoreboard into dated requests.
    await snapshot(models.sports.MLS, 0);
    assert.strictEqual(requests.length, 1);
    assert(!requests.some(url => url.includes('dates=')));

    const soccer = await finished(models.sports.MLS, 0);
    assert(soccer.some(game => game.id === '5101'),
        'MLS Finished must recover results from an older date');
    assert.strictEqual(requests.filter(url =>
        url.includes('/soccer/usa.1/') && url.includes('dates=')).length, 7);

    requests = [];
    const epl = await finished(models.sports.MLS, 1);
    assert(epl.some(game => game.id === '5151'),
        'The same Finished backfill should cover other Soccer divisions');
    assert.strictEqual(requests.filter(url =>
        url.includes('/soccer/eng.1/') && url.includes('dates=')).length, 7);

    requests = [];
    const rugby = await finished(models.sports.RUGBY, 3);
    assert(rugby.some(game => game.id === '5201'));
    assert.strictEqual(requests.filter(url =>
        url.includes('/rugby/270557/') && url.includes('dates=')).length, 7);

    requests = [];
    const ufc = await finished(models.sports.MMA, 0);
    assert(ufc.some(game => game.id === '5301'));
    assert.strictEqual(requests.filter(url =>
        url.includes('/mma/ufc/') && url.includes('dates=')).length, 7);

    // The same on-demand history is reachable through Favorites, while the
    // default Favorites lookup still targets only this team's MLS league.
    storage.storedFavorites().push({sport: models.sports.MLS, teamID: '15000010'});
    requests = [];
    const favorites = await finished(models.sports.FAVORITES, -1);
    assert(favorites.some(game => game.id === '5101'));
    assert(requests.every(url => url.includes('/soccer/usa.1/')));

    // Offset-zero legacy Soccer IDs still use the original broad league
    // fallback, but must not multiply that fallback by seven past days.
    storage.storedFavorites().splice(0, 1,
        {sport: models.sports.MLS, teamID: '10'});
    requests = [];
    await finished(models.sports.FAVORITES, -1);
    assert(requests.some(url => url.includes('/soccer/eng.1/')));
    assert(!requests.some(url => url.includes('dates=')),
        'Unmapped Soccer favorites must not start 90+ dated requests');

    requests = [];
    maxCricketDatedInFlight = 0;
    cricketPastDeadlinesArmed = 0;
    const cricket = await finished(models.sports.CRICKET, 0);
    assert(cricket.some(game => game.id === '5401'),
        'Cricket Past should accept finals from calendar-listed single days');
    assert(cricket.some(game => game.id === '5403'),
        'Cricket Past must use a final parent-event status when competition.status is absent');
    assert(cricket.some(game => game.id === '5404'),
        'Cricket Past must use the parent status when competition.status.type is absent');
    assert(cricket.some(game => game.id === '5405'),
        'State-only post Cricket match must count as Final without status.name or completed');
    assert(cricket.some(game => game.id === '5406'),
        'State-only post on parent event must count as Final');
    assert(!cricket.some(game => game.id === '5407'),
        'State-only pre Cricket match must not leak into Finished');
    assert(cricketStatusLogs.some(line =>
        line.includes('finals=5') &&
        line.includes('parsed=Final') &&
        line.includes('accepted=5')),
        'Past diagnostics must reveal state-only final status and parsed results');
    assert(cricketStatusLogs.every(line =>
        line.split(' | ').length <= 3),
        'Past diagnostics must limit each response to three sample matches');
    const dated = requests.filter(url =>
        /\/cricket\/\d+\/scoreboard.*dates=\d{8}(?:&|$)/.test(url));
    assert.strictEqual(dated.length, 14,
        'Two series x seven listed days must use single-day queries');
    assert(!requests.some(url => /dates=\d{8}-\d{8}/.test(url)),
        'The observed HTTP 404 range format must never be requested');
    assert(dated.length <= 16, 'Extra Cricket calls have a global cap');
    assert.strictEqual(maxCricketDatedInFlight, 4,
        'Phase 2 must refill all four HTTP slots after Phase 1 drains');
    assert(cricketPastDeadlinesArmed >= 1,
        'Even two discovered Cricket series must arm the 55s deadline');
    const firstDated = requests.findIndex(url =>
        /\/cricket\/\d+\/scoreboard.*dates=\d{8}(?:&|$)/.test(url));
    const lastBase = requests.reduce((last, url, index) =>
        /\/cricket\/\d+\/scoreboard.*limit=100/.test(url)
            ? index : last, -1);
    assert(firstDated > lastBase,
        'Calendar dates must start only after every base series request');

    // A failed header after the series cache has been populated must still
    // use calendar dates from the cached series scoreboards.
    requests = [];
    headerStatus = 502;
    await finished(models.sports.CRICKET, 0);
    assert.strictEqual(requests.filter(url => url.includes('/header?')).length, 4,
        'Current preload and Past each retry one failed header before fallback');
    assert(requests.some(url =>
        /\/cricket\/\d+\/scoreboard.*dates=\d{8}(?:&|$)/.test(url)));

    // Missing/blacklist calendars must fall back without any extra queries.
    requests = [];
    headerStatus = 200;
    cricketCalendarMode = 'missing';
    await finished(models.sports.CRICKET, 0);
    assert(!requests.some(url => /\/cricket\/\d+\/scoreboard.*dates=/.test(url)),
        'Missing series calendars must not start blind date requests');

    requests = [];
    cricketCalendarMode = 'blacklist';
    await finished(models.sports.CRICKET, 0);
    assert(!requests.some(url => /\/cricket\/\d+\/scoreboard.*dates=/.test(url)),
        'Blacklist calendars must not be mistaken for match dates');

    // A crowded 26-series header still costs no more than 16 extra day
    // requests, regardless of how many series are discovered or cached.
    requests = [];
    cricketCalendarMode = 'valid';
    headerLeagues = Array.from({length: 26}, (_, index) => ({
        id: 1600000 + index,
        abbreviation: 'Series' + index
    }));
    await finished(models.sports.CRICKET, 0);
    const cappedDates = requests.filter(url =>
        /\/cricket\/\d+\/scoreboard.*dates=\d{8}(?:&|$)/.test(url));
    assert.strictEqual(cappedDates.length, 16,
        'Cricket Past must cap extra single-day requests at sixteen');
    assert.strictEqual(new Set(cappedDates.map(url =>
        /\/cricket\/(\d+)\/scoreboard/.exec(url)[1])).size, 16,
        'Round-robin must distribute limited requests across series');

    console.log('Emery rollover: MLS, URC, UFC, Favorites and calendar-backed Cricket Past/502 fallback passed');
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
