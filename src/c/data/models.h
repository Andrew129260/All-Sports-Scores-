#include <stdbool.h>
#include <time.h>

#ifndef MODELS_H_
#define MODELS_H_

typedef enum {
    GamesListItem, GamesListLastItem, GamesListNoGames, GamesListNetworkError,
    GamesListInitArray = 4
} GamesListState;

typedef enum {
    GameUpdated, GameUpdateNetworkError
} GameUpdateResult;

typedef enum {
    ConnectionError, NetworkError, NoGames
} AppError;

// THE FIX: Perfectly matched to the JavaScript enumeration
typedef enum {
    Favorites = 0, 
    SportNFL = 1, 
    SportMLB = 2, 
    SportNHL = 3, 
    SportNBA = 4, 
    SportMLS = 5, 
    SportRugby = 6, 
    SportCricket = 7, 
    SportTennis = 8, 
    SportAFL = 9, 
    SportMMA = 10
} Sport;

// Keep in sync with api.js categoryForGame(). -1 preserves the original
// Favorites/all-games request behavior.
typedef enum {
    GameCategoryAll = -1,
    GameCategoryLive = 0,
    GameCategoryUpcoming = 1,
    GameCategoryFinished = 2
} GameCategory;

typedef enum {
    Team1, Team2, None,
} Possession;

typedef struct Team {
    char *name;
    char *score;
    char *record;
    int id;
    bool favorite;
    bool winner;
} Team;

typedef struct Game
{
    int id;
    Sport sport;
    char* league; // Memory slot for the league header!
    Team team1;
    Team team2;
    Possession possession;
    char* time;
    char* details;
    char* summary;
    char* broadcast;
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    // The last time this watch received fresh data for this game.
    // Kept per game so opening a screen later doesn't reset its age.
    time_t received_at;
#endif
} Game;

int sport_get_icon_res_small(Sport sport);
int sport_get_icon_res_large(Sport sport);
char* sport_get_name(Sport sport);

#endif
