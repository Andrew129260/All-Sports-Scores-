#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "pebble.h"
#include "../../image-cache.h"
#include "games-menu.h"
#include "../../data/app-options.h"
#include "../../data/display-time.h"
#include "../layers/progress-layer.h"
#include "../layers/error-layer.h"
#include "../layers/header.h"
#include "score-screen.h"
#include "../../data/models.h"
#include "../../data/comms.h"
#include "../../data/games-handler.h"
static Window *gamesWindow;
static StatusBarLayer *s_status_bar;
static HeaderLayer *s_header;
static MenuLayer *s_menu_layer;
static TextLayer *s_loading_text;
static ProgressLayer *s_loading_progress;

static ErrorLayer *s_error_layer;

// Native text layers for Favorites empty state and Network/Bluetooth errors
static TextLayer *s_empty_title_layer;
static TextLayer *s_empty_sub_layer;
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
static Layer *s_empty_star_layer;
static GPath *s_empty_star_path;
#endif

static int game_count;
static Game *games;
static Sport s_sport;
static int s_league_index = -1;
static GameCategory s_category = GameCategoryAll;
static bool refreshing;
static bool s_window_loaded = false;
static bool s_known_empty_favorites = false;
static HeaderData s_header_data;

static MenuIndex s_saved_scroll_pos = {0, 0};

// Favorites keep their existing phone-side ranking. Only the menu presentation
// is grouped, so tapping a row still opens the original Game in s_games.
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    #define MAX_FAVORITE_MENU_GAMES 150
#else
    #define MAX_FAVORITE_MENU_GAMES 50
#endif
#define MAX_FAVORITE_SECTIONS 11

typedef struct {
    Sport sport;
    uint16_t start;
    uint16_t count;
} FavoriteSection;

static FavoriteSection s_favorite_sections[MAX_FAVORITE_SECTIONS];
static uint16_t s_favorite_game_indices[MAX_FAVORITE_MENU_GAMES];
static uint16_t s_favorite_section_count = 0;

static AppTimer *s_push_timer = NULL;
static Game *s_pending_game = NULL;

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
static bool s_error_touch_subscribed = false;
static bool s_touch_active = false;
static int16_t s_touch_start_x = 0;
static int16_t s_touch_start_y = 0;
#endif


// =========================================================
// FORWARD DECLARATIONS
// =========================================================

static void on_games_error(AppError error);
static void refresh_games(Sport sport, bool force_refresh);
static void error_click_config_provider(void *context);

static void rebuild_favorite_sections(void) {
    s_favorite_section_count = 0;
    if (s_sport != Favorites || !games || game_count <= 0) return;

    uint16_t next_index = 0;
    // Explicitly group all supported sports, with unknown values last.
    for (int pass = SportNFL; pass <= SportMMA + 1; pass++) {
        Sport group = pass <= SportMMA ? (Sport)pass : Favorites;
        uint16_t first_index = next_index;

        for (int i = 0; i < game_count && next_index < MAX_FAVORITE_MENU_GAMES; i++) {
            Sport game_sport = games[i].sport;
            bool matches = pass <= SportMMA
                ? (game_sport == group)
                : (game_sport < SportNFL || game_sport > SportMMA);
            if (matches) s_favorite_game_indices[next_index++] = (uint16_t)i;
        }

        if (next_index != first_index &&
            s_favorite_section_count < MAX_FAVORITE_SECTIONS) {
            FavoriteSection *section = &s_favorite_sections[s_favorite_section_count++];
            section->sport = group;
            section->start = first_index;
            section->count = next_index - first_index;
        }
    }
}

static int game_index_for_menu_cell(const MenuIndex *index) {
    if (!index || !games || game_count <= 0) return -1;
    if (s_sport != Favorites) {
        return index->section == 0 && index->row < game_count
            ? index->row : -1;
    }
    if (index->section >= s_favorite_section_count) return -1;
    FavoriteSection *section = &s_favorite_sections[index->section];
    if (index->row >= section->count) return -1;
    int result = s_favorite_game_indices[section->start + index->row];
    return result < game_count ? result : -1;
}


// =========================================================
// ERROR / EMPTY SCREEN HELPERS
// =========================================================

static bool is_error_screen_active(void) {
    return (s_error_layer != NULL ||
            s_empty_title_layer != NULL ||
            s_empty_sub_layer != NULL);
}

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
static void error_touch_handler(const TouchEvent *event, void *context) {
    if (!event ||
        event->non_navigational ||
        !s_window_loaded ||
        !gamesWindow) {
        return;
    }

    if (event->type == TouchEvent_Touchdown) {
        s_touch_active = true;
        s_touch_start_x = event->x;
        s_touch_start_y = event->y;
        return;
    }

    if (event->type != TouchEvent_Liftoff || !s_touch_active) {
        return;
    }

    s_touch_active = false;

    int16_t dx = event->x - s_touch_start_x;
    int16_t dy = event->y - s_touch_start_y;

    // Swiped Left-to-Right (Positive X) -> Go Back
    if (dx > 40 && abs(dx) > abs(dy)) {
        window_stack_pop(true);
        return;
    }

    // Short tap anywhere on the error/empty screen -> Retry
    if (abs(dx) < 15 && abs(dy) < 15 && !refreshing) {
        vibes_short_pulse();
        refresh_games(s_sport, true);
    }
}
#endif

static void enable_error_touch(void) {
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (!s_window_loaded || !gamesWindow ||
        window_stack_get_top_window() != gamesWindow) {
        return;
    }

    if (touch_service_is_enabled() && !s_error_touch_subscribed) {
        s_touch_active = false;
        app_touch_navigation_enable(false);
        touch_service_subscribe(error_touch_handler, NULL);
        s_error_touch_subscribed = true;
    }
#endif
}

static void disable_error_touch(void) {
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (s_error_touch_subscribed) {
        touch_service_unsubscribe();
        s_error_touch_subscribed = false;
        app_touch_navigation_enable(true);
    }
    s_touch_active = false;
#endif
}

static void error_select_click_handler(ClickRecognizerRef recognizer, void *context) {
    if (!refreshing && s_window_loaded) {
        refresh_games(s_sport, true);
    }
}

static void error_click_config_provider(void *context) {
    window_single_click_subscribe(BUTTON_ID_SELECT, error_select_click_handler);
}

static void create_native_status_screen(
    Layer *window_layer,
    const char *title_text,
    const char *sub_text,
    int sub_height
) {
    GRect bounds = layer_get_bounds(window_layer);

#if defined(PBL_ROUND)
    int top_y = STATUS_BAR_LAYER_HEIGHT;
#else
    int top_y = s_header
        ? layer_get_bounds((Layer *)s_header).size.h
        : STATUS_BAR_LAYER_HEIGHT;
#endif

    int horz_pad = PBL_IF_ROUND_ELSE(24, 8);
    int usable_h = bounds.size.h - top_y;
    int title_h = 24;
    int total_h = title_h + 4 + sub_height;
    int start_y = top_y + (usable_h - total_h) / 2;

    if (start_y < top_y + 4) {
        start_y = top_y + 4;
    }

    GRect title_bounds = GRect(
        horz_pad,
        start_y,
        bounds.size.w - (horz_pad * 2),
        title_h
    );

    s_empty_title_layer = text_layer_create(title_bounds);

    if (s_empty_title_layer) {
        text_layer_set_font(s_empty_title_layer, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD));
        text_layer_set_text_alignment(s_empty_title_layer, GTextAlignmentCenter);
        text_layer_set_background_color(s_empty_title_layer, GColorClear);
        text_layer_set_text_color(s_empty_title_layer, GColorBlack);
        text_layer_set_text(s_empty_title_layer, title_text);
        layer_add_child(window_layer, text_layer_get_layer(s_empty_title_layer));
    }

    GRect sub_bounds = GRect(
        horz_pad,
        start_y + title_h + 4,
        bounds.size.w - (horz_pad * 2),
        sub_height
    );

    s_empty_sub_layer = text_layer_create(sub_bounds);

    if (s_empty_sub_layer) {
        text_layer_set_font(s_empty_sub_layer, fonts_get_system_font(FONT_KEY_GOTHIC_14));
        text_layer_set_text_alignment(s_empty_sub_layer, GTextAlignmentCenter);
        text_layer_set_overflow_mode(s_empty_sub_layer, GTextOverflowModeWordWrap);
        text_layer_set_background_color(s_empty_sub_layer, GColorClear);
        text_layer_set_text_color(s_empty_sub_layer, PBL_IF_COLOR_ELSE(GColorDarkGray, GColorBlack));
        text_layer_set_text(s_empty_sub_layer, sub_text);
        layer_add_child(window_layer, text_layer_get_layer(s_empty_sub_layer));
    }
}


#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
// A larger version of the score screen's star, with no extra bitmap resource.
static const GPoint s_empty_star_points[] = {
    {0, -16}, {4, -4}, {16, -4}, {6, 4}, {10, 16},
    {0, 8}, {-10, 16}, {-6, 4}, {-16, -4}, {-4, -4}
};
static const GPathInfo s_empty_star_info = {
    .num_points = 10,
    .points = (GPoint *)s_empty_star_points
};

static void empty_star_draw(Layer *layer, GContext *ctx) {
    if (!s_empty_star_path) return;
    GRect bounds = layer_get_bounds(layer);
    gpath_move_to(s_empty_star_path, GPoint(bounds.size.w / 2, bounds.size.h / 2));
    graphics_context_set_fill_color(ctx, GColorChromeYellow);
    gpath_draw_filled(ctx, s_empty_star_path);
    graphics_context_set_stroke_color(ctx, GColorBlack);
    graphics_context_set_stroke_width(ctx, 1);
    gpath_draw_outline(ctx, s_empty_star_path);
}

// Keep the whole block in a safe central rectangle on Gabbro. Measure
// wrapped text before allocating layers; never change the shared error UI.
static bool create_large_empty_favorites(Layer *window_layer) {
    const char *title = "No Favorites";
    const char *body = "Open a game\nand tap the star\nto follow a team.";
    GRect bounds = layer_get_bounds(window_layer);
    int top, bottom, width;
#if defined(PBL_PLATFORM_GABBRO)
    top = 44;
    if (top < STATUS_BAR_LAYER_HEIGHT + 4) top = STATUS_BAR_LAYER_HEIGHT + 4;
    bottom = bounds.size.h - 44;
    width = bounds.size.w - 92; // safe chord throughout y=44..216 at 260x260
#else
    top = (s_header ? layer_get_bounds((Layer *)s_header).size.h
                    : STATUS_BAR_LAYER_HEIGHT) + 4;
    bottom = bounds.size.h - 8;
    width = bounds.size.w - 16;
#endif
    if (width <= 0 || bottom <= top) return false;

    const int star_h = 36;
    const int gap = 4;
    const char *title_keys[] = {FONT_KEY_GOTHIC_28_BOLD, FONT_KEY_GOTHIC_24_BOLD};
    const char *body_keys[] = {FONT_KEY_GOTHIC_24, FONT_KEY_GOTHIC_18_BOLD};
    GFont title_font = NULL, body_font = NULL;
    int title_h = 0, body_h = 0, total_h = 0;
    for (int t = 0; t < 2 && !body_font; ++t) {
        GFont tf = fonts_get_system_font(title_keys[t]);
        GSize ts = graphics_text_layout_get_content_size(title, tf,
            GRect(0, 0, 512, 64), GTextOverflowModeWordWrap, GTextAlignmentLeft);
        if (ts.w + 4 > width) continue;
        for (int b = 0; b < 2; ++b) {
            GFont bf = fonts_get_system_font(body_keys[b]);
            GSize bs = graphics_text_layout_get_content_size(body, bf,
                GRect(0, 0, width, 200), GTextOverflowModeWordWrap, GTextAlignmentCenter);
            int th = ts.h + 6;
            int bh = bs.h + 6;
            int height = th + gap + star_h + gap + bh;
            if (ts.h > 0 && bs.h > 0 && height <= bottom - top) {
                title_font = tf;
                body_font = bf;
                title_h = th;
                body_h = bh;
                total_h = height;
                break;
            }
        }
    }
    if (!body_font) return false;

    int x = (bounds.size.w - width) / 2;
    int y = top + (bottom - top - total_h) / 2;
    GRect title_frame = GRect(x, y, width, title_h);
    GRect star_frame = GRect(x, y + title_h + gap, width, star_h);
    GRect body_frame = GRect(x, y + title_h + gap + star_h + gap, width, body_h);
    TextLayer *title_layer = text_layer_create(title_frame);
    TextLayer *body_layer = text_layer_create(body_frame);
    Layer *star_layer = layer_create(star_frame);
    GPath *star_path = gpath_create(&s_empty_star_info);
    if (!title_layer || !body_layer || !star_layer || !star_path) {
        if (title_layer) text_layer_destroy(title_layer);
        if (body_layer) text_layer_destroy(body_layer);
        if (star_layer) layer_destroy(star_layer);
        if (star_path) gpath_destroy(star_path);
        return false;
    }

    text_layer_set_font(title_layer, title_font);
    text_layer_set_text_alignment(title_layer, GTextAlignmentCenter);
    text_layer_set_background_color(title_layer, GColorClear);
    text_layer_set_text_color(title_layer, GColorBlack);
    text_layer_set_text(title_layer, title);
    text_layer_set_font(body_layer, body_font);
    text_layer_set_text_alignment(body_layer, GTextAlignmentCenter);
    text_layer_set_overflow_mode(body_layer, GTextOverflowModeWordWrap);
    text_layer_set_background_color(body_layer, GColorClear);
    text_layer_set_text_color(body_layer, GColorBlack);
    text_layer_set_text(body_layer, body);

    s_empty_title_layer = title_layer;
    s_empty_sub_layer = body_layer;
    s_empty_star_layer = star_layer;
    s_empty_star_path = star_path;
    layer_set_update_proc(star_layer, empty_star_draw);
    layer_add_child(window_layer, text_layer_get_layer(title_layer));
    layer_add_child(window_layer, star_layer);
    layer_add_child(window_layer, text_layer_get_layer(body_layer));
#if defined(PBL_PLATFORM_GABBRO)
    // TextLayer must be attached before enabling screen-aware flow.
    text_layer_enable_screen_text_flow_and_paging(body_layer, 4);
#endif
    return true;
}
#endif

// =========================================================
// TEMPORARY UI CLEANUP
// =========================================================

static void clear_temporary_ui(void) {
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (s_empty_star_layer) {
        layer_remove_from_parent(s_empty_star_layer);
        layer_destroy(s_empty_star_layer);
        s_empty_star_layer = NULL;
    }
    if (s_empty_star_path) {
        gpath_destroy(s_empty_star_path);
        s_empty_star_path = NULL;
    }
#endif
    if (s_error_layer) {
        layer_remove_from_parent((Layer *)s_error_layer);
        error_layer_destroy(s_error_layer);
        s_error_layer = NULL;
    }

    if (s_empty_title_layer) {
        layer_remove_from_parent(text_layer_get_layer(s_empty_title_layer));
        text_layer_destroy(s_empty_title_layer);
        s_empty_title_layer = NULL;
    }

    if (s_empty_sub_layer) {
        layer_remove_from_parent(text_layer_get_layer(s_empty_sub_layer));
        text_layer_destroy(s_empty_sub_layer);
        s_empty_sub_layer = NULL;
    }

    if (s_loading_text) {
        layer_remove_from_parent(text_layer_get_layer(s_loading_text));
        text_layer_destroy(s_loading_text);
        s_loading_text = NULL;
    }

    if (s_loading_progress) {
        layer_remove_from_parent((Layer *)s_loading_progress);
        progress_layer_destroy(s_loading_progress);
        s_loading_progress = NULL;
    }
}


// =========================================================
// GAME LOAD CALLBACKS
// =========================================================

static void on_games_loaded(int loaded_game_count, Game *loaded_games) {
    if (!s_window_loaded || !gamesWindow) return;

    if (loaded_game_count == 0) {
        on_games_error(NoGames);
        return;
    }

    if (loaded_game_count < 0 || !loaded_games) {
        on_games_error(NetworkError);
        return;
    }

    game_count = loaded_game_count;
    games = loaded_games;
    refreshing = false;
    rebuild_favorite_sections();

    APP_LOG(APP_LOG_LEVEL_INFO, "Loaded %d games; favorites sections=%u; heap=%u",
            game_count, (unsigned)s_favorite_section_count, (unsigned)heap_bytes_free());

    disable_error_touch();
    clear_temporary_ui();
    APP_LOG(APP_LOG_LEVEL_DEBUG, "Loading UI cleared; reloading game menu");

    if (s_menu_layer != NULL) {
        // Unhide the menu layer and restore MenuLayer button control.
        layer_set_hidden(menu_layer_get_layer(s_menu_layer), false);
        menu_layer_reload_data(s_menu_layer);

        // Restore the saved position after the new game list is loaded.
        MenuIndex restore_index = s_saved_scroll_pos;
        if (s_sport == Favorites && s_favorite_section_count > 0) {
            if (restore_index.section >= s_favorite_section_count) {
                restore_index.section = s_favorite_section_count - 1;
            }
            uint16_t rows = s_favorite_sections[restore_index.section].count;
            if (restore_index.row >= rows) restore_index.row = rows - 1;
        } else {
            restore_index.section = 0;
            if (restore_index.row >= (uint16_t)game_count) {
                restore_index.row = (uint16_t)(game_count - 1);
            }
        }

        menu_layer_set_selected_index(
            s_menu_layer,
            restore_index,
            MenuRowAlignCenter,
            false
        );

        menu_layer_set_click_config_onto_window(s_menu_layer, gamesWindow);
    }
    APP_LOG(APP_LOG_LEVEL_DEBUG, "Game menu reload complete");
}


static void on_games_error(AppError error) {
    if (!s_window_loaded || !gamesWindow) return;

    game_count = 0;
    games = NULL;
    s_favorite_section_count = 0;
    refreshing = false;

    APP_LOG(APP_LOG_LEVEL_INFO, "Games returned error=%d; clearing loading UI", (int)error);

    clear_temporary_ui();

    Layer *window_layer = window_get_root_layer(gamesWindow);
    if (!window_layer) return;

    // Use layer_get_bounds so origin.x is always 0 even during push animations!
    GRect bounds = layer_get_bounds(window_layer);

    if (error == NoGames && s_sport == Favorites &&
        s_category != GameCategoryAll) {
        const char *empty_title = s_category == GameCategoryLive
            ? "No Live Games" : s_category == GameCategoryUpcoming
                ? "No Upcoming Games" : "No Finished Games";
        create_native_status_screen(window_layer, empty_title,
            "No matching favorite games in this time window", 70);
    } else if (error == NoGames && s_sport == Favorites) {
        // Larger touch-model instructions; retain the existing fallback.
        bool handled = false;
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
        handled = create_large_empty_favorites(window_layer);
#endif
        if (!handled) {
            create_native_status_screen(
                window_layer,
                "No Favorites",
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
                "Add teams by tapping the star to follow and see active games",
#else
                "Add teams to see active games",
#endif
                64
            );
        }
    } else if (error == NoGames) {
        // Standard league "No Games" screen via ErrorLayer
        GRect error_layer_bounds = GRect(
            PBL_IF_ROUND_ELSE(24, 8),
            bounds.size.h / 2 - PBL_IF_ROUND_ELSE(24, 36),
            bounds.size.w - PBL_IF_ROUND_ELSE(48, 16),
            75
        );

        s_error_layer = error_layer_create(error_layer_bounds);

        if (s_error_layer) {
            layer_add_child(window_layer, (Layer *)s_error_layer);
            error_layer_set_error(s_error_layer, error, s_sport);
        }
    } else {
        // Bluetooth disconnect, timeout, or ESPN network error
        create_native_status_screen(
            window_layer,
            "Network Error",
            #if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
            "Lost Bluetooth connection or poor mobile signal.\nTap or press Select to retry",
            #else
            "Lost Bluetooth connection or poor mobile signal.\nPress Select to retry",
            #endif
            84
        );
    }

    // Hide the empty menu and bind Select + Touch retry handlers
    if (s_menu_layer != NULL) {
        layer_set_hidden(menu_layer_get_layer(s_menu_layer), true);
        menu_layer_reload_data(s_menu_layer);
    }

    window_set_click_config_provider(gamesWindow, error_click_config_provider);
    enable_error_touch();
}


// =========================================================
// MENU SCROLL POSITION
// =========================================================

static void save_menu_scroll_position(void) {
    if (!s_menu_layer) return;

    s_saved_scroll_pos = menu_layer_get_selected_index(s_menu_layer);
    if (s_sport != Favorites) s_saved_scroll_pos.section = 0;
}


// =========================================================
// REFRESH
// =========================================================

static void refresh_games(Sport sport, bool force_refresh) {
    if (!gamesWindow) return;

    // Preserve the current selection before clearing the game list.
    save_menu_scroll_position();

    disable_error_touch();

    // Cancel any pending score-screen navigation before starting a refresh.
    if (s_push_timer) {
        app_timer_cancel(s_push_timer);
        s_push_timer = NULL;
    }

    s_pending_game = NULL;
    refreshing = true;
    game_count = 0;
    games = NULL;
    s_favorite_section_count = 0;

    if (s_menu_layer != NULL) {
        layer_set_hidden(menu_layer_get_layer(s_menu_layer), true);
        menu_layer_reload_data(s_menu_layer);
    }

    window_set_click_config_provider(gamesWindow, error_click_config_provider);

    clear_temporary_ui();

    Layer *window_layer = window_get_root_layer(gamesWindow);

    if (!window_layer) {
        refreshing = false;
        return;
    }

    GRect bounds = layer_get_bounds(window_layer);
    GRect loading_section_bounds = bounds;

    loading_section_bounds.origin.y += bounds.size.h / 2 - 16;
    loading_section_bounds.origin.x += PBL_IF_ROUND_ELSE(32, 16);
    loading_section_bounds.size.w -= PBL_IF_ROUND_ELSE(64, 32);
    loading_section_bounds.size.h = 28;

    if (!s_loading_progress) {
        GRect loading_bar_bounds = loading_section_bounds;
        loading_bar_bounds.size.h = 4;
        s_loading_progress = progress_layer_create(loading_bar_bounds);

        if (s_loading_progress) {
            progress_layer_set_background_color(s_loading_progress, GColorVeryLightBlue);
            progress_layer_set_foreground_color(s_loading_progress, GColorDukeBlue);
            progress_layer_set_corner_radius(s_loading_progress, 2);
            layer_add_child(window_layer, (Layer *)s_loading_progress);
        }
    }

    if (!s_loading_text) {
        GRect loading_text_bounds = loading_section_bounds;
        loading_text_bounds.origin.y += 4;
        loading_text_bounds.size.h = 24;

        s_loading_text = text_layer_create(loading_text_bounds);

        if (s_loading_text) {
            text_layer_set_font(s_loading_text, fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD));
            text_layer_set_text_alignment(s_loading_text, GTextAlignmentCenter);

            if (s_sport == Favorites) {
                text_layer_set_text(s_loading_text, "Loading favorites");
            } else {
                text_layer_set_text(s_loading_text, "Loading games");
            }

            layer_add_child(window_layer, text_layer_get_layer(s_loading_text));
        }
    }

    handle_request_games(sport, s_league_index, s_category, on_games_loaded,
                         on_games_error, force_refresh);
}


// =========================================================
// HEADER REFRESH (FOR WINDOW REUSE)
// =========================================================

static void refresh_header_ui(Window *window) {
#if !defined(PBL_ROUND)
    if (!window) return;
    Layer *window_layer = window_get_root_layer(window);
    if (!window_layer) return;

    if (s_header) {
        layer_remove_from_parent((Layer *)s_header);
        layer_destroy((Layer *)s_header);
        s_header = NULL;
    }

    GRect bounds = layer_get_bounds(window_layer);
    s_header_data.title = sport_get_name(s_sport);
    s_header_data.info = NULL;
    s_header_data.under_status_bar = true;
    s_header_data.icon = image_cache_get_sport_icon(s_sport);

    s_header = create_header_layer(bounds, s_header_data);
    if (s_header) {
        layer_add_child(window_layer, (Layer *)s_header);
        if (s_status_bar) {
            layer_add_child(window_layer, status_bar_layer_get_layer(s_status_bar));
        }
    }
#endif
}


// =========================================================
// MENU CALLBACKS
// =========================================================

static uint16_t menu_get_num_sections_callback(MenuLayer *menu_layer, void *data) {
    return s_sport == Favorites && !refreshing && s_favorite_section_count > 0
        ? s_favorite_section_count : 1;
}

static uint16_t menu_get_num_rows_callback(MenuLayer *menu_layer, uint16_t section_index, void *data) {
    if (refreshing) return 0;
    if (s_sport == Favorites) {
        return section_index < s_favorite_section_count
            ? s_favorite_sections[section_index].count : 0;
    }
    return section_index == 0 ? game_count : 0;
}

static int16_t menu_get_row_height_callback(MenuLayer *menu_layer, MenuIndex *cell_index, void *callback_context) {
    if (app_large_text()) return PBL_IF_ROUND_ELSE(92, 88);
    return PBL_IF_ROUND_ELSE(66, 58);
}

static int16_t menu_get_header_height_callback(MenuLayer *menu_layer, uint16_t section_index, void *data) {
    if (s_sport == Favorites && s_favorite_section_count > 0) {
        return PBL_IF_ROUND_ELSE(36, 24);
    }
    return PBL_IF_ROUND_ELSE(40, 0);
}

static void menu_draw_header_callback(GContext *ctx, const Layer *cell_layer, uint16_t section_index, void *data) {
    if (s_sport == Favorites && section_index < s_favorite_section_count) {
        GRect bounds = layer_get_bounds(cell_layer);
        Sport group = s_favorite_sections[section_index].sport;
        const char *title = group == SportMLS ? "Soccer" :
                            group == SportNFL ? "Football" :
                            group == SportNBA ? "Basketball" :
                            group == Favorites ? "Other" : sport_get_name(group);

        // Neutral black divider: selection blue belongs to game rows only.
        // Keep the sport heading centered on both round and rectangular watches.
        graphics_context_set_fill_color(ctx, GColorBlack);
        graphics_fill_rect(ctx, bounds, 0, GCornerNone);
        graphics_context_set_text_color(ctx, GColorWhite);
        graphics_draw_text(ctx, title,
            fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
            GRect(0, PBL_IF_ROUND_ELSE(5, 1), bounds.size.w, bounds.size.h - 1),
            GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
        return;
    }
#if defined(PBL_ROUND)
    GRect bounds = layer_get_bounds(cell_layer);
    graphics_context_set_text_color(ctx, GColorDukeBlue);

    GBitmap *icon = image_cache_get_sport_icon(s_sport);

    if (icon) {
        graphics_context_set_fill_color(ctx, GColorWhite);
        graphics_fill_circle(ctx, GPoint(bounds.size.w / 2 - 37, 22), 11);
        graphics_context_set_compositing_mode(ctx, GCompOpSet);
        graphics_draw_bitmap_in_rect(ctx, icon, GRect(bounds.size.w / 2 - 45, 14, 16, 16));
    }

    GRect text_bounds = bounds;
    text_bounds.origin.x += 10;
    text_bounds.origin.y += 6;

    const char *title = (s_sport == Favorites) ? "Favorites" : sport_get_name(s_sport);

    graphics_draw_text(
        ctx,
        title,
        fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
        text_bounds,
        GTextOverflowModeTrailingEllipsis,
        GTextAlignmentCenter,
        NULL
    );
#endif
}


// =========================================================
// GAME CELL DRAWING
// =========================================================

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
static bool can_draw_horizontal_upcoming(const Game *game) {
    if (s_category != GameCategoryUpcoming || !game) return false;
    if (!game->team1.name || !game->team1.name[0] || !game->team2.name || !game->team2.name[0]) return false;
    if ((game->team1.score && game->team1.score[0]) || (game->team2.score && game->team2.score[0])) return false;
    if (game->possession != None || display_text_equal(game->details,"LIVE") || display_text_equal(game->time,"LIVE")) return false;
    const char *time = game->time ? game->time : "";
    const char *details = game->details ? game->details : "";
    return !game->team1.winner && !game->team2.winner &&
           !display_text_equal(time,"Final") && !display_text_equal(time,"FT") &&
           !display_text_equal(details,"Final") && !display_text_equal(details,"FT") &&
           strncmp(time,"Final/",6)!=0 && strncmp(time,"Final ",6)!=0 &&
           strncmp(details,"Final/",6)!=0 && strncmp(details,"Final ",6)!=0;
}
static int row_text_width(const char *text, GFont font) {
    if (!text || !text[0]) return 0;
    return graphics_text_layout_get_content_size(text,font,GRect(0,0,2048,60),GTextOverflowModeTrailingEllipsis,GTextAlignmentLeft).w + 2;
}
// Each line allocates the measured score/time width, leaving the rest for
// the team/date. Keep a gap for the possession indicator in stacked rows.
static bool choose_pair(const char *a,const char *b,int width,int gap,
                        const char *const *left_keys,const char *const *right_keys,int count,
                        GFont *left,GFont *right,int *right_width,int *left_width) {
    for(int i=0;i<count;++i) {
        *left=fonts_get_system_font(left_keys[i]); *right=fonts_get_system_font(right_keys[i]);
        *right_width=row_text_width(b,*right);
        *left_width=width-*right_width-gap;
        if(row_text_width(a,*left)<=*left_width) return true;
    }
    return false;
}
static void draw_pair(GContext *ctx,const char *a,const char *b,GFont left,GFont right,
                      int pad,int width,int y,int h,int left_w,int right_w) {
    if(a[0] && left_w>0) graphics_draw_text(ctx,a,left,GRect(pad,y,left_w,h),GTextOverflowModeTrailingEllipsis,GTextAlignmentLeft,NULL);
    if(b[0] && right_w>0) graphics_draw_text(ctx,b,right,GRect(pad+width-right_w,y,right_w,h),GTextOverflowModeTrailingEllipsis,GTextAlignmentRight,NULL);
}
static bool try_draw_horizontal_upcoming(GContext *ctx,const Layer *cell,bool selected,const Game *game,const char *time) {
    if(!can_draw_horizontal_upcoming(game)) return false;
    const char *details=game->details?game->details:"";
    char matchup[64];
    int n=snprintf(matchup,sizeof(matchup),"%s vs %s",game->team1.name,game->team2.name);
    if(n<0 || (size_t)n>=sizeof(matchup)) return false;
    GRect b=layer_get_bounds(cell);
    int pad=PBL_IF_ROUND_ELSE(32,16), width=b.size.w-2*pad;
    if(width<60) return false;
    bool large=app_large_text();
    const char *match_keys[]={FONT_KEY_GOTHIC_28_BOLD,FONT_KEY_GOTHIC_24_BOLD,FONT_KEY_GOTHIC_18_BOLD};
    GFont match=NULL; int match_h=28;
    for(int i=large?0:1;i<3;++i) {
        GFont f=fonts_get_system_font(match_keys[i]);
        if(row_text_width(matchup,f)<=width) { match=f; match_h=i==0?34:i==1?28:22; break; }
    }
    if(!match) return false;
    const char *left[]={FONT_KEY_GOTHIC_24,FONT_KEY_GOTHIC_18,FONT_KEY_GOTHIC_14};
    const char *right[]={FONT_KEY_GOTHIC_24_BOLD,FONT_KEY_GOTHIC_18_BOLD,FONT_KEY_GOTHIC_14_BOLD};
    GFont lf,rf; int rw,lw;
    int gap=details[0]&&time[0]?8:0;
    // Round bottom rows need a narrower chord than their matchup line.
    int status_pad=PBL_IF_ROUND_ELSE(48,16);
    int status_width=b.size.w-2*status_pad;
    if(status_width<60 || !choose_pair(details,time,status_width,gap,left+(large?0:1),right+(large?0:1),large?3:2,&lf,&rf,&rw,&lw)) return false;
    // Preserve the visually approved compact Emery row positions.
    int y=large?(b.size.h-62)/2:2+(b.size.h-58)/2;
    int bottom_y=large?y+36:30+(b.size.h-58)/2;
    int bottom_h=large?30:24;
    if(!large && match_h==22) y+=4;
    graphics_context_set_text_color(ctx,selected?GColorWhite:GColorBlack);
    graphics_draw_text(ctx,matchup,match,GRect(pad,y,width,match_h),GTextOverflowModeTrailingEllipsis,GTextAlignmentLeft,NULL);
    draw_pair(ctx,details,time,lf,rf,status_pad,status_width,bottom_y,bottom_h,lw,rw);
    return true;
}
static void draw_scaled_stacked(GContext *ctx,const Layer *cell,bool selected,const Game *g,const char *time) {
    GRect b=layer_get_bounds(cell);
    bool large=app_large_text();
    int pad=PBL_IF_ROUND_ELSE(32,16), width=b.size.w-2*pad;
    if (width<40) return;
    const char *names[]={g->team1.name?g->team1.name:"",g->team2.name?g->team2.name:""};
    const char *scores[]={g->team1.score?g->team1.score:"",g->team2.score?g->team2.score:""};
    const bool possession[]={g->possession==Team1,g->possession==Team2};
    const char *keys[]={FONT_KEY_GOTHIC_24_BOLD,FONT_KEY_GOTHIC_18_BOLD,FONT_KEY_GOTHIC_14_BOLD};
    GFont font=NULL;
    int rw[2],lw[2],name_w[2];
    // Fit both teams at the same font tier before drawing either line.
    for (int tier=large?0:1;tier<3;++tier) {
        font=fonts_get_system_font(keys[tier]);
        bool fits=true;
        for (int i=0;i<2;++i) {
            int gap=possession[i]?12:8;
            rw[i]=row_text_width(scores[i],font);
            lw[i]=width-rw[i]-gap;
            name_w[i]=row_text_width(names[i],font);
            if (name_w[i]>lw[i] || lw[i]<0) fits=false;
        }
        if (fits) break;
    }
    graphics_context_set_text_color(ctx,selected?GColorWhite:GColorBlack);
    graphics_context_set_fill_color(ctx,selected?GColorWhite:GColorBlack);
    int top=large?4:(b.size.h-58)/2;
    int pitch=large?28:18;
    for (int i=0;i<2;++i) {
        int gap=possession[i]?12:8;
        // Exceptional long strings: protect the score and ellipsize the name.
        int max_score=width-gap-20;
        if(rw[i]>max_score) rw[i]=max_score;
        lw[i]=width-rw[i]-gap;
        int y=top+pitch*i;
        draw_pair(ctx,names[i],scores[i],font,font,pad,width,y,large?28:18,lw[i],rw[i]);
        if(possession[i]) {
            int name_end=name_w[i]<lw[i]?name_w[i]:lw[i];
            graphics_fill_circle(ctx,GPoint(pad+name_end+4,y+(large?15:12)),2);
        }
    }
    const char *details=g->details?g->details:"";
    const char *left[]={FONT_KEY_GOTHIC_18,FONT_KEY_GOTHIC_14};
    const char *right[]={FONT_KEY_GOTHIC_18_BOLD,FONT_KEY_GOTHIC_14_BOLD};
    GFont l,r; int status_rw,status_lw;
    int gap=details[0]&&time[0]?8:0;
    // Extra inset on the lower line of the round display; verify while scrolling.
    int status_pad=PBL_IF_ROUND_ELSE(48,16);
    int status_width=b.size.w-2*status_pad;
    if (status_width<=20) return;
    if(!choose_pair(details,time,status_width,gap,left,right,2,&l,&r,&status_rw,&status_lw)) {
        if(status_rw>status_width/2)status_rw=status_width/2;
        status_lw=status_width-status_rw-gap;
    }
    draw_pair(ctx,details,time,l,r,status_pad,status_width,large?62:top+36,large?24:22,status_lw,status_rw);
}
#endif

static void menu_cell_game_large_draw(GContext *ctx, const Layer *cell_layer, bool selected, const Game *game) {
    const char *details = game->details ? game->details : "";
    const char *raw_time = game->time ? game->time : "";
    char clock_buffer[6];
    const char *time_str = display_text_equal(details,"LIVE") ? raw_time :
        format_clock_time_string(raw_time,clock_buffer,sizeof(clock_buffer),clock_is_24h_style());
    if (display_text_equal(details,"LIVE") && display_text_equal(raw_time,"LIVE")) time_str="";
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (try_draw_horizontal_upcoming(ctx,cell_layer,selected,game,time_str)) return;
    draw_scaled_stacked(ctx,cell_layer,selected,game,time_str);
#else
    GFont font_bold = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
    GFont font_regular = fonts_get_system_font(FONT_KEY_GOTHIC_14);

    GRect cell_bounds = layer_get_bounds(cell_layer);
    graphics_context_set_text_color(ctx, selected ? GColorWhite : GColorBlack);

    int horz_padding = PBL_IF_ROUND_ELSE(24, 16);
    int right_padding = PBL_IF_ROUND_ELSE(32, 16);
    int vert_padding = PBL_IF_ROUND_ELSE(4, 0);
    int screen_w = cell_bounds.size.w;

    // Reserve 16 px across name/score so text rectangles never overlap and the
    // possession dot has clearance from both edges.
    int avail_w = screen_w - horz_padding - right_padding - 16;
    if (avail_w < 60) avail_w = 60;
    int name_width = (avail_w * 45) / 100;
    int score_width = avail_w - name_width;

    const char *t1_name = game->team1.name ? game->team1.name : "";
    const char *t2_name = game->team2.name ? game->team2.name : "";
    const char *t1_score = game->team1.score ? game->team1.score : "";
    const char *t2_score = game->team2.score ? game->team2.score : "";
    GRect team_1_name_bounds = GRect(horz_padding, vert_padding, name_width, 18);
    graphics_draw_text(ctx, t1_name, font_bold, team_1_name_bounds, GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);

    GRect team_2_name_bounds = GRect(horz_padding, vert_padding + 18, name_width, 18);
    graphics_draw_text(ctx, t2_name, font_bold, team_2_name_bounds, GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);

    GRect team_1_score_bounds = GRect(screen_w - right_padding - score_width - 8, vert_padding, score_width, 18);
    graphics_draw_text(ctx, t1_score, font_bold, team_1_score_bounds, GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);

    GRect team_2_score_bounds = GRect(screen_w - right_padding - score_width - 8, vert_padding + 18, score_width, 18);
    graphics_draw_text(ctx, t2_score, font_bold, team_2_score_bounds, GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);

    GRect details_bounds = GRect(horz_padding, vert_padding + 36, (screen_w / 2) - horz_padding, 14);
    graphics_draw_text(ctx, details, font_regular, details_bounds, GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);

    GRect time_bounds = GRect(screen_w / 2, vert_padding + 36, (screen_w / 2) - right_padding, 14);
    graphics_draw_text(ctx, time_str, font_regular, time_bounds, GTextOverflowModeTrailingEllipsis, GTextAlignmentRight, NULL);

    graphics_context_set_fill_color(ctx, selected ? GColorWhite : GColorBlack);

    if (game->possession == Team1) {
        graphics_fill_circle(ctx, GPoint(horz_padding + name_width + 4, vert_padding + 12), 2);
    } else if (game->possession == Team2) {
        graphics_fill_circle(ctx, GPoint(horz_padding + name_width + 4, vert_padding + 30), 2);
    }
#endif
}

static void menu_draw_row_callback(GContext *ctx, const Layer *cell_layer, MenuIndex *cell_index, void *data) {
    if (s_menu_layer == NULL) return;
    int game_index = game_index_for_menu_cell(cell_index);
    if (game_index < 0) return;

    bool selected = menu_cell_layer_is_highlighted(cell_layer);
    menu_cell_game_large_draw(ctx, cell_layer, selected, &games[game_index]);
}


// =========================================================
// SCORE SCREEN NAVIGATION
// =========================================================

static void push_score_screen_callback(void *data) {
    s_push_timer = NULL;

    if (s_window_loaded &&
        gamesWindow != NULL &&
        window_stack_get_top_window() == gamesWindow &&
        games != NULL &&
        s_pending_game != NULL) {
        show_score_screen(s_pending_game);
    }
}

static void menu_select_callback(MenuLayer *menu_layer, MenuIndex *cell_index, void *callback_context) {
    int game_index = game_index_for_menu_cell(cell_index);
    if (game_index >= 0) {
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
        menu_layer_set_selected_index(menu_layer, *cell_index,
                                      MenuRowAlignCenter, false);
        layer_mark_dirty(menu_layer_get_layer(menu_layer));
#endif
        s_pending_game = &games[game_index];

        if (s_pending_game != NULL) {
            if (s_push_timer != NULL) {
                app_timer_cancel(s_push_timer);
                s_push_timer = NULL;
            }
            s_push_timer = app_timer_register(
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
                80,
#else
                100,
#endif
                push_score_screen_callback, NULL);
            if (!s_push_timer) {
                push_score_screen_callback(NULL);
            }
        }
    } else if (!refreshing) {
        refresh_games(s_sport, true);
    }
}

static void menu_selection_changed_callback(MenuLayer *menu_layer, MenuIndex new_index, MenuIndex old_index, void *callback_context) {
    // Scroll position tracked automatically by MenuLayer
}


// =========================================================
// MENU LAYER
// =========================================================

static void build_menu_layer(Window *window) {
    if (s_menu_layer) return;

    Layer *window_layer = window_get_root_layer(window);
    if (!window_layer) return;

    GRect menu_bounds = layer_get_bounds(window_layer);

#if defined(PBL_ROUND)
    menu_bounds.origin.y += STATUS_BAR_LAYER_HEIGHT;
    menu_bounds.size.h -= STATUS_BAR_LAYER_HEIGHT;
#else
    int header_height = s_header ? layer_get_bounds((Layer *)s_header).size.h : 0;
    menu_bounds.origin.y += header_height + 4;
    menu_bounds.size.h -= header_height + 4;
#endif

    s_menu_layer = menu_layer_create(menu_bounds);
    if (!s_menu_layer) return;

#if defined(PBL_ROUND)
    menu_layer_set_center_focused(s_menu_layer, false);
#endif

    menu_layer_set_callbacks(s_menu_layer, NULL, (MenuLayerCallbacks) {
        .get_num_sections = menu_get_num_sections_callback,
        .get_num_rows = menu_get_num_rows_callback,
        .get_cell_height = menu_get_row_height_callback,
        .get_header_height = menu_get_header_height_callback,
        .draw_header = menu_draw_header_callback,
        .draw_row = menu_draw_row_callback,
        .select_click = menu_select_callback,
        .selection_changed = menu_selection_changed_callback,
    });

    menu_layer_set_highlight_colors(s_menu_layer, GColorDukeBlue, GColorWhite);
    layer_add_child(window_layer, menu_layer_get_layer(s_menu_layer));

    if (refreshing || is_error_screen_active()) {
        layer_set_hidden(menu_layer_get_layer(s_menu_layer), true);
        window_set_click_config_provider(window, error_click_config_provider);
    } else {
        menu_layer_set_click_config_onto_window(s_menu_layer, window);
        if (game_count > 0) {
            menu_layer_reload_data(s_menu_layer);
            menu_layer_set_selected_index(s_menu_layer, s_saved_scroll_pos, MenuRowAlignCenter, false);
        }
    }
}

static void destroy_menu_layer(void) {
    if (s_menu_layer) {
        s_saved_scroll_pos = menu_layer_get_selected_index(s_menu_layer);
        layer_remove_from_parent(menu_layer_get_layer(s_menu_layer));
        menu_layer_destroy(s_menu_layer);
        s_menu_layer = NULL;
    }
}


// =========================================================
// WINDOW UI
// =========================================================

static void initialise_ui(Window *window) {
    Layer *window_layer = window_get_root_layer(window);
    if (!window_layer) return;

    s_window_loaded = true;

    s_status_bar = status_bar_layer_create();

    if (s_status_bar) {
        status_bar_layer_set_colors(s_status_bar, GColorDukeBlue, GColorWhite);
    }

#if !defined(PBL_ROUND)
    GRect bounds = layer_get_bounds(window_layer);
    s_header_data.title = sport_get_name(s_sport);
    s_header_data.info = NULL;
    s_header_data.under_status_bar = true;
    s_header_data.icon = image_cache_get_sport_icon(s_sport);

    s_header = create_header_layer(bounds, s_header_data);
    if (s_header) {
        layer_add_child(window_layer, (Layer *)s_header);
    }
#endif

    if (s_status_bar) {
        layer_add_child(window_layer, status_bar_layer_get_layer(s_status_bar));
    }

    build_menu_layer(window);
    if (s_known_empty_favorites) {
        on_games_error(NoGames);
    } else {
        refresh_games(s_sport, false);
    }
}

static void destroy_ui(Window *window) {
    disable_error_touch();
    s_window_loaded = false;

    if (s_push_timer) {
        app_timer_cancel(s_push_timer);
        s_push_timer = NULL;
    }

    s_pending_game = NULL;
    refreshing = false;
    game_count = 0;
    games = NULL;

    handle_clear_games();
    destroy_menu_layer();
    clear_temporary_ui();

    if (s_status_bar) {
        status_bar_layer_destroy(s_status_bar);
        s_status_bar = NULL;
    }

#if !defined(PBL_ROUND)
    if (s_header) {
        layer_destroy((Layer *)s_header);
        s_header = NULL;
    }
#endif
}


// =========================================================
// WINDOW EVENTS
// =========================================================

static void window_appear(Window *window) {
    if (s_loading_progress && refreshing) {
        progress_layer_set_hidden(s_loading_progress, false);
    }

    if (!refreshing && is_error_screen_active()) {
        enable_error_touch();
    }
}

static void window_disappear(Window *window) {
    disable_error_touch();

    if (s_loading_progress) {
        progress_layer_set_hidden(s_loading_progress, true);
    }
}

static void window_load(Window *window) {
    initialise_ui(window);
}

static void window_unload(Window *window) {
    destroy_ui(window);
}


// =========================================================
// PUBLIC WINDOW API
// =========================================================

static void show_games_menu_internal(Sport sport, int league_index,
                                     GameCategory category, bool known_empty) {
    bool league_changed = (s_sport != sport || s_league_index != league_index ||
                           s_category != category);

    if (league_changed) {
        s_saved_scroll_pos.section = 0;
        s_saved_scroll_pos.row = 0;
    }

    s_league_index = league_index;
    s_sport = sport;
    s_category = category;
    s_known_empty_favorites = known_empty;

    if (!gamesWindow) {
        gamesWindow = window_create();

        if (!gamesWindow) {
            APP_LOG(APP_LOG_LEVEL_ERROR, "Games window allocation failed");
            return;
        }

        window_set_window_handlers(gamesWindow, (WindowHandlers) {
            .load = window_load,
            .unload = window_unload,
            .appear = window_appear,
            .disappear = window_disappear
        });
    }

    if (window_stack_get_top_window() == gamesWindow) {
        if (s_window_loaded) {
            if (s_push_timer) {
                app_timer_cancel(s_push_timer);
                s_push_timer = NULL;
            }

            refresh_header_ui(gamesWindow);

            if (s_menu_layer && league_changed) {
                menu_layer_set_selected_index(
                    s_menu_layer,
                    s_saved_scroll_pos,
                    MenuRowAlignTop,
                    false
                );
            }

            if (s_known_empty_favorites) {
                handle_clear_games();
                on_games_error(NoGames);
            } else {
                refresh_games(s_sport, false);
            }
        }
        return;
    }

    if (window_stack_contains_window(gamesWindow)) {
        window_stack_remove(gamesWindow, false);
    }

    // Removing the old window can save its previous selection
    // during destruction. Reset again when changing leagues.
    if (league_changed) {
        s_saved_scroll_pos.section = 0;
        s_saved_scroll_pos.row = 0;
    }

    window_stack_push(gamesWindow, true);
}

void show_games_menu_with_category(Sport sport, int league_index,
                                   GameCategory category) {
    show_games_menu_internal(sport, league_index, category, false);
}

// Favorites keep their original direct route and unchanged game ordering.
void show_games_menu(Sport sport, int league_index) {
    show_games_menu_internal(sport, league_index, GameCategoryAll, false);
}

void show_games_menu_empty_favorites(void) {
    show_games_menu_internal(Favorites, -1, GameCategoryAll, true);
}

void hide_games_menu(void) {
    if (gamesWindow) {
        if (window_stack_contains_window(gamesWindow)) {
            window_stack_remove(gamesWindow, true);
        }
        window_destroy(gamesWindow);
        gamesWindow = NULL;
    }
}
