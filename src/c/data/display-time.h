#pragma once
#include <stdbool.h>
#include <stddef.h>
#include "models.h"
// Returns source unchanged unless a complete AM/PM clock is recognized.
const char *format_clock_time_string(const char *src, char *out, size_t size, bool use_24h);
bool display_text_equal(const char *a, const char *b);
bool game_is_pregame(const Game *game);
