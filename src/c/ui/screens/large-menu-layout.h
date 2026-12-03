#pragma once
#include <pebble.h>
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
// Navigation labels need less vertical space than multi-line game cards.
static inline int16_t large_menu_row_height(void) { return PBL_IF_ROUND_ELSE(64, 58); }
static inline int menu_label_width(const char *title, GFont font) {
    if (!title || !title[0]) return 0;
    return graphics_text_layout_get_content_size(title,font,GRect(0,0,2048,60),
        GTextOverflowModeTrailingEllipsis,GTextAlignmentLeft).w + 2;
}
static inline void draw_large_menu_label(GContext *ctx, const Layer *cell, const char *title, GBitmap *icon) {
    if (!title) title = "";
    GRect b = layer_get_bounds(cell);
    int pad = PBL_IF_ROUND_ELSE(40, 12);
    int icon_space = icon ? 24 : 0;
    int width = b.size.w - 2*pad - icon_space;
    if (width <= 0) return;
    GFont font = fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD);
    int text_h = 30;
    if (menu_label_width(title,font) > width) {
        font = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
        text_h = 24;
    }
    // Keep the original bitmap beside the label in a common left column.
    // Long division titles can wrap at 18 Bold instead of losing their suffix.
    int text_w = menu_label_width(title,font);
    GTextOverflowMode overflow=GTextOverflowModeTrailingEllipsis;
    GTextAlignment alignment=icon?GTextAlignmentLeft:GTextAlignmentCenter;
    if (text_w>width) {
        text_w=width;
        GSize wrapped=graphics_text_layout_get_content_size(title,font,
            GRect(0,0,width,160),GTextOverflowModeWordWrap,alignment);
        if (wrapped.h+4<=b.size.h-4) {
            overflow=GTextOverflowModeWordWrap;
            text_h=wrapped.h+4;
        }
    }
    if (text_w<=0) return;
    int start=icon?pad:(b.size.w-text_w)/2;
    graphics_context_set_text_color(ctx,menu_cell_layer_is_highlighted(cell)?GColorWhite:GColorBlack);
    if (icon) {
        graphics_context_set_compositing_mode(ctx,GCompOpSet);
        graphics_draw_bitmap_in_rect(ctx,icon,GRect(start,(b.size.h-16)/2,16,16));
    }
    graphics_draw_text(ctx,title,font,GRect(start+icon_space,(b.size.h-text_h)/2,text_w,text_h),
        overflow,alignment,NULL);
}
#endif
