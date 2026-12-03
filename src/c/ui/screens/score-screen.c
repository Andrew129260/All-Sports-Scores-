#include "pebble.h"
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <time.h>

#include "../../data/models.h"
#include "../../data/comms.h"
#include "../../data/favorites-handler.h"
#include "../../data/games-handler.h"
#include "score-screen.h"
#include "../../data/display-time.h"
#include "score-layer.h"
#include "schedule-layer.h"
#include "../layers/header.h"
#include "action-menu.h"
#include "result-window.h"
#include "action-indicator-layer.h"
#include "../../image-cache.h"
#include "breakdown-window.h"
// =========================================================
// GLOBAL SCREEN STATE
// =========================================================

static Window *scoreWindow = NULL;
static StatusBarLayer *s_status_bar = NULL;

static Layer *s_action_indicator = NULL;
static Layer *s_header = NULL;
static Layer *s_score = NULL;

static TextLayer *s_time = NULL;
static TextLayer *s_details = NULL;
static TextLayer *s_broadcast = NULL;
static TextLayer *s_footer_label = NULL;
static TextLayer *s_footer_line = NULL;
static TextLayer *s_update_age = NULL;
static TextLayer *s_details_bottom = NULL;
static TextLayer *s_broadcast_bottom = NULL;
static Layer *s_footer_separators = NULL;

static HeaderData s_header_data;

Game *g_game = NULL;

static bool s_ui_built = false;
// TextLayer retains the pointer, so converted time must outlive build_ui.
static char s_display_clock[6];

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)

// This is the watch-side receipt time for the displayed game's data, not
// the time the user opened this screen and not an invented ESPN timestamp.
// Keep the existing TextLayer frames and choose a shorter label if Emery's
// narrow top-right field cannot fit the full 12-hour/24-hour string.
static char s_score_update_label[32];

static const char *score_update_label(GFont font, int16_t max_width) {
    if (!g_game || g_game->received_at == 0) return "Updated --";

    struct tm *local = localtime(&g_game->received_at);
    if (!local) return "Updated --";

    char clock_text[16];
    if (clock_is_24h_style()) {
        snprintf(clock_text, sizeof(clock_text), "%02d:%02d",
                 local->tm_hour, local->tm_min);
    } else {
        int hour = local->tm_hour % 12;
        if (!hour) hour = 12;
        snprintf(clock_text, sizeof(clock_text), "%d:%02d%s", hour,
                 local->tm_min, local->tm_hour < 12 ? "am" : "pm");
    }

    const char *prefixes[] = {"Updated ", "Upd ", ""};
    for (int i = 0; i < 3; i++) {
        snprintf(s_score_update_label, sizeof(s_score_update_label),
                 "%s%s", prefixes[i], clock_text);
        GSize size = graphics_text_layout_get_content_size(
            s_score_update_label, font, GRect(0, 0, 2048, 30),
            GTextOverflowModeTrailingEllipsis, GTextAlignmentLeft);
        if (size.w <= max_width) break;
    }
    return s_score_update_label;
}

// Gabbro uses a single centered footer block, which is measured separately.
#if defined(PBL_ROUND)
static GFont fitted_footer_font(const char *text, int16_t width,
                                int16_t height, bool wrap) {
    const char *keys[] = {FONT_KEY_GOTHIC_18_BOLD,
                          FONT_KEY_GOTHIC_14_BOLD};
    if (!text || !text[0]) return fonts_get_system_font(keys[0]);

    for (int i = 0; i < 2; ++i) {
        GFont font = fonts_get_system_font(keys[i]);
        GSize size = graphics_text_layout_get_content_size(text, font,
            GRect(0, 0, wrap ? width : 2048, 240),
            GTextOverflowModeWordWrap, GTextAlignmentLeft);
        if (size.h <= height && (wrap || size.w <= width)) return font;
    }
    return fonts_get_system_font(keys[1]);
}
#endif

static AppTimer *s_result_push_timer = NULL;
static int s_pending_fav_game_id = 0;
static bool s_favorite_request_pending = false;
static MenuAction s_pending_fav_action = ACTION_TEAM_1;
static FavoriteChangeResult s_pending_fav_result = FavoriteChangeFailed;

static int16_t s_touch_start_x = 0;
static int16_t s_touch_start_y = 0;

static bool s_touch_subscribed = false;
static bool s_touch_active = false;

#if defined(PBL_ROUND)
static char s_round_footer_buffer[128];

static void append_round_footer(
    const char *text,
    bool newline
) {
    if (!text || !text[0]) return;

    size_t used = strlen(s_round_footer_buffer);

    if (used >= sizeof(s_round_footer_buffer) - 1) {
        return;
    }

    snprintf(
        s_round_footer_buffer + used,
        sizeof(s_round_footer_buffer) - used,
        "%s%s",
        newline ? "\n" : "",
        text
    );
}
#else
static char s_date_buffer[32];
static char s_broad_buffer[96];
static int16_t s_emery_left_sep_x = 0;
static int16_t s_emery_right_sep_x = 0;

static void draw_emery_footer_separators(Layer *layer, GContext *ctx) {
    GRect bounds = layer_get_bounds(layer);
    graphics_context_set_fill_color(ctx, GColorBlack);
    // The rules separate all three footer columns, nearly to the bottom.
    graphics_fill_rect(ctx,
        GRect(s_emery_left_sep_x, 0, 1, bounds.size.h),
        0, GCornerNone);
    graphics_fill_rect(ctx,
        GRect(s_emery_right_sep_x, 0, 1, bounds.size.h),
        0, GCornerNone);
}

// Format the short ESPN date on two intentional lines. Only expand a day
// name when the complete name fits the left column at the smallest font;
// long names fall back to the three-letter abbreviation instead of clipping.
static void format_emery_date(const char *details, int16_t width) {
    static const char *short_days[] = {
        "Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"
    };
    static const char *long_days[] = {
        "Sunday", "Monday", "Tuesday", "Wednesday",
        "Thursday", "Friday", "Saturday"
    };

    const char *src = details ? details : "";
    size_t length = strlen(src);

    if (length >= 7 && length <= 9 && src[3] == ' ' &&
        strchr(src + 4, '/') != NULL) {
        for (int i = 0; i < 7; ++i) {
            if (strncmp(src, short_days[i], 3) != 0) continue;

            GFont small = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
            GSize long_size = graphics_text_layout_get_content_size(
                long_days[i], small, GRect(0, 0, 2048, 50),
                GTextOverflowModeWordWrap, GTextAlignmentLeft);

            // A little horizontal safety prevents wide days from touching
            // the neighboring time column. The 14-point regular font is
            // available as a narrower fallback for full weekday names.
            GFont narrow = fonts_get_system_font(FONT_KEY_GOTHIC_14);
            GSize narrow_size = graphics_text_layout_get_content_size(
                long_days[i], narrow, GRect(0, 0, 2048, 50),
                GTextOverflowModeWordWrap, GTextAlignmentLeft);

            bool show_full_day =
                long_size.w + 2 <= width ||
                narrow_size.w + 2 <= width;

            snprintf(s_date_buffer, sizeof(s_date_buffer), "%s\n%s",
                show_full_day ? long_days[i] : short_days[i],
                src + 4);
            return;
        }
    }

    snprintf(s_date_buffer, sizeof(s_date_buffer), "%s", src);
}

// Each Emery footer row is measured independently. A single text string
// always occupies one reserved column and one row; no wrapping is permitted
// inside a row, so the side labels cannot collide with GAME INFO or the time.
static GFont fitted_emery_row_font(const char *text,
                                  int16_t width, int16_t height) {
    const char *keys[] = {
        FONT_KEY_GOTHIC_28_BOLD,
        FONT_KEY_GOTHIC_24_BOLD,
        FONT_KEY_GOTHIC_18_BOLD,
        FONT_KEY_GOTHIC_14_BOLD
    };

    if (!text || !text[0]) return fonts_get_system_font(keys[0]);

    // "Unlisted" is fallback metadata, not a station name.
    if (strcmp(text, "Unlisted") == 0) {
        return fonts_get_system_font(FONT_KEY_GOTHIC_14);
    }

    for (int i = 0; i < 4; ++i) {
        GFont font = fonts_get_system_font(keys[i]);
        GSize size = graphics_text_layout_get_content_size(
            text, font, GRect(0, 0, 2048, 240),
            GTextOverflowModeWordWrap, GTextAlignmentCenter);
        if (size.w + 2 <= width && size.h + 1 <= height) return font;
    }

    return fonts_get_system_font(FONT_KEY_GOTHIC_14);
}

// Use a consistent top-row size so LIVE, weekdays, broadcaster names and
// GAME INFO share the same text height when they fit. Only long names
// step down to Gothic 14 instead of growing larger than the caption.
static GFont fitted_emery_top_font(const char *text,
                                   int16_t width, int16_t height) {
    const char *keys[] = {
        FONT_KEY_GOTHIC_18_BOLD,
        FONT_KEY_GOTHIC_18,
        FONT_KEY_GOTHIC_14_BOLD,
        FONT_KEY_GOTHIC_14
    };

    if (!text || !text[0]) return fonts_get_system_font(keys[0]);

    if (strcmp(text, "Unlisted") == 0) {
        return fonts_get_system_font(FONT_KEY_GOTHIC_14);
    }

    for (int i = 0; i < 4; ++i) {
        GFont font = fonts_get_system_font(keys[i]);
        GSize size = graphics_text_layout_get_content_size(
            text, font, GRect(0, 0, 2048, 240),
            GTextOverflowModeWordWrap, GTextAlignmentCenter);
        if (size.w + 2 <= width && size.h + 1 <= height) return font;
    }

    return fonts_get_system_font(FONT_KEY_GOTHIC_14);
}

// Center top-row labels vertically and bottom-align the second row.
// Each measured text layer stays inside its own non-overlapping cell.
static TextLayer *create_emery_row_text(Layer *parent, GRect row,
                                       const char *text, GFont font,
                                       GColor color, bool center_vertically) {
    if (!parent || !text || !text[0]) return NULL;

    GSize size = graphics_text_layout_get_content_size(
        text, font, GRect(0, 0, row.size.w, 240),
        GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter);

    int16_t layer_h = size.h + 2;
    if (layer_h < 18) layer_h = 18;
    if (layer_h > row.size.h) layer_h = row.size.h;

    TextLayer *field = text_layer_create(GRect(
        row.origin.x,
        row.origin.y + (center_vertically
            ? (row.size.h - layer_h) / 2
            : row.size.h - layer_h),
        row.size.w,
        layer_h
    ));
    if (!field) return NULL;

    text_layer_set_font(field, font);
    text_layer_set_text_alignment(field, GTextAlignmentCenter);
    text_layer_set_overflow_mode(field, GTextOverflowModeTrailingEllipsis);
    text_layer_set_background_color(field, GColorClear);
    text_layer_set_text_color(field, color);
    text_layer_set_text(field, text);
    layer_add_child(parent, text_layer_get_layer(field));
    return field;
}

// Use two deliberate lines for multiword broadcasters instead of relying
// on the graphics library to decide where to wrap them.
static void format_emery_broadcaster(const char *broadcast) {
    snprintf(s_broad_buffer, sizeof(s_broad_buffer), "%s",
        broadcast ? broadcast : "");
    char *space = strchr(s_broad_buffer, ' ');
    if (space && space > s_broad_buffer && space[1]) {
        *space = '\n';
    }
}
#endif

#else

static AppTimer *s_action_menu_timer = NULL;

#endif

// =========================================================
// FORWARD DECLARATIONS
// =========================================================

static void build_ui(Window *window);
static void tear_down_ui(void);

// =========================================================
// BUILD UI
// =========================================================

static void build_ui(Window *window) {
    if (s_ui_built || !window || !g_game) {
        return;
    }

    Layer *window_layer = window_get_root_layer(window);
    GRect bounds = layer_get_bounds(window_layer);

    const char *time_str =
        g_game->time ? g_game->time : "";

    const char *details_str =
        g_game->details ? g_game->details : "";
    if (!display_text_equal(details_str,"LIVE"))
        time_str = format_clock_time_string(time_str,s_display_clock,sizeof(s_display_clock),clock_is_24h_style());
    if (display_text_equal(details_str,"LIVE") && display_text_equal(time_str,"LIVE")) time_str="";

    const char *t1_score =
        g_game->team1.score ? g_game->team1.score : "";

    const char *t2_score =
        g_game->team2.score ? g_game->team2.score : "";

    // Use schedule_layer whenever neither side has a score (scheduled,
    // postponed/canceled, or scoreless MMA matchups) so records remain prominent.
    bool has_no_score = (t1_score[0] == '\0' && t2_score[0] == '\0');

    // -----------------------------------------------------
    // STATUS BAR AND HEADER
    // -----------------------------------------------------

    s_status_bar = status_bar_layer_create();

    if (s_status_bar) {
        status_bar_layer_set_colors(
            s_status_bar,
            GColorDukeBlue,
            GColorWhite
        );
    }

    s_header_data.icon =
        image_cache_get_sport_icon(g_game->sport);

    s_header_data.title =
        sport_get_name(g_game->sport);

    s_header_data.info = time_str;
    s_header_data.under_status_bar = true;

    s_header = create_header_layer(bounds, s_header_data);

    if (s_header) {
        layer_add_child(window_layer, s_header);
    }

    if (s_status_bar) {
        layer_add_child(
            window_layer,
            status_bar_layer_get_layer(s_status_bar)
        );
    }

    int header_height = s_header ?
        layer_get_bounds(s_header).size.h : 0;

    // -----------------------------------------------------
    // EMERY AND GABBRO
    // -----------------------------------------------------

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)

    GRect full_bounds = layer_get_bounds(window_layer);

    const char *broadcast_str =
        (g_game->broadcast &&
         g_game->broadcast[0] &&
         strcmp(g_game->broadcast, "-") != 0)
            ? g_game->broadcast
            : NULL;

#if defined(PBL_ROUND)

    // GABBRO ROUND FOOTER

    int line_y = full_bounds.size.h - 90;

    s_footer_line = text_layer_create(
        GRect(40, line_y, full_bounds.size.w - 80, 2)
    );

    if (s_footer_line) {
        text_layer_set_background_color(
            s_footer_line, GColorDarkGray
        );

        layer_add_child(
            window_layer,
            text_layer_get_layer(s_footer_line)
        );
    }

    s_footer_label = text_layer_create(
        GRect(0, line_y + 3, full_bounds.size.w, 21)
    );

    if (s_footer_label) {
        text_layer_set_font(
            s_footer_label,
            fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD)
        );

        text_layer_set_text_alignment(
            s_footer_label,
            GTextAlignmentCenter
        );

        text_layer_set_text(
            s_footer_label,
            "GAME INFO"
        );

        text_layer_set_text_color(
            s_footer_label,
            GColorDukeBlue
        );

        text_layer_set_background_color(
            s_footer_label,
            GColorClear
        );

        layer_add_child(
            window_layer,
            text_layer_get_layer(s_footer_label)
        );
    }

    // Last data receipt, centered above the divider. Keep the established
    // Gabbro frame, text alignment and styling exactly as before.
    s_update_age = text_layer_create(
        GRect(40, line_y - 21, full_bounds.size.w - 80, 18)
    );
    if (s_update_age) {
        text_layer_set_font(s_update_age,
            fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD));
        text_layer_set_text_alignment(s_update_age,
            GTextAlignmentCenter);
        text_layer_set_text_color(s_update_age, GColorDarkGray);
        text_layer_set_background_color(s_update_age, GColorClear);
        text_layer_set_text(s_update_age, score_update_label(
            fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD),
            full_bounds.size.w - 80));
        layer_add_child(window_layer, text_layer_get_layer(s_update_age));
    }

    s_round_footer_buffer[0] = '\0';

    int line_count = 0;

    if (details_str[0]) {
        append_round_footer(details_str, false);
        line_count++;
    }

    if (time_str[0] &&
        !display_text_equal(time_str, details_str)) {

        append_round_footer(
            time_str,
            line_count > 0
        );

        line_count++;
    }

    if (broadcast_str) {
        // Gabbro has a centered footer, not Emery's three columns.
        // A short label is safe only if it fits at the existing 18-bold size
        // on the lower circular chord. Do not force a smaller footer font.
        char labeled[96];
        int n = snprintf(labeled, sizeof(labeled), "Watch: %s", broadcast_str);
        GFont font = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
        GSize label_size = graphics_text_layout_get_content_size(labeled, font,
            GRect(0,0,2048,60), GTextOverflowModeWordWrap, GTextAlignmentCenter);
        const char *shown = n > 0 && (size_t)n < sizeof(labeled) && label_size.w + 2 <= 104
            ? labeled : broadcast_str;
        append_round_footer(shown, line_count > 0);
        line_count++;
    }

    // Start below the larger GAME INFO caption.
    int text_start_y = line_y + 24;

    if (line_count == 2) {
        text_start_y += 8;
    } else if (line_count == 1) {
        text_start_y += 18;
    }

    s_time = text_layer_create(
        GRect(
            20,
            text_start_y,
            full_bounds.size.w - 40,
            68
        )
    );

    if (s_time) {
        text_layer_set_font(
            s_time,
            fitted_footer_font(s_round_footer_buffer,
                full_bounds.size.w - 40,
                full_bounds.size.h - text_start_y - 4, true)
        );

        text_layer_set_text_alignment(
            s_time,
            GTextAlignmentCenter
        );

        text_layer_set_text(
            s_time,
            s_round_footer_buffer
        );

        text_layer_set_background_color(
            s_time,
            GColorClear
        );

        layer_add_child(
            window_layer,
            text_layer_get_layer(s_time)
        );
    }

    bounds.size.h -= header_height + 98;

#else

    // EMERY RECTANGULAR FOOTER

    // Show the actual per-game watch receipt time in the existing compact
    // Emery header location; only the text changes, never its geometry.
    s_update_age = text_layer_create(
        GRect(full_bounds.size.w - 82,
              STATUS_BAR_LAYER_HEIGHT + 3, 77, 20)
    );
    if (s_update_age) {
        text_layer_set_font(s_update_age,
            fonts_get_system_font(FONT_KEY_GOTHIC_14));
        text_layer_set_text_alignment(s_update_age,
            GTextAlignmentRight);
        text_layer_set_text_color(s_update_age, GColorWhite);
        text_layer_set_background_color(s_update_age, GColorClear);
        text_layer_set_text(s_update_age, score_update_label(
            fonts_get_system_font(FONT_KEY_GOTHIC_14), 77));
        layer_add_child(window_layer, text_layer_get_layer(s_update_age));
    }

    // Keep GAME INFO at Gothic 18 Bold. Reserve its measured width first,
    // then fit the weekday and broadcaster into the two side columns.
    // The center column remains centered on the screen.
    GFont caption_font = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);
    GSize caption_size = graphics_text_layout_get_content_size(
        "GAME INFO", caption_font, GRect(0, 0, 2048, 240),
        GTextOverflowModeWordWrap, GTextAlignmentCenter);
    int16_t center_w = caption_size.w + 4;
    if (center_w < 72) center_w = 72;
    // Keep at least 50 pixels for each side. A very long caption would
    // use the smaller bold font instead of clipping the neighbors.
    if (center_w > full_bounds.size.w - 100) {
        caption_font = fonts_get_system_font(FONT_KEY_GOTHIC_14_BOLD);
        caption_size = graphics_text_layout_get_content_size(
            "GAME INFO", caption_font, GRect(0, 0, 2048, 240),
            GTextOverflowModeWordWrap, GTextAlignmentCenter);
        center_w = caption_size.w + 4;
    }
    const int16_t side_w = (full_bounds.size.w - center_w) / 2;
    center_w = full_bounds.size.w - 2 * side_w;
    const int16_t line_y = full_bounds.size.h - 60;
    const int16_t top_y = line_y + 2;
    const int16_t top_h = 29;
    const int16_t bottom_y = top_y + top_h;
    const int16_t bottom_h = full_bounds.size.h - bottom_y - 2;

    format_emery_date(details_str, side_w - 2);
    format_emery_broadcaster(broadcast_str);

    // Split date and broadcaster only after formatting, preserving each
    // nonempty line in a dedicated row and independent TextLayer.
    char *date_bottom = strchr(s_date_buffer, '\n');
    if (date_bottom) {
        *date_bottom = '\0';
        ++date_bottom;
    }

    const char *broadcast_top = s_broad_buffer;
    char *broadcast_bottom = strchr(s_broad_buffer, '\n');
    GFont watch_channel_font = NULL;
    if (broadcast_bottom) {
        *broadcast_bottom = '\0';
        ++broadcast_bottom;
    } else if (s_broad_buffer[0]) {
        // Never sacrifice broadcaster legibility for a caption.
        const char *keys[] = {FONT_KEY_GOTHIC_18_BOLD,FONT_KEY_GOTHIC_18};
        for (int i=0;i<2;++i) {
            GFont candidate=fonts_get_system_font(keys[i]);
            GSize size=graphics_text_layout_get_content_size(s_broad_buffer,candidate,GRect(0,0,2048,60),GTextOverflowModeWordWrap,GTextAlignmentCenter);
            if(size.w+2<=side_w-2 && size.h+1<=bottom_h) { watch_channel_font=candidate; break; }
        }
        if(watch_channel_font) { broadcast_top="Watch:"; broadcast_bottom=s_broad_buffer; }
    }

    s_footer_line = text_layer_create(
        GRect(0, line_y, full_bounds.size.w, 2)
    );

    if (s_footer_line) {
        text_layer_set_background_color(
            s_footer_line,
            GColorDarkGray
        );

        layer_add_child(
            window_layer,
            text_layer_get_layer(s_footer_line)
        );
    }

    // Two 1-pixel rules define full-height footer columns and stop 3 px
    // above the screen bottom, with two pixels of text clearance.
    s_emery_left_sep_x = side_w;
    s_emery_right_sep_x = side_w + center_w;
    s_footer_separators = layer_create(
        GRect(0, top_y, full_bounds.size.w,
              full_bounds.size.h - top_y - 3));
    if (s_footer_separators) {
        layer_set_update_proc(s_footer_separators,
                              draw_emery_footer_separators);
        layer_add_child(window_layer, s_footer_separators);
    }

    const int16_t gap = 2;
    const int16_t side_inner_w = side_w - gap;
    const int16_t center_inner_w = center_w - 2 * gap;

    const GRect left_top = GRect(0, top_y, side_inner_w, top_h);
    const GRect center_top = GRect(side_w + gap, top_y,
                                  center_inner_w, top_h);
    const GRect right_top = GRect(side_w + center_w + gap, top_y,
                                  side_inner_w, top_h);
    const GRect left_bottom = GRect(0, bottom_y, side_inner_w, bottom_h);
    const GRect center_bottom = GRect(side_w + gap, bottom_y,
                                     center_inner_w, bottom_h);
    const GRect right_bottom = GRect(side_w + center_w + gap, bottom_y,
                                    side_inner_w, bottom_h);

    s_details = create_emery_row_text(
        window_layer, left_top, s_date_buffer,
        fitted_emery_top_font(s_date_buffer, side_inner_w, top_h),
        GColorBlack, true);

    s_footer_label = create_emery_row_text(
        window_layer, center_top, "GAME INFO",
        caption_font, GColorBlack, true);

    s_broadcast = create_emery_row_text(
        window_layer, right_top, broadcast_top,
        fitted_emery_top_font(broadcast_top, side_inner_w, top_h),
        GColorBlack, true);

    s_details_bottom = create_emery_row_text(
        window_layer, left_bottom, date_bottom,
        fitted_emery_row_font(date_bottom, side_inner_w, bottom_h),
        GColorBlack, false);

    s_time = create_emery_row_text(
        window_layer, center_bottom, time_str,
        fitted_emery_row_font(time_str, center_inner_w, bottom_h),
        GColorBlack, false);

    s_broadcast_bottom = create_emery_row_text(
        window_layer, right_bottom, broadcast_bottom,
        watch_channel_font ? watch_channel_font : fitted_emery_row_font(broadcast_bottom, side_inner_w, bottom_h),
        GColorBlack, false);

    bounds.size.h -= header_height + 74;

#endif

    bounds.origin.y += header_height;

    // Critical: reevaluate score/schedule layout on every rebuild.
    s_score = has_no_score
        ? schedule_layer_create(bounds, g_game)
        : score_layer_create(bounds, g_game);

    if (s_score) {
        layer_add_child(window_layer, s_score);
    }

#else

    // -----------------------------------------------------
    // LEGACY PEBBLES (BASALT / CHALK / DIORITE / FLINT)
    // -----------------------------------------------------

    bounds.origin.y +=
        header_height + (has_no_score ? 12 : 4);

    bounds.size.h -=
        header_height + (has_no_score ? 12 : 4);

    s_score = has_no_score
        ? schedule_layer_create(bounds, g_game)
        : score_layer_create(bounds, g_game);

    if (s_score) {
        layer_add_child(window_layer, s_score);

        bounds.origin.y +=
            layer_get_bounds(s_score).size.h + 4;

        bounds.size.h -=
            layer_get_bounds(s_score).size.h + 4;
    }

    if (details_str[0]) {
        GRect details_bounds = bounds;
        details_bounds.size.h = 18;

        s_details = text_layer_create(details_bounds);

        if (s_details) {
            text_layer_set_font(
                s_details,
                fonts_get_system_font(FONT_KEY_GOTHIC_14)
            );

            text_layer_set_text_alignment(
                s_details,
                GTextAlignmentCenter
            );

            text_layer_set_text(
                s_details,
                details_str
            );

            layer_add_child(
                window_layer,
                text_layer_get_layer(s_details)
            );
        }

        bounds.origin.y += 14;
    }

    s_time = text_layer_create(
        GRect(
            bounds.origin.x,
            bounds.origin.y,
            bounds.size.w,
            24
        )
    );

    if (s_time) {
        text_layer_set_font(
            s_time,
            fonts_get_system_font(
                FONT_KEY_GOTHIC_18_BOLD
            )
        );

        text_layer_set_text_alignment(
            s_time,
            GTextAlignmentCenter
        );

        text_layer_set_text(s_time, time_str);

        layer_add_child(
            window_layer,
            text_layer_get_layer(s_time)
        );
    }

    s_action_indicator = action_indicator_layer_create();

    if (s_action_indicator) {
        layer_add_child(
            window_layer,
            s_action_indicator
        );
    }

#endif

    s_ui_built = true;
}

// =========================================================
// UI CLEANUP
// =========================================================

static void tear_down_ui(void) {
    if (!s_ui_built) return;

    if (s_status_bar) {
        status_bar_layer_destroy(s_status_bar);
        s_status_bar = NULL;
    }

    if (s_action_indicator) {
        layer_destroy(s_action_indicator);
        s_action_indicator = NULL;
    }

    if (s_header) {
        layer_destroy(s_header);
        s_header = NULL;
    }

    if (s_details) {
        text_layer_destroy(s_details);
        s_details = NULL;
    }

    if (s_details_bottom) {
        text_layer_destroy(s_details_bottom);
        s_details_bottom = NULL;
    }

    if (s_time) {
        text_layer_destroy(s_time);
        s_time = NULL;
    }

    if (s_broadcast) {
        text_layer_destroy(s_broadcast);
        s_broadcast = NULL;
    }

    if (s_broadcast_bottom) {
        text_layer_destroy(s_broadcast_bottom);
        s_broadcast_bottom = NULL;
    }

    if (s_footer_label) {
        text_layer_destroy(s_footer_label);
        s_footer_label = NULL;
    }

    if (s_footer_line) {
        text_layer_destroy(s_footer_line);
        s_footer_line = NULL;
    }

    if (s_footer_separators) {
        layer_destroy(s_footer_separators);
        s_footer_separators = NULL;
    }

    if (s_update_age) {
        text_layer_destroy(s_update_age);
        s_update_age = NULL;
    }

    if (s_score) {
        layer_destroy(s_score);
        s_score = NULL;
    }

    s_ui_built = false;
}

// =========================================================
// BREAKDOWN & REFRESH SUPPORT — EMERY / GABBRO
// =========================================================

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)

static void refresh_callback(GameUpdateResult state) {
    if (state != GameUpdated) {
        APP_LOG(APP_LOG_LEVEL_WARNING,
                "Game refresh failed");

        if (scoreWindow &&
            window_stack_get_top_window() == scoreWindow) {
            vibes_double_pulse();
        }

        return;
    }

    APP_LOG(APP_LOG_LEVEL_INFO,
            "Game refreshed successfully");

    if (!scoreWindow || !g_game || !s_ui_built ||
        !window_stack_contains_window(scoreWindow)) {
        return;
    }

    score_screen_reload_ui();

    if (window_stack_get_top_window() == scoreWindow) {
        vibes_short_pulse();
    }
}

#endif // Emery / Gabbro-specific score-screen rendering and controls

// Game Info is shared by the direct Select/touch controls on newer watches
// and the ActionMenu on the four legacy platforms. Keep all layout code above
// entirely platform-specific and unchanged.
static bool is_final_status(const char *time_str) {
    if (!time_str) return false;

    if (strcmp(time_str, "Final") == 0 ||
        strcmp(time_str, "FT") == 0) {
        return true;
    }

    if (strncmp(time_str, "Final/", 6) == 0 ||
        strncmp(time_str, "Final ", 6) == 0) {
        return true;
    }

    return false;
}

static void on_breakdown_loaded(
    const char *breakdown_text
) {
    if (!g_game || !scoreWindow) return;

    // Don't open an unexpected window after navigation.
    if (window_stack_get_top_window() != scoreWindow) {
        return;
    }

    show_breakdown_window(breakdown_text, g_game);
}

static void on_breakdown_error(AppError error) {
    APP_LOG(
        APP_LOG_LEVEL_ERROR,
        "Breakdown failed: %d",
        (int)error
    );

    if (scoreWindow &&
        window_stack_get_top_window() == scoreWindow) {
        vibes_double_pulse();
    }
}

static void trigger_breakdown(void) {
    if (!g_game || !scoreWindow) return;

    vibes_short_pulse();

    const char *t1_score =
        g_game->team1.score ? g_game->team1.score : "";

    const char *t2_score =
        g_game->team2.score ? g_game->team2.score : "";

    const char *time =
        g_game->time ? g_game->time : "";

    const char *details =
        g_game->details ? g_game->details : "";
    char pregame_clock[6];
    if (!display_text_equal(details,"LIVE"))
        time = format_clock_time_string(time,pregame_clock,sizeof(pregame_clock),clock_is_24h_style());

    const bool has_score =
        t1_score[0] != '\0' || t2_score[0] != '\0';

    /*
     * Do not assume that an empty numeric score means the
     * event is scheduled.
     *
     * MMA fights can be Final without having a traditional
     * team score, and postponed/canceled games also omit scores.
     */
    const bool is_final = is_final_status(time);

    const bool is_live =
        strcmp(details, "LIVE") == 0;

    const bool is_postponed =
        strcmp(details, "Postponed") == 0;

    const bool is_canceled =
        strcmp(details, "Canceled") == 0;

    const char *special_status = NULL;
    if (strcmp(details, "Abandoned") == 0) {
        special_status = "Match Abandoned";
    } else if (strcmp(details, "No Contest") == 0) {
        special_status = "No Contest";
    } else if (strcmp(details, "Forfeit") == 0) {
        special_status = "Match Forfeit";
    } else if (strcmp(details, "Delayed") == 0) {
        special_status = "Match Delayed";
    } else if (strcmp(details, "Status Pending") == 0) {
        special_status = "Status Pending";
    }

    const bool is_scheduled =
        !has_score &&
        !is_final &&
        !is_live &&
        !is_postponed &&
        !is_canceled &&
        !special_status;

    /*
     * Scheduled, postponed, and canceled games can display clear
     * status and team records directly from watch data without an
     * unnecessary ESPN breakdown request.
     */
    if (is_scheduled || is_postponed || is_canceled || special_status) {
        static char s_pregame_buffer[128];

        const char *t1_name =
            g_game->team1.name ? g_game->team1.name : "TBD";

        const char *t2_name =
            g_game->team2.name ? g_game->team2.name : "TBD";

        const char *t1_rec =
            (g_game->team1.record && g_game->team1.record[0])
                ? g_game->team1.record
                : "N/A";

        const char *t2_rec =
            (g_game->team2.record && g_game->team2.record[0])
                ? g_game->team2.record
                : "N/A";

        if (is_postponed || is_canceled || special_status) {
            snprintf(
                s_pregame_buffer,
                sizeof(s_pregame_buffer),
                "%s\n\nTeam Records:\n%s: %s\n%s: %s",
                is_postponed ? "Match Postponed" :
                    is_canceled ? "Match Canceled" : special_status,
                t1_name,
                t1_rec,
                t2_name,
                t2_rec
            );
        } else {
            snprintf(
                s_pregame_buffer,
                sizeof(s_pregame_buffer),
                "Match Scheduled\n%s\n\n"
                "Team Records:\n%s: %s\n%s: %s",
                time[0] ? time : "TBA",
                t1_name,
                t1_rec,
                t2_name,
                t2_rec
            );
        }

        show_breakdown_window(
            s_pregame_buffer,
            g_game
        );

        return;
    }

    /*
     * Live or completed events request the full ESPN breakdown
     * even when there is no traditional numeric score (e.g. MMA Final).
     */
    handle_request_breakdown(
        g_game,
        on_breakdown_loaded,
        on_breakdown_error
    );
}

void score_screen_open_breakdown(void) {
    if (!g_game || !scoreWindow ||
        window_stack_get_top_window() != scoreWindow) {
        return;
    }
    trigger_breakdown();
}

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)

// Select: breakdown
static void select_click_handler(
    ClickRecognizerRef recognizer,
    void *context
) {
    trigger_breakdown();
}

// Long Select: refresh
static void select_long_click_handler(
    ClickRecognizerRef recognizer,
    void *context
) {
    if (!g_game) return;

    update_game(g_game, refresh_callback);
}

#else

// =========================================================
// LEGACY ACTION MENU
// =========================================================

static void deferred_action_menu(void *data) {
    s_action_menu_timer = NULL;

    if (!g_game || !scoreWindow) return;

    if (window_stack_get_top_window() != scoreWindow) {
        return;
    }

    game_action_menu_open(g_game);
}

static void select_click_handler(
    ClickRecognizerRef recognizer,
    void *context
) {
    if (s_action_menu_timer) {
        app_timer_cancel(s_action_menu_timer);
        s_action_menu_timer = NULL;
    }

    s_action_menu_timer = app_timer_register(
        50,
        deferred_action_menu,
        NULL
    );
}

#endif

// =========================================================
// BUTTON CONFIGURATION
// =========================================================

static void click_config_provider(void *context) {
    window_single_click_subscribe(
        BUTTON_ID_SELECT,
        select_click_handler
    );

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    window_long_click_subscribe(
        BUTTON_ID_SELECT,
        500,
        select_long_click_handler,
        NULL
    );
#endif
}

// =========================================================
// TOUCH SUPPORT
// =========================================================

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)

static void push_result_window_callback(void *data) {
    s_result_push_timer = NULL;

    // Don't create or push a result after the score screen was closed
    // or if the user navigated to a different game.
    if (!scoreWindow || !g_game ||
        g_game->id != s_pending_fav_game_id ||
        window_stack_get_top_window() != scoreWindow) {
        return;
    }

    Window *result_window =
        result_window_create_favorite(
            g_game,
            s_pending_fav_action,
            s_pending_fav_result
        );

    if (result_window) {
        window_stack_push(result_window, true);
    }
}

static void favorite_change_callback(
    int team_id,
    FavoriteChangeResult result
) {
    s_favorite_request_pending = false;

    APP_LOG(
        APP_LOG_LEVEL_DEBUG,
        "Favorite sync result = %d",
        (int)result
    );

    if (!scoreWindow || !g_game) {
        return;
    }

    // Response belongs to a game that is no longer being viewed.
    if (g_game->id != s_pending_fav_game_id) {
        return;
    }

    if (team_id != g_game->team1.id &&
        team_id != g_game->team2.id) {
        return;
    }

    if (s_score) {
        layer_mark_dirty(s_score);
    }

    if (window_stack_get_top_window() != scoreWindow) {
        return;
    }

    s_pending_fav_action =
        (team_id == g_game->team1.id)
            ? ACTION_TEAM_1
            : ACTION_TEAM_2;

    s_pending_fav_result = result;

    if (s_result_push_timer) {
        app_timer_cancel(s_result_push_timer);
        s_result_push_timer = NULL;
    }

    s_result_push_timer = app_timer_register(
        50,
        push_result_window_callback,
        NULL
    );
}

static void open_favorite_result(
    int team_index
) {
    if (!g_game || !s_score ||
        s_result_push_timer ||
        s_favorite_request_pending) {
        return;
    }

    bool is_team1 = (team_index == 1);

    int team_id = is_team1
        ? g_game->team1.id
        : g_game->team2.id;

    s_pending_fav_game_id = g_game->id;
    s_pending_fav_action =
        is_team1 ? ACTION_TEAM_1 : ACTION_TEAM_2;

    s_favorite_request_pending = true;

    vibes_short_pulse();

    handle_request_change_favorite(
        g_game,
        team_id,
        favorite_change_callback
    );
}

static void score_touch_handler(
    const TouchEvent *event,
    void *context
) {
    if (!event ||
        event->non_navigational ||
        !scoreWindow ||
        !g_game) {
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

    if (dx > 40 && abs(dx) > abs(dy)) {
        window_stack_pop(true);
        return;
    }

    // Only short taps, not drags.
    if (abs(dx) >= 15 || abs(dy) >= 15) {
        return;
    }

    Layer *root = window_get_root_layer(scoreWindow);
    GRect bounds = layer_get_bounds(root);

    int screen_h = bounds.size.h;

    int footer_y =
        screen_h - PBL_IF_ROUND_ELSE(90, 60);

    if (event->y > footer_y) {
        trigger_breakdown();
        return;
    }

    if (!s_score) return;

    // Use actual score-layer coordinates for star hitboxes.
    GRect frame = layer_get_frame(s_score);

    int half_w = frame.size.w / 2;

    int star1_x =
        frame.origin.x + half_w / 2;

    int star2_x =
        frame.origin.x + half_w + half_w / 2;

#if defined(PBL_PLATFORM_GABBRO)
    star1_x += 10;
    star2_x -= 10;
#endif

    int star_y = frame.origin.y + 12;

    if (abs(event->y - star_y) <= 20) {
        if (abs(event->x - star1_x) <= 25) {
            open_favorite_result(1);
        } else if (abs(event->x - star2_x) <= 25) {
            open_favorite_result(2);
        }
    }
}

#endif

// =========================================================
// WINDOW LIFECYCLE
// =========================================================

static void window_load(Window *window) {
    build_ui(window);
}

static void window_unload(Window *window) {
    handle_cancel_breakdown_request();

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (s_result_push_timer) {
        app_timer_cancel(s_result_push_timer);
        s_result_push_timer = NULL;
    }
    s_touch_active = false;
#else
    if (s_action_menu_timer) {
        app_timer_cancel(s_action_menu_timer);
        s_action_menu_timer = NULL;
    }
#endif

    tear_down_ui();
    g_game = NULL;
}

static void window_disappear(Window *window) {
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)

    // A late ESPN response must not open a different game.
    handle_cancel_breakdown_request();

    if (s_result_push_timer) {
        app_timer_cancel(s_result_push_timer);
        s_result_push_timer = NULL;
    }

    if (s_touch_subscribed) {
        touch_service_unsubscribe();
        s_touch_subscribed = false;
    }

    s_touch_active = false;

    app_touch_navigation_enable(true);

#else
    if (s_action_menu_timer) {
        app_timer_cancel(s_action_menu_timer);
        s_action_menu_timer = NULL;
    }
#endif
}

static void window_appear(Window *window) {
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    s_touch_active = false;

    if (touch_service_is_enabled() &&
        !s_touch_subscribed) {

        app_touch_navigation_enable(false);
        touch_service_subscribe(
            score_touch_handler,
            NULL
        );

        s_touch_subscribed = true;
    }
#endif
}

// =========================================================
// PUBLIC FUNCTIONS
// =========================================================

void show_score_screen(Game *game) {
    if (!game) return;

    handle_cancel_breakdown_request();

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (s_result_push_timer) {
        app_timer_cancel(s_result_push_timer);
        s_result_push_timer = NULL;
    }
#endif

    bool already_loaded =
        scoreWindow && s_ui_built;

    if (already_loaded) {
        tear_down_ui();
    }

    g_game = game;

    if (!scoreWindow) {
        scoreWindow = window_create();

        if (!scoreWindow) {
            APP_LOG(
                APP_LOG_LEVEL_ERROR,
                "Failed to create score window"
            );
            return;
        }

        WindowHandlers handlers = {0};

        handlers.load = window_load;
        handlers.unload = window_unload;
        handlers.appear = window_appear;
        handlers.disappear = window_disappear;

        window_set_window_handlers(
            scoreWindow,
            handlers
        );

        window_set_click_config_provider(
            scoreWindow,
            click_config_provider
        );
    }

    if (already_loaded) {
        build_ui(scoreWindow);
    }

    if (!window_stack_contains_window(scoreWindow)) {
        window_stack_push(scoreWindow, true);
    }
}

void hide_score_screen(void) {
    if (!scoreWindow) return;

    handle_cancel_breakdown_request();

    window_stack_remove(scoreWindow, true);
}

void score_screen_reload_ui(void) {
    if (!scoreWindow || !g_game || !s_ui_built ||
        !window_stack_contains_window(scoreWindow)) {
        return;
    }

    // Destroy old TextLayers before another draw can use
    // string pointers replaced by games-handler.c.
    tear_down_ui();

    // Rebuild both the text and the appropriate game layer.
    // This also handles scheduled -> live transitions.
    build_ui(scoreWindow);

    if (s_score) {
        layer_mark_dirty(s_score);
    }
}
