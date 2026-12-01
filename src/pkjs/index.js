var models = require('./models');
var storage = require('./storage');
var comms = require('./comms');
var api = require('./api');

Pebble.addEventListener("ready", function(e) {
        Pebble.sendAppMessage({'READY': 1});
    }
);

function sendPreloadResult(requestID, result, updatedAt, attempt) {
    const packet = {
        REQUEST_ID: requestID,
        PRELOAD_RESULT: result,
        PRELOAD_UPDATED_AT: updatedAt
    };
    Pebble.sendAppMessage(packet, function() {}, function(error) {
        const retry = attempt || 0;
        if (retry < 2) {
            setTimeout(function() {
                sendPreloadResult(requestID, result, updatedAt, retry + 1);
            }, 200 * (retry + 1));
        } else {
            console.log('[DIVISION] Preload result delivery failed: ' +
                JSON.stringify(error));
        }
    });
}

// Get AppMessage events
Pebble.addEventListener('appmessage', function(e) {
    // Get the dictionary from the message
    var dict = e && e.payload;
    if (!dict || typeof dict !== 'object') return;
  
    console.log('Got message: ' + JSON.stringify(dict));

    // every appmessage from this watch app should come with an associated request id
    if (!("REQUEST_ID" in dict)) { console.error("No request id!"); return;}
    const requestID = dict["REQUEST_ID"];

    switch(true) {
        case ("PRELOAD_LEAGUE" in dict): {
            const sport = dict["PRELOAD_LEAGUE"];
            const leagueIndex = dict["LEAGUE_INDEX"];
            // The Favorites menu has a different empty state: with no saved
            // teams, keep the existing "No Favorites" screen instead of
            // showing three empty status folders or making ESPN requests.
            // A distinct result code tells the watch to use its legacy view.
            if (sport === models.sports.FAVORITES &&
                storage.storedFavorites().length === 0) {
                sendPreloadResult(requestID, 3, 0);
                break;
            }
            if (!Number.isInteger(leagueIndex) ||
                (leagueIndex < 0 && sport !== models.sports.FAVORITES)) {
                sendPreloadResult(requestID, 0, 0);
                break;
            }
            api.getDivisionSnapshot(sport, leagueIndex,
                function(games, info) {
                    const updatedAt = info && info.updatedAtMs
                        ? Math.floor(info.updatedAtMs / 1000) : 0;
                    sendPreloadResult(requestID,
                        info && info.partial ? 2 : 1, updatedAt);
                },
                function() {
                    sendPreloadResult(requestID, 0, 0);
                },
                dict.FORCE_REFRESH === 1 ||
                    sport === models.sports.FAVORITES
            );
            break;
        }
        case ("LOAD_GAMES" in dict):
            // Stop any older list stream immediately, even if its ESPN load
            // has not finished and may deliver a callback much later.
            comms.beginGameListRequest(requestID);
            const sport = dict["LOAD_GAMES"];
            
            // Check if the watch requested a specific folder, otherwise default to null
            const leagueIndex = ("LEAGUE_INDEX" in dict) ? dict["LEAGUE_INDEX"] : null;
            const forceRefresh = dict["FORCE_REFRESH"] === 1;
            const gameCategory = ("GAME_CATEGORY" in dict)
                ? dict["GAME_CATEGORY"] : -1;
            console.log("LOAD_GAMES, sport = ", sport, " leagueIndex = ", leagueIndex,
                " forceRefresh = ", forceRefresh, " category = ", gameCategory);
            
            const loadMethod = gameCategory >= 0 && gameCategory <= 2 &&
                leagueIndex !== null
                    ? api.getDivisionGames : api.getGames;
            const requestArgs = loadMethod === api.getDivisionGames
                ? [sport, leagueIndex, gameCategory]
                : [sport, leagueIndex];
            loadMethod.apply(null, requestArgs.concat([
                function(games) {
                    comms.sendGameList(requestID, games, gameCategory);
                },
                function() {
                    comms.sendGameListError(requestID);
                },
                forceRefresh
            ]));
            break;

        case ("UPDATE_GAME_ID" in dict):
            const game_id = dict["UPDATE_GAME_ID"]
            const game_sport = dict["UPDATE_GAME_SPORT"]
            if (game_id == null || game_sport == null) {
                comms.sendGameUpdateError(requestID);
                break;
            }
            console.log("Updating game id = ", game_id, ", sport = ", game_sport)
            api.getGame(
                game_id.toString(), game_sport,
                function(game) {
                    comms.sendGameUpdate(requestID, game);
                },
                function() {
                    comms.sendGameUpdateError(requestID);
                }
                )
            break;

        case ("ADD_FAVORITE_SPORT" in dict):
            const favoriteSport = dict["ADD_FAVORITE_SPORT"];
            const favoriteTeamID = dict["ADD_FAVORITE_TEAM_ID"];
            if (favoriteTeamID == null || favoriteSport == null) {
                console.log('[FAVORITES] Invalid team request');
                break;
            }
            const favoriteTeam = new models.FavoriteTeam(favoriteSport, favoriteTeamID.toString());
            const added = storage.updateFavorite(favoriteTeam);
            comms.sendFavoritesResult(requestID, added);

            // Removing a team must remove its local Timeline pins as well.
            // A shared matchup stays pinned if its other team is a favorite.
            if (!added) {
                api.removeTimelinePinsForUnfavorite(
                    favoriteSport,
                    favoriteTeamID,
                    storage.storedFavorites()
                );
            }

            // AUTOMATED TIMELINE PUSH:
            // This force-triggers the API to fetch current games for all favorites 
            // and pushes them to the timeline immediately.
            if (added) {
                console.log("New favorite: refreshing its Timeline games.");
                api.getGames(models.sports.FAVORITES, null,
                    function() {
                        console.log("Timeline favorite refresh completed.");
                    },
                    function() {
                        console.log("Timeline favorite refresh failed.");
                    }, true);
            }
            break;
    }
});
