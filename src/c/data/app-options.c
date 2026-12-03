#include <pebble.h>
#include "app-options.h"
// Dedicated key; key 1 belongs to ClaySettings. Explicit byte format.
#define APP_OPTIONS_KEY 2
static bool s_large, s_backlight;
void app_options_load(void) {
    uint8_t data[3] = {0};
    s_large = false; s_backlight = false;
    if (persist_get_size(APP_OPTIONS_KEY) == (int)sizeof(data) &&
        persist_read_data(APP_OPTIONS_KEY, data, sizeof(data)) == (int)sizeof(data) &&
        data[0] == 1 && data[1] <= 1 && data[2] <= 1) {
        s_large = data[1] != 0; s_backlight = data[2] != 0;
    }
    if (s_backlight) light_enable(true);
}
bool app_large_text(void) {
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    return s_large;
#else
    return false;
#endif
}
bool app_keep_backlight(void) { return s_backlight; }
bool app_options_set(bool large, bool backlight) {
#if !defined(PBL_PLATFORM_EMERY) && !defined(PBL_PLATFORM_GABBRO)
    large = s_large; // Keep the saved preference when upgrading watches.
#endif
    if (large == s_large && backlight == s_backlight) return true;
    uint8_t data[3] = {1, large, backlight};
    if (persist_write_data(APP_OPTIONS_KEY, data, sizeof(data)) != (int)sizeof(data)) {
        APP_LOG(APP_LOG_LEVEL_WARNING, "Could not save app options");
        return false;
    }
    s_large = large;
    if (s_backlight != backlight) light_enable(backlight);
    s_backlight = backlight;
    return true;
}
void app_options_release_light(void) { if (s_backlight) light_enable(false); }
