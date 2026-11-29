#include <stdbool.h>
#include "progress-layer.h"

#define PROGRESS_TICK_MS 180

typedef struct {
    AppTimer *tick_timer;
    bool running;
    int16_t progress_percent;
    int16_t corner_radius;
    GColor foreground_color;
    GColor background_color;
} ProgressLayerData;

static GRect progress_bar_get_bounds(unsigned int progress_percent, GRect bounds) {
    const int width = 100;
    return GRect(((bounds.size.w + width) * progress_percent / 100) - width,
                 bounds.origin.y, width, bounds.size.h);
}

static void progress_layer_update_proc(Layer *layer, GContext *ctx) {
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(layer);
    if (!data) return;

    GRect bounds = layer_get_bounds(layer);
    graphics_context_set_fill_color(ctx, data->background_color);
    graphics_fill_rect(ctx, bounds, data->corner_radius, GCornersAll);

    graphics_context_set_fill_color(ctx, data->foreground_color);
    graphics_fill_rect(ctx,
                       progress_bar_get_bounds(data->progress_percent, bounds),
                       data->corner_radius, GCornersAll);
}

static void progress_tick(void *context) {
    ProgressLayer *layer = (ProgressLayer *)context;
    if (!layer) return;

    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(layer);
    if (!data) return;

    data->tick_timer = NULL;
    if (!data->running) return;

    data->progress_percent += 18;
    if (data->progress_percent > 100) data->progress_percent = 0;
    layer_mark_dirty(layer);

    data->tick_timer = app_timer_register(PROGRESS_TICK_MS, progress_tick, layer);
    if (!data->tick_timer) data->running = false;
}

static void start_progress(ProgressLayer *layer, ProgressLayerData *data) {
    if (!layer || !data || data->running) return;

    data->progress_percent = 40;
    layer_mark_dirty(layer);
    data->running = true;
    data->tick_timer = app_timer_register(PROGRESS_TICK_MS, progress_tick, layer);
    if (!data->tick_timer) data->running = false;
}

static void stop_progress(ProgressLayerData *data) {
    if (!data) return;
    data->running = false;

    AppTimer *timer = data->tick_timer;
    data->tick_timer = NULL;
    if (timer) app_timer_cancel(timer);
}

ProgressLayer *progress_layer_create(GRect frame) {
    ProgressLayer *layer = layer_create_with_data(frame, sizeof(ProgressLayerData));
    if (!layer) return NULL;

    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(layer);
    if (!data) {
        layer_destroy(layer);
        return NULL;
    }

    data->tick_timer = NULL;
    data->running = false;
    data->progress_percent = 40;
    data->corner_radius = 1;
    data->foreground_color = GColorBlack;
    data->background_color = GColorWhite;

    layer_set_update_proc(layer, progress_layer_update_proc);
    start_progress(layer, data);
    return layer;
}

void progress_layer_destroy(ProgressLayer *layer) {
    if (!layer) return;
    stop_progress((ProgressLayerData *)layer_get_data(layer));
    layer_destroy(layer);
}

void progress_layer_set_progress(ProgressLayer *layer, int16_t percent) {
    if (!layer) return;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(layer);
    if (!data) return;
    data->progress_percent = percent < 0 ? 0 : (percent > 100 ? 100 : percent);
    layer_mark_dirty(layer);
}

int16_t progress_layer_get_progress(ProgressLayer *layer) {
    if (!layer) return 0;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(layer);
    return data ? data->progress_percent : 0;
}

void progress_layer_set_corner_radius(ProgressLayer *layer, uint16_t radius) {
    if (!layer) return;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(layer);
    if (!data) return;
    data->corner_radius = radius;
    layer_mark_dirty(layer);
}

void progress_layer_set_foreground_color(ProgressLayer *layer, GColor color) {
    if (!layer) return;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(layer);
    if (!data) return;
    data->foreground_color = color;
    layer_mark_dirty(layer);
}

void progress_layer_set_background_color(ProgressLayer *layer, GColor color) {
    if (!layer) return;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(layer);
    if (!data) return;
    data->background_color = color;
    layer_mark_dirty(layer);
}

void progress_layer_set_hidden(ProgressLayer *layer, bool hidden) {
    if (!layer) return;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(layer);
    layer_set_hidden(layer, hidden);
    if (!data) return;

    if (hidden) stop_progress(data);
    else start_progress(layer, data);
}
