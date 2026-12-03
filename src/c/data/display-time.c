#include "display-time.h"
#include <stdio.h>
#include <string.h>
static char lower_ascii(char ch) { return ch >= 'A' && ch <= 'Z' ? ch + ('a'-'A') : ch; }
bool display_text_equal(const char *a, const char *b) {
    if (!a || !b) return false;
    while (*a && *b && lower_ascii(*a) == lower_ascii(*b)) { ++a; ++b; }
    return *a == '\0' && *b == '\0';
}
static bool digit(char c) { return c >= '0' && c <= '9'; }
static bool parse_clock(const char *src, int *hour, int *minute) {
    if (!src || !digit(*src)) return false;
    const char *p = src;
    int h = *p++ - '0';
    if (digit(*p)) h = h * 10 + *p++ - '0';
    if (*p++ != ':' || !digit(*p)) return false;
    int m = (*p++ - '0') * 10;
    if (!digit(*p)) return false;
    m += *p++ - '0';
    while (*p == ' ') ++p;
    char ap = lower_ascii(*p);
    if (ap != 'a' && ap != 'p') return false;
    ++p;
    if (lower_ascii(*p) != 'm') return false;
    ++p;
    if (*p || h < 1 || h > 12 || m > 59) return false;
    *hour = h % 12 + (ap == 'p' ? 12 : 0); *minute = m;
    return true;
}
const char *format_clock_time_string(const char *src, char *out, size_t size, bool use_24h) {
    int hour, minute;
    if (!src) return "";
    if (!use_24h || !out || size < 6 || !parse_clock(src, &hour, &minute)) return src;
    snprintf(out, size, "%02d:%02d", hour, minute);
    return out;
}
bool game_is_pregame(const Game *game) {
    if (!game || (game->team1.score && game->team1.score[0]) ||
        (game->team2.score && game->team2.score[0])) return false;
    const char *d = game->details ? game->details : "";
    const char *t = game->time ? game->time : "";
    if (display_text_equal(d, "LIVE") || display_text_equal(t, "LIVE") ||
        display_text_equal(t, "Final") || display_text_equal(t, "FT") ||
        display_text_equal(d, "Final") || display_text_equal(d, "FT") ||
        strncmp(t, "Final/", 6) == 0 || strncmp(t, "Final ", 6) == 0 ||
        game->team1.winner || game->team2.winner) return false;
    int h, m;
    return parse_clock(t, &h, &m) || display_text_equal(d,"Scheduled") ||
        display_text_equal(d,"Postponed") || display_text_equal(d,"Canceled") ||
        display_text_equal(d,"Cancelled") || display_text_equal(d,"Delayed");
}
