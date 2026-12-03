#include <pebble.h>
#include "settings-menu.h"
#include "../../data/app-options.h"
static Window *s_window;
static MenuLayer *s_menu;
static StatusBarLayer *s_bar;
static bool is_large_row(uint16_t row) {
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    return row == 0;
#else
    (void)row; return false;
#endif
}
static uint16_t rows(MenuLayer *menu, uint16_t section, void *ctx) {
    (void)menu; (void)section; (void)ctx;
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    return 2;
#else
    return 1;
#endif
}
static int16_t row_height(MenuLayer *menu, MenuIndex *index, void *ctx) {
    (void)menu; (void)index; (void)ctx;
    return PBL_IF_ROUND_ELSE(76, 72);
}
static int16_t header_height(MenuLayer *menu, uint16_t section, void *ctx) {
    (void)menu; (void)section; (void)ctx; return PBL_IF_ROUND_ELSE(40, 26);
}
static void draw_header(GContext *ctx, const Layer *cell, uint16_t section, void *data) {
    (void)section; (void)data;
    graphics_context_set_text_color(ctx, GColorBlack);
    graphics_draw_text(ctx, "Settings", fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
        layer_get_bounds(cell), GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}
static void draw_row(GContext *ctx, const Layer *cell, MenuIndex *index, void *data) {
    (void)data;
    bool large = is_large_row(index->row);
    bool on = large ? app_large_text() : app_keep_backlight();
    GRect b = layer_get_bounds(cell);
    int pad = PBL_IF_ROUND_ELSE(28, 8);
    graphics_context_set_text_color(ctx, menu_cell_layer_is_highlighted(cell) ? GColorWhite : GColorBlack);
    const char *label = large ? "Large Text" : "Backlight";
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (!large) label = "Keep Backlight On";
#endif
    GFont font = fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD);
    GSize size = graphics_text_layout_get_content_size(label,font,GRect(0,0,2048,40),GTextOverflowModeWordWrap,GTextAlignmentCenter);
    if (size.w+2>b.size.w-2*pad) font=fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
    graphics_draw_text(ctx, label, font,
        GRect(pad, 2, b.size.w-2*pad, 28), GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    graphics_draw_text(ctx, on ? "ON" : "OFF", fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD),
        GRect(pad, 30, b.size.w-2*pad, 22), GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    if (!large) graphics_draw_text(ctx, "App only; uses battery", fonts_get_system_font(FONT_KEY_GOTHIC_14),
        GRect(4, 50, b.size.w-8, 20), GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}
static void select_row(MenuLayer *menu, MenuIndex *index, void *ctx) {
    (void)ctx;
    if (index->row >= rows(menu, 0, NULL)) return;
    menu_layer_set_selected_index(menu, *index, MenuRowAlignNone, false);
    bool large = is_large_row(index->row);
    if (app_options_set(large ? !app_large_text() : app_large_text(),
                        large ? app_keep_backlight() : !app_keep_backlight())) vibes_short_pulse();
    layer_mark_dirty(menu_layer_get_layer(menu));
}
static void load(Window *window) {
    Layer *root = window_get_root_layer(window);
    GRect b = layer_get_bounds(root);
    s_bar = status_bar_layer_create();
    if (s_bar) { status_bar_layer_set_colors(s_bar, GColorDukeBlue, GColorWhite); layer_add_child(root, status_bar_layer_get_layer(s_bar)); }
    s_menu = menu_layer_create(GRect(0, STATUS_BAR_LAYER_HEIGHT, b.size.w, b.size.h-STATUS_BAR_LAYER_HEIGHT));
    if (!s_menu) return;
#if defined(PBL_ROUND)
    menu_layer_set_center_focused(s_menu, false);
#endif
    menu_layer_set_callbacks(s_menu, NULL, (MenuLayerCallbacks){.get_num_rows=rows, .get_cell_height=row_height, .get_header_height=header_height, .draw_header=draw_header, .draw_row=draw_row, .select_click=select_row});
    menu_layer_set_highlight_colors(s_menu,GColorDukeBlue,GColorWhite);
    menu_layer_set_click_config_onto_window(s_menu,window);
    layer_add_child(root,menu_layer_get_layer(s_menu));
}
static void unload(Window *window) {
    (void)window;
    if (s_menu) { menu_layer_destroy(s_menu); s_menu=NULL; }
    if (s_bar) { status_bar_layer_destroy(s_bar); s_bar=NULL; }
}
void show_settings_menu(void) {
    if (!s_window) { s_window=window_create(); if (!s_window) return; window_set_window_handlers(s_window,(WindowHandlers){.load=load,.unload=unload}); }
    if (!window_stack_contains_window(s_window)) window_stack_push(s_window,true);
}
void hide_settings_menu(void) {
    if (!s_window) return;
    if (window_stack_contains_window(s_window)) window_stack_remove(s_window,false);
    window_destroy(s_window); s_window=NULL;
}
