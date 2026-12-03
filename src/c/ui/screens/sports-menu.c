#include "pebble.h"
#include "sports-menu.h"
#include "league-menu.h"
#include "games-menu.h"
#include "game-category-menu.h"
#include "../../data/models.h"
#include "../layers/header.h"
#include "../../image-cache.h" 
#include "settings-menu.h"
#include "../../data/app-options.h"
#include "large-menu-layout.h"
#define NUM_SPORTS 11
static bool s_returning_from_settings;

static Window *s_window;
static MenuLayer *s_menu_layer;
static StatusBarLayer *s_status_bar;
static HeaderLayer *s_header;
static MenuIndex s_saved_scroll_pos = {0, 1};

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
#define TOUCH_SELECTION_DELAY_MS 80
static AppTimer *s_navigation_timer;
static uint16_t s_pending_row;

static void cancel_pending_navigation(void) {
    if (s_navigation_timer) {
        app_timer_cancel(s_navigation_timer);
        s_navigation_timer = NULL;
    }
}

static void open_selected_sport(void *context) {
    s_navigation_timer = NULL;
    if (!s_window || window_stack_get_top_window() != s_window) return;

    if (s_pending_row == 0) {
        s_returning_from_settings = true;
        show_settings_menu();
        return;
    }
    Sport sport = (Sport)(s_pending_row - 1);
    if (sport == Favorites) {
        show_game_category_menu(Favorites, -1, "Favorites");
    } else {
        show_league_menu(sport);
    }
}
#endif

static uint16_t menu_get_num_rows_callback(MenuLayer *menu_layer, uint16_t section_index, void *data) {
    return NUM_SPORTS + 1; 
}

static int16_t menu_get_row_height_callback(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
    // Restore the responsive, compact original row heights on every watch.
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (app_large_text()) return large_menu_row_height();
#endif
    return PBL_IF_ROUND_ELSE(60, 44);
}

static int16_t menu_get_header_height_callback(MenuLayer *menu_layer, uint16_t section_index, void *data) {
    return PBL_IF_ROUND_ELSE(32, 0); 
}

static void menu_draw_header_callback(GContext* ctx, const Layer *cell_layer, uint16_t section_index, void *data) {
    #if defined(PBL_ROUND)
    GRect bounds = layer_get_bounds(cell_layer);
    graphics_context_set_text_color(ctx, GColorDukeBlue);
    graphics_draw_text(ctx, "All Sports",
        fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
        bounds, GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    #endif
}

static void menu_draw_row_callback(GContext* ctx, const Layer *cell_layer, MenuIndex *cell_index, void *data) {
    if (cell_index->row == 0) {
        GBitmap *icon = image_cache_get_settings_icon();
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
        if (app_large_text()) { draw_large_menu_label(ctx,cell_layer,"Settings",icon); return; }
#endif
        menu_cell_basic_draw(ctx,cell_layer,"Settings",NULL,icon); return;
    }
    Sport sport = (Sport)(cell_index->row - 1);
    GBitmap *icon = image_cache_get_sport_icon(sport);
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (app_large_text()) { draw_large_menu_label(ctx,cell_layer,sport_get_name(sport),icon); return; }
#endif
    // Standard MenuLayer drawing is cheap and matches the original sizing.
    menu_cell_basic_draw(ctx, cell_layer, sport_get_name(sport), NULL, icon);
}

static void menu_select_callback(MenuLayer *menu_layer, MenuIndex *cell_index, void *data) {
    if (cell_index->row > NUM_SPORTS) return;
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    // Touch taps can activate a row before the highlighted frame is drawn.
    // Select it explicitly and allow one frame before opening the next menu.
    menu_layer_set_selected_index(menu_layer, *cell_index, MenuRowAlignCenter, false);
    layer_mark_dirty(menu_layer_get_layer(menu_layer));
    s_pending_row = cell_index->row;
    cancel_pending_navigation();
    s_navigation_timer = app_timer_register(
        TOUCH_SELECTION_DELAY_MS, open_selected_sport, NULL);
    if (!s_navigation_timer) open_selected_sport(NULL);
#else
    if (cell_index->row == 0) { s_returning_from_settings = true; show_settings_menu(); return; }
    Sport sport = (Sport)(cell_index->row - 1);
    if (sport == Favorites) {
        show_game_category_menu(Favorites, -1, "Favorites");
    } else {
        show_league_menu(sport);
    }
#endif
}

static void build_menu_layer(Window *window) {
    if (s_menu_layer) return;

    Layer *window_layer = window_get_root_layer(window);
    GRect bounds = layer_get_frame(window_layer);
    
    #if defined(PBL_ROUND)
    bounds.origin.y += STATUS_BAR_LAYER_HEIGHT;
    bounds.size.h -= STATUS_BAR_LAYER_HEIGHT;
    #else
    int header_height = layer_get_bounds((Layer*)s_header).size.h;
    bounds.origin.y += header_height + 4;
    bounds.size.h -= header_height + 4; 
    #endif

    s_menu_layer = menu_layer_create(bounds);

    #if defined(PBL_ROUND)
    menu_layer_set_center_focused(s_menu_layer, false);
    #endif

    menu_layer_set_callbacks(s_menu_layer, NULL, (MenuLayerCallbacks){
        .get_num_rows = menu_get_num_rows_callback,
        .get_cell_height = menu_get_row_height_callback,
        .get_header_height = menu_get_header_height_callback,
        .draw_header = menu_draw_header_callback,
        .draw_row = menu_draw_row_callback,
        .select_click = menu_select_callback,
    });

    menu_layer_set_highlight_colors(s_menu_layer, GColorDukeBlue, GColorWhite);
    menu_layer_set_click_config_onto_window(s_menu_layer, window);
    
    layer_add_child(window_layer, menu_layer_get_layer(s_menu_layer));

    // Restore scroll position smoothly upon returning
    menu_layer_set_selected_index(s_menu_layer, s_saved_scroll_pos, s_saved_scroll_pos.row == 1 ? MenuRowAlignBottom : MenuRowAlignCenter, false);
}

static void destroy_menu_layer(void) {
    if (s_menu_layer) {
        s_saved_scroll_pos = menu_layer_get_selected_index(s_menu_layer);
        layer_remove_from_parent(menu_layer_get_layer(s_menu_layer));
        menu_layer_destroy(s_menu_layer);
        s_menu_layer = NULL;
    }
}

static void initialise_ui(Window *window) {
    Layer *window_layer = window_get_root_layer(window);
    
    s_status_bar = status_bar_layer_create();
    status_bar_layer_set_colors(s_status_bar, GColorDukeBlue, GColorWhite);

    #if !defined(PBL_ROUND)
    GRect bounds = layer_get_frame(window_layer);
    s_header = create_header_layer(bounds, (HeaderData) {
        .title = "All Sports",
        .under_status_bar = true,
    });
    layer_add_child(window_layer, (Layer*)s_header);
    #endif
    
    layer_add_child(window_layer, status_bar_layer_get_layer(s_status_bar));

    build_menu_layer(window);
}

static void destroy_ui(Window *window) {
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    cancel_pending_navigation();
#endif
    destroy_menu_layer();
    if (s_status_bar) { status_bar_layer_destroy(s_status_bar); s_status_bar = NULL; }
    #if !defined(PBL_ROUND)
    if (s_header) { layer_destroy((Layer*)s_header); s_header = NULL; }
    #endif
}

static void appear(Window *window) {
    (void)window;
    if (!s_returning_from_settings || !s_menu_layer) return;
    s_returning_from_settings = false;
    menu_layer_reload_data(s_menu_layer);
    menu_layer_set_selected_index(s_menu_layer, MenuIndex(0,1), MenuRowAlignBottom, false);
}

void show_sports_menu(void) {
    if (!s_window) {
        s_window = window_create();
        window_set_window_handlers(s_window, (WindowHandlers){
            .load = initialise_ui,
            .appear = appear,
            .unload = destroy_ui
        });
    }
    
    if (window_stack_get_top_window() != s_window) {
        window_stack_push(s_window, true);
    }
}

void hide_sports_menu(void) {
    if (s_window) {
        window_stack_remove(s_window, true);
        window_destroy(s_window);
        s_window = NULL;
    }
}
