#pragma once
#include "pebble.h"
#include "../../data/models.h"

// Division selection opens this menu and starts one phone-side scoreboard
// preload. Only selecting a status sends game records to the watch.
void show_game_category_menu(Sport sport, int league_index,
                             const char *league_name);
void hide_game_category_menu(void);
void handle_game_category_preload_result(DictionaryIterator *iter);
void handle_game_category_preload_send_failed(DictionaryIterator *iter);
