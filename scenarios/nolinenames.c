/* nolinenames.so: LD_PRELOAD into fppd to make every GPIO line unnamed, as
 * on a board whose device tree has no gpio-line-names (a SanCloud
 * BeagleBone Enhanced): libgpiod v2's gpiod_line_info_get_name() answers
 * NULL, which libgpiodcxx's line_info::name() turns into "". Chips, labels
 * and line requests are the kernel's, unchanged.
 */
#include <stddef.h>

struct gpiod_line_info;

const char* gpiod_line_info_get_name(struct gpiod_line_info* info) {
    (void)info;
    return NULL;
}
