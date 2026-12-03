#include "pebble.h"
#include "../../data/app-options.h"
#include "large-menu-layout.h"
#include <stdio.h>
#include <stdint.h>
#include <time.h>
#include "game-category-menu.h"
#include "games-menu.h"
#include "../../image-cache.h"
#include "../layers/header.h"

#define DIVISION_PRELOAD_TIMEOUT_MS 75000

static Window *s_window;
static MenuLayer *s_menu;
static StatusBarLayer *s_status_bar;
static HeaderLayer *s_header;
static HeaderData s_header_data;
static Sport s_sport;
static int s_league_index;
static const char *s_league_name;
static bool s_loaded;
static bool s_loading;
static bool s_preload_failed;
static int32_t s_request_id = -1;
static int32_t s_next_request_id = 100000;
static char s_updated_text[32];
static AppTimer *s_timeout_timer;

// AppMessage integers may be serialized in 1, 2, or 4 bytes. Reading
// value->int32 unconditionally can consume bytes from the next tuple.
static int32_t read_preload_int(DictionaryIterator *iter, uint32_t key,
                                int32_t fallback) {
    if (!iter) return fallback;
    Tuple *tuple = dict_find(iter, key);
    if (!tuple) return fallback;

    if (tuple->type == TUPLE_INT) {
        switch (tuple->length) {
            case 1: return tuple->value->int8;
            case 2: return tuple->value->int16;
            case 4: return tuple->value->int32;
            default: return fallback;
        }
    }
    if (tuple->type == TUPLE_UINT) {
        switch (tuple->length) {
            case 1: return tuple->value->uint8;
            case 2: return tuple->value->uint16;
            case 4:
                return tuple->value->uint32 <= INT32_MAX
                    ? (int32_t)tuple->value->uint32 : fallback;
            default: return fallback;
        }
    }
    return fallback;
}

static const char *const s_titles[] = {
    "Live Games", "Upcoming Games", "Finished Games"
};

#if defined(PBL_PLATFORM_GABBRO)
// Cache one shared label width so all three category icons stay vertically
// aligned while the icon/label group is centered in Gabbro's 260px circle.
static int16_t s_gabbro_max_title_w;
#endif

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
static GFont s_large_category_font;
static int s_large_category_width;
static int s_large_category_height;
static AppTimer *s_nav_timer;
static int s_pending_category;

static void cancel_navigation(void) {
    if (s_nav_timer) {
        app_timer_cancel(s_nav_timer);
        s_nav_timer = NULL;
    }
}

static void open_pending_category(void *context) {
    s_nav_timer = NULL;
    if (s_loaded && s_window &&
        window_stack_get_top_window() == s_window) {
        show_games_menu_with_category(s_sport, s_league_index,
            (GameCategory)s_pending_category);
    }
}
#endif

static void cancel_preload_timeout(void) {
    if (s_timeout_timer) {
        app_timer_cancel(s_timeout_timer);
        s_timeout_timer = NULL;
    }
}

static void show_preload_error(void) {
    s_loading = false;
    s_preload_failed = true;
    s_request_id = -1;
    cancel_preload_timeout();
    snprintf(s_updated_text, sizeof(s_updated_text), "Network Error");
    if (s_menu) menu_layer_reload_data(s_menu);
}

static void preload_timeout(void *context) {
    s_timeout_timer = NULL;
    if (s_loading) {
        APP_LOG(APP_LOG_LEVEL_WARNING, "Division preload timed out");
        show_preload_error();
    }
}

static void start_preload(bool force_refresh) {
    s_loading = true;
    s_preload_failed = false;
    snprintf(s_updated_text, sizeof(s_updated_text), "Updating...");
    if (s_menu) menu_layer_reload_data(s_menu);

    if (s_next_request_id >= INT32_MAX - 1) s_next_request_id = 100000;
    s_request_id = ++s_next_request_id;

    DictionaryIterator *out = NULL;
    AppMessageResult result = app_message_outbox_begin(&out);
    if (result != APP_MSG_OK || !out) {
        show_preload_error();
        return;
    }

    Tuplet sport = TupletInteger(MESSAGE_KEY_PRELOAD_LEAGUE, s_sport);
    Tuplet league = TupletInteger(MESSAGE_KEY_LEAGUE_INDEX, s_league_index);
    Tuplet request = TupletInteger(MESSAGE_KEY_REQUEST_ID, s_request_id);
    Tuplet force = TupletInteger(MESSAGE_KEY_FORCE_REFRESH,
        force_refresh ? 1 : 0);
    if (dict_write_tuplet(out, &sport) != DICT_OK ||
        dict_write_tuplet(out, &league) != DICT_OK ||
        dict_write_tuplet(out, &request) != DICT_OK ||
        dict_write_tuplet(out, &force) != DICT_OK ||
        app_message_outbox_send() != APP_MSG_OK) {
        show_preload_error();
        return;
    }

    cancel_preload_timeout();
    s_timeout_timer = app_timer_register(DIVISION_PRELOAD_TIMEOUT_MS,
                                         preload_timeout, NULL);
    if (!s_timeout_timer) show_preload_error();
}

void handle_game_category_preload_result(DictionaryIterator *iter) {
    if (!iter || !s_loaded || !s_loading) return;
    int32_t request_id = read_preload_int(iter, MESSAGE_KEY_REQUEST_ID, -1);
    int32_t result = read_preload_int(iter, MESSAGE_KEY_PRELOAD_RESULT, -1);
    if (request_id != s_request_id || result < 0 || result > 3) return;

    if (result == 0) {
        show_preload_error();
        return;
    }

    if (result == 3 && s_sport == Favorites) {
        // No saved favorites: don't expose empty Live/Upcoming/Finished
        // folders. Reuse the pre-existing native "No Favorites" screen,
        // which includes guidance for starring teams.
        cancel_preload_timeout();
        s_loading = false;
        s_request_id = -1;
        show_games_menu_empty_favorites();
        // Remove the category window from the navigation stack as well:
        // Back from "No Favorites" must return to Sports, never reveal
        // three empty Favorites folders underneath.
        hide_game_category_menu();
        return;
    }

    cancel_preload_timeout();
    s_loading = false;
    s_preload_failed = false;
    s_request_id = -1;

    time_t fetched_at = (time_t)read_preload_int(
        iter, MESSAGE_KEY_PRELOAD_UPDATED_AT, 0);

    if (result == 2 || fetched_at <= 0) {
        snprintf(s_updated_text, sizeof(s_updated_text), "Partial Results");
    } else {
        struct tm *local = localtime(&fetched_at);
        if (local) {
            if (clock_is_24h_style()) {
                snprintf(s_updated_text, sizeof(s_updated_text),
                         "Updated %02d:%02d", local->tm_hour, local->tm_min);
            } else {
                int hour = local->tm_hour % 12;
                if (!hour) hour = 12;
                snprintf(s_updated_text, sizeof(s_updated_text),
                         "Updated %d:%02d%s", hour, local->tm_min,
                         local->tm_hour < 12 ? "am" : "pm");
            }
        } else {
            snprintf(s_updated_text, sizeof(s_updated_text), "Updated");
        }
    }
    if (s_menu) menu_layer_reload_data(s_menu);
}

void handle_game_category_preload_send_failed(DictionaryIterator *iter) {
    if (!iter || !s_loading) return;
    if (read_preload_int(iter, MESSAGE_KEY_REQUEST_ID, -1) == s_request_id) {
        show_preload_error();
    }
}

static void draw_icon(GContext *ctx, GPoint c, int category, bool selected) {
    GColor ink = GColorBlack;
#if defined(PBL_COLOR)
    if (!selected) {
        ink = category == GameCategoryLive ? GColorRed :
              category == GameCategoryUpcoming ? GColorDukeBlue : GColorGreen;
    }
#endif
    if (selected) ink = GColorWhite;
    graphics_context_set_stroke_color(ctx, ink);
    graphics_context_set_fill_color(ctx, ink);
    graphics_context_set_stroke_width(ctx, 2);

    if (category == GameCategoryLive) {
        // Broadcast/radio target: three distinct concentric circles.
        graphics_fill_circle(ctx, c, 2);
        graphics_draw_circle(ctx, c, 5);
        graphics_draw_circle(ctx, c, 8);
    } else if (category == GameCategoryUpcoming) {
        // Simple 16x16 calendar, drawn without bitmap allocations.
        graphics_draw_rect(ctx, GRect(c.x - 8, c.y - 6, 16, 14));
        graphics_draw_line(ctx, GPoint(c.x - 8, c.y - 2),
                           GPoint(c.x + 7, c.y - 2));
        graphics_draw_line(ctx, GPoint(c.x - 4, c.y - 9),
                           GPoint(c.x - 4, c.y - 5));
        graphics_draw_line(ctx, GPoint(c.x + 4, c.y - 9),
                           GPoint(c.x + 4, c.y - 5));
        graphics_fill_circle(ctx, GPoint(c.x - 3, c.y + 3), 1);
        graphics_fill_circle(ctx, GPoint(c.x + 3, c.y + 3), 1);
    } else {
        graphics_draw_circle(ctx, c, 8);
        graphics_draw_line(ctx, GPoint(c.x - 5, c.y),
                           GPoint(c.x - 1, c.y + 4));
        graphics_draw_line(ctx, GPoint(c.x - 1, c.y + 4),
                           GPoint(c.x + 5, c.y - 4));
    }
}

static uint16_t get_num_rows(MenuLayer *menu, uint16_t section, void *ctx) {
    // On first opening Favorites, the phone must confirm that at least one
    // team is saved. Don't flash empty folder rows before that confirmation.
    if (s_sport == Favorites && s_loading) return 0;
    if (s_preload_failed) return 1;
    return 3;
}

static int16_t get_row_height(MenuLayer *menu, MenuIndex *index, void *ctx) {
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (app_large_text()) return PBL_IF_ROUND_ELSE(56, 52);
#endif
#if defined(PBL_PLATFORM_GABBRO)
    return 54;
#elif defined(PBL_PLATFORM_EMERY)
    return 46;
#elif defined(PBL_PLATFORM_CHALK)
    // Fit all three entries in the round viewport without relying on a
    // partially obscured last row at the bottom of the bezel.
    return 34;
#else
    // All three categories fit on 144x168 after the existing blue header.
    return 33;
#endif
}

static int16_t get_header_height(MenuLayer *menu, uint16_t section, void *ctx) {
#if defined(PBL_PLATFORM_GABBRO)
    return 58;
#elif defined(PBL_ROUND)
#if defined(PBL_PLATFORM_CHALK)
    // The updated-at label starts at y=22 and needs its full 20px box.
    // Three 34px rows still fit below a 42px header.
    return 42;
#else
    return 42;
#endif
#else
    return 20;
#endif
}

static void draw_header(GContext *ctx, const Layer *cell, uint16_t section,
                        void *callback_context) {
    GRect bounds = layer_get_bounds(cell);
    graphics_context_set_text_color(ctx, GColorDukeBlue);
#if defined(PBL_ROUND)
#if defined(PBL_PLATFORM_CHALK)
    const int16_t title_inset = 30;
#else
    const int16_t title_inset = 16;
#endif
    graphics_draw_text(ctx, s_league_name ? s_league_name : "Games",
        fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD),
        GRect(title_inset, 2, bounds.size.w - 2 * title_inset, 22),
        GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    graphics_draw_text(ctx, s_updated_text,
        fonts_get_system_font(FONT_KEY_GOTHIC_14),
        GRect(18, 22, bounds.size.w - 36, 20),
        GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
#else
    graphics_draw_text(ctx, s_updated_text,
        fonts_get_system_font(FONT_KEY_GOTHIC_14),
        GRect(4, 1, bounds.size.w - 8, 20),
        GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
#endif
}

static void draw_row(GContext *ctx, const Layer *cell, MenuIndex *index,
                     void *callback_context) {
    if (index->row > 2) return;
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (app_large_text() && s_preload_failed) {
        draw_large_menu_label(ctx,cell,"Retry",NULL);
        return;
    }
#endif
    GRect b = layer_get_bounds(cell);
    bool selected = menu_cell_layer_is_highlighted(cell);
    if (s_preload_failed) {
        graphics_context_set_text_color(ctx,
            selected ? GColorWhite : GColorBlack);
        graphics_draw_text(ctx, "Retry", fonts_get_system_font(
            FONT_KEY_GOTHIC_18_BOLD),
            GRect(8, (b.size.h - 28) / 2, b.size.w - 16, 28),
            GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
        return;
    }
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (app_large_text()) {
        int start = PBL_IF_ROUND_ELSE((b.size.w-26-s_large_category_width)/2, 8);
        if (start < 8) start = 8;
        draw_icon(ctx,GPoint(start+9,b.size.h/2),index->row,selected);
        graphics_context_set_text_color(ctx,selected?GColorWhite:GColorBlack);
        graphics_draw_text(ctx,s_titles[index->row],s_large_category_font,
            GRect(start+26,(b.size.h-s_large_category_height)/2,s_large_category_width,s_large_category_height),
            GTextOverflowModeTrailingEllipsis,GTextAlignmentLeft,NULL);
        return;
    }
#endif
    int16_t icon_x = PBL_IF_ROUND_ELSE(42, 16);
    int16_t title_x = PBL_IF_ROUND_ELSE(63, 37);
#if defined(PBL_PLATFORM_GABBRO)
    const int16_t icon_w = 18;
    const int16_t gap = 8;
    const int16_t group_w = icon_w + gap + s_gabbro_max_title_w;
    int16_t start_x = (b.size.w - group_w) / 2;
    if (start_x < 36) start_x = 36;
    icon_x = start_x + icon_w / 2;
    title_x = start_x + icon_w + gap;
#elif defined(PBL_PLATFORM_CHALK)
    // Move the row contents into the safe chord of the 180px round bezel.
    icon_x = 30;
    title_x = 54;
#endif
    GPoint icon_center = GPoint(icon_x, b.size.h / 2);
    draw_icon(ctx, icon_center, index->row, selected);
    graphics_context_set_text_color(ctx,
        selected ? GColorWhite : GColorBlack);
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    GFont font = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
#else
    GFont font = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
#endif
    graphics_draw_text(ctx, s_titles[index->row], font,
        GRect(title_x, (b.size.h - 24) / 2,
              b.size.w - title_x -
#if defined(PBL_PLATFORM_CHALK)
              26,
#else
              4,
#endif
              24),
        GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft, NULL);
}

static void select_row(MenuLayer *menu, MenuIndex *index, void *ctx) {
    if (!s_loaded || index->row > 2) return;
    if (s_preload_failed) {
        start_preload(true);
        return;
    }
    // Favorites must first establish whether there are any saved teams.
    // Other divisions can open immediately and share their pending preload.
    if (s_loading && s_sport == Favorites) return;
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    menu_layer_set_selected_index(menu, *index, MenuRowAlignCenter, false);
    layer_mark_dirty(menu_layer_get_layer(menu));
    s_pending_category = index->row;
    cancel_navigation();
    s_nav_timer = app_timer_register(80, open_pending_category, NULL);
    if (!s_nav_timer) open_pending_category(NULL);
#else
    show_games_menu_with_category(s_sport, s_league_index,
                                  (GameCategory)index->row);
#endif
}

static void load_window(Window *window) {
    s_loaded = true;
    Layer *root = window_get_root_layer(window);
    GRect bounds = layer_get_bounds(root);

    s_status_bar = status_bar_layer_create();
    if (s_status_bar) {
        status_bar_layer_set_colors(s_status_bar, GColorDukeBlue, GColorWhite);
    }

#if !defined(PBL_ROUND)
    s_header_data.title = s_league_name;
    s_header_data.icon = image_cache_get_sport_icon(s_sport);
    s_header_data.info = NULL;
    s_header_data.under_status_bar = true;
    s_header = create_header_layer(bounds, s_header_data);
    if (s_header) layer_add_child(root, (Layer *)s_header);
    int16_t top = s_header
        ? layer_get_bounds((Layer *)s_header).size.h + 2
        : STATUS_BAR_LAYER_HEIGHT;
#else
    int16_t top = STATUS_BAR_LAYER_HEIGHT;
#endif

    if (s_status_bar) {
        layer_add_child(root, status_bar_layer_get_layer(s_status_bar));
    }
    if (top >= bounds.size.h) return;
    s_menu = menu_layer_create(GRect(0, top, bounds.size.w,
                                     bounds.size.h - top));
    if (!s_menu) return;
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    // Measure the widest label once so all three original icons align.
    if (app_large_text()) {
        int max_width = bounds.size.w - PBL_IF_ROUND_ELSE(84, 16) - 26;
        const char *keys[] = {FONT_KEY_GOTHIC_24_BOLD,FONT_KEY_GOTHIC_18_BOLD};
        for (int tier=0;tier<2;++tier) {
            s_large_category_font=fonts_get_system_font(keys[tier]);
            s_large_category_height=tier==0?30:24;
            s_large_category_width=0;
            for (int i=0;i<3;++i) {
                int w=menu_label_width(s_titles[i],s_large_category_font);
                if (w>s_large_category_width) s_large_category_width=w;
            }
            if (s_large_category_width<=max_width) break;
        }
        if (s_large_category_width>max_width) s_large_category_width=max_width;
    }
#endif
#if defined(PBL_PLATFORM_GABBRO)
    // This measures at window creation, never during scrolling/drawing.
    // A common maximum keeps the icons in a straight column instead of
    // staggering the shorter "Live Games" row to the right.
    s_gabbro_max_title_w = 0;
    GFont row_font = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
    for (int i = 0; i < 3; i++) {
        GSize size = graphics_text_layout_get_content_size(
            s_titles[i], row_font, GRect(0, 0, bounds.size.w, 28),
            GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft);
        if (size.w > s_gabbro_max_title_w) {
            s_gabbro_max_title_w = size.w;
        }
    }
#endif
#if defined(PBL_ROUND)
    menu_layer_set_center_focused(s_menu, false);
#endif
    menu_layer_set_callbacks(s_menu, NULL, (MenuLayerCallbacks) {
        .get_num_rows = get_num_rows,
        .get_cell_height = get_row_height,
        .get_header_height = get_header_height,
        .draw_header = draw_header,
        .draw_row = draw_row,
        .select_click = select_row
    });
    menu_layer_set_highlight_colors(s_menu, GColorDukeBlue, GColorWhite);
    menu_layer_set_click_config_onto_window(s_menu, window);
    layer_add_child(root, menu_layer_get_layer(s_menu));
}

static void unload_window(Window *window) {
    s_loaded = false;
    s_loading = false;
    s_preload_failed = false;
    s_request_id = -1;
    cancel_preload_timeout();
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    cancel_navigation();
#endif
    if (s_menu) { menu_layer_destroy(s_menu); s_menu = NULL; }
    if (s_status_bar) {
        status_bar_layer_destroy(s_status_bar);
        s_status_bar = NULL;
    }
#if !defined(PBL_ROUND)
    if (s_header) { layer_destroy((Layer *)s_header); s_header = NULL; }
#endif
}

void show_game_category_menu(Sport sport, int league_index,
                             const char *league_name) {
    s_sport = sport;
    s_league_index = league_index;
    s_league_name = league_name;
    // Set before pushing: load_window() may request row counts immediately.
    s_loading = (sport == Favorites);
    s_preload_failed = false;
    snprintf(s_updated_text, sizeof(s_updated_text), "Updating...");
    if (!s_window) {
        s_window = window_create();
        if (!s_window) return;
        window_set_window_handlers(s_window, (WindowHandlers) {
            .load = load_window, .unload = unload_window
        });
    }
    if (window_stack_get_top_window() != s_window) {
        window_stack_push(s_window, true);
    }
    start_preload(false);
}

void hide_game_category_menu(void) {
    if (!s_window) return;
    if (window_stack_contains_window(s_window)) {
        window_stack_remove(s_window, false);
    }
    window_destroy(s_window);
    s_window = NULL;
}
