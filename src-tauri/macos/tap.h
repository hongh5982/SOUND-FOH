// Sound FOH correction engine on macOS: system audio through a Core Audio process tap.
#ifndef SFOH_TAP_H
#define SFOH_TAP_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

// Processes `frames` interleaved stereo float frames in place, on the real-time audio thread.
typedef void (*sfoh_process_cb)(void *ctx, float *buf, uint32_t frames);

typedef struct sfoh_tap sfoh_tap;

// Name of the current default output device into buf (UTF-8). False when there is none.
bool sfoh_default_output_name(char *buf, size_t len);
// True when an output device with this name exists.
bool sfoh_output_exists(const char *name);
// Starts: every app's sound (except this process) is taken from the speakers and handed to `cb`, then played
// on the output device `name`. NULL on failure; `err` (may be NULL) gets a short reason.
sfoh_tap *sfoh_tap_start(const char *name, sfoh_process_cb cb, void *ctx, double *rate, char *err, size_t errlen);
// True while the session's output device still exists.
bool sfoh_tap_alive(sfoh_tap *s);
// Audio blocks the session has handled so far: stops growing when Core Audio stopped calling it
// (after sleep, a sample-rate change or a restart of the Mac's audio system).
uint64_t sfoh_tap_blocks(sfoh_tap *s);
// The speaker's sample rate now (0 when it can't be read).
double sfoh_tap_rate(sfoh_tap *s);
void sfoh_tap_stop(sfoh_tap *s);

#endif
