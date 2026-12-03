#pragma once
#include <stdbool.h>
void app_options_load(void);
bool app_large_text(void);
bool app_keep_backlight(void);
bool app_options_set(bool large, bool backlight);
void app_options_release_light(void);
