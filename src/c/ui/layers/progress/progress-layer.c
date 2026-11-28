#include <stdbool.h>
#include "progress-layer.h"

#define MIN(a,b) (((a)<(b))?(a):(b))
#define MAX(a,b) (((a)>(b))?(a):(b))

typedef struct {
    PropertyAnimationImplementation prop_anim_impl;
    PropertyAnimation *prop_anim;
    Animation *animation;
    int16_t progress_percent;
    int16_t corner_radius;
    GColor foreground_color;
    GColor background_color;
} ProgressLayerData;

static GRect progress_bar_get_bounds(unsigned int progress_percent, GRect layer_bounds) {
    int width = 100;
    return GRect(((layer_bounds.size.w + width) * progress_percent / 100) - width, layer_bounds.origin.y, width, layer_bounds.size.h);
}

static void progress_layer_update_proc(ProgressLayer* progress_layer, GContext* ctx) {
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(progress_layer);
    if (!data) return;

    GRect bounds = layer_get_bounds(progress_layer);

    graphics_context_set_fill_color(ctx, data->background_color);
    graphics_fill_rect(ctx, bounds, data->corner_radius, GCornersAll);

    GRect progress_bar_bounds = progress_bar_get_bounds(data->progress_percent, bounds);
    graphics_context_set_fill_color(ctx, data->foreground_color);
    graphics_fill_rect(ctx, progress_bar_bounds, data->corner_radius, GCornersAll);
}

void update_anim_progress(void *subject, int16_t progress) {
    ProgressLayer *progress_layer = (ProgressLayer*) subject;
    progress_layer_set_progress(progress_layer, progress);
}

int16_t get_anim_progress(void *subject) {
    ProgressLayer *progress_layer = (ProgressLayer*) subject;
    return progress_layer_get_progress(progress_layer);
}

static void animation_stopped_handler(Animation *animation, bool finished, void *context) {
    (void)finished;
    ProgressLayer *progress_layer = (ProgressLayer*) context;
    if (!progress_layer) return;

    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(progress_layer);
    if (data && data->animation == animation) {
        data->animation = NULL;
        data->prop_anim = NULL;
    }
}

static void stop_animation(ProgressLayerData *data) {
    if (!data) return;

    // Preserve both handles before clearing the stored references.
    PropertyAnimation *prop_anim = data->prop_anim;
    Animation *anim = data->animation;

    // Clear references before unscheduling because animation_unschedule()
    // invokes the stopped handler.
    data->animation = NULL;
    data->prop_anim = NULL;

    if (anim) {
        animation_unschedule(anim);
    }

    // Explicitly release the PropertyAnimation allocated by
    // property_animation_create().
    if (prop_anim) {
        property_animation_destroy(prop_anim);
    }
}

static void init_animation(ProgressLayer *progress_layer, ProgressLayerData *data) {
    static int16_t from_int = 0;
    static int16_t to_int = 100;

    stop_animation(data);

    data->progress_percent = 0;
    layer_mark_dirty(progress_layer);

    data->prop_anim = property_animation_create(&data->prop_anim_impl, progress_layer, &from_int, &to_int);
    if (!data->prop_anim) return;

    property_animation_set_from_int16(data->prop_anim, &from_int);
    property_animation_set_to_int16(data->prop_anim, &to_int);

    data->animation = property_animation_get_animation(data->prop_anim);
    animation_set_curve(data->animation, AnimationCurveEaseInOut);
    animation_set_duration(data->animation, 1000);
    animation_set_play_count(data->animation, ANIMATION_PLAY_COUNT_INFINITE);
    animation_set_handlers(data->animation, (AnimationHandlers) {
        .stopped = animation_stopped_handler
    }, progress_layer);

    if (!animation_schedule(data->animation)) {
        property_animation_destroy(data->prop_anim);
        data->prop_anim = NULL;
        data->animation = NULL;
    }
}

ProgressLayer* progress_layer_create(GRect frame) {
    ProgressLayer *progress_layer = layer_create_with_data(frame, sizeof(ProgressLayerData));
    if (!progress_layer) return NULL;

    layer_set_update_proc(progress_layer, progress_layer_update_proc);
    layer_mark_dirty(progress_layer);

    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(progress_layer);
    if (!data) {
        layer_destroy(progress_layer);
        return NULL;
    }

    data->prop_anim = NULL;
    data->animation = NULL;
    data->progress_percent = 0;
    data->corner_radius = 1;
    data->foreground_color = GColorBlack;
    data->background_color = GColorWhite;

    data->prop_anim_impl = (PropertyAnimationImplementation) {
        .base = {
            .update = (AnimationUpdateImplementation) property_animation_update_int16,
        },
        .accessors = {
            .getter = { .int16 = get_anim_progress, },
            .setter = { .int16 = update_anim_progress, },
        },
    };

    init_animation(progress_layer, data);

    return progress_layer;
}

void progress_layer_destroy(ProgressLayer* progress_layer) {
    if (progress_layer) {
        ProgressLayerData *layer_data = (ProgressLayerData*) layer_get_data(progress_layer);
        stop_animation(layer_data);
        layer_destroy(progress_layer);
    }
}

void progress_layer_set_progress(ProgressLayer* progress_layer, int16_t progress_percent) {
    if (!progress_layer) return;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(progress_layer);
    if (!data) return;

    data->progress_percent = MAX(0, MIN(100, progress_percent));
    layer_mark_dirty(progress_layer);
}

int16_t progress_layer_get_progress(ProgressLayer* progress_layer) {
    if (!progress_layer) return 0;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(progress_layer);
    return data ? data->progress_percent : 0;
}

void progress_layer_set_corner_radius(ProgressLayer* progress_layer, uint16_t corner_radius) {
    if (!progress_layer) return;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(progress_layer);
    if (!data) return;

    data->corner_radius = corner_radius;
    layer_mark_dirty(progress_layer);
}

void progress_layer_set_foreground_color(ProgressLayer* progress_layer, GColor color) {
    if (!progress_layer) return;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(progress_layer);
    if (!data) return;

    data->foreground_color = color;
    layer_mark_dirty(progress_layer);
}

void progress_layer_set_background_color(ProgressLayer* progress_layer, GColor color) {
    if (!progress_layer) return;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(progress_layer);
    if (!data) return;

    data->background_color = color;
    layer_mark_dirty(progress_layer);
}

void progress_layer_set_hidden(ProgressLayer* progress_layer, bool hidden) {
    if (!progress_layer) return;
    ProgressLayerData *data = (ProgressLayerData *)layer_get_data(progress_layer);
    layer_set_hidden(progress_layer, hidden);

    if (!data) return;

    if (hidden) {
        stop_animation(data);
    } else if (!data->animation) {
        init_animation(progress_layer, data);
    }
}