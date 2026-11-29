/*
 * All Sports Scores - ESPN data layer
 * -----------------------------------
 *
 * This file intentionally keeps all ESPN/network behavior on the phone side.
 * The watch only receives compact, already-parsed game dictionaries.
 *
 * Important design rules used here:
 *
 * 1. Keep watch payloads bounded.
 *    Older Pebbles have very little AppMessage/heap space, so the phone caps
 *    game counts before sending anything to the watch.
 *
 * 2. Treat ESPN endpoints as best-effort, not as a stable public API.
 *    Static league endpoints are retained as fallbacks, while dynamic header
 *    discovery is used where ESPN moves active competitions around.
 *
 * 3. Never let a stale start timestamp hide a game that is actually LIVE.
 *    This matters especially for multi-day Cricket Test matches.
 *
 * 4. Past folders avoid fragile multi-day ranges.
 *    Tennis/IPL/MLC use single-day requests. International Cricket Past uses
 *    recently discovered numeric series IDs instead of the obsolete 8039/8040
 *    buckets.
 *
 * 5. Past folders are strictly historical.
 *    ESPN Tennis scoreboards sometimes return live/current matches even when
 *    an old dates=YYYYMMDD value was requested. Explicit Past folders reject
 *    LIVE games and require a usable historical start time.
 *
 * 6. Favorites/global loads never fetch explicit Past folders.
 *    This prevents background favorite/timeline refreshes from multiplying
 *    historical requests and keeps the normal app startup path lightweight.
 *
 * 7. Game Info uses sport-specific terminology.
 *    Innings, sets, quarters, periods and rounds are labeled appropriately,
 *    and Cricket innings prefer runs/wickets rather than ESPN period numbers.
 */

/*
 * FIELD NOTES FROM REAL LOGS — 2026-11-28 (CloudPebble Gabbro, JS v114)
 * --------------------------------------------------------------------
 * These are observations, not permanent assumptions about ESPN schedules.
 * Keep them here so future API changes can be diagnosed against evidence.
 *
 * A successful HTTP 200 is NOT proof that a folder has current games. ESPN
 * may return an empty scoreboard, its last season result, or a fixture months
 * away. Read [ESPN REQUEST], [ESPN COMPLETE], [ESPN FILTERED EMPTY], and
 * [ESPN SUCCESS] together. The watch's "No Games" (error=2) is not, by
 * itself, a network error. The same run delivered NFL=11, NCAAF=53,
 * NBA=15, International Cricket=20, ATP Past=15 and UFC=14 games.
 *
 * Completed status names are not limited to STATUS_FINAL. ESPN returned
 * the July 19, 2026 ARG-ESP World Cup final as STATUS_FINAL_AET; our old
 * fallback wrongly displayed it as LIVE and let it bypass date filtering.
 * Recognize STATUS_FINAL_* and ESPN's completed flag, while keeping actual
 * in-progress matches visible despite stale start dates (Cricket Tests).
 *
 * Sparse MMA schedules need more lead time: the PFL feed returned a Dec 19
 * card 21 days ahead, outside the former generic 14-day window. MMA uses
 * 30 days; Tennis deliberately stays at 7 to avoid giant future brackets.
 *
 * International Cricket Past is an OPEN COVERAGE QUESTION: discovery found
 * 14 active series; the 14 series requests with limit=100 parsed 28 matches,
 * but zero qualified as finished games 2-14 days old. This does NOT prove
 * no historical matches exist. Investigate targeted single-day dates= calls
 * before expanding retrieval; never fan out blindly to 14 x 13 requests.
 * IPL/MLC and many other leagues may be genuinely out of season.
 *
 * Cache scope matters: the phone's bounded game-list cache lasts seconds or
 * minutes and is not an offline score archive. The persistent 21-day Cricket
 * cache stores discovered SERIES IDS, not games. Refresh bypasses list cache.
 * Regression coverage: tests/js/data-pull-regression.test.js.
 */

const models = require('./models');
const storage = require('./storage');
const utils = require('./utils');

const MAX_GAMES_DEFAULT = 50;
const MAX_GAMES_HIGH_MEMORY = 150;

/*
 * ESPN's no-date scoreboard can lag a calendar day during the overnight
 * changeover. Two explicit daily requests fill in today's and tomorrow's
 * fixtures for selected team sports. Avoid large date ranges, and do not
 * expand Tennis or Cricket's high-volume discovery.
 *
 * Keep this list small: Favorites requests also use these endpoints.
 */
const DAILY_SCOREBOARD_LEAGUES = new Set([
    "NFL", "NCAAF", "NHL", "NCAA Hockey",
    "NBA", "NCAAM", "NCAAW"
]);


/*
 * Format a Date object using the phone's local calendar date (YYYYMMDD) so
 * evening Past-folder requests do not shift into the next UTC day.
 */
function formatLocalDateYYYYMMDD(date) {
    const month = ("0" + (date.getMonth() + 1)).slice(-2);
    const day = ("0" + date.getDate()).slice(-2);

    return String(date.getFullYear()) + month + day;
}


/*
 * Scoreboard URL cache used by sports whose Game Info data is easiest to
 * retrieve from the exact scoreboard that produced the game (notably
 * Cricket and Tennis).
 *
 * The cache stores URLs without the transient `t=` cache-buster so Game Info
 * can add a fresh one later.
 */
let gameScoreboardUrls = {};
let gameScoreboardLeagues = {};

function scoreboardCacheKey(sport, gameId) {
    // ESPN numeric competition IDs are not guaranteed to be globally unique
    // across unrelated sports.
    return String(sport) + ':' + String(gameId);
}

/*
 * PHONE-ONLY GAME LIST CACHE
 * --------------------------
 * Avoid downloading the same full scoreboard again when a folder is reopened
 * moments later. Never persist game snapshots: scores change too frequently.
 * An explicit Retry/Refresh from the watch bypasses this cache completely.
 * Bound entries to avoid retaining many large Tennis/Cricket lists in RAM.
 */
const GAME_LIST_CACHE_MAX_ENTRIES = 8;
const GAME_LIST_CACHE_LIVE_MS = 45 * 1000;
const GAME_LIST_CACHE_UPCOMING_MS = 2 * 60 * 1000;
const GAME_LIST_CACHE_FINAL_MS = 3 * 60 * 1000;
const GAME_LIST_CACHE_EMPTY_MS = 30 * 1000;
const gameListCache = new Map();

function getGameListCacheKey(sport, leagueIndex, favoriteTeamIDs) {
    const folder = leagueIndex == null ? "all" : String(leagueIndex);
    const favorites = favoriteTeamIDs && favoriteTeamIDs.length
        ? favoriteTeamIDs.map(String).sort().join(',')
        : "";
    return String(sport) + ':' + folder + ':' + favorites;
}

function readGameListCache(key) {
    const entry = gameListCache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
        gameListCache.delete(key);
        return null;
    }

    // Refresh insertion order for bounded least-recently-used eviction.
    gameListCache.delete(key);
    gameListCache.set(key, entry);
    return entry.games.slice();
}

function saveGameListCache(key, games) {
    const ttl = games.length === 0
        ? GAME_LIST_CACHE_EMPTY_MS
        : games.some(game => String(game.details).toUpperCase() === "LIVE")
            ? GAME_LIST_CACHE_LIVE_MS
            : games.some(game => game.time !== "Final")
                ? GAME_LIST_CACHE_UPCOMING_MS
                : GAME_LIST_CACHE_FINAL_MS;

    gameListCache.delete(key);
    gameListCache.set(key, {
        games: games.slice(),
        expiresAt: Date.now() + ttl
    });

    while (gameListCache.size > GAME_LIST_CACHE_MAX_ENTRIES) {
        gameListCache.delete(gameListCache.keys().next().value);
    }
}

function invalidateGameListCacheForSport(sport) {
    const prefix = String(sport) + ':';
    Array.from(gameListCache.keys()).forEach(key => {
        if (key.indexOf(prefix) === 0) gameListCache.delete(key);
    });
}


/*
 * CRICKET SERIES DISCOVERY CACHE
 * ------------------------------
 *
 * ESPN's personalized Cricket header is the best source for active series
 * IDs, but our real-world logs show that endpoint can intermittently return
 * 502/504. The Site API scoreboards for the numeric series IDs are much more
 * reliable once those IDs are known.
 *
 * Keep a rolling cache of recently discovered series on the phone so:
 *
 *   - International can survive a temporary header outage.
 *   - Int'l Past can still query series that disappeared from today's header
 *     a few days ago.
 *
 * Each entry is timestamped individually and pruned after 21 days. That is
 * intentionally a little longer than the 14-day Past window.
 */
const CRICKET_SERIES_CACHE_KEY = "cricket_series_cache_v1";
const CRICKET_SERIES_CACHE_MAX_AGE_MS = 21 * 24 * 60 * 60 * 1000;
const CRICKET_SERIES_CACHE_MAX_ENTRIES = 64;

/*
 * COLD-START CRICKET BOOTSTRAP
 * ----------------------------
 * The ESPN Cricket header can remain unavailable (502/504) for hours.
 * A fresh install has no discovered series in localStorage, so the normal
 * cache cannot recover on its own. These numeric series IDs all came from
 * a successful Cricket load on 2026-11-28. They are emergency candidates,
 * NOT a permanent series directory or a replacement for live discovery.
 *
 * Query them only when discovery fails AND the rolling series cache is
 * empty. Date/status filtering still decides which games are current.
 * Keep the list small: each candidate is one phone-side HTTP request.
 */
const CRICKET_BOOTSTRAP_SERIES_IDS = [
    "8818", "8828", "19482", "20676", "20921", "21185", "21284",
    "24273", "24469", "1554057", "1561006", "1561011",
    "1562333", "1564156"
];


function loadCricketSeriesCache() {
    try {
        const raw = localStorage.getItem(CRICKET_SERIES_CACHE_KEY);

        if (!raw) {
            return [];
        }

        const parsed = JSON.parse(raw);

        if (!Array.isArray(parsed)) {
            return [];
        }

        const cutoff = Date.now() - CRICKET_SERIES_CACHE_MAX_AGE_MS;

        return parsed
            .filter(entry => {
                return (
                    entry &&
                    entry.id &&
                    entry.seenAt &&
                    entry.seenAt >= cutoff
                );
            })
            .slice(0, CRICKET_SERIES_CACHE_MAX_ENTRIES);

    } catch (e) {
        console.log("[CRICKET CACHE] Load failed: " + e);
        return [];
    }
}


function saveCricketSeriesCache(activeLeagues) {
    if (!activeLeagues || activeLeagues.length === 0) {
        return;
    }

    const now = Date.now();
    const byId = {};

    /*
     * Start with still-valid cached entries.
     */
    loadCricketSeriesCache().forEach(entry => {
        byId[String(entry.id)] = entry;
    });

    /*
     * Refresh every series ESPN currently reports.
     */
    activeLeagues.forEach(league => {
        if (!league || !league.id) {
            return;
        }

        const id = String(league.id);

        byId[id] = {
            id: id,
            league:
                league.abbreviation ||
                league.shortName ||
                league.name ||
                "International",
            seenAt: now
        };
    });

    const merged = Object.keys(byId)
        .map(id => byId[id])
        .sort((a, b) => b.seenAt - a.seenAt)
        .slice(0, CRICKET_SERIES_CACHE_MAX_ENTRIES);

    try {
        localStorage.setItem(
            CRICKET_SERIES_CACHE_KEY,
            JSON.stringify(merged)
        );

        console.log(
            "[CRICKET CACHE] Saved " +
            merged.length +
            " recent series."
        );

    } catch (e) {
        console.log("[CRICKET CACHE] Save failed: " + e);
    }
}


/*
 * ESPN team/athlete IDs are only unique inside a league.
 *
 * We add a stable league offset before persisting favorites so two leagues
 * cannot collide with one another.
 *
 * Past folders deliberately share the same offset as their corresponding
 * current folder. A player/team should therefore retain the same favorite
 * identity regardless of whether it is viewed through Current or Past.
 */
const LEAGUE_OFFSETS = {
    "NFL": 1000000,
    "NCAAF": 2000000,
    "UFL": 3000000,
    "CFL": 4000000,

    "MLB": 5000000,
    "NCAA Base": 6000000,
    "WBC": 7000000,

    "NHL": 8000000,
    "NCAA Hockey": 9000000,

    "NBA": 10000000,
    "WNBA": 11000000,
    "NCAAM": 12000000,
    "FIBA": 13000000,

    "MLS": 15000000,
    "EPL": 16000000,
    "La Liga": 17000000,
    "Bundesliga": 18000000,
    "Serie A": 19000000,
    "Liga MX": 20000000,
    "UEFA Champ": 21000000,
    "World Cup": 22000000,

    "NRL": 23000000,
    "Six Nations": 24000000,
    "Rugby WC": 25000000,

    "International": 26000000,
    "Int'l Past": 26000000,

    "IPL": 27000000,
    "IPL Past": 27000000,

    "MLC": 28000000,
    "MLC Past": 28000000,

    "ATP": 29000000,
    "ATP Past": 29000000,

    "WTA": 30000000,
    "WTA Past": 30000000,

    "AFL": 31000000,
    "UFC": 32000000,

    "Women's WC": 33000000,
    "NCAAW": 34000000,
    "URC": 35000000,

    "PFL": 36000000,
    "NWSL": 37000000,
    "UEFA Europa": 38000000,
    "EFL Champ": 39000000,
    "Rugby Champ": 40000000,
    "Super Rugby": 41000000,
    "Ligue 1": 42000000,
    "Women's UCL": 43000000,
    "United Rugby Championship": 35000000
};


let s_timeline_sync_timer = null;
let s_timeline_sync_gen = 0;


// =========================================================
// PUBLIC GAME REQUEST
// =========================================================

function getGames(sport, leagueIndex, onLoad, onError, forceRefresh) {
    if (sport == models.sports.FAVORITES) {
        getFavoriteGames(
            storage.storedFavorites(),
            onLoad,
            onError,
            forceRefresh === true
        );
    } else {
        getGamesForSport(
            sport,
            leagueIndex,
            onLoad,
            onError,
            null,
            forceRefresh === true
        );
    }
}


// =========================================================
// FAVORITE GAMES
// =========================================================

function getFavoriteGames(favorites, onLoad, onError, forceRefresh) {
    /*
     * An empty Favorites list is a valid empty state, not a network error.
     */
    if (favorites.length == 0) {
        onLoad([]);
        return;
    }

    /*
     * Group favorites by sport so each sport can be loaded once.
     */
    const sportGroups = utils.groupBy(
        favorites,
        favoriteItem => favoriteItem.sport
    );

    const favoriteSports = Object.keys(sportGroups)
        .map(key => parseInt(key, 10));

    const favoriteGames = [];
    const loadedSports = [];

    let hasError = false;

    Object.values(sportGroups).forEach(sportGroup => {
        const sport = sportGroup[0].sport;

        const rawTeamIDs = sportGroup.map(
            favoriteItem => favoriteItem.teamID
        );

        /*
         * Legacy FIBA migration:
         *
         * Older builds used the removed 14,000,000 offset.
         * Unified FIBA now uses 13,000,000.
         */
        const teamIDs = rawTeamIDs.map(id => {
            const parsedId = parseInt(id, 10);

            if (
                !isNaN(parsedId) &&
                parsedId >= 14000000 &&
                parsedId < 15000000
            ) {
                return String(parsedId - 1000000);
            }

            return id;
        });

        /*
         * leagueIndex=null requests broad/current coverage.
         *
         * getGamesForSport() strips explicit Past endpoints for this
         * path, so Favorites never fires all the historical requests.
         */
        getGamesForSport(
            sport,
            null,
            games => {
                const filtered = games.filter(
                    game =>
                        teamIDs.includes(game.team1.id) ||
                        teamIDs.includes(game.team2.id)
                );

                favoriteGames.push(...filtered);
                loadedSports.push(sport);

                if (favoriteSports.every(s => loadedSports.includes(s))) {
                    if (favoriteGames.length > 0 || !hasError) {
                        updateTimelinePins(favoriteGames);
                        onLoad(favoriteGames);
                    } else {
                        onError();
                    }
                }
            },
            () => {
                hasError = true;
                loadedSports.push(sport);

                if (favoriteSports.every(s => loadedSports.includes(s))) {
                    if (favoriteGames.length > 0) {
                        updateTimelinePins(favoriteGames);
                        onLoad(favoriteGames);
                    } else {
                        onError();
                    }
                }
            },
            /*
             * Filter Favorites BEFORE applying the watch game cap.
             */
            teamIDs,
            forceRefresh
        );
    });
}


// =========================================================
// SHARED TENNIS & SCORE HELPERS
// =========================================================

/*
 * ESPN Tennis scoreboards frequently omit the top-level `competitor.score`
 * field (or leave it as "0") and instead mark won sets with `line.winner`
 * inside `competitor.linescores`.
 *
 * Both parseEvent() and getGameBreakdown() share this helper so the
 * main score screen and the Breakdown header always agree.
 */
function getTennisCompetitorScore(competitor) {
    if (!competitor) {
        return "0";
    }

    let suppliedScore = "";

    if (
        competitor.score != null &&
        String(competitor.score).trim() !== ""
    ) {
        suppliedScore = String(competitor.score).trim();
    }

    if (
        competitor.linescores &&
        competitor.linescores.length > 0
    ) {
        let wonSets = 0;

        competitor.linescores.forEach(line => {
            if (line && line.winner) {
                wonSets++;
            }
        });

        /*
         * Prefer ESPN's aggregate score when it looks useful.
         * Otherwise reconstruct it from completed sets.
         */
        if (
            suppliedScore !== "" &&
            suppliedScore !== "0"
        ) {
            return suppliedScore;
        }

        if (wonSets > 0) {
            return String(wonSets);
        }
    }

    return suppliedScore || "0";
}


/*
 * Extract a competitor's record summary string if ESPN provides one.
 */
function getCompetitorRecordSummary(competitor) {
    if (!competitor) {
        return "";
    }

    if (competitor.records && competitor.records.length > 0) {
        return competitor.records[0].summary || "";
    }

    if (competitor.record && competitor.record.length > 0) {
        return competitor.record[0].summary || "";
    }

    return "";
}


// =========================================================
// BREAKDOWN URL HANDLING
// =========================================================

/*
 * Remove only our transient cache-buster from a URL while preserving useful
 * query parameters such as:
 *
 *     dates=YYYYMMDD
 *
 * This prevents Game Info from producing URLs such as:
 *
 *     ?t=old&t=new
 *
 * while still remembering which exact Past-date request originally found
 * the game.
 */
function stripCacheBuster(url) {
    if (!url || url.indexOf('?') === -1) {
        return url;
    }

    let parts = url.split('?');
    let baseUrl = parts.shift();
    let query = parts.join('?');

    let params = query
        .split('&')
        .filter(param => param.split('=')[0] !== 't');

    return params.length > 0
        ? baseUrl + '?' + params.join('&')
        : baseUrl;
}


function getSummaryUrl(sport, leagueName, gameId) {
    /*
     * Tennis, MMA and Cricket are handled from scoreboard-shaped responses.
     *
     * Prefer the exact scoreboard URL that originally produced the game.
     */
    if (
        sport == models.sports.TENNIS ||
        sport == models.sports.MMA ||
        sport == models.sports.CRICKET
    ) {
        const cachedUrl = gameScoreboardUrls[
            scoreboardCacheKey(sport, gameId)
        ];
        if (cachedUrl) {
            return cachedUrl;
        }
    }

    let endpoints = getEndpointsForSport(sport);

    let target = endpoints.find(
        endpoint => endpoint.league === leagueName
    );

    /*
     * Safe fallback for an older/saved game whose exact league label is not
     * available anymore.
     */
    if (!target && endpoints.length > 0) {
        target = endpoints[0];
    }

    if (!target) {
        return null;
    }

    let baseUrl = Array.isArray(target.url)
        ? target.url[0]
        : target.url;

    if (
        sport == models.sports.TENNIS ||
        sport == models.sports.MMA ||
        sport == models.sports.CRICKET
    ) {
        /*
         * Do not recreate a multi-day date range here.
         *
         * A Past game found during this JS session already has the precise
         * single-day URL cached above. This static URL is only the fallback.
         */
        return baseUrl + "/scoreboard";
    }

    /*
     * Traditional team sports generally expose richer Game Info through
     * ESPN's /summary endpoint.
     */
    return baseUrl + "/summary?event=" + gameId;
}


// =========================================================
// ESPN GAME BREAKDOWN
// =========================================================

/*
 * Human-friendly label for ESPN linescore arrays.
 */
function breakdownLineScoreLabel(sport) {
    if (
        sport == models.sports.MLB ||
        sport == models.sports.CRICKET
    ) {
        return "Innings";
    }

    if (sport == models.sports.TENNIS) {
        return "Sets";
    }

    if (
        sport == models.sports.NFL ||
        sport == models.sports.NBA ||
        sport == models.sports.AFL
    ) {
        return "Quarters";
    }

    if (sport == models.sports.MMA) {
        return "Rounds";
    }

    /*
     * NHL, Soccer and Rugby are safely described as periods.
     */
    return "Periods";
}


/*
 * Convert one ESPN linescore object into compact watch-friendly text.
 *
 * Most sports expose displayValue/value directly. Cricket can expose
 * runs/wickets separately, and also inserts 0/0 placeholder entries for the
 * fielding side during an opponent's batting innings.
 */
function formatBreakdownLineScore(sport, line) {
    if (!line) {
        return "";
    }

    if (sport == models.sports.CRICKET) {
        if (line.runs != null) {
            const runs = Number(line.runs);
            const wickets = line.wickets != null ? Number(line.wickets) : 0;
            const overs = line.overs != null ? Number(line.overs) : 0;

            /*
             * Ignore empty fielding placeholders (0 runs, 0 wickets, 0 overs,
             * and explicitly marked as non-batting) so Cricket breakdowns only
             * list actual batting innings.
             */
            if (
                runs === 0 &&
                wickets === 0 &&
                overs === 0 &&
                line.isBatting === false
            ) {
                return "";
            }

            let text = String(line.runs);

            if (line.wickets != null) {
                text += "/" + line.wickets;
            }

            return text;
        }
    }

    if (line.displayValue != null) {
        return String(line.displayValue);
    }

    if (line.value != null) {
        return String(line.value);
    }

    return "";
}


function getGameBreakdown(
    sport,
    leagueName,
    gameId,
    requestId,
    sendCallback
) {
    let summaryUrl = getSummaryUrl(sport, leagueName, gameId);

    if (!summaryUrl) {
        sendCallback({
            "LOAD_BREAKDOWN": "Unsupported League",
            "REQUEST_ID": requestId
        });
        return;
    }

    /*
     * Always add a fresh cache-buster.
     */
    const url =
        summaryUrl +
        (summaryUrl.indexOf('?') > -1 ? '&' : '?') +
        "t=" +
        Date.now();

    console.log("[BREAKDOWN REQUEST] " + url);

    let req = new XMLHttpRequest();
    req.open('GET', url);

    let isTimeout = false;

    let watchdog = setTimeout(function() {
        isTimeout = true;

        try {
            req.abort();
        } catch (e) {}

        sendCallback({
            "LOAD_BREAKDOWN": "Connection Timed Out",
            "REQUEST_ID": requestId
        });
    }, 10000);

    req.onload = function() {
        if (isTimeout) {
            return;
        }

        clearTimeout(watchdog);

        if (req.status === 200) {
            try {
                let breakdownText =
                    "ESPN no longer provides breakdown data for this past matchup, or data is currently unavailable.";

                let data = JSON.parse(req.responseText);

                let comps = null;
                let situation = null;
                let compStatus = null;

                /*
                 * Traditional /summary responses.
                 */
                if (
                    data.header &&
                    data.header.competitions &&
                    data.header.competitions.length > 0
                ) {
                    const headerComp = data.header.competitions[0];
                    comps = headerComp.competitors;
                    situation = headerComp.situation;
                    compStatus = headerComp.status;

                /*
                 * Scoreboard responses.
                 *
                 * Most sports:
                 *     event.competitions[]
                 *
                 * Tennis frequently:
                 *     event.groupings[].competitions[]
                 *
                 * This mirrors the main Tennis parser so Game Info can
                 * locate the exact flattened match ID.
                 */
                } else if (data.events) {
                    let targetComp = null;

                    for (
                        let eventIndex = 0;
                        eventIndex < data.events.length;
                        eventIndex++
                    ) {
                        const event = data.events[eventIndex];

                        /*
                         * First search ordinary competitions.
                         */
                        if (
                            event.competitions &&
                            event.competitions.length > 0
                        ) {
                            targetComp =
                                event.competitions.find(
                                    competition =>
                                        String(competition.id) ===
                                        String(gameId)
                                ) || null;

                            if (
                                !targetComp &&
                                String(event.id) === String(gameId)
                            ) {
                                targetComp = event.competitions[0];
                            }
                        }

                        if (targetComp) {
                            break;
                        }

                        /*
                         * Tennis commonly nests individual matches inside
                         * groupings.
                         */
                        if (event.groupings) {
                            for (
                                let groupIndex = 0;
                                groupIndex < event.groupings.length;
                                groupIndex++
                            ) {
                                const grouping = event.groupings[groupIndex];

                                if (
                                    !grouping.competitions ||
                                    grouping.competitions.length === 0
                                ) {
                                    continue;
                                }

                                targetComp =
                                    grouping.competitions.find(
                                        competition =>
                                            String(competition.id) ===
                                            String(gameId)
                                    ) || null;

                                if (targetComp) {
                                    break;
                                }
                            }
                        }

                        if (targetComp) {
                            break;
                        }
                    }

                    if (targetComp) {
                        comps = targetComp.competitors;
                        situation = targetComp.situation;
                        compStatus = targetComp.status;
                    } else {
                        console.log(
                            "[BREAKDOWN MATCH NOT FOUND] sport=" +
                            sport +
                            " gameId=" +
                            gameId +
                            " events=" +
                            data.events.length
                        );
                    }
                }

                if (comps && comps.length >= 2) {
                    let t1Obj = comps[1].team || comps[1].athlete || {};
                    let t2Obj = comps[0].team || comps[0].athlete || {};

                    let t1 = String(
                        t1Obj.abbreviation ||
                        t1Obj.shortName ||
                        t1Obj.lastName ||
                        "TM1"
                    ).substring(0, 5);

                    let t2 = String(
                        t2Obj.abbreviation ||
                        t2Obj.shortName ||
                        t2Obj.lastName ||
                        "TM2"
                    ).substring(0, 5);

                    if (sport == models.sports.MMA) {
                        const statusType =
                            (compStatus && compStatus.type) || {};
                        const isFinal =
                            statusType.name === "STATUS_FINAL";
                        const hasWinner =
                            comps[1].winner === true ||
                            comps[0].winner === true;

                        if (isFinal && hasWinner) {
                            const res1 = comps[1].winner === true ? "W" : "L";
                            const res2 = comps[0].winner === true ? "W" : "L";
                            breakdownText =
                                t1 + "   " + res1 + " - " + res2 + "   " + t2;
                        } else if (isFinal) {
                            breakdownText = t1 + "   FINAL   " + t2;
                        } else {
                            breakdownText = t1 + "  vs  " + t2;
                        }

                        const statusDetail = String(
                            statusType.detail ||
                            statusType.shortDetail ||
                            ""
                        ).trim();

                        if (statusDetail !== "") {
                            breakdownText += "\n" + statusDetail;
                        }

                        const rec1 = getCompetitorRecordSummary(comps[1]);
                        const rec2 = getCompetitorRecordSummary(comps[0]);

                        if (rec1 !== "" || rec2 !== "") {
                            breakdownText +=
                                "\n\nRecords:\n" +
                                t1 + ": " + (rec1 || "N/A") + "\n" +
                                t2 + ": " + (rec2 || "N/A");
                        }

                    } else {
                        let s1;
                        let s2;

                        if (sport == models.sports.TENNIS) {
                            s1 = getTennisCompetitorScore(comps[1]);
                            s2 = getTennisCompetitorScore(comps[0]);
                        } else {
                            s1 = comps[1].score != null ? comps[1].score : "0";
                            s2 = comps[0].score != null ? comps[0].score : "0";
                        }

                        breakdownText =
                            t1 + "   " + s1 + " - " + s2 + "   " + t2;
                    }

                    let sitText = gameDetails(sport, situation);

                    if (sitText && sitText.trim() !== "") {
                        breakdownText += "\n\n" + sitText;
                    }

                    /*
                     * Add period/set/inning scores when ESPN exposes them.
                     *
                     * Skip MMA linescores because ESPN exposes raw judge
                     * totals rather than round-by-round scores, which clips
                     * the bottom of the non-scrolling Breakdown window.
                     */
                    if (
                        sport != models.sports.MMA &&
                        comps[1].linescores &&
                        comps[0].linescores &&
                        comps[1].linescores.length > 0 &&
                        comps[0].linescores.length > 0
                    ) {
                        let sets1 = comps[1].linescores
                            .map(line => formatBreakdownLineScore(sport, line))
                            .filter(value => value !== "")
                            .join("  ");

                        let sets2 = comps[0].linescores
                            .map(line => formatBreakdownLineScore(sport, line))
                            .filter(value => value !== "")
                            .join("  ");

                        if (sets1 !== "" || sets2 !== "") {
                            let label = breakdownLineScoreLabel(sport);

                            breakdownText +=
                                "\n\n" +
                                label +
                                ":\n" +
                                t1 + ":  " + (sets1 || "-") + "\n" +
                                t2 + ":  " + (sets2 || "-");
                        }
                    }
                }

                /*
                 * Keep Game Info comfortably inside the watch AppMessage
                 * inbox.
                 */
                if (breakdownText.length > 450) {
                    breakdownText =
                        breakdownText.substring(0, 447) + "...";
                }

                sendCallback({
                    "LOAD_BREAKDOWN": breakdownText,
                    "REQUEST_ID": requestId
                });

            } catch (e) {
                console.log("[BREAKDOWN PARSE ERROR] " + e);

                sendCallback({
                    "LOAD_BREAKDOWN": "Parse Error",
                    "REQUEST_ID": requestId
                });
            }

        } else {
            console.log("[BREAKDOWN HTTP ERROR] Status: " + req.status);

            sendCallback({
                "LOAD_BREAKDOWN":
                    "ESPN no longer provides breakdown data for this past matchup, or data is currently unavailable.",
                "REQUEST_ID": requestId
            });
        }
    };

    req.onerror = function() {
        if (isTimeout) {
            return;
        }

        clearTimeout(watchdog);

        sendCallback({
            "LOAD_BREAKDOWN": "Connection Error",
            "REQUEST_ID": requestId
        });
    };

    req.send();
}


// =========================================================
// ESPN ENDPOINTS
// =========================================================

/*
 * IMPORTANT:
 *
 * Keep this array order synchronized with league-menu.c.
 *
 * The watch sends only a numeric league index, so changing the order here
 * without changing the corresponding C menu would silently request the wrong
 * ESPN competition.
 */
function getEndpointsForSport(sport) {
    var base = "https://site.api.espn.com/apis/site/v2/sports";

    switch (sport) {

        // -------------------------------------------------
        // AMERICAN FOOTBALL
        // -------------------------------------------------

        case models.sports.NFL:
            return [
                {
                    url: base + '/football/nfl',
                    league: "NFL"
                },
                {
                    url: base + '/football/college-football',
                    league: "NCAAF",
                    params: "groups=80"
                },
                {
                    url: base + '/football/ufl',
                    league: "UFL"
                },
                {
                    url: base + '/football/cfl',
                    league: "CFL"
                }
            ];

        // -------------------------------------------------
        // BASEBALL
        // -------------------------------------------------

        case models.sports.MLB:
            return [
                {
                    url: base + '/baseball/mlb',
                    league: "MLB"
                },
                {
                    url: base + '/baseball/college-baseball',
                    league: "NCAA Base"
                },
                {
                    url: base + '/baseball/world-baseball-classic',
                    league: "WBC"
                }
            ];

        // -------------------------------------------------
        // HOCKEY
        // -------------------------------------------------

        case models.sports.NHL:
            return [
                {
                    url: base + '/hockey/nhl',
                    league: "NHL"
                },
                {
                    url: base + '/hockey/mens-college-hockey',
                    league: "NCAA Hockey"
                }
            ];

        // -------------------------------------------------
        // BASKETBALL
        // -------------------------------------------------

        case models.sports.NBA:
            return [
                {
                    url: base + '/basketball/nba',
                    league: "NBA"
                },
                {
                    url: base + '/basketball/wnba',
                    league: "WNBA"
                },
                {
                    url: base + '/basketball/mens-college-basketball',
                    league: "NCAAM",
                    params: "groups=50"
                },
                {
                    url: base + '/basketball/womens-college-basketball',
                    league: "NCAAW",
                    params: "groups=50"
                },
                {
                    url: base + '/basketball/fiba',
                    league: "FIBA"
                }
            ];

        // -------------------------------------------------
        // SOCCER
        // -------------------------------------------------

        case models.sports.MLS:
            return [
                {
                    url: base + '/soccer/usa.1',
                    league: "MLS"
                },
                {
                    url: base + '/soccer/eng.1',
                    league: "EPL"
                },
                {
                    url: base + '/soccer/esp.1',
                    league: "La Liga"
                },
                {
                    url: base + '/soccer/ger.1',
                    league: "Bundesliga"
                },
                {
                    url: base + '/soccer/ita.1',
                    league: "Serie A"
                },
                {
                    url: base + '/soccer/mex.1',
                    league: "Liga MX"
                },
                {
                    url: base + '/soccer/uefa.champions',
                    league: "UEFA Champ"
                },
                {
                    url: base + '/soccer/fifa.world',
                    league: "World Cup"
                },
                {
                    url: base + '/soccer/fifa.wwc',
                    league: "Women's WC"
                },
                {
                    url: base + '/soccer/usa.nwsl',
                    league: "NWSL"
                },
                {
                    url: base + '/soccer/uefa.europa',
                    league: "UEFA Europa"
                },
                {
                    url: base + '/soccer/eng.2',
                    league: "EFL Champ"
                },
                {
                    url: base + '/soccer/fra.1',
                    league: "Ligue 1"
                },
                {
                    url: base + '/soccer/uefa.wchampions',
                    league: "Women's UCL"
                }
            ];

        // -------------------------------------------------
        // RUGBY
        // -------------------------------------------------

        case models.sports.RUGBY:
            return [
                {
                    url: base + '/rugby-league/3',
                    league: "NRL"
                },
                {
                    url: base + '/rugby/180659',
                    league: "Six Nations"
                },
                {
                    url: base + '/rugby/164205',
                    league: "Rugby WC"
                },
                {
                    // ESPN identifies the United Rugby Championship as 270557.
                    url: base + '/rugby/270557',
                    league: "URC"
                },
                {
                    url: base + '/rugby/244293',
                    league: "Rugby Champ"
                },
                {
                    url: base + '/rugby/242041',
                    league: "Super Rugby"
                }
            ];

        // -------------------------------------------------
        // CRICKET
        // -------------------------------------------------

        case models.sports.CRICKET:
            return [
                /*
                 * 8039/8040 remain as lightweight fallback feeds.
                 *
                 * Dynamic header discovery is the primary source for modern
                 * active International Cricket series.
                 */
                {
                    url: [
                        base + '/cricket/8039',
                        base + '/cricket/8040'
                    ],
                    league: "International",
                    isPast: false
                },
                /*
                 * The URLs remain here for fallback/Game Info routing.
                 *
                 * getGamesForSport() deliberately skips daily requests against
                 * these legacy feeds for Int'l Past and instead uses dynamic
                 * numeric series discovery.
                 */
                {
                    url: [
                        base + '/cricket/8039',
                        base + '/cricket/8040'
                    ],
                    league: "Int'l Past",
                    isPast: true
                },
                {
                    url: base + '/cricket/8048',
                    league: "IPL",
                    isPast: false
                },
                {
                    url: base + '/cricket/8048',
                    league: "IPL Past",
                    isPast: true
                },
                {
                    url: base + '/cricket/1528556',
                    league: "MLC",
                    isPast: false
                },
                {
                    url: base + '/cricket/1528556',
                    league: "MLC Past",
                    isPast: true
                }
            ];

        // -------------------------------------------------
        // TENNIS
        // -------------------------------------------------

        case models.sports.TENNIS:
            return [
                {
                    url: base + '/tennis/atp',
                    league: "ATP",
                    isPast: false
                },
                {
                    url: base + '/tennis/atp',
                    league: "ATP Past",
                    isPast: true
                },
                {
                    url: base + '/tennis/wta',
                    league: "WTA",
                    isPast: false
                },
                {
                    url: base + '/tennis/wta',
                    league: "WTA Past",
                    isPast: true
                }
            ];

        // -------------------------------------------------
        // AFL
        // -------------------------------------------------

        case models.sports.AFL:
            return [
                {
                    url: base + '/australian-football/afl',
                    league: "AFL"
                }
            ];

        // -------------------------------------------------
        // MMA
        // -------------------------------------------------

        case models.sports.MMA:
            return [
                {
                    url: base + '/mma/ufc',
                    league: "UFC"
                },
                {
                    url: base + '/mma/pfl',
                    league: "PFL"
                }
            ];

        default:
            return [];
    }
}


// =========================================================
// FETCH SPORTS GAMES
// =========================================================

/*
 * Main scoreboard loader.
 *
 * leagueIndex:
 *
 * - A numeric value means the user selected a particular league/folder.
 * - null/undefined means this is a broad request, such as Favorites or a
 *   background game refresh.
 *
 * Broad requests deliberately exclude all explicit Past folders.
 */
function getGamesForSport(
    sport,
    leagueIndex,
    onLoad,
    onError,
    favoriteTeamIDs,
    forceRefresh
) {
    const listCacheKey = getGameListCacheKey(
        sport, leagueIndex, favoriteTeamIDs);
    if (!forceRefresh) {
        const cachedGames = readGameListCache(listCacheKey);
        if (cachedGames) {
            console.log("[GAME LIST CACHE] Reused " + cachedGames.length +
                " games for " + listCacheKey);
            onLoad(cachedGames);
            return;
        }
    }

    let endpoints = getEndpointsForSport(sport);

    let allGames = [];
    let completedRequests = 0;
    let hasCriticalError = false;
    let hasLoaded = false;
    let validScoreboardResponses = 0;
    let queueDeadlineTimer = null;
    let cricketDiscoveryFailedWithoutCache = false;

    if (endpoints.length === 0) {
        onError();
        return;
    }

    let isPastReq = false;

    /*
     * A valid league index means the watch intentionally selected exactly one
     * folder.
     */
    if (
        leagueIndex !== undefined &&
        leagueIndex !== null &&
        leagueIndex >= 0 &&
        leagueIndex < endpoints.length
    ) {
        endpoints = [endpoints[leagueIndex]];
        isPastReq = endpoints[0].isPast === true;
    } else {
        /*
         * Favorites/global requests should never fan out into historical
         * folders.
         */
        endpoints = endpoints.filter(
            endpoint => endpoint.isPast !== true
        );
    }

    /*
     * International Cricket Past is different from IPL/MLC Past.
     *
     * Recent International tours live in dynamic numeric ESPN series IDs,
     * not reliably inside the old 8039/8040 buckets.
     */
    const isCricketInternationalPast =
        sport == models.sports.CRICKET &&
        leagueIndex == 1 &&
        isPastReq;

    let fetchTasks = [];

    endpoints.forEach(endpoint => {
        let urls = Array.isArray(endpoint.url)
            ? endpoint.url
            : [endpoint.url];

        urls.forEach(baseUrl => {
            let baseParams = endpoint.params || "";

            if (endpoint.isPast && isCricketInternationalPast) {
                /*
                 * Skip the wasteful 8039/8040 x 13-day request set.
                 *
                 * Dynamic series tasks are added after Cricket header
                 * discovery below.
                 */
                return;

            } else if (endpoint.isPast) {
                /*
                 * Past Tennis / IPL / MLC:
                 *
                 * Use individual local dates rather than a YYYYMMDD-YYYYMMDD
                 * range because ESPN's range support is inconsistent.
                 *
                 * Current owns roughly the newest 48 hours. Past owns
                 * days 2 through 14.
                 */
                for (let dayOffset = 2; dayOffset <= 14; dayOffset++) {
                    let day = new Date();
                    day.setDate(day.getDate() - dayOffset);

                    let dayString = formatLocalDateYYYYMMDD(day);

                    let params = baseParams;
                    params += (params === "" ? "" : "&") + "dates=" + dayString;

                    fetchTasks.push({
                        url: baseUrl,
                        league: endpoint.league,
                        params: params
                    });
                }

            } else {
                fetchTasks.push({
                    url: baseUrl,
                    league: endpoint.league,
                    params: baseParams
                });

                // Retain ESPN's default feed for recent finals, then add
                // only two single-day lookups for current/future fixtures.
                // Invalid date queries do not discard a valid default feed.
                if (DAILY_SCOREBOARD_LEAGUES.has(endpoint.league)) {
                    for (let dayOffset = 0; dayOffset <= 1; dayOffset++) {
                        const day = new Date();
                        day.setDate(day.getDate() + dayOffset);
                        const params = baseParams +
                            (baseParams ? "&" : "") +
                            "dates=" + formatLocalDateYYYYMMDD(day);

                        fetchTasks.push({
                            url: baseUrl,
                            league: endpoint.league,
                            params: params
                        });
                    }
                }
            }
        });
    });

    function finishSuccess(games) {
        if (hasLoaded) {
            return;
        }
        hasLoaded = true;
        if (queueDeadlineTimer) {
            clearTimeout(queueDeadlineTimer);
            queueDeadlineTimer = null;
        }
        // Never store a partial or wholly unsuccessful network result.
        if (!hasCriticalError && validScoreboardResponses > 0) {
            saveGameListCache(listCacheKey, games);
        }
        onLoad(games);
    }

    function finishError() {
        if (hasLoaded) {
            return;
        }
        hasLoaded = true;
        if (queueDeadlineTimer) {
            clearTimeout(queueDeadlineTimer);
            queueDeadlineTimer = null;
        }
        onError();
    }

    // -----------------------------------------------------
    // BOUNDED REQUEST QUEUE
    // -----------------------------------------------------

    function executeFetchTasks() {
        let activeRequests = 0;
        let taskIndex = 0;
        const inFlight = new Set();

        const MAX_CONCURRENT = 4;

        /*
         * Header discovery may spend 21 seconds on a retry. After discovery,
         * bound the scoreboard queue so expanded Favorites/global loads do
         * not exceed the watch's 60-second startup window. Cricket Past has
         * its own longer watch allowance. Explicit single-league folders are
         * not subject to the broad-load deadline.
         */
        const deadlineMs = sport == models.sports.CRICKET
            ? (isPastReq ? 55000 : 28000)
            : (leagueIndex == null ? 30000 : 0);

        if (deadlineMs > 0 && fetchTasks.length > MAX_CONCURRENT) {

            queueDeadlineTimer = setTimeout(function() {
                if (hasLoaded) return;

                console.log(
                    "[ESPN PARTIAL DEADLINE] sport=" + sport +
                    " completed=" + completedRequests +
                    "/" + fetchTasks.length +
                    " games=" + allGames.length
                );

                hasCriticalError = true;

                inFlight.forEach(cancel => cancel());
                inFlight.clear();

                // Finalize the best available results; the remaining tasks
                // have not run and must not run after the deadline.
                completedRequests = fetchTasks.length;
                checkCompletion();
            }, deadlineMs);
        }

        function runNext() {
            if (hasLoaded || taskIndex >= fetchTasks.length) {
                return;
            }

            let task = fetchTasks[taskIndex++];
            activeRequests++;

            let req = new XMLHttpRequest();

            let cleanParams =
                task.params && task.params.startsWith('?')
                    ? task.params.substring(1)
                    : (task.params || "");

            let paramString = cleanParams ? "&" + cleanParams : "";

            const fullUrl =
                task.url +
                "/scoreboard?t=" +
                Date.now() +
                paramString;

            console.log("[ESPN REQUEST] " + fullUrl);

            req.open('GET', fullUrl);

            let isTimeout = false;
            let watchdog = null;

            const cancelInFlight = function() {
                isTimeout = true;
                clearTimeout(watchdog);
                try { req.abort(); } catch (e) {}
            };

            inFlight.add(cancelInFlight);

            watchdog = setTimeout(function() {
                isTimeout = true;
                hasCriticalError = true;

                completedRequests++;
                activeRequests--;
                inFlight.delete(cancelInFlight);

                try {
                    req.abort();
                } catch (e) {}

                checkCompletion();
                runNext();
            }, 10000);

            req.onload = function() {
                if (isTimeout || hasLoaded) {
                    return;
                }

                clearTimeout(watchdog);

                if (req.readyState != 4) {
                    return;
                }

                inFlight.delete(cancelInFlight);

                console.log(
                    "[ESPN RESPONSE] " +
                    req.status +
                    " " +
                    task.league
                );

                if (req.status == 200) {
                    try {
                        let sportsData = JSON.parse(req.responseText);

                        if (sportsData && Array.isArray(sportsData.events)) {
                            let allParsedEvents = [];

                            /*
                             * Flatten each real ESPN competition into one
                             * pseudo-event.
                             *
                             * Tennis can put matches under groupings,
                             * whereas most team sports use competitions
                             * directly.
                             */
                            const processCompetition = (comp, event) => {
                                let status =
                                    comp.status && comp.status.type
                                        ? comp.status.type.name
                                        : "";

                                let shortDetail =
                                    comp.status && comp.status.type
                                        ? (comp.status.type.shortDetail || "")
                                        : "";

                                let p1 =
                                    comp.competitors &&
                                    comp.competitors.length > 1
                                        ? (
                                            comp.competitors[1].athlete ||
                                            comp.competitors[1].team
                                        )
                                        : null;

                                let p2 =
                                    comp.competitors &&
                                    comp.competitors.length > 0
                                        ? (
                                            comp.competitors[0].athlete ||
                                            comp.competitors[0].team
                                        )
                                        : null;

                                let name1 = p1
                                    ? (p1.displayName || p1.shortName || "TBD")
                                    : "TBD";

                                let name2 = p2
                                    ? (p2.displayName || p2.shortName || "TBD")
                                    : "TBD";

                                /*
                                 * Retired/walkover Tennis entries
                                 * should not appear as active games.
                                 */
                                if (
                                    status === "STATUS_RETIRED" ||
                                    status === "STATUS_WALKOVER"
                                ) {
                                    return;
                                }

                                if (
                                    shortDetail.indexOf("Retired") !== -1 ||
                                    shortDetail.indexOf("Walkover") !== -1
                                ) {
                                    return;
                                }

                                /*
                                 * Completely unresolved future
                                 * brackets are not useful on-watch.
                                 */
                                if (name1 === "TBD" && name2 === "TBD") {
                                    return;
                                }

                                allParsedEvents.push({
                                    id: comp.id || event.id,
                                    eventId: event.id,
                                    name: event.name,
                                    competitions: [comp]
                                });
                            };

                            sportsData.events.forEach(event => {
                                if (
                                    event.competitions &&
                                    event.competitions.length > 0
                                ) {
                                    event.competitions.forEach(comp =>
                                        processCompetition(comp, event)
                                    );
                                } else if (event.groupings) {
                                    event.groupings.forEach(grouping => {
                                        if (grouping.competitions) {
                                            grouping.competitions.forEach(comp =>
                                                processCompetition(comp, event)
                                            );
                                        }
                                    });
                                }
                            });

                            let games = allParsedEvents
                                .map(event =>
                                    parseEvent(
                                        sport,
                                        task.league,
                                        event,
                                        fullUrl
                                    )
                                )
                                .filter(game => game !== null);

                            allGames = allGames.concat(games);
                            validScoreboardResponses++;
                        } else {
                            // An HTTP 200 with an unexpected JSON shape is
                            // not evidence that the league has no games.
                            hasCriticalError = true;
                            console.log("[ESPN INVALID SCOREBOARD] " + fullUrl);
                        }

                    } catch (e) {
                        console.log(
                            "[ESPN JSON ERROR] " + fullUrl + " :: " + e
                        );
                        hasCriticalError = true;
                    }

                } else if (req.status != 404) {
                    /*
                     * A missing/off-season endpoint is allowed to be empty.
                     *
                     * Other HTTP failures count as a real network/server
                     * failure if no usable request succeeds.
                     */
                    hasCriticalError = true;
                }

                completedRequests++;
                activeRequests--;

                checkCompletion();
                runNext();
            };

            req.onerror = function() {
                if (isTimeout || hasLoaded) {
                    return;
                }

                clearTimeout(watchdog);
                inFlight.delete(cancelInFlight);

                hasCriticalError = true;
                completedRequests++;
                activeRequests--;

                checkCompletion();
                runNext();
            };

            req.send();
        }

        /*
         * Seed the queue with at most four requests.
         *
         * Each completion starts one more queued request.
         */
        for (
            let i = 0;
            i < MAX_CONCURRENT && i < fetchTasks.length;
            i++
        ) {
            runNext();
        }
    }

    // -----------------------------------------------------
    // COMPLETION / DEDUPE / SORT / DATE FILTER / WATCH CAP
    // -----------------------------------------------------

    function checkCompletion() {
        if (completedRequests !== fetchTasks.length) {
            return;
        }

        if (hasLoaded) {
            return;
        }

        console.log(
            "[ESPN COMPLETE] Requests: " +
            completedRequests +
            " Games: " +
            allGames.length
        );

        if (cricketDiscoveryFailedWithoutCache && allGames.length === 0) {
            console.log(
                "[CRICKET DISCOVERY UNAVAILABLE] No cached series; " +
                "showing a retriable network error."
            );
            finishError();
            return;
        }

        if (allGames.length > 0) {
            /*
             * Default, dated, and dynamically discovered feeds can return
             * different snapshots of the same competition. Completion order
             * is not a reliable freshness signal: a scheduled snapshot must
             * not hide a later live or final result. Prefer the more advanced
             * state, then the record with more useful on-watch information.
             * Equal-quality snapshots retain the original first-seen order.
             */
            const gameStateRank = game => {
                const details = String(game.details || "")
                    .trim().toUpperCase();
                if (game.time === "Final" || details === "POSTPONED" ||
                    details === "CANCELED" || details === "CANCELLED") {
                    return 3;
                }
                if (details === "LIVE") return 2;
                return 1;
            };
            const gameCompleteness = game =>
                (game.score1 !== "" && game.score2 !== "" ? 2 : 0) +
                (game.broadcast && game.broadcast !== "Unlisted" ? 1 : 0) +
                (game.team1.record || game.team2.record ? 1 : 0);

            const uniqueById = new Map();
            allGames.forEach(game => {
                const key = String(game.id);
                const previous = uniqueById.get(key);
                if (!previous ||
                    gameStateRank(game) > gameStateRank(previous) ||
                    (gameStateRank(game) === gameStateRank(previous) &&
                     gameCompleteness(game) > gameCompleteness(previous))) {
                    uniqueById.set(key, game);
                }
            });
            const uniqueGames = Array.from(uniqueById.values());

            /*
             * Current: LIVE first, upcoming chronologically, then recent
             * Finals (newest first). Postponed, canceled, and stale
             * scheduled events follow. Past: latest completed games first.
             * Sorting here also protects upcoming games from the watch cap.
             */
            const orderingNowMs = Date.now();
            uniqueGames.sort((a, b) => {
                const getWeight = game => {
                    if (isPastReq) return 0;

                    const details = String(game.details || "")
                        .trim()
                        .toUpperCase();
                    if (details === "LIVE") return 0;

                    if (game.time === "Final") return 2;
                    if (details === "POSTPONED" ||
                        details === "CANCELED" ||
                        details === "CANCELLED") return 3;

                    const start = game.startTime && game.startTime.getTime();
                    return Number.isFinite(start) && start >= orderingNowMs
                        ? 1 : 3;
                };

                const weightA = getWeight(a);
                const weightB = getWeight(b);

                if (weightA !== weightB) {
                    return weightA - weightB;
                }

                if (a.startTime && b.startTime) {
                    const timeA = a.startTime.getTime();
                    const timeB = b.startTime.getTime();

                    if (!isNaN(timeA) && !isNaN(timeB)) {
                        if (!isPastReq && weightA === 2) {
                            return timeB - timeA;
                        }

                        return isPastReq
                            ? (timeB - timeA)
                            : (timeA - timeB);
                    }
                }

                return 0;
            });

            const nowMs = Date.now();
            const DAY_MS = 24 * 60 * 60 * 1000;

            let filteredGames = uniqueGames.filter(game => {
                /*
                 * LIVE / PAST FOLDER HANDLING
                 * ---------------------------
                 *
                 * ESPN Tennis scoreboards sometimes return current or
                 * live competitions even when an older `dates=` value
                 * was requested.
                 *
                 * Therefore a Past folder must reject a live game
                 * before any LIVE override is considered.
                 *
                 * Current folders still retain genuinely live games
                 * regardless of their original start timestamp. This
                 * is essential for multi-day Cricket Test matches.
                 */
                const isLive =
                    String(game.details || "")
                        .trim()
                        .toUpperCase() === "LIVE";

                if (
                    !game.startTime ||
                    isNaN(game.startTime.getTime())
                ) {
                    /*
                     * A Past folder cannot safely classify an event
                     * without a usable start time, so reject it.
                     *
                     * Current folders remain permissive so an
                     * otherwise valid ESPN matchup is not silently
                     * lost.
                     */
                    return isPastReq ? false : true;
                }

                const gameTime = game.startTime.getTime();

                /*
                 * EXPLICIT PAST FOLDERS
                 * ---------------------
                 *
                 * Past means completed historical games only.
                 *
                 * Never allow a current/live match to bleed into:
                 *
                 * - ATP Past
                 * - WTA Past
                 * - Int'l Past
                 * - IPL Past
                 * - MLC Past
                 *
                 * Keep games from the previous 14 days while leaving
                 * roughly the newest 48 hours to Current.
                 */
                if (isPastReq) {
                    // A past date alone does not mean the match finished.
                    // Reject old scheduled/postponed/canceled competitions.
                    if (isLive || game.time !== "Final") {
                        return false;
                    }

                    const pastLowerBound = nowMs - 14 * DAY_MS;
                    const pastUpperBound = nowMs - 2 * DAY_MS;

                    return (
                        gameTime >= pastLowerBound &&
                        gameTime < pastUpperBound
                    );
                }

                /*
                 * Only Current folders reach this point.
                 *
                 * Never discard a genuinely active game just because
                 * its original start timestamp falls outside the
                 * normal retrospective window.
                 */
                if (isLive) {
                    return true;
                }

                /*
                 * CURRENT FOLDER LOOKBACK POLICY
                 * ------------------------------
                 *
                 * Most sports:
                 *     1 day
                 *
                 * Tennis:
                 *     2 days
                 *     (older matches have dedicated Past folders)
                 *
                 * Cricket:
                 *     2 days generally, but allow seven days for Finals.
                 *     A five-day Test can finish today despite a much older
                 *     start timestamp. LIVE games always survive.
                 *
                 * MMA:
                 *     2 days so yesterday's fight card stays visible
                 *     without keeping older cards on screen all week.
                 *
                 * Rugby / AFL:
                 *     7 days
                 *     (weekly schedule and no Past folders)
                 */
                let lookbackDays = 1;

                if (game.sport == models.sports.TENNIS) {
                    lookbackDays = 2;
                } else if (game.sport == models.sports.CRICKET) {
                    lookbackDays = game.time === "Final" ? 7 : 2;
                } else if (game.sport == models.sports.MMA) {
                    lookbackDays = 2;
                } else if (
                    game.sport == models.sports.RUGBY ||
                    game.sport == models.sports.AFL
                ) {
                    lookbackDays = 7;
                }

                const lowerBound = nowMs - lookbackDays * DAY_MS;

                /*
                 * Tennis receives a smaller forward window because ESPN can
                 * expose very large future brackets. MMA events are less
                 * frequent, so include cards announced up to 30 days ahead.
                 */
                const futureLookahead =
                    game.sport == models.sports.TENNIS
                        ? 7 * DAY_MS
                        : game.sport == models.sports.MMA
                            ? 30 * DAY_MS
                            : 14 * DAY_MS;

                const upperBound = nowMs + futureLookahead;

                return gameTime >= lowerBound && gameTime <= upperBound;
            });

            // A 200 response can contain only historical/out-of-window games.
            // Log examples so we can distinguish an ESPN coverage gap from a
            // failed HTTP request when a league (notably FIBA) shows No Games.
            if (filteredGames.length === 0 && uniqueGames.length > 0) {
                const samples = uniqueGames.slice(0, 3).map(game => {
                    const date = game.startTime &&
                        !isNaN(game.startTime.getTime())
                            ? game.startTime.toISOString()
                            : "unknown-date";
                    return (game.league || "unknown-league") +
                        ":" + date + "/" + (game.details || "");
                }).join(", ");

                console.log(
                    "[ESPN FILTERED EMPTY] sport=" + sport +
                    " parsed=" + uniqueGames.length +
                    " sample=" + samples
                );
            }

            /*
             * FAVORITES BEFORE CAP
             * --------------------
             *
             * Filter to the user's teams BEFORE reducing the payload for the
             * watch.
             */
            if (favoriteTeamIDs && favoriteTeamIDs.length > 0) {
                filteredGames = filteredGames.filter(
                    game =>
                        favoriteTeamIDs.includes(game.team1.id) ||
                        favoriteTeamIDs.includes(game.team2.id)
                );
            }

            /*
             * WATCH-SPECIFIC GAME CAPS
             */
            let maxGames = MAX_GAMES_DEFAULT;

            if (
                typeof Pebble !== 'undefined' &&
                typeof Pebble.getActiveWatchInfo === 'function'
            ) {
                let watchInfo = Pebble.getActiveWatchInfo();

                if (watchInfo) {
                    const platform = String(
                        watchInfo.platform || ""
                    ).toLowerCase();

                    if (
                        platform === "emery" ||
                        platform === "gabbro"
                    ) {
                        maxGames = MAX_GAMES_HIGH_MEMORY;
                    }
                }
            }

            if (filteredGames.length > maxGames) {
                console.log(
                    "Capping payload at " + maxGames + " games."
                );
                filteredGames = filteredGames.slice(0, maxGames);
            }

            if (
                cricketDiscoveryFailedWithoutCache &&
                filteredGames.length === 0
            ) {
                console.log(
                    "[CRICKET DISCOVERY UNAVAILABLE] No cached series; " +
                    "showing a retriable network error."
                );
                finishError();
                return;
            }

            console.log(
                "[ESPN SUCCESS] Returning " +
                filteredGames.length +
                " games."
            );

            finishSuccess(filteredGames);

        } else if (hasCriticalError && validScoreboardResponses === 0) {
            finishError();
        } else {
            /*
             * A successfully parsed empty scoreboard means No Games, even if
             * another fallback endpoint timed out or returned HTTP 500.
             * Only a wholly unsuccessful load becomes Network Error.
             */
            finishSuccess([]);
        }
    }

    // -----------------------------------------------------
    // DYNAMIC ESPN LEAGUE DISCOVERY
    // -----------------------------------------------------

    /*
     * Add recently discovered Cricket series to the request queue.
     *
     * Current:
     *     used as a fallback after header failure.
     *
     * Int'l Past:
     *     used both after successful discovery and after header failure, so
     *     recently-ended series remain available.
     *
     * A cached series is queried ONCE, not once per historical day.
     *
     * limit=100 encourages the series scoreboard to expose a larger nearby
     * schedule/result set. The local 2-14-day filter then chooses Past games.
     */
    function addCachedCricketSeriesTasks(forPastFolder) {
        if (sport != models.sports.CRICKET) {
            return 0;
        }

        const cachedSeries = loadCricketSeriesCache();
        const usingBootstrap = cachedSeries.length === 0;
        const series = usingBootstrap
            ? CRICKET_BOOTSTRAP_SERIES_IDS.map(id => ({
                id: id,
                league: "International"
            }))
            : cachedSeries;
        let added = 0;

        series.forEach(entry => {
            const dynamicUrl =
                "https://site.api.espn.com/apis/site/v2/sports/cricket/" +
                encodeURIComponent(String(entry.id));

            if (fetchTasks.some(task => task.url === dynamicUrl)) {
                return;
            }

            fetchTasks.push({
                url: dynamicUrl,
                league:
                    entry.league ||
                    (forPastFolder ? "Int'l Past" : "International"),
                params: forPastFolder ? "limit=100" : ""
            });

            added++;
        });

        if (added > 0) {
            console.log(
                (usingBootstrap
                    ? "[CRICKET BOOTSTRAP] Added "
                    : "[CRICKET CACHE] Added ") +
                added +
                (usingBootstrap
                    ? " emergency series tasks."
                    : " cached series tasks.")
            );
        }

        return added;
    }

    /*
     * Normal broad loads may use discovery.
     *
     * Cricket explicitly enables discovery for:
     *
     *     index 0 = International
     *     index 1 = Int'l Past
     */
    let allowDiscovery =
        leagueIndex == null ||
        (
            sport == models.sports.CRICKET &&
            (leagueIndex == 0 || leagueIndex == 1)
        );

    if (allowDiscovery) {
        let sportString = "";

        switch (sport) {
            case models.sports.MLB:
                sportString = "baseball";
                break;
            case models.sports.NHL:
                sportString = "hockey";
                break;
            case models.sports.MLS:
                sportString = "soccer";
                break;
            case models.sports.RUGBY:
                sportString = "rugby";
                break;
            case models.sports.CRICKET:
                sportString = "cricket";
                break;
            case models.sports.TENNIS:
                sportString = "tennis";
                break;
            default:
                sportString = "";
                break;
        }

        if (sportString !== "") {
            let headerRetryCount = 0;
            // Without cached series, the legacy 8039/8040 feeds may contain
            // only years-old results. Give Cricket discovery one extra chance.
            const coldCricketDiscovery =
                sport == models.sports.CRICKET &&
                loadCricketSeriesCache().length === 0;
            const maxHeaderRetries = coldCricketDiscovery ? 2 : 1;

            const retryHeader = function(reason) {
                if (headerRetryCount >= maxHeaderRetries) return false;
                headerRetryCount++;
                console.log(
                    "[ESPN HEADER RETRY] " + reason +
                    " sport=" + sportString +
                    " attempt=" + (headerRetryCount + 1)
                );
                setTimeout(fetchHeader, headerRetryCount === 1 ? 1000 : 3500);
                return true;
            };

            /*
             * Start the normal scoreboard queue after discovery.
             *
             * useCricketCache=true means discovery itself failed and we
             * should reuse previous numeric Cricket series IDs.
             *
             * There is deliberately NO generic
             * /sports/cricket/scoreboard fallback here.
             */
            const finishHeaderDiscovery = function(useCricketCache) {
                if (
                    useCricketCache &&
                    sport == models.sports.CRICKET
                ) {
                    const hasSavedSeries =
                        loadCricketSeriesCache().length > 0;
                    addCachedCricketSeriesTasks(
                        isCricketInternationalPast
                    );
                    // Bootstrap candidates might all be out of season.
                    // If none produce current games, keep the honest,
                    // retryable Network Error instead of No Games.
                    if (!hasSavedSeries &&
                        (leagueIndex == 0 || leagueIndex == 1)) {
                        cricketDiscoveryFailedWithoutCache = true;
                    }
                }

                if (fetchTasks.length === 0) {
                    checkCompletion();
                } else {
                    executeFetchTasks();
                }
            };

            const fetchHeader = function() {
                let headerReq = new XMLHttpRequest();

                let headerUrl =
                    'https://site.api.espn.com/apis/personalized/v2/scoreboard/header?sport=' +
                    encodeURIComponent(sportString) +
                    '&t=' +
                    Date.now();

                console.log("[ESPN HEADER REQUEST] " + headerUrl);

                headerReq.open('GET', headerUrl);

                let isHeaderTimeout = false;

                let headerWatchdog = setTimeout(function() {
                    isHeaderTimeout = true;

                    try {
                        headerReq.abort();
                    } catch (e) {}

                    if (retryHeader("timeout")) {
                        return;
                    }

                    console.log(
                        "[ESPN DISCOVERY FALLBACK] timeout sport=" +
                        sportString +
                        " tasks=" +
                        fetchTasks.length
                    );

                    finishHeaderDiscovery(true);
                }, sport == models.sports.CRICKET ? 7000 : 10000);

                headerReq.onload = function() {
                    if (isHeaderTimeout) {
                        return;
                    }

                    clearTimeout(headerWatchdog);

                    if (headerReq.readyState != 4) {
                        return;
                    }

                    console.log(
                        "[ESPN HEADER RESPONSE] " +
                        headerReq.status +
                        " sport=" +
                        sportString
                    );

                    if (headerReq.status == 200) {
                        let discoverySucceeded = false;

                        try {
                            let headerData = JSON.parse(
                                headerReq.responseText
                            );

                            if (
                                headerData.sports &&
                                headerData.sports.length > 0
                            ) {
                                const activeLeagues = Array.isArray(
                                    headerData.sports[0].leagues
                                )
                                    ? headerData.sports[0].leagues
                                    : [];

                                const usableLeagues = activeLeagues.filter(
                                    league =>
                                        league &&
                                        league.id !== undefined &&
                                        league.id !== null &&
                                        String(league.id).trim() !== ""
                                );

                                discoverySucceeded = usableLeagues.length > 0;

                                console.log(
                                    "[ESPN DISCOVERY] " +
                                    sportString +
                                    " active leagues=" +
                                    usableLeagues.length
                                );

                                if (sport == models.sports.CRICKET) {
                                    saveCricketSeriesCache(usableLeagues);

                                    /*
                                     * For Past, use the merged
                                     * current + recently-seen cache.
                                     */
                                    if (isCricketInternationalPast) {
                                        addCachedCricketSeriesTasks(true);
                                    }
                                }

                                usableLeagues.forEach(league => {
                                    let leagueIdentifier =
                                        sport == models.sports.CRICKET
                                            ? league.id
                                            : (
                                                league.slug ||
                                                league.abbreviation ||
                                                league.id
                                            );

                                    let dynamicUrl =
                                        "https://site.api.espn.com/apis/site/v2/sports/" +
                                        encodeURIComponent(sportString) +
                                        "/" +
                                        encodeURIComponent(
                                            String(leagueIdentifier).toLowerCase()
                                        );

                                    let dynamicLeagueName =
                                        league.abbreviation ||
                                        league.name ||
                                        "International";

                                    /*
                                     * Use the header for
                                     * discovery, then query the
                                     * normal series scoreboard
                                     * for full competition
                                     * objects.
                                     */
                                    if (
                                        !fetchTasks.some(
                                            task => task.url === dynamicUrl
                                        )
                                    ) {
                                        let currentParams = "";

                                        if (isCricketInternationalPast) {
                                            currentParams = "limit=100";
                                        } else if (fetchTasks.length > 0) {
                                            currentParams =
                                                fetchTasks[0].params || "";
                                        }

                                        fetchTasks.push({
                                            url: dynamicUrl,
                                            league: dynamicLeagueName,
                                            params: currentParams
                                        });
                                    }
                                });
                            }

                        } catch (e) {
                            discoverySucceeded = false;
                            console.log("[ESPN HEADER PARSE ERROR] " + e);
                        }

                        console.log(
                            "[ESPN DISCOVERY COMPLETE] " +
                            sportString +
                            " tasks=" +
                            fetchTasks.length +
                            " ok=" +
                            discoverySucceeded
                        );

                        finishHeaderDiscovery(!discoverySucceeded);
                        return;
                    }

                    /*
                     * Retry one transient 5xx/429 response.
                     */
                    if (
                        (
                            headerReq.status >= 500 ||
                            headerReq.status == 429
                        )
                    ) {
                        if (retryHeader("status=" + headerReq.status)) return;
                    }

                    console.log(
                        "[ESPN DISCOVERY FALLBACK] status=" +
                        headerReq.status +
                        " sport=" +
                        sportString +
                        " tasks=" +
                        fetchTasks.length
                    );

                    finishHeaderDiscovery(true);
                };

                headerReq.onerror = function() {
                    if (isHeaderTimeout) {
                        return;
                    }

                    clearTimeout(headerWatchdog);

                    if (retryHeader("network")) {
                        return;
                    }

                    console.log(
                        "[ESPN DISCOVERY FALLBACK] network sport=" +
                        sportString +
                        " tasks=" +
                        fetchTasks.length
                    );

                    finishHeaderDiscovery(true);
                };

                headerReq.send();
            };

            fetchHeader();

        } else {
            if (fetchTasks.length === 0) {
                checkCompletion();
            } else {
                executeFetchTasks();
            }
        }

    } else {
        if (fetchTasks.length === 0) {
            checkCompletion();
        } else {
            executeFetchTasks();
        }
    }
}


// =========================================================
// FETCH INDIVIDUAL GAME
// =========================================================

function getGame(id, sport, onLoad, onError) {
    /*
     * The score screen normally refreshes a game we just loaded. Reuse its
     * exact scoreboard (including a Past folder's dates= parameter) instead
     * of re-fetching every league and retrying personalized discovery.
     * This also avoids applying the Current date window to a Past matchup.
     */
    const gameKey = String(id);
    const cacheKey = scoreboardCacheKey(sport, id);
    const cachedUrl = gameScoreboardUrls[cacheKey];

    if (cachedUrl) {
        const freshUrl = stripCacheBuster(cachedUrl) +
            (cachedUrl.indexOf('?') !== -1 ? '&' : '?') +
            't=' + Date.now();

        console.log('[ESPN DIRECT REFRESH] ' + freshUrl);

        const req = new XMLHttpRequest();
        let finished = false;
        let watchdog = null;

        function finishWithError() {
            if (finished) return;
            finished = true;
            clearTimeout(watchdog);
            onError();
        }

        req.open('GET', freshUrl);

        watchdog = setTimeout(function() {
            if (finished) return;
            finished = true;
            try { req.abort(); } catch (e) {}
            console.log('[ESPN DIRECT REFRESH TIMEOUT] ' + gameKey);
            onError();
        }, 8000);

        req.onload = function() {
            if (finished || req.readyState != 4) return;

            if (req.status !== 200) {
                finishWithError();
                return;
            }

            try {
                const data = JSON.parse(req.responseText);

                if (!data || !Array.isArray(data.events)) {
                    finishWithError();
                    return;
                }

                for (let event of data.events) {
                    let competitions = event.competitions || [];

                    if (competitions.length === 0 && event.groupings) {
                        competitions = [];
                        event.groupings.forEach(grouping => {
                            if (grouping.competitions) {
                                competitions.push(...grouping.competitions);
                            }
                        });
                    }

                    for (let comp of competitions) {
                        const compId = comp.id || event.id;

                        if (String(compId) !== gameKey &&
                            !(competitions.length === 1 &&
                              String(event.id) === gameKey)) {
                            continue;
                        }

                        const game = parseEvent(
                            sport,
                            gameScoreboardLeagues[cacheKey] || 'International',
                            {
                                id: compId,
                                eventId: event.id,
                                name: event.name,
                                competitions: [comp]
                            },
                            freshUrl
                        );

                        if (game) {
                            finished = true;
                            clearTimeout(watchdog);
                            invalidateGameListCacheForSport(sport);
                            onLoad(game);
                            return;
                        }
                    }
                }

                console.log('[ESPN DIRECT REFRESH MATCH MISSING] ' + gameKey);
                finishWithError();
            } catch (e) {
                console.log('[ESPN DIRECT REFRESH PARSE ERROR] ' + e);
                finishWithError();
            }
        };

        req.onerror = finishWithError;
        req.send();
        return;
    }

    // Saved or non-numeric IDs may not have an in-session URL cache.
    getGamesForSport(
        sport,
        null,
        games => {
            let foundGame = games.find(
                game => game.id == id || game.eventId == id
            );

            if (foundGame == undefined) {
                onError();
            } else {
                invalidateGameListCacheForSport(sport);
                onLoad(foundGame);
            }
        },
        onError,
        null,
        true // Individual refresh must not reuse a cached games list.
    );
}


// =========================================================
// PARSE ESPN GAME EVENT
// =========================================================

function parseEvent(sport, league, event, sourceUrl) {
    const competition =
        event.competitions && event.competitions.length > 0
            ? event.competitions[0]
            : null;

    if (!competition) {
        return null;
    }

    const competitors = competition.competitors || [];
    const date = new Date(competition.date);

    const status = competition.status || {
        type: {
            name: "STATUS_SCHEDULED",
            shortDetail: ""
        }
    };

    const statusType = status.type || {
        name: "STATUS_SCHEDULED",
        shortDetail: ""
    };

    /*
     * UI STATE NORMALIZATION
     * ----------------------
     *
     * details = left footer field.
     * time    = center clock/status field.
     *
     * Live therefore becomes:
     *
     *     details = "LIVE"
     *     time    = ESPN shortDetail
     */
    let [details, time] = (function(type) {
        const shortDetail = String(
            statusType.shortDetail || ""
        ).trim();

        const validDate = !isNaN(date.getTime());

        // ---------------------------------------------
        // FINAL
        // ---------------------------------------------

        // ---------------------------------------------
        // POSTPONED / CANCELED
        // ---------------------------------------------

        if (type === "STATUS_POSTPONED") {
            return ["Postponed", "TBA"];
        }

        if (
            type === "STATUS_CANCELED" ||
            type === "STATUS_CANCELLED"
        ) {
            return ["Canceled", "TBA"];
        }

        // ESPN also uses completed statuses such as STATUS_FINAL_AET (after
        // extra time) and STATUS_FINAL_PEN (penalties). Without recognizing
        // them, an old completed World Cup match looks LIVE indefinitely.
        if (
            type === "STATUS_FINAL" ||
            type.indexOf("STATUS_FINAL_") === 0 ||
            statusType.completed === true
        ) {
            return [
                validDate
                    ? utils.dateToScheduleDate(date)
                    : "Final",
                "Final"
            ];
        }

        // ---------------------------------------------
        // CRICKET SCHEDULED
        // ---------------------------------------------

        if (
            type === "STATUS_SCHEDULED" &&
            sport == models.sports.CRICKET
        ) {
            let localDate = validDate
                ? utils.dateToScheduleDate(date)
                : "Scheduled";

            let localTime = "";

            if (validDate) {
                let hours = date.getHours();
                let minutes = date.getMinutes();
                let ampm = hours >= 12 ? 'PM' : 'AM';

                hours = hours % 12 || 12;

                localTime =
                    hours +
                    ':' +
                    (minutes < 10 ? '0' : '') +
                    minutes +
                    ' ' +
                    ampm;
            } else {
                localTime = shortDetail || "Upcoming";
            }

            return [localDate, localTime];
        }

        // ---------------------------------------------
        // OTHER SCHEDULED SPORTS
        // ---------------------------------------------

        if (type === "STATUS_SCHEDULED") {
            return validDate
                ? [
                    utils.dateToScheduleDate(date),
                    utils.dateToScheduleTime(date)
                ]
                : ["Scheduled", "TBA"];
        }

        // ---------------------------------------------
        // LIVE / IN PROGRESS
        // ---------------------------------------------

        return [
            "LIVE",
            shortDetail
                ? shortDetail.replace("- ", "")
                : "LIVE"
        ];
    })(statusType.name || "STATUS_SCHEDULED");

    /*
     * ESPN occasionally reports midnight as a placeholder.
     */
    if (
        time === "0:00 AM" ||
        time === "0:00am" ||
        time === "12:00 AM" ||
        time === "12:00am"
    ) {
        time = "TBA";
    }

    const id = event.id || "0";
    const eventId = event.eventId || id;

    /*
     * Remember the exact scoreboard route that produced this game.
     *
     * Keep useful query parameters such as dates= and limit=100 while
     * removing the stale cache-buster.
     */
    if (sourceUrl) {
        const cacheKey = scoreboardCacheKey(sport, id);
        const cleanSourceUrl = stripCacheBuster(sourceUrl);
        const expectedDate = !isNaN(date.getTime())
            ? formatLocalDateYYYYMMDD(date)
            : null;
        const dateParam = cleanSourceUrl.match(/[?&]dates=(\d{8})(?:&|$)/);
        const matchedDate = !dateParam || dateParam[1] === expectedDate;

        const priorUrl = gameScoreboardUrls[cacheKey];
        const priorDateParam = priorUrl &&
            priorUrl.match(/[?&]dates=(\d{8})(?:&|$)/);
        const priorMatchedDate = priorUrl &&
            (!priorDateParam || priorDateParam[1] === expectedDate);

        // Past Tennis scoreboards can return the same match for multiple
        // dates=. Prefer the URL matching the competition's actual start day
        // so a later duplicate does not break single-game refresh.
        if (!priorUrl || (matchedDate && !priorMatchedDate)) {
            gameScoreboardUrls[cacheKey] = cleanSourceUrl;
            gameScoreboardLeagues[cacheKey] = league;
        }
    }

    const competitor1 =
        competitors.length > 1 ? competitors[1] : {};
    const competitor2 =
        competitors.length > 0 ? competitors[0] : {};

    const team1 =
        competitor1.team ||
        competitor1.athlete || { id: "0" };

    const team2 =
        competitor2.team ||
        competitor2.athlete || { id: "0" };

    /*
     * Pebble has very little horizontal score-screen room.
     */
    let t1Abbrev = String(
        team1.abbreviation ||
        team1.shortName ||
        team1.lastName ||
        "TBD"
    ).trim();

    let t2Abbrev = String(
        team2.abbreviation ||
        team2.shortName ||
        team2.lastName ||
        "TBD"
    ).trim();

    if (t1Abbrev.length > 5) {
        t1Abbrev = t1Abbrev.substring(0, 5).trim();
    }

    if (t2Abbrev.length > 5) {
        t2Abbrev = t2Abbrev.substring(0, 5).trim();
    }

    /*
     * Do not display fake 0-0 scores before an event begins.
     */
    const noScoreYet =
        statusType.name === "STATUS_SCHEDULED" ||
        statusType.name === "STATUS_POSTPONED" ||
        statusType.name === "STATUS_CANCELED" ||
        statusType.name === "STATUS_CANCELLED";

    let score1 = noScoreYet
        ? ""
        : String(competitor1.score == null ? "" : competitor1.score);

    let score2 = noScoreYet
        ? ""
        : String(competitor2.score == null ? "" : competitor2.score);

    // -----------------------------------------------------
    // TENNIS SET SCORING
    // -----------------------------------------------------

    if (sport == models.sports.TENNIS && !noScoreYet) {
        score1 = getTennisCompetitorScore(competitor1);
        score2 = getTennisCompetitorScore(competitor2);
    }

    // -----------------------------------------------------
    // CRICKET SCORE CLEANUP
    // -----------------------------------------------------

    if (sport == models.sports.CRICKET) {
        /*
         * Remove parenthetical overflow that does not fit on Pebble.
         */
        if (score1) {
            score1 = score1.split(" (")[0].trim();
        }

        if (score2) {
            score2 = score2.split(" (")[0].trim();
        }

        /*
         * For multi-innings strings, display the latest innings in the compact
         * score field.
         */
        if (score1 && score1.indexOf("&") !== -1) {
            score1 = score1.split("&").pop().trim();
        }

        if (score2 && score2.indexOf("&") !== -1) {
            score2 = score2.split("&").pop().trim();
        }
    }

    /*
     * Possession is meaningful only while a game is in progress.
     */
    const possession =
        statusType.name != "STATUS_IN_PROGRESS"
            ? models.possession.NONE
            : gamePossession(
                sport,
                competition.situation,
                team1,
                team2
            );

    const team1Record = getCompetitorRecordSummary(competitor1);
    const team2Record = getCompetitorRecordSummary(competitor2);

    let broadcast = "Unlisted";

    if (
        competition.broadcasts &&
        competition.broadcasts.length > 0
    ) {
        let names = competition.broadcasts[0].names;

        if (
            names &&
            names.length > 0 &&
            names[0].trim() !== ""
        ) {
            broadcast = names[0];
        }
    }

    /*
     * Dynamic Cricket series use names such as "Sheff Shield" or tour names
     * and therefore do not have dedicated LEAGUE_OFFSETS entries.
     *
     * Keep all dynamic Cricket teams inside the International namespace so
     * favorites remain stable.
     */
    let offset = LEAGUE_OFFSETS[league];

    if (offset === undefined && sport == models.sports.CRICKET) {
        offset = LEAGUE_OFFSETS["International"];
    }

    if (offset === undefined) {
        offset = 0;
    }

    const rawT1Id = team1.id || competitor1.id || "0";
    const rawT2Id = team2.id || competitor2.id || "0";

    const parsedT1 = parseInt(rawT1Id, 10);
    const parsedT2 = parseInt(rawT2Id, 10);

    const t1Id = String((isNaN(parsedT1) ? 0 : parsedT1) + offset);
    const t2Id = String((isNaN(parsedT2) ? 0 : parsedT2) + offset);

    var gameObj = new models.Game(
        id,
        sport,
        new models.Team(
            t1Abbrev.toUpperCase(),
            t1Id,
            team1Record,
            competitor1.winner === true
        ),
        score1,
        new models.Team(
            t2Abbrev.toUpperCase(),
            t2Id,
            team2Record,
            competitor2.winner === true
        ),
        score2,
        possession,
        time,
        details,
        broadcast
    );

    /*
     * JS-only metadata.
     */
    gameObj.eventId = eventId;
    gameObj.startTime = date;
    gameObj.league = league;

    return gameObj;
}


// =========================================================
// LIVE GAME DETAILS
// =========================================================

function gameDetails(sport, situation) {
    if (situation == undefined || situation == null) {
        return "";
    }

    switch (sport) {
        case models.sports.NFL:
            return situation.downDistanceText || "";

        case models.sports.MLB:
            if (
                situation.balls === undefined ||
                situation.strikes === undefined
            ) {
                return situation.outs !== undefined
                    ? situation.outs + " outs"
                    : "";
            }

            return (
                situation.balls +
                "-" +
                situation.strikes +
                ", " +
                situation.outs +
                " outs"
            );

        default:
            return "";
    }
}


// =========================================================
// GAME POSSESSION
// =========================================================

function gamePossession(sport, situation, team1, team2) {
    if (situation == undefined || situation == null) {
        return models.possession.NONE;
    }

    switch (sport) {
        case models.sports.NFL:
            return possessionByTeam(
                situation.possession,
                team1,
                team2
            );

        case models.sports.MLB:
            if (
                situation.batter &&
                situation.batter.athlete &&
                situation.batter.athlete.team
            ) {
                return possessionByTeam(
                    situation.batter.athlete.team.id,
                    team1,
                    team2
                );
            } else if (
                situation.dueUp &&
                situation.dueUp.length > 0 &&
                situation.dueUp[0].athlete &&
                situation.dueUp[0].athlete.team
            ) {
                return possessionByTeam(
                    situation.dueUp[0].athlete.team.id,
                    team1,
                    team2
                );
            }

            return models.possession.NONE;

        default:
            return models.possession.NONE;
    }
}


function possessionByTeam(possessionId, team1, team2) {
    if (possessionId == team1.id) {
        return models.possession.TEAM1;
    }

    if (possessionId == team2.id) {
        return models.possession.TEAM2;
    }

    return models.possession.NONE;
}


// =========================================================
// TIMELINE ICONS
// =========================================================

function getTimelineIcon(sport) {
    switch (sport) {
        case models.sports.NFL:
            return "system://images/AMERICAN_FOOTBALL";
        case models.sports.MLB:
            return "system://images/TIMELINE_BASEBALL";
        case models.sports.NHL:
            return "system://images/HOCKEY_GAME";
        case models.sports.NBA:
            return "system://images/BASKETBALL";
        case models.sports.MLS:
            return "system://images/SOCCER_GAME";
        case models.sports.CRICKET:
            return "system://images/CRICKET_GAME";
        case models.sports.TENNIS:
            return "system://images/TIMELINE_SPORTS";
        default:
            return "system://images/TIMELINE_SPORTS";
    }
}


// =========================================================
// LOCAL TIMELINE PIN INSERT
// =========================================================

function insertUserPin(pin) {
    if (
        typeof Pebble !== 'undefined' &&
        typeof Pebble.insertTimelinePin === 'function'
    ) {
        try {
            /*
             * RePebble's local insert API is fire-and-forget.
             */
            Pebble.insertTimelinePin(pin);

            console.log(
                "[TIMELINE] Pin insertion requested: " + pin.id
            );

            return true;

        } catch (e) {
            console.log("Error inserting local pin: " + e);
            return false;
        }
    } else {
        console.log(
            "Local insertTimelinePin not available on this platform."
        );
        return false;
    }
}


// =========================================================
// TIMELINE FAVORITES SYNC
// =========================================================

const TIMELINE_PIN_CACHE_KEY = "pushed_pins_v4";
const TIMELINE_TEAMS_CACHE_KEY = "pushed_pin_teams_v1";

function readTimelineCache(key) {
    try {
        const data = JSON.parse(localStorage.getItem(key));
        return data && typeof data === "object" && !Array.isArray(data)
            ? data : {};
    } catch (e) {
        return {};
    }
}

function saveTimelineCache(key, value) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch (e) {
        console.log("[TIMELINE] Cannot persist pin cache: " + e);
    }
}

function stopTimelineSync() {
    ++s_timeline_sync_gen;
    if (s_timeline_sync_timer) {
        clearInterval(s_timeline_sync_timer);
        s_timeline_sync_timer = null;
    }
}

function canonicalTimelineTeamID(id) {
    const value = String(id);
    const number = Number(value);
    return /^\d+$/.test(value) &&
        number >= 14000000 && number < 15000000
        ? String(number - 1000000) : value;
}

function isGameStillFavorited(game, favorites) {
    return favorites.some(function(favorite) {
        return favorite.sport == game.sport &&
            (canonicalTimelineTeamID(favorite.teamID) === String(game.team1.id) ||
             canonicalTimelineTeamID(favorite.teamID) === String(game.team2.id));
    });
}

function removeTimelinePinsForUnfavorite(sport, teamID, remainingFavorites) {
    // A pending background push must not re-create the pin being removed.
    stopTimelineSync();

    const pushedPins = readTimelineCache(TIMELINE_PIN_CACHE_KEY);
    const pinTeams = readTimelineCache(TIMELINE_TEAMS_CACHE_KEY);
    const prefix = "game-" + sport + "-";
    const removedID = canonicalTimelineTeamID(teamID);
    const remainingInSport = remainingFavorites.filter(function(favorite) {
        return favorite.sport == sport;
    });

    if (typeof Pebble === "undefined" ||
        typeof Pebble.deleteTimelinePin !== "function") {
        console.log("[TIMELINE] Local pin deletion is unavailable.");
        return;
    }

    Object.keys(pushedPins).forEach(function(pinID) {
        if (pinID.indexOf(prefix) !== 0) return;

        const participants = pinTeams[pinID];

        // Older 10.x pins have no participant metadata. Clear those in this
        // sport and allow the fresh favorites fetch to reconstruct them.
        // For known pins, leave games belonging only to other favorites alone.
        if (Array.isArray(participants) &&
            participants.indexOf(removedID) === -1 &&
            remainingInSport.length > 0) return;

        const stillFavorited = Array.isArray(participants) &&
            participants.some(function(id) {
                return remainingInSport.some(function(favorite) {
                    return canonicalTimelineTeamID(favorite.teamID) === String(id);
                });
            });

        if (stillFavorited) return;

        try {
            Pebble.deleteTimelinePin(pinID);
            delete pushedPins[pinID];
            delete pinTeams[pinID];
            console.log("[TIMELINE] Deleted unfavorited pin: " + pinID);
        } catch (e) {
            console.log("[TIMELINE] Could not delete " + pinID + ": " + e);
        }
    });

    saveTimelineCache(TIMELINE_PIN_CACHE_KEY, pushedPins);
    saveTimelineCache(TIMELINE_TEAMS_CACHE_KEY, pinTeams);
}

function queryTimelinePermission(callback) {
    if (
        typeof Pebble !== 'undefined' &&
        Pebble.permissions &&
        typeof Pebble.permissions.query === 'function'
    ) {
        try {
            Pebble.permissions.query("Timeline").then(
                function(state) {
                    callback(state);
                },
                function() {
                    callback("legacy");
                }
            );
            return;
        } catch (e) {
            console.log("[TIMELINE] Permission query error: " + e);
        }
    }

    callback("legacy");
}


function updateTimelinePins(games) {
    /*
     * Only one Timeline sync loop should exist at a time.
     */
    stopTimelineSync();
    const syncGen = s_timeline_sync_gen;

    const now = new Date();
    const future72h = new Date(
        now.getTime() + 72 * 60 * 60 * 1000
    );
    const past12h = new Date(
        now.getTime() - 12 * 60 * 60 * 1000
    );

    let pushedPins = readTimelineCache(TIMELINE_PIN_CACHE_KEY);
    let pinTeams = readTimelineCache(TIMELINE_TEAMS_CACHE_KEY);
    const currentFavorites = storage.storedFavorites();

    let pinsToPush = [];

    games.forEach(game => {
        // Discard a late response from a request made before unfavoriting.
        if (!isGameStillFavorited(game, currentFavorites)) return;
        if (
            game.startTime &&
            !isNaN(game.startTime.getTime())
        ) {
            if (
                game.startTime > past12h &&
                game.startTime < future72h
            ) {
                const pinId =
                    "game-" + game.sport + "-" + game.id;

                pinTeams[pinId] = [
                    String(game.team1.id), String(game.team2.id)
                ];

                const localTimeISO =
                    game.startTime.toISOString();

                if (pushedPins[pinId] === localTimeISO) {
                    return;
                }

                let bodyText =
                    "Starts at: " +
                    game.time +
                    " (" +
                    game.details +
                    ")";

                if (game.broadcast) {
                    bodyText += "\nWatch on: " + game.broadcast;
                }

                var pin = {
                    "id": pinId,
                    "time": localTimeISO,
                    "duration": 180,
                    "layout": {
                        "type": "genericPin",
                        "title":
                            game.team1.name +
                            " vs " +
                            game.team2.name,
                        "subtitle": "Get ready for the game!",
                        "body": bodyText,
                        "tinyIcon": getTimelineIcon(game.sport),
                        "largeIcon": getTimelineIcon(game.sport)
                    }
                };

                pinsToPush.push({
                    pin: pin,
                    iso: localTimeISO
                });
            }
        }
    });

    // Existing pins also need team metadata, even when their times have not
    // changed and no new insert is required.
    saveTimelineCache(TIMELINE_TEAMS_CACHE_KEY, pinTeams);

    if (pinsToPush.length === 0) {
        return;
    }

    queryTimelinePermission(function(state) {
        if (syncGen !== s_timeline_sync_gen) {
            return;
        }

        if (state === "denied") {
            console.log("[TIMELINE] Permission denied; skipping pin sync.");
            return;
        }

        /*
         * If awaiting user approval, trigger one pin insert so the Pebble app
         * prompts for Timeline permission, but do NOT cache it in pushed_pins_v4
         * until state resolves to "granted".
         */
        if (state === "prompt") {
            console.log("[TIMELINE] Permission prompt pending; requesting approval.");
            insertUserPin(pinsToPush[0].pin);
            return;
        }

        let index = 0;

        /*
         * Space local Timeline inserts one second apart.
         */
        const timer = setInterval(function() {
            if (syncGen !== s_timeline_sync_gen) {
                clearInterval(timer);

                if (s_timeline_sync_timer === timer) {
                    s_timeline_sync_timer = null;
                }

                return;
            }

            if (index >= pinsToPush.length) {
                clearInterval(timer);

                if (s_timeline_sync_timer === timer) {
                    s_timeline_sync_timer = null;
                }

                /*
                 * Bound localStorage growth.
                 */
                let keys = Object.keys(pushedPins);

                if (keys.length > 100) {
                    let newPushedPins = {};

                    keys.slice(-100).forEach(key => {
                        newPushedPins[key] = pushedPins[key];
                    });

                    pushedPins = newPushedPins;
                }

                Object.keys(pinTeams).forEach(function(id) {
                    if (!pushedPins[id]) delete pinTeams[id];
                });

                saveTimelineCache(TIMELINE_TEAMS_CACHE_KEY, pinTeams);

                saveTimelineCache(TIMELINE_PIN_CACHE_KEY, pushedPins);

                console.log("Timeline background sync complete.");
                return;
            }

            let item = pinsToPush[index];

            if (insertUserPin(item.pin)) {
                pushedPins[item.pin.id] = item.iso;
                // Persist after each insert so a quick unfavorite can delete
                // a pin even while a longer batch is still being sent.
                saveTimelineCache(TIMELINE_PIN_CACHE_KEY, pushedPins);
            }

            index++;
        }, 1000);

        s_timeline_sync_timer = timer;
    });
}


// =========================================================
// WATCH BREAKDOWN REQUEST LISTENER
// =========================================================

Pebble.addEventListener('appmessage', function(e) {
    let dict = e && e.payload;

    if (
        dict &&
        dict.REQUEST_BREAKDOWN !== undefined &&
        dict.REQUEST_BREAKDOWN !== null
    ) {
        let sport = dict.REQUEST_BREAKDOWN;

        /*
         * Prefer SEND_GAME_ID when provided so breakdown requests do not
         * collide with UPDATE_GAME_ID in the top-level JS dispatcher, while
         * remaining backward-compatible with UPDATE_GAME_ID.
         */
        let gameId =
            dict.SEND_GAME_ID != null
                ? dict.SEND_GAME_ID
                : dict.UPDATE_GAME_ID;

        let requestId = dict.REQUEST_ID;
        let leagueName = dict.SEND_GAME_LEAGUE || "";

        getGameBreakdown(
            sport,
            leagueName,
            gameId,
            requestId,
            function(responseDict) {
                Pebble.sendAppMessage(
                    responseDict,
                    function() {
                        console.log(
                            "[BREAKDOWN] Sent successfully to watch."
                        );
                    },
                    function(err) {
                        console.log(
                            "[BREAKDOWN] Failed to send to watch: " +
                            JSON.stringify(err)
                        );
                    }
                );
            }
        );
    }
});


// =========================================================
// EXPORTS
// =========================================================

module.exports.getGames = getGames;
module.exports.getGame = getGame;
module.exports.removeTimelinePinsForUnfavorite = removeTimelinePinsForUnfavorite;