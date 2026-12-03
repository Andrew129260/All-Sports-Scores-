#include "pebble.h"
#include <stdio.h>
#include <string.h>

#include "breakdown-window.h"
#include "../layers/header.h"
#include "../../data/models.h"
static Window *s_window = NULL;

static StatusBarLayer *s_status_bar = NULL;
static TextLayer *s_text_layer = NULL;
#if !defined(PBL_PLATFORM_EMERY) && !defined(PBL_PLATFORM_GABBRO)
static ScrollLayer *s_scroll_layer = NULL;
#endif
static Layer *s_header_layer = NULL;

static char s_breakdown_buffer[512];
static char s_header_info_buffer[32];
static char s_title_buffer[32];

static HeaderData s_header_data;
static GBitmap *s_sport_icon = NULL;

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
// Breakdown text is set once when the window opens. Fit it once here, never
// inside a drawing callback, so large text does not slow menu navigation.
static GFont font_for_breakdown(char *text, GRect bounds) {
    const char *font_keys[] = {
        FONT_KEY_GOTHIC_28_BOLD,
        FONT_KEY_GOTHIC_24_BOLD,
        FONT_KEY_GOTHIC_18_BOLD,
        FONT_KEY_GOTHIC_14_BOLD
    };
    const int16_t bottom_safety = PBL_IF_ROUND_ELSE(20, 10);
    // Preserve paragraph spacing unless eliminating redundant blank lines
    // allows a larger font. Never remove any actual breakdown content.
    static char compact[sizeof(s_breakdown_buffer)];
    size_t used = 0;
    for (const char *src=text; *src && used+1<sizeof(compact); ++src) {
        if (*src=='\n' && used && compact[used-1]=='\n') continue;
        compact[used++]=*src;
    }
    compact[used]='\0';
    bool shorter = strcmp(text,compact)!=0;
    for (int i=0;i<3;++i) {
        GFont font=fonts_get_system_font(font_keys[i]);
        GSize content=graphics_text_layout_get_content_size(text,font,
            GRect(0,0,bounds.size.w,1024),GTextOverflowModeWordWrap,GTextAlignmentCenter);
        if(content.h+bottom_safety<=bounds.size.h) return font;
        if(shorter) {
            GSize dense=graphics_text_layout_get_content_size(compact,font,
                GRect(0,0,bounds.size.w,1024),GTextOverflowModeWordWrap,GTextAlignmentCenter);
            if(dense.h+bottom_safety<=bounds.size.h) {
                memcpy(text,compact,used+1);
                return font;
            }
        }
    }
    return fonts_get_system_font(font_keys[3]);
}
#endif

// =========================================================
// SPORT ICONS
// =========================================================

static uint32_t get_sport_icon(Sport sport) {
    switch (sport) {
        case SportNFL:
            return RESOURCE_ID_FOOTBALL_16;

        case SportMLB:
            return RESOURCE_ID_BASEBALL_16;

        case SportNHL:
            return RESOURCE_ID_HOCKEY_16;

        case SportNBA:
            return RESOURCE_ID_BASKETBALL_16;

        case SportMLS:
            return RESOURCE_ID_SOCCER_16;

        case SportRugby:
            return RESOURCE_ID_Rugby_16;

        case SportCricket:
            return RESOURCE_ID_Cricket_16;

        case SportTennis:
            return RESOURCE_ID_IMAGE_SPORT_TENNIS16;

        case SportAFL:
            return RESOURCE_ID_IMAGE_SPORT_AFL16;

        case SportMMA:
            return RESOURCE_ID_IMAGE_SPORT_MMA16;

        default:
            return RESOURCE_ID_STAR_16;
    }
}

// =========================================================
// SPORT TITLES
// =========================================================

static const char *get_breakdown_title(Sport sport) {
#if defined(PBL_ROUND)
    switch (sport) {
        case SportNFL: return "NFL INFO";
        case SportMLB: return "MLB INFO";
        case SportNHL: return "NHL INFO";
        case SportNBA: return "NBA INFO";
        case SportMLS: return "SOCCER INFO";
        case SportRugby: return "RUGBY INFO";
        case SportCricket: return "CRICKET INFO";
        case SportTennis: return "TENNIS INFO";
        case SportAFL: return "AFL INFO";
        case SportMMA: return "MMA INFO";
        default: return "INFO";
    }
#else
    switch (sport) {
        case SportNFL: return "NFL BREAKDOWN";
        case SportMLB: return "MLB BREAKDOWN";
        case SportNHL: return "NHL BREAKDOWN";
        case SportNBA: return "NBA BREAKDOWN";
        case SportMLS: return "SOCCER BREAKDOWN";
        case SportRugby: return "RUGBY BREAKDOWN";
        case SportCricket: return "CRICKET BREAKDOWN";
        case SportTennis: return "TENNIS BREAKDOWN";
        case SportAFL: return "AFL BREAKDOWN";
        case SportMMA: return "MMA BREAKDOWN";
        default: return "BREAKDOWN";
    }
#endif
}

// =========================================================
// WINDOW LOADING
// =========================================================

static void window_load(Window *window) {
    Layer *window_layer =
        window_get_root_layer(window);

    GRect bounds = layer_get_bounds(window_layer);

    s_status_bar = status_bar_layer_create();

    if (s_status_bar) {
        status_bar_layer_set_colors(
            s_status_bar,
            GColorDukeBlue,
            GColorWhite
        );
    }

    s_header_layer = create_header_layer(
        bounds,
        s_header_data
    );

    int header_height = 0;

    if (s_header_layer) {
        layer_add_child(
            window_layer,
            s_header_layer
        );

        header_height =
            layer_get_bounds(s_header_layer).size.h;
    }

    if (s_status_bar) {
        layer_add_child(
            window_layer,
            status_bar_layer_get_layer(s_status_bar)
        );
    }

    GRect text_bounds = GRect(
#if defined(PBL_PLATFORM_EMERY)
        8,
        header_height + 4,
        bounds.size.w - 16,
        bounds.size.h - header_height - 8
#elif defined(PBL_PLATFORM_GABBRO)
        // At the top of the round display the visible chord is narrower
        // than 260 px. Keep long breakdown lines inside the circle.
        28,
        header_height + 8,
        bounds.size.w - 56,
        bounds.size.h - header_height - 16
#else
        12,
        header_height + 12,
        bounds.size.w - 24,
        bounds.size.h - header_height - 24
#endif
    );

    // The Emery and Gabbro breakdown presentation is intentionally frozen.
    // Only older platforms gain scrolling with the new ActionMenu entry.
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    s_text_layer = text_layer_create(text_bounds);
#else
    s_scroll_layer = scroll_layer_create(text_bounds);
    GRect text_frame = GRect(0, 0, text_bounds.size.w,
        2000);
    // Measure an unconstrained text height before sizing the scroll
    // content. This branch is exclusive to the four legacy platforms.
    s_text_layer = text_layer_create(s_scroll_layer ? text_frame : text_bounds);
#endif

    if (!s_text_layer) {
        APP_LOG(
            APP_LOG_LEVEL_ERROR,
            "Breakdown TextLayer allocation failed"
        );
        return;
    }

    text_layer_set_font(
        s_text_layer,
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
        font_for_breakdown(s_breakdown_buffer, text_bounds)
#else
        fonts_get_system_font(
            FONT_KEY_GOTHIC_18_BOLD
        )
#endif
    );

    text_layer_set_text_alignment(
        s_text_layer,
        GTextAlignmentCenter
    );

    text_layer_set_overflow_mode(
        s_text_layer,
        GTextOverflowModeWordWrap
    );

    text_layer_set_background_color(
        s_text_layer,
        GColorClear
    );

    text_layer_set_text_color(
        s_text_layer,
        GColorBlack
    );

    text_layer_set_text(
        s_text_layer,
        s_breakdown_buffer
    );

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    layer_add_child(
        window_layer,
        text_layer_get_layer(s_text_layer)
    );
#else
    if (s_scroll_layer) {
        scroll_layer_add_child(s_scroll_layer,
            text_layer_get_layer(s_text_layer));
        layer_add_child(window_layer, scroll_layer_get_layer(s_scroll_layer));
#if defined(PBL_PLATFORM_CHALK)
        // Text flow must be enabled after BOTH layers are in the hierarchy.
        scroll_layer_set_paging(s_scroll_layer, true);
        text_layer_enable_screen_text_flow_and_paging(s_text_layer, 4);
#endif
        GSize content_size = text_layer_get_content_size(s_text_layer);
        int16_t content_height = content_size.h + 24;
        if (content_height < text_bounds.size.h) {
            content_height = text_bounds.size.h;
        }
        layer_set_frame(text_layer_get_layer(s_text_layer),
            GRect(0, 0, text_bounds.size.w, content_height));
        scroll_layer_set_content_size(s_scroll_layer,
            GSize(text_bounds.size.w, content_height));
        scroll_layer_set_click_config_onto_window(s_scroll_layer, window);
    } else {
        layer_add_child(window_layer, text_layer_get_layer(s_text_layer));
    }
#endif
}

// =========================================================
// WINDOW CLEANUP
// =========================================================

static void window_unload(Window *window) {
    if (s_status_bar) {
        status_bar_layer_destroy(s_status_bar);
        s_status_bar = NULL;
    }

    if (s_text_layer) {
        text_layer_destroy(s_text_layer);
        s_text_layer = NULL;
    }

#if !defined(PBL_PLATFORM_EMERY) && !defined(PBL_PLATFORM_GABBRO)
    if (s_scroll_layer) {
        scroll_layer_destroy(s_scroll_layer);
        s_scroll_layer = NULL;
    }
#endif

    // Destroy the header before its bitmap.
    if (s_header_layer) {
        layer_destroy(s_header_layer);
        s_header_layer = NULL;
    }

    if (s_sport_icon) {
        gbitmap_destroy(s_sport_icon);
        s_sport_icon = NULL;
    }
}

// =========================================================
// SHOW BREAKDOWN
// =========================================================

void show_breakdown_window(
    const char *breakdown_text,
    Game *game
) {
    if (!game) {
        APP_LOG(
            APP_LOG_LEVEL_WARNING,
            "Breakdown requested without game"
        );
        return;
    }

    const char *text = breakdown_text
        ? breakdown_text
        : "Breakdown unavailable.";

    const char *team1 =
        game->team1.name ? game->team1.name : "TBD";

    const char *team2 =
        game->team2.name ? game->team2.name : "TBD";

    // If an older window exists, fully release it first.
    // This prevents headers retaining destroyed bitmaps.
    if (s_window) {
        window_stack_remove(s_window, false);
        window_destroy(s_window);
        s_window = NULL;
    }

    snprintf(
        s_breakdown_buffer,
        sizeof(s_breakdown_buffer),
        "%s",
        text
    );

    snprintf(
        s_header_info_buffer,
        sizeof(s_header_info_buffer),
        "%s vs %s",
        team1,
        team2
    );

    snprintf(
        s_title_buffer,
        sizeof(s_title_buffer),
        "%s",
        get_breakdown_title(game->sport)
    );

    s_sport_icon = gbitmap_create_with_resource(
        get_sport_icon(game->sport)
    );

    // A missing icon is acceptable; display text anyway.
    if (!s_sport_icon) {
        APP_LOG(
            APP_LOG_LEVEL_WARNING,
            "Breakdown sport icon unavailable"
        );
    }

    s_header_data = (HeaderData) {
        .title = s_title_buffer,
        .info = s_header_info_buffer,
        .under_status_bar = true,
        .icon = s_sport_icon
    };

    s_window = window_create();

    if (!s_window) {
        APP_LOG(
            APP_LOG_LEVEL_ERROR,
            "Breakdown window allocation failed"
        );

        if (s_sport_icon) {
            gbitmap_destroy(s_sport_icon);
            s_sport_icon = NULL;
        }

        return;
    }

    window_set_window_handlers(
        s_window,
        (WindowHandlers) {
            .load = window_load,
            .unload = window_unload
        }
    );

    window_stack_push(s_window, true);
}

// =========================================================
// EXPLICIT CLEANUP
// =========================================================

void hide_breakdown_window(void) {
    if (!s_window) return;

    window_stack_remove(s_window, true);
    window_destroy(s_window);

    s_window = NULL;
}
