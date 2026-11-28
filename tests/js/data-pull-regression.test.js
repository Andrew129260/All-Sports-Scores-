/* Run with: node tests/js/data-pull-regression.test.js */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

global.Pebble = {
    addEventListener() {},
    getActiveWatchInfo() { return { platform: 'emery' }; }
};
global.localStorage = { getItem() { return null; }, setItem() {} };

const api = require('../../src/pkjs/api');
const models = require('../../src/pkjs/models');

const DAY_MS = 86400000;
let requests = [];
let replies = () => ({ status: 200, events: [] });

global.XMLHttpRequest = class {
    open(_method, url) {
        this.url = url;
        requests.push(url);
    }
    send() {
        const response = replies(this.url);
        if (response.hang) return;
        queueMicrotask(() => {
            this.status = response.status;
            this.readyState = 4;
            this.responseText = JSON.stringify(response.body || {
                events: response.events || []
            });
            this.onload();
        });
    }
    abort() {}
};

function gameEvent(id, ageDays, status) {
    return {
        id: String(id),
        name: 'Team A vs Team B',
        competitions: [{
            id: String(id),
            date: new Date(Date.now() - ageDays * DAY_MS).toISOString(),
            status: { type: { name: status, shortDetail: 'Final' } },
            competitors: [
                { team: { id: '10', abbreviation: 'A', displayName: 'Team A' }, score: '100' },
                { team: { id: '20', abbreviation: 'B', displayName: 'Team B' }, score: '120' }
            ]
        }]
    };
}

function getGames(sport, leagueIndex) {
    return new Promise((resolve, reject) => {
        api.getGames(sport, leagueIndex, resolve, reject);
    });
}

function getGame(id, sport) {
    return new Promise((resolve, reject) => {
        api.getGame(id, sport, resolve, reject);
    });
}

(async () => {
    // A Test that started five days ago and is Final must still be available
    // from Current, but older results should eventually age out.
    replies = () => ({ status: 200, events: [
        gameEvent('9501', 5, 'STATUS_FINAL'),
        gameEvent('9502', 8, 'STATUS_FINAL')
    ] });

    const cricket = await getGames(models.sports.CRICKET, 2); // IPL Current
    assert.deepStrictEqual(cricket.map(g => g.id), ['9501']);
    console.log('Cricket recently finished multi-day match: passed');

    replies = () => ({ status: 200, events: [
        ...Array.from({ length: 150 }, (_, i) =>
            gameEvent(String(9800 + i), 3, 'STATUS_FINAL')),
        gameEvent('9999', -1, 'STATUS_SCHEDULED')
    ] });
    const busyCricket = await getGames(models.sports.CRICKET, 2);
    assert.strictEqual(busyCricket.length, 150);
    assert(busyCricket.some(g => g.id === '9999'));
    console.log('Upcoming Cricket games survive a crowded result cap: passed');

    // Refresh must use one known scoreboard URL, not rediscover cricket
    // series, and it must not reject a five-day-old Final by date.
    requests = [];
    replies = () => ({ status: 200, events: [
        gameEvent('9501', 5, 'STATUS_FINAL')
    ] });
    const refreshed = await getGame('9501', models.sports.CRICKET);
    assert.strictEqual(refreshed.id, '9501');
    assert.strictEqual(requests.length, 1);
    assert(requests[0].includes('/cricket/8048/scoreboard'));
    console.log('Direct single-game refresh without discovery: passed');

    // ESPN can return 500 from one fallback feed but a valid empty 200 from
    // another. That is an empty league, not a total connection failure.
    requests = [];
    replies = url => ({
        status: url.includes('/football/nfl/') ? 500 : 200,
        events: []
    });

    const empty = await getGames(models.sports.NFL, null);
    assert.deepStrictEqual(empty, []);
    assert.strictEqual(requests.length, 4);
    console.log('Mixed ESPN error and valid empty scoreboard: passed');

    // HTTP 200 with an unexpected structure should not silently look like
    // a genuine No Games response.
    replies = () => ({ status: 200, body: { wrong: true } });
    let rejected = false;
    try {
        await getGames(models.sports.NFL, 0);
    } catch (_e) {
        rejected = true;
    }
    assert(rejected);
    console.log('Invalid ESPN JSON shape treated as an error: passed');

    // Direct refresh finds a specific nested Tennis competition and retains
    // the original Past date query, rather than returning a sibling match.
    const tennisComp = gameEvent('9601', 4, 'STATUS_FINAL').competitions[0];
    const siblingComp = gameEvent('9602', 4, 'STATUS_FINAL').competitions[0];
    replies = () => ({ status: 200, events: [{
        id: 'tournament',
        groupings: [{ competitions: [siblingComp, tennisComp] }]
    }] });

    const tennisPast = await getGames(models.sports.TENNIS, 1);
    assert(tennisPast.some(g => g.id === '9601'));
    requests = [];
    const tennisRefresh = await getGame('9601', models.sports.TENNIS);
    assert.strictEqual(tennisRefresh.id, '9601');
    assert.strictEqual(requests.length, 1);
    const expectedDate = new Date(tennisComp.date);
    const datePart = String(expectedDate.getFullYear()) +
        String(expectedDate.getMonth() + 1).padStart(2, '0') +
        String(expectedDate.getDate()).padStart(2, '0');
    assert(requests[0].includes('dates=' + datePart));
    console.log('Specific nested Tennis Past refresh: passed');

    // The watch sends numeric folder indexes, so test every new folder at
    // its exact index and make sure its favorite-ID namespace is unique.
    const newLeagueCases = [
        { sport: models.sports.MMA, menu: 'SportMMA', label: 'PFL', index: 1, path: '/mma/pfl/', offset: 36000000 },
        { sport: models.sports.MLS, menu: 'SportMLS', label: 'NWSL', index: 9, path: '/soccer/usa.nwsl/', offset: 37000000 },
        { sport: models.sports.MLS, menu: 'SportMLS', label: 'Europa League', index: 10, path: '/soccer/uefa.europa/', offset: 38000000 },
        { sport: models.sports.MLS, menu: 'SportMLS', label: 'English Championship', index: 11, path: '/soccer/eng.2/', offset: 39000000 },
        { sport: models.sports.MLS, menu: 'SportMLS', label: 'Ligue 1', index: 12, path: '/soccer/fra.1/', offset: 42000000 },
        { sport: models.sports.MLS, menu: 'SportMLS', label: "Women's Champions League", index: 13, path: '/soccer/uefa.wchampions/', offset: 43000000 },
        { sport: models.sports.RUGBY, menu: 'SportRugby', label: 'Rugby Championship', index: 4, path: '/rugby/244293/', offset: 40000000 },
        { sport: models.sports.RUGBY, menu: 'SportRugby', label: 'Super Rugby Pacific', index: 5, path: '/rugby/242041/', offset: 41000000 }
    ];

    const watchMenu = fs.readFileSync(
        path.join(__dirname, '../../src/c/ui/screens/league-menu.c'), 'utf8'
    );

    for (const [i, leagueCase] of newLeagueCases.entries()) {
        const section = watchMenu.match(new RegExp(
            'case ' + leagueCase.menu + ':([\\s\\S]*?)break;'
        ));
        assert(section, 'Missing watch menu section: ' + leagueCase.menu);
        assert(section[1].includes(
            's_leagues[' + leagueCase.index + '] = "' + leagueCase.label + '";'
        ), 'Watch menu index drifted for ' + leagueCase.label);

        const id = String(11000 + i);
        replies = () => ({ status: 200, events: [
            gameEvent(id, 0, 'STATUS_FINAL')
        ] });
        requests = [];

        const games = await getGames(leagueCase.sport, leagueCase.index);
        assert.strictEqual(games.length, 1);
        assert.strictEqual(games[0].id, id);
        assert.strictEqual(games[0].team1.id, String(leagueCase.offset + 20));
        assert.strictEqual(requests.length, 1);
        assert(requests[0].includes(leagueCase.path));
    }
    console.log('All eight new league indexes/endpoints/offsets: passed');

    // Simulate a populated Cricket header followed by many stalled series.
    // The overall queue deadline must return usable results promptly and
    // must not continue launching the rest of the queued series afterward.
    const realSetTimeout = global.setTimeout;
    const realClearTimeout = global.clearTimeout;
    const timers = [];

    try {
        global.setTimeout = (fn, delay) => {
            const timer = { fn, delay, canceled: false };
            timers.push(timer);
            return timer;
        };
        global.clearTimeout = timer => {
            if (timer) timer.canceled = true;
        };

        replies = url => {
            if (url.includes('/scoreboard/header?')) {
                return { status: 200, body: { sports: [{
                    leagues: Array.from({ length: 8 }, (_, i) => ({
                        id: 7100 + i,
                        abbreviation: 'Series' + i
                    }))
                }] } };
            }
            return url.includes('/cricket/8039/')
                ? { status: 200, events: [
                    gameEvent('9701', 0, 'STATUS_IN_PROGRESS')
                ] }
                : { hang: true };
        };

        requests = [];
        const slowCricketLoad = getGames(models.sports.CRICKET, 0);
        await new Promise(resolve => queueMicrotask(resolve));
        await new Promise(resolve => queueMicrotask(resolve));

        const deadline = timers.find(timer => timer.delay === 28000);
        assert(deadline, 'Cricket request deadline was not scheduled');
        const requestsBeforeDeadline = requests.length;
        deadline.fn();

        const partial = await slowCricketLoad;
        assert(partial.some(g => g.id === '9701'));
        assert.strictEqual(requests.length, requestsBeforeDeadline);
        console.log('Cricket partial-results deadline: passed');

        // Expanded soccer coverage must not make a Favorites-style broad load
        // wait indefinitely when most ESPN league feeds are unreachable.
        replies = url => {
            if (url.includes('/scoreboard/header?')) {
                return { status: 200, body: { sports: [] } };
            }
            return url.includes('/soccer/usa.1/')
                ? { status: 200, events: [
                    gameEvent('9702', 0, 'STATUS_FINAL')
                ] }
                : { hang: true };
        };

        requests = [];
        const broadSoccerLoad = getGames(models.sports.MLS, null);
        await new Promise(resolve => queueMicrotask(resolve));
        await new Promise(resolve => queueMicrotask(resolve));

        const soccerDeadline = timers.find(timer =>
            timer.delay === 30000 && !timer.canceled);
        assert(soccerDeadline, 'Broad sport request deadline was not scheduled');
        const soccerRequestsBeforeDeadline = requests.length;
        soccerDeadline.fn();
        const soccerPartial = await broadSoccerLoad;
        assert(soccerPartial.some(g => g.id === '9702'));
        assert.strictEqual(requests.length, soccerRequestsBeforeDeadline);
        console.log('Expanded Favorites-style soccer load deadline: passed');
    } finally {
        global.setTimeout = realSetTimeout;
        global.clearTimeout = realClearTimeout;
    }
})().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
