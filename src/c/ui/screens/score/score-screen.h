#pragma once
#include "pebble.h"
#include "../../../data/model/models.h"

extern Game *g_game;

void show_score_screen(Game *game);
void hide_score_screen(void);
void score_screen_reload_ui(void);