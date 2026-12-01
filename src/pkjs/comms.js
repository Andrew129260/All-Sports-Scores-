const models = require('./models');
const storage = require('./storage');

// Pebble watch-side Game IDs use signed 32-bit integers.
const MAX_SIGNED_ID = 2147483647;
let activeListRequestID = null;
let activeListGeneration = 0;

function beginGameListRequest(requestID) {
    activeListRequestID = requestID;
    // Every new request supersedes any older list's pending send callbacks.
    activeListGeneration++;
}

function isActiveList(requestID, generation) {
    return requestID === activeListRequestID &&
        generation === activeListGeneration;
}

// List control packets can also get a transient Bluetooth busy/NACK error,
// especially when a category is selected during an overlapping preload.
// Keep retries generation-bound so a new list cannot revive an older one.
function sendListControl(requestID, payload, onSuccess, onExhausted) {
    const generation = activeListGeneration;
    function attemptSend(attempt) {
        if (!isActiveList(requestID, generation)) return;
        Pebble.sendAppMessage(payload, function() {
            if (isActiveList(requestID, generation) && onSuccess) {
                onSuccess();
            }
        }, function(error) {
            if (!isActiveList(requestID, generation)) return;
            if (attempt < 2) {
                setTimeout(function() {
                    attemptSend(attempt + 1);
                }, 200 * (attempt + 1));
            } else if (onExhausted) {
                onExhausted(error);
            }
        });
    }
    attemptSend(0);
}

// =========================================================
// LEGACY FAVORITE ID NORMALIZATION
// =========================================================

const normalizeFavoriteTeamID = storage.normalizeFavoriteTeamID;

// =========================================================
// GAME STATUS SORTING
// =========================================================

function getGameStatusWeight(game) {
    const details = String(game.details || "")
        .trim()
        .toUpperCase();

    // Primary check matching api.js normalization.
    if (details === "LIVE") {
        return 0;
    }

    // If api.js populated a non-LIVE details label (date, Postponed, etc.),
    // treat the game as non-active.
    if (details !== "") {
        return 1;
    }

    // Fallback for any game objects without a details field.
    const time = String(game.time || "")
        .trim()
        .toLowerCase();

    const isFinal =
        time === "final" ||
        time === "ft" ||
        time.indexOf("final") !== -1;

    const isScheduled =
        time === "" ||
        time === "scheduled" ||
        time === "tba" ||
        time === "tbd" ||
        /\d\s*(am|pm)\b/.test(time);

    if (!isFinal && !isScheduled) {
        return 0;
    }

    return 1;
}

// =========================================================
// SAFE GAME ID CONVERSION
// =========================================================

function safeParseInt(val) {
    const str = String(val);

    // Preserve normal ESPN numeric IDs.
    if (/^\d+$/.test(str)) {
        const parsed = Number(str);

        if (Number.isSafeInteger(parsed) &&
            parsed > 0 &&
            parsed <= MAX_SIGNED_ID) {
            return parsed;
        }
    }

    // Deterministic fallback for non-numeric
    // or oversized identifiers.
    let hash = 0;

    for (let i = 0; i < str.length; i++) {
        hash = (
            (hash << 5) -
            hash +
            str.charCodeAt(i)
        ) | 0;
    }

    // Keep the generated ID within signed int32 range.
    const result = Math.abs(hash) % MAX_SIGNED_ID;

    return result || 1;
}

// =========================================================
// GAME LIST
// =========================================================

function sendGameList(requestID, games, gameCategory) {
    if (activeListRequestID === null) beginGameListRequest(requestID);
    if (activeListRequestID !== requestID) return;
    const generation = activeListGeneration;

    if (!games || games.length === 0) {
        sendEmptyGameList(requestID);
        return;
    }

    let outgoingGames = games.slice();

    /*
     * Single-sport feeds keep api.js's existing sort order (ascending for
     * Current folders, descending for Past folders). When combining multiple
     * sports in Favorites, sort the merged list live-first then
     * chronologically before applying the watch payload cap.
     */
    const hasMultipleSports = outgoingGames.some(
        g => g.sport !== outgoingGames[0].sport
    );

    // Explicit category results are already ordered in api.js (particularly
    // Finished, newest first). Do not undo that ordering before the watch cap.
    if (hasMultipleSports && !(gameCategory >= 0 && gameCategory <= 2)) {
        outgoingGames.sort(function(a, b) {
            const weightA = getGameStatusWeight(a);
            const weightB = getGameStatusWeight(b);

            if (weightA !== weightB) {
                return weightA - weightB;
            }

            const validA =
                a.startTime instanceof Date &&
                !isNaN(a.startTime.getTime());

            const validB =
                b.startTime instanceof Date &&
                !isNaN(b.startTime.getTime());

            if (validA && !validB) return -1;
            if (!validA && validB) return 1;
            if (!validA && !validB) return 0;

            return a.startTime.getTime() -
                   b.startTime.getTime();
        });
    }

    const watchInfo =
        typeof Pebble !== 'undefined' &&
        typeof Pebble.getActiveWatchInfo === 'function'
            ? Pebble.getActiveWatchInfo()
            : null;

    const platform = watchInfo
        ? String(watchInfo.platform || "").toLowerCase()
        : "";

    let maxGames = 50;

    if (
        platform === "emery" ||
        platform === "gabbro"
    ) {
        maxGames = 150;
    }

    if (outgoingGames.length > maxGames) {
        console.log(
            "Capping transmitted games at " + maxGames
        );

        outgoingGames = outgoingGames.slice(0, maxGames);
    }

    const initDict = {
        REQUEST_ID: requestID,
        SEND_GAME_LIST: models.gameslistdata.INIT_ARRAY,
        SEND_GAME_ID: outgoingGames.length
    };

    const favorites = storage.storedFavorites();

    sendListControl(requestID, initDict,
        function() {
            if (!isActiveList(requestID, generation)) return;
            sendGameListItem(
                requestID,
                outgoingGames,
                0,
                favorites,
                generation,
                0
            );
        },

        function(error) {
            if (!isActiveList(requestID, generation)) return;
            console.log(
                "[GAME LIST] Initialization failed: " +
                JSON.stringify(error)
            );

            sendGameListError(requestID);
        }
    );
}

// =========================================================
// SEND ONE GAME AT A TIME
// =========================================================

function sendGameListItem(
    requestID,
    games,
    index,
    favorites,
    generation,
    attempt
) {
    if (!isActiveList(requestID, generation)) return;
    if (index >= games.length) return;

    const game = games[index];

    const team1Favorite = favorites.some(
        favorite =>
            game.sport == favorite.sport &&
            String(game.team1.id) ===
                normalizeFavoriteTeamID(favorite.teamID)
    );

    const team2Favorite = favorites.some(
        favorite =>
            game.sport == favorite.sport &&
            String(game.team2.id) ===
                normalizeFavoriteTeamID(favorite.teamID)
    );

    const isLastItem =
        index === games.length - 1;

    const dict = {
        REQUEST_ID: requestID,

        SEND_GAME_LIST: isLastItem
            ? models.gameslistdata.LAST_LIST_ITEM
            : models.gameslistdata.LIST_ITEM,

        SEND_GAME_ID: safeParseInt(game.id),
        SEND_GAME_SPORT: game.sport,

        SEND_GAME_LEAGUE:
            String(game.league || "").substring(0, 15),

        SEND_GAME_TEAM_1_NAME:
            String(game.team1.name || "").substring(0, 5),

        SEND_GAME_TEAM_2_NAME:
            String(game.team2.name || "").substring(0, 5),

        SEND_GAME_TEAM_1_ID:
            safeParseInt(game.team1.id),

        SEND_GAME_TEAM_2_ID:
            safeParseInt(game.team2.id),

        SEND_GAME_TEAM_1_SCORE:
            String(game.score1 || "").substring(0, 10),

        SEND_GAME_TEAM_2_SCORE:
            String(game.score2 || "").substring(0, 10),

        SEND_GAME_TEAM_1_RECORD:
            String(game.team1.record || "").substring(0, 10),

        SEND_GAME_TEAM_2_RECORD:
            String(game.team2.record || "").substring(0, 10),

        SEND_GAME_TEAM_1_WINNER:
            game.team1.winner ? 1 : 0,

        SEND_GAME_TEAM_2_WINNER:
            game.team2.winner ? 1 : 0,

        SEND_GAME_TEAM_1_FAVORITE:
            team1Favorite ? 1 : 0,

        SEND_GAME_TEAM_2_FAVORITE:
            team2Favorite ? 1 : 0,

        SEND_GAME_POSSESSION: game.possession,

        SEND_GAME_TIME:
            String(game.time || "").substring(0, 20),

        SEND_GAME_DETAILS:
            String(game.details || "").substring(0, 30),

        SEND_GAME_BROADCAST:
            String(game.broadcast || "").substring(0, 15)
    };

    Pebble.sendAppMessage(
        dict,

        function() {
            if (!isActiveList(requestID, generation)) return;
            if (index + 1 < games.length) {
                sendGameListItem(
                    requestID,
                    games,
                    index + 1,
                    favorites,
                    generation,
                    0
                );
            }
        },

        function(error) {
            if (!isActiveList(requestID, generation)) return;
            console.log(
                "[GAME LIST] Transmission failed at " +
                index + ": " + JSON.stringify(error)
            );
            // At most two bounded retries for transient phone/Bluetooth busy
            // conditions. A superseding request cancels these callbacks too.
            if (attempt < 2) {
                setTimeout(function() {
                    if (isActiveList(requestID, generation)) {
                        sendGameListItem(requestID, games, index, favorites,
                            generation, attempt + 1);
                    }
                }, 200 * (attempt + 1));
            } else {
                sendGameListError(requestID);
            }
        }
    );
}

// =========================================================
// EMPTY GAME LIST
// =========================================================

function sendEmptyGameList(requestID) {
    sendListControl(requestID,
        {
            REQUEST_ID: requestID,
            SEND_GAME_LIST: models.gameslistdata.NO_GAMES
        },
        function() {},
        function(error) {
            console.log(
                "[GAME LIST] Empty response failed: " +
                JSON.stringify(error)
            );
            sendGameListError(requestID);
        }
    );
}

// =========================================================
// GAME LIST ERROR
// =========================================================

function sendGameListError(requestID) {
    if (activeListRequestID !== null &&
        activeListRequestID !== requestID) return;
    if (activeListRequestID === null) beginGameListRequest(requestID);
    sendListControl(requestID,
        {
            REQUEST_ID: requestID,
            SEND_GAME_LIST: models.gameslistdata.NETWORK_ERROR
        },
        function() {},
        function(error) {
            console.log(
                "[GAME LIST] Error response failed: " +
                JSON.stringify(error)
            );
        }
    );
}

// =========================================================
// GAME REFRESH
// =========================================================

function sendGameUpdate(requestID, game) {
    const favorites = storage.storedFavorites();

    const team1Favorite = favorites.some(
        favorite =>
            game.sport == favorite.sport &&
            String(game.team1.id) ===
                normalizeFavoriteTeamID(favorite.teamID)
    );

    const team2Favorite = favorites.some(
        favorite =>
            game.sport == favorite.sport &&
            String(game.team2.id) ===
                normalizeFavoriteTeamID(favorite.teamID)
    );

    const dict = {
        REQUEST_ID: requestID,

        SEND_GAME_UPDATE:
            models.updategamedata.UPDATE_GAME,

        SEND_GAME_ID: safeParseInt(game.id),
        SEND_GAME_SPORT: game.sport,

        SEND_GAME_LEAGUE:
            String(game.league || "").substring(0, 15),

        SEND_GAME_TEAM_1_NAME:
            String(game.team1.name || "").substring(0, 5),

        SEND_GAME_TEAM_2_NAME:
            String(game.team2.name || "").substring(0, 5),

        SEND_GAME_TEAM_1_ID:
            safeParseInt(game.team1.id),

        SEND_GAME_TEAM_2_ID:
            safeParseInt(game.team2.id),

        SEND_GAME_TEAM_1_SCORE:
            String(game.score1 || "").substring(0, 10),

        SEND_GAME_TEAM_2_SCORE:
            String(game.score2 || "").substring(0, 10),

        SEND_GAME_TEAM_1_RECORD:
            String(game.team1.record || "").substring(0, 10),

        SEND_GAME_TEAM_2_RECORD:
            String(game.team2.record || "").substring(0, 10),

        SEND_GAME_TEAM_1_WINNER:
            game.team1.winner ? 1 : 0,

        SEND_GAME_TEAM_2_WINNER:
            game.team2.winner ? 1 : 0,

        SEND_GAME_TEAM_1_FAVORITE:
            team1Favorite ? 1 : 0,

        SEND_GAME_TEAM_2_FAVORITE:
            team2Favorite ? 1 : 0,

        SEND_GAME_POSSESSION: game.possession,

        SEND_GAME_TIME:
            String(game.time || "").substring(0, 20),

        SEND_GAME_DETAILS:
            String(game.details || "").substring(0, 30),

        SEND_GAME_BROADCAST:
            String(game.broadcast || "").substring(0, 15)
    };

    Pebble.sendAppMessage(
        dict,

        function() {
            console.log(
                "[GAME UPDATE] Delivered successfully"
            );
        },

        function(error) {
            console.log(
                "[GAME UPDATE] Delivery failed: " +
                JSON.stringify(error)
            );

            // Best-effort failure notification.
            sendGameUpdateError(requestID);
        }
    );
}

// =========================================================
// REFRESH ERROR
// =========================================================

function sendGameUpdateError(requestID) {
    Pebble.sendAppMessage(
        {
            REQUEST_ID: requestID,

            SEND_GAME_UPDATE:
                models.updategamedata.NETWORK_ERROR
        },

        function() {},

        function(error) {
            console.log(
                "[GAME UPDATE] Error notification failed: " +
                JSON.stringify(error)
            );
        }
    );
}

// =========================================================
// FAVORITES
// =========================================================

function sendFavoritesResult(requestID, result) {
    Pebble.sendAppMessage(
        {
            REQUEST_ID: requestID,
            CONFIRM_FAVORITE: result ? 1 : 0
        },

        function() {},

        function(error) {
            console.log(
                "[FAVORITES] Confirmation failed: " +
                JSON.stringify(error)
            );
        }
    );
}

// =========================================================
// EXPORTS
// =========================================================

module.exports = {
    beginGameListRequest,
    sendGameList,
    sendGameListError,
    sendGameUpdate,
    sendGameUpdateError,
    sendFavoritesResult,
    getGameStatusWeight
};
