#include "pebble.h"
#include "schedule-layer.h"
#include "../../data/display-time.h"
#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
static const GPoint s_star_points[] = {
    {0, -8}, {2, -2}, {8, -2}, {3, 2}, {5, 8},
    {0, 4}, {-5, 8}, {-3, 2}, {-8, -2}, {-2, -2}
};

static const GPathInfo s_star_path_info = {
    .num_points = 10,
    .points = (GPoint *)s_star_points
};

static void draw_star(GContext *ctx, GPoint center, bool filled) {
    GPath *star_path = gpath_create(&s_star_path_info);
    if (!star_path) {
        return;
    }

    gpath_move_to(star_path, center);

    if (filled) {
        graphics_context_set_fill_color(ctx, PBL_IF_COLOR_ELSE(GColorChromeYellow, GColorBlack));
        gpath_draw_filled(ctx, star_path);
    }
    graphics_context_set_stroke_color(ctx, GColorBlack);
    graphics_context_set_stroke_width(ctx, 1);
    gpath_draw_outline(ctx, star_path);
    gpath_destroy(star_path);
}
#endif

#if defined(PBL_PLATFORM_GABBRO)
// A scheduled game's record is not a live score, but the short records still
// deserve to be easy to read. Use 28 bold when it fits and shrink only for
// wider records (for example 15-7-5).
static GFont fitted_gabbro_record_font(const char *text, int16_t width) {
    const char *keys[] = {
        FONT_KEY_GOTHIC_28_BOLD,
        FONT_KEY_GOTHIC_24_BOLD,
        FONT_KEY_GOTHIC_18_BOLD
    };
    for (int i = 0; i < 3; ++i) {
        GFont font = fonts_get_system_font(keys[i]);
        GSize size = graphics_text_layout_get_content_size(
            text ? text : "", font, GRect(0, 0, 2048, 60),
            GTextOverflowModeWordWrap, GTextAlignmentCenter);
        if (size.w <= width) return font;
    }
    return fonts_get_system_font(keys[2]);
}
#endif

#if defined(PBL_PLATFORM_EMERY)
// Scheduled games show team records in place of scores. Give short records
// more weight on Emery while keeping long records inside their columns.
static GFont fitted_emery_record_font(const char *text, int16_t width) {
    const char *keys[] = {
        FONT_KEY_GOTHIC_28_BOLD,
        FONT_KEY_GOTHIC_24_BOLD,
        FONT_KEY_GOTHIC_18_BOLD
    };
    for (int i = 0; i < 3; ++i) {
        GFont font = fonts_get_system_font(keys[i]);
        GSize size = graphics_text_layout_get_content_size(
            text ? text : "", font, GRect(0, 0, 2048, 60),
            GTextOverflowModeWordWrap, GTextAlignmentCenter);
        if (size.w <= width) return font;
    }
    return fonts_get_system_font(keys[2]);
}
#endif

static void schedule_update_proc(Layer *layer, GContext *ctx) {
    Game **game_ptr = (Game **)layer_get_data(layer);
    if (!game_ptr || !*game_ptr) return;

    Game *game = *game_ptr;

    GRect layer_bounds = layer_get_bounds(layer);
    int half_w = layer_bounds.size.w / 2;

    graphics_context_set_fill_color(ctx, GColorBlack);
    graphics_context_set_text_color(ctx, GColorBlack);

    // VISUAL FIX: Shorten center line to perfectly match the live score layout
    int sep_h = layer_bounds.size.h;
    #if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
        sep_h = 100;
    #endif
    GRect separator_bounds = GRect(half_w - 1, 0, 2, sep_h);
    graphics_fill_rect(ctx, separator_bounds, 0, GCornerNone);

    int team_y = -4;
    int rec_y = 26;

    GFont font_team = fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD);
    GFont font_rec = fonts_get_system_font(FONT_KEY_GOTHIC_18_BOLD);

    #if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
        font_team = fonts_get_system_font(FONT_KEY_GOTHIC_28_BOLD);
        font_rec = fonts_get_system_font(FONT_KEY_GOTHIC_24_BOLD);

        #if defined(PBL_PLATFORM_GABBRO)
            draw_star(ctx, GPoint(half_w / 2 + 10, 12), game->team1.favorite);
            draw_star(ctx, GPoint(half_w + (half_w / 2) - 10, 12), game->team2.favorite);
        #else
            draw_star(ctx, GPoint(half_w / 2, 12), game->team1.favorite);
            draw_star(ctx, GPoint(half_w + (half_w / 2), 12), game->team2.favorite);
        #endif

        team_y = 16;
        rec_y = 48;

        #if defined(PBL_PLATFORM_GABBRO)
            rec_y = 52;
        #endif
    #endif

    int side_pad = 0;
    #if defined(PBL_PLATFORM_GABBRO)
        side_pad = 20;
    #endif

    const char *t1_name = game->team1.name ? game->team1.name : "";
    const char *t2_name = game->team2.name ? game->team2.name : "";
    const char *t1_rec = game->team1.record ? game->team1.record : "";
    const char *t2_rec = game->team2.record ? game->team2.record : "";

#if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    if (game_is_pregame(game)) { t1_rec = "--"; t2_rec = "--"; }
#endif
    GFont t1_rec_font = font_rec;
    GFont t2_rec_font = font_rec;
    int record_h = 28;

    #if defined(PBL_PLATFORM_EMERY)
        int rec_w = half_w - side_pad - 2;
        t1_rec_font = fitted_emery_record_font(t1_rec, rec_w);
        t2_rec_font = fitted_emery_record_font(t2_rec, rec_w);
        record_h = 36;
    #endif

    #if defined(PBL_PLATFORM_GABBRO)
        int rec_w = half_w - side_pad - 2;
        t1_rec_font = fitted_gabbro_record_font(t1_rec, rec_w);
        t2_rec_font = fitted_gabbro_record_font(t2_rec, rec_w);
        record_h = 36;
    #endif

    graphics_draw_text(ctx, t1_name, font_team, GRect(side_pad, team_y, half_w - side_pad - 2, 32), GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    graphics_draw_text(ctx, t2_name, font_team, GRect(half_w + 2, team_y, half_w - side_pad - 2, 32), GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);

    graphics_draw_text(ctx, t1_rec, t1_rec_font, GRect(side_pad, rec_y, half_w - side_pad - 2, record_h), GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
    graphics_draw_text(ctx, t2_rec, t2_rec_font, GRect(half_w + 2, rec_y, half_w - side_pad - 2, record_h), GTextOverflowModeTrailingEllipsis, GTextAlignmentCenter, NULL);
}

Layer *schedule_layer_create(GRect bounds, Game *game) {
    if (!game) return NULL;

    // LAYER HEIGHT FIX: Ensure the layer is tall enough on Emery/Gabbro!
    #if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
        bounds.size.h = 130;
    #else
        bounds.size.h = 56;
    #endif

    #ifdef PBL_ROUND
        bounds.size.w -= 32;
        bounds.origin.x += 16;
    #endif

    Layer *schedule = layer_create_with_data(bounds, sizeof(Game *));
    if (!schedule) return NULL;

    Game **layer_data = (Game **)layer_get_data(schedule);
    *layer_data = game;
    layer_set_update_proc(schedule, schedule_update_proc);

    return schedule;
}
