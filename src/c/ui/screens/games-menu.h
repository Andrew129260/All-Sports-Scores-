#include "../../data/models.h"
void show_games_menu(Sport sport, int league_index);
void show_games_menu_with_category(Sport sport, int league_index, GameCategory category);
// Open the existing native No Favorites screen without an extra JS round-trip.
void show_games_menu_empty_favorites(void);
void hide_games_menu(void);
