var models = require('./models');
var storage = require('./storage');
var comms = require('./comms');
var api = require('./api');

Pebble.addEventListener("ready", function(e) {
        Pebble.sendAppMessage({'READY': 1});
    }
);

// Get AppMessage events
Pebble.addEventListener('appmessage', function(e) {
    // Get the dictionary from the message
    var dict = e.payload;
  
    console.log('Got message: ' + JSON.stringify(dict));

    // every appmessage from this watch app should come with an associated request id
    if (!("REQUEST_ID" in dict)) { console.error("No request id!"); return;}
    const requestID = dict["REQUEST_ID"];

    switch(true) {
        case ("LOAD_GAMES" in dict):
            const sport = dict["LOAD_GAMES"];
            
            // Check if the watch requested a specific folder, otherwise default to null
            const leagueIndex = ("LEAGUE_INDEX" in dict) ? dict["LEAGUE_INDEX"] : null;
            const forceRefresh = dict["FORCE_REFRESH"] === 1;
            console.log("LOAD_GAMES, sport = ", sport, " leagueIndex = ", leagueIndex,
                " forceRefresh = ", forceRefresh);
            
            api.getGames(
                sport, 
                leagueIndex, // Pass the new folder index into the API!
                function(games) {
                    comms.sendGameList(requestID, games);
                },
                function() {
                    comms.sendGameListError(requestID);
                },
                forceRefresh
            );
            break;

        case ("UPDATE_GAME_ID" in dict):
            const game_id = dict["UPDATE_GAME_ID"]
            const game_sport = dict["UPDATE_GAME_SPORT"]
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
            console.log("Favorite changed: Triggering background timeline refresh.");
            api.getGames(models.sports.FAVORITES, null, 
                function(games) { 
                    console.log("Timeline background push triggered by favorite update."); 
                }, 
                function(error) { 
                    console.log("Timeline background push failed."); 
                }
            );
            break;
    }
});
