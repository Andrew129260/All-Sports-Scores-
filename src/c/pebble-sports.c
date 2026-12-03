#include "pebble.h"
#include "ui/screens/sports-menu.h"
#include "ui/screens/game-category-menu.h"
#include "data/comms.h"
#include "data/prefs-handler.h"
#include "image-cache.h"
#include "data/app-options.h"
#include "ui/screens/settings-menu.h"

static void init() {
    load_settings();
    app_options_load();
    setup_comms();
    
    // Boot the global cache before any menus open!
    image_cache_init(); 
    
    // Opt-in to the native Pebble OS touch bridge for MenuLayers!
    #if defined(PBL_PLATFORM_EMERY) || defined(PBL_PLATFORM_GABBRO)
    app_touch_navigation_enable(true);
    #endif
    
    show_sports_menu();
}

static void deinit() {
    app_options_release_light();
    hide_settings_menu();
    destroy_comms();
    hide_game_category_menu();
    hide_sports_menu();
    
    // Clean up memory on exit
    image_cache_deinit(); 
}

int main(void) {
  init();
  app_event_loop();
  deinit();
}
