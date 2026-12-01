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

function getGames(sport, leagueIndex, forceRefresh = true) {
    return new Promise((resolve, reject) => {
        api.getGames(sport, leagueIndex, resolve, reject, forceRefresh);
    });
}

function getGame(id, sport) {
    return new Promise((resolve, reject) => {
        api.getGame(id, sport, resolve, reject);
    });
}

(async () => {
    // Multi-day Cricket finals can start earlier than the seven-day lookback.
    // We preserve bounded extra start coverage when the final is first seen.
    replies = () => ({ status: 200, events: [
        gameEvent('9501', 5, 'STATUS_FINAL'),
        gameEvent('9502', 8, 'STATUS_FINAL')
    ] });

    const cricket = await getGames(models.sports.CRICKET, 2); // IPL Current
    assert.deepStrictEqual(cricket.map(g => g.id), ['9501', '9502']);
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
    // NFL and college football each retain a default feed and add two
    // calendar-day requests; UFL/CFL remain single-request feeds.
    assert.strictEqual(requests.length, 8);
    console.log('Mixed ESPN error and valid empty scoreboard: passed');

    // ESPN's default NBA scoreboard can lag behind today's actual slate.
    // Specific calendar dates must recover those games, preserve last night's
    // result, and order Live -> Upcoming -> Final regardless of response order.
    const todayDate = new Date();
    const tomorrowDate = new Date();
    tomorrowDate.setDate(tomorrowDate.getDate() + 1);
    const localKey = d => String(d.getFullYear()) +
        String(d.getMonth() + 1).padStart(2, '0') +
        String(d.getDate()).padStart(2, '0');
    const live = gameEvent('9911', 0.02, 'STATUS_IN_PROGRESS');
    live.competitions[0].status.type.shortDetail = '3rd Quarter';
    const upcoming = gameEvent('9912', -0.5, 'STATUS_SCHEDULED');
    const previousFinal = gameEvent('9913', 0.3, 'STATUS_FINAL');
    requests = [];
    replies = url => {
        if (url.includes('dates=' + localKey(todayDate))) {
            return {status: 200, events: [upcoming, live]};
        }
        if (url.includes('dates=' + localKey(tomorrowDate))) {
            return {status: 200, events: [upcoming]};
        }
        return {status: 200, events: [previousFinal]};
    };
    const nba = await getGames(models.sports.NBA, 0);
    assert.deepStrictEqual(nba.map(g => g.id), ['9911', '9912', '9913']);
    assert.strictEqual(nba[0].details, 'LIVE');
    assert.strictEqual(requests.length, 3);
    assert(requests.some(url => url.includes('dates=' + localKey(todayDate))));
    assert(requests.some(url => url.includes('dates=' + localKey(tomorrowDate))));
    console.log('NBA live/upcoming/final priority and explicit dates: passed');

    // Dated scoreboards may be fresher than the default feed. A scheduled
    // duplicate must not overwrite a live one merely because it arrived first;
    // likewise a completed game must supersede an in-progress snapshot.
    const scheduledDuplicate = gameEvent('9914', 0.02, 'STATUS_SCHEDULED');
    const liveDuplicate = gameEvent('9914', 0.02, 'STATUS_IN_PROGRESS');
    liveDuplicate.competitions[0].status.type.shortDetail = '4th Quarter';
    replies = url => ({ status: 200, events: [
        url.includes('dates=' + localKey(todayDate))
            ? liveDuplicate : scheduledDuplicate
    ] });
    const freshLive = await getGames(models.sports.NBA, 0);
    assert.strictEqual(freshLive.length, 1);
    assert.strictEqual(freshLive[0].details, 'LIVE');
    assert.strictEqual(freshLive[0].time, '4th Quarter');

    const finalDuplicate = gameEvent('9914', 0.02, 'STATUS_FINAL');
    replies = url => ({ status: 200, events: [
        url.includes('dates=' + localKey(todayDate))
            ? finalDuplicate : liveDuplicate
    ] });
    const freshFinal = await getGames(models.sports.NBA, 0);
    assert.strictEqual(freshFinal.length, 1);
    assert.strictEqual(freshFinal[0].time, 'Final');
    console.log('Fresher duplicate live/final status wins: passed');

    // Ordinary folder reopening can reuse a recent phone-side result;
    // an explicit watch Retry/Refresh must always request ESPN again.
    requests = [];
    replies = () => ({ status: 200, events: [
        gameEvent('9951', 0.01, 'STATUS_IN_PROGRESS')
    ] });
    const firstLoad = await getGames(models.sports.NBA, 0, true);
    assert.strictEqual(firstLoad[0].id, '9951');
    assert.strictEqual(requests.length, 3);

    requests = [];
    replies = () => ({ status: 200, events: [
        gameEvent('9952', 0.01, 'STATUS_FINAL')
    ] });
    const cachedLoad = await getGames(models.sports.NBA, 0, false);
    assert.strictEqual(cachedLoad[0].id, '9951');
    assert.strictEqual(requests.length, 0);

    const forcedLoad = await getGames(models.sports.NBA, 0, true);
    assert.strictEqual(forcedLoad[0].id, '9952');
    assert.strictEqual(requests.length, 3);

    // A direct single-game refresh invalidates the containing sport's list
    // cache, so reopening that list does not restore the old score.
    requests = [];
    assert.strictEqual((await getGame('9952', models.sports.NBA)).id, '9952');
    assert.strictEqual(requests.length, 1);
    requests = [];
    replies = () => ({ status: 200, events: [
        gameEvent('9953', 0.01, 'STATUS_FINAL')
    ] });
    const afterGameRefresh = await getGames(models.sports.NBA, 0, false);
    assert.strictEqual(afterGameRefresh[0].id, '9953');
    assert.strictEqual(requests.length, 3);
    console.log('Bounded phone cache and forced refresh: passed');

    // A date endpoint returning 400 must not discard a usable default feed.
    replies = url => url.includes('dates=')
        ? { status: 400, events: [] }
        : { status: 200, events: [previousFinal] };
    assert.deepStrictEqual(
        (await getGames(models.sports.NHL, 0)).map(g => g.id),
        ['9913']
    );
    console.log('Invalid date requests retain default scoreboard: passed');

    // Tennis retains its seven-day forward limit, unlike the other sports.
    requests = [];
    replies = () => ({ status: 200, events: [
        gameEvent('9921', -6, 'STATUS_SCHEDULED'),
        gameEvent('9922', -8, 'STATUS_SCHEDULED'),
        gameEvent('9923', 0.5, 'STATUS_FINAL')
    ]});
    const tennis = await getGames(models.sports.TENNIS, 0);
    assert.deepStrictEqual(tennis.map(g => g.id), ['9921', '9923']);
    assert.strictEqual(requests.length, 1);
    console.log('Tennis seven-day future cap remains intact: passed');

    // Every sport shares the same Current ordering contract; no sport may
    // place yesterday's Final ahead of a genuinely upcoming matchup.
    const sportsToCheck = Object.entries(models.sports)
        .filter(([name]) => name !== 'FAVORITES');
    for (const [name, sport] of sportsToCheck) {
        const liveMatch = gameEvent('9931', 0.02, 'STATUS_IN_PROGRESS');
        liveMatch.competitions[0].status.type.shortDetail = 'Live';
        const soon = gameEvent('9932', -0.5, 'STATUS_SCHEDULED');
        const finished = gameEvent('9933', 0.3, 'STATUS_FINAL');
        replies = () => ({ status: 200, events: [finished, soon, liveMatch] });
        const selectedLeague = sport === models.sports.CRICKET ? 2 : 0;
        const ordered = await getGames(sport, selectedLeague);
        assert.deepStrictEqual(
            ordered.map(game => game.id),
            ['9931', '9932', '9933'],
            'Live/upcoming/final ordering changed for ' + name
        );
    }
    console.log('All ten sports preserve live/upcoming/final ordering: passed');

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
