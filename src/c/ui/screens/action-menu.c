#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "pebble.h"
#include "../../data/models.h"
#include "../../data/favorites-handler.h"
#include "../../data/games-handler.h"
#include "score-screen.h"
#include "action-menu.h"
#include "result-window.h"
// Safety-net watchdog slightly longer than the 10s timeouts in
// favorites-handler.c and games-handler.c.
#define ACTION_OP_WATCHDOG_MS 12000

static ActionMenu *s_action_menu = NULL;
static ActionMenuLevel *s_level = NULL;
static ActionMenuConfig config;
static ActionMenuLabels s_labels;
static Game *s_game = NULL;
static MenuAction current_action;

static bool s_op_in_progress = false;
static bool s_in_action_callback = false;
static uint32_t s_menu_session_id = 0;
static uint32_t s_op_session_id = 0;
static int s_pending_team_id = -1;
static AppTimer *s_op_watchdog_timer = NULL;
static AppTimer *s_game_info_timer = NULL;
static bool s_open_game_info_after_close = false;

static MenuAction refresh_game = ACTION_REFRESH_GAME;
static MenuAction team_1 = ACTION_TEAM_1;
static MenuAction team_2 = ACTION_TEAM_2;
static MenuAction broadcast = ACTION_BROADCAST;
static MenuAction game_info = ACTION_GAME_INFO;

static void open_game_info_after_menu(void *data) {
    (void)data;
    s_game_info_timer = NULL;
    // The score screen verifies that it is still the top window.
    score_screen_open_breakdown();
}

// Static label buffers (ActionMenu still allocates its own internal window/level objects).
static char s_team_1_buffer[32];
static char s_team_2_buffer[32];
static char s_broadcast_buffer[32];

static void cancel_op_watchdog(void) {
    if (s_op_watchdog_timer) {
        app_timer_cancel(s_op_watchdog_timer);
        s_op_watchdog_timer = NULL;
    }
}

static void complete_and_close_menu(ActionMenu *menu) {
    if (!menu) return;

    // If a request fails synchronously inside action_click_callback(), unfreezing
    // lets PebbleOS finish its own post-click close cleanly without re-entrancy.
    if (s_in_action_callback) {
        action_menu_unfreeze(menu);
    } else {
        action_menu_close(menu, true);
    }
}

static void op_watchdog_callback(void *data) {
    (void)data;
    s_op_watchdog_timer = NULL;

    if (!s_op_in_progress) {
        return;
    }

    APP_LOG(APP_LOG_LEVEL_WARNING, "Action menu operation timed out");

    MenuAction timed_out_action = current_action;
    s_op_in_progress = false;
    s_pending_team_id = -1;

    if (!s_action_menu) {
        return;
    }

    ActionMenu *menu = s_action_menu;
    Window *result_window = NULL;

    if (timed_out_action == ACTION_TEAM_1 || timed_out_action == ACTION_TEAM_2) {
        result_window = result_window_create_favorite(
            s_game,
            timed_out_action,
            FavoriteChangeFailed
        );
    } else {
        result_window = result_window_create_refresh(
            s_game,
            GameUpdateNetworkError
        );
    }

    if (result_window) {
        action_menu_set_result_window(menu, result_window);
    } else {
        vibes_double_pulse();
    }

    complete_and_close_menu(menu);
}

static void start_op_watchdog(void) {
    cancel_op_watchdog();
    s_op_watchdog_timer = app_timer_register(
        ACTION_OP_WATCHDOG_MS,
        op_watchdog_callback,
        NULL
    );
}

static void populate_favorite_label_buffer(char *buffer, size_t buffer_size, const char *team_name, bool is_favorite) {
    const char *safe_name = team_name ? team_name : "Team";

    if (is_favorite) {
        snprintf(buffer, buffer_size, "Unfavorite %s", safe_name);
    } else {
        snprintf(buffer, buffer_size, "Favorite %s", safe_name);
    }
}

static void favorite_change_callback(int team_id, FavoriteChangeResult result) {
    APP_LOG(APP_LOG_LEVEL_DEBUG, "Favorite sync complete, result = %d", (int)result);

    if (!s_op_in_progress ||
        s_op_session_id != s_menu_session_id ||
        (current_action != ACTION_TEAM_1 && current_action != ACTION_TEAM_2) ||
        team_id != s_pending_team_id) {
        return;
    }

    cancel_op_watchdog();
    s_op_in_progress = false;
    s_pending_team_id = -1;

    if (!s_action_menu) {
        return;
    }

    ActionMenu *menu = s_action_menu;
    Window *result_window = result_window_create_favorite(s_game, current_action, result);
    if (result_window) {
        action_menu_set_result_window(menu, result_window);
    } else if (result == FavoriteChangeFailed) {
        vibes_double_pulse();
    } else {
        vibes_short_pulse();
    }

    complete_and_close_menu(menu);
}

static void game_update_callback(GameUpdateResult state) {
    // Always rebuild score-screen TextLayers on GameUpdated because games-handler.c
    // replaced the underlying heap strings, even if the ActionMenu already closed.
    if (state == GameUpdated) {
        score_screen_reload_ui();
    }

    if (!s_op_in_progress ||
        s_op_session_id != s_menu_session_id ||
        current_action != ACTION_REFRESH_GAME) {
        return;
    }

    cancel_op_watchdog();
    s_op_in_progress = false;

    if (!s_action_menu) {
        return;
    }

    ActionMenu *menu = s_action_menu;

    if (state != GameUpdated) {
        Window *result_window = result_window_create_refresh(s_game, state);
        if (result_window) {
            action_menu_set_result_window(menu, result_window);
        } else {
            vibes_double_pulse();
        }
    }

    complete_and_close_menu(menu);
}

static void action_click_callback(ActionMenu *menu, const ActionMenuItem *performed_action, void *context) {
    (void)menu;
    (void)context;

    if (!s_game || !s_action_menu || !performed_action || s_op_in_progress) return;

    void *action_data = action_menu_item_get_action_data(performed_action);
    if (!action_data) return;

    MenuAction action = *(MenuAction *)action_data;
    current_action = action;
    APP_LOG(APP_LOG_LEVEL_DEBUG, "action click callback, action = %d", action);

    switch (action) {
        case ACTION_REFRESH_GAME:
            s_op_in_progress = true;
            s_op_session_id = s_menu_session_id;
            s_pending_team_id = -1;
            action_menu_freeze(s_action_menu);
            start_op_watchdog();
            s_in_action_callback = true;
            update_game(s_game, game_update_callback);
            s_in_action_callback = false;
            break;

        case ACTION_TEAM_1:
            s_op_in_progress = true;
            s_op_session_id = s_menu_session_id;
            s_pending_team_id = s_game->team1.id;
            action_menu_freeze(s_action_menu);
            start_op_watchdog();
            s_in_action_callback = true;
            handle_request_change_favorite(s_game, s_game->team1.id, favorite_change_callback);
            s_in_action_callback = false;
            break;

        case ACTION_TEAM_2:
            s_op_in_progress = true;
            s_op_session_id = s_menu_session_id;
            s_pending_team_id = s_game->team2.id;
            action_menu_freeze(s_action_menu);
            start_op_watchdog();
            s_in_action_callback = true;
            handle_request_change_favorite(s_game, s_game->team2.id, favorite_change_callback);
            s_in_action_callback = false;
            break;

        case ACTION_BROADCAST:
            // UNIVERSAL UX: They already see the network on the button. Just vibrate and close!
            vibes_short_pulse();
            break;

        case ACTION_GAME_INFO:
            // Allow ActionMenu's normal close to finish before pushing the
            // breakdown window. No freeze or result window is needed.
            s_open_game_info_after_close = true;
            break;

        default:
            break;
    }
}

static void action_menu_did_close(ActionMenu *action_menu, const ActionMenuItem *item, void *context) {
    (void)action_menu;
    (void)item;
    (void)context;

    if (!s_op_in_progress) {
        cancel_op_watchdog();
        s_pending_team_id = -1;
    }

    const bool open_game_info = s_open_game_info_after_close;
    s_open_game_info_after_close = false;
    s_action_menu = NULL;
    s_game = NULL;

    if (s_level) {
        action_menu_hierarchy_destroy(s_level, NULL, NULL);
        s_level = NULL;
    }

    if (open_game_info) {
        if (s_game_info_timer) app_timer_cancel(s_game_info_timer);
        s_game_info_timer = app_timer_register(
            60, open_game_info_after_menu, NULL);
    }
}

void game_action_menu_open(Game *game) {
    if (!game || s_action_menu || s_level || s_op_in_progress) return;

    s_level = action_menu_level_create(5);
    if (!s_level) return;

    s_menu_session_id++;
    s_open_game_info_after_close = false;
    s_pending_team_id = -1;
    s_game = game;

    populate_favorite_label_buffer(s_team_1_buffer, sizeof(s_team_1_buffer), s_game->team1.name, s_game->team1.favorite);
    populate_favorite_label_buffer(s_team_2_buffer, sizeof(s_team_2_buffer), s_game->team2.name, s_game->team2.favorite);

    // Universal Dynamic Broadcast Label
    if (s_game->broadcast && strlen(s_game->broadcast) > 0) {
        snprintf(s_broadcast_buffer, sizeof(s_broadcast_buffer), "TV: %s", s_game->broadcast);
    } else {
        snprintf(s_broadcast_buffer, sizeof(s_broadcast_buffer), "TV: Unlisted");
    }

    s_labels.game = s_game;
    s_labels.team_1_label = s_team_1_buffer;
    s_labels.team_2_label = s_team_2_buffer;

    action_menu_level_add_action(s_level, "Refresh", action_click_callback, &refresh_game);
    action_menu_level_add_action(s_level, s_labels.team_1_label, action_click_callback, &team_1);
    action_menu_level_add_action(s_level, s_labels.team_2_label, action_click_callback, &team_2);
    action_menu_level_add_action(s_level, s_broadcast_buffer, action_click_callback, &broadcast);
    action_menu_level_add_action(s_level, "Game Info", action_click_callback, &game_info);

    ActionMenuConfig config_temp = {0};
    config_temp.root_level = s_level;
    config_temp.colors.background = GColorDukeBlue;
    config_temp.colors.foreground = GColorWhite;
    config_temp.context = &s_labels;
    config_temp.did_close = action_menu_did_close;

    config = config_temp;

    s_action_menu = action_menu_open(&config);
    if (!s_action_menu) {
        action_menu_hierarchy_destroy(s_level, NULL, NULL);
        s_level = NULL;
        s_game = NULL;
        return;
    }
}
