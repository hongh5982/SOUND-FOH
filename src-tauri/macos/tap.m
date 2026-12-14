// Sound FOH correction engine on macOS: system audio through a Core Audio process tap (macOS 14.2+).
// The tap and aggregate-device setup follows eqtune (https://github.com/y7nieSEl5/eqtune, MIT OR Apache-2.0).
#import <Foundation/Foundation.h>
#import <CoreAudio/CoreAudio.h>
#import <CoreAudio/CATapDescription.h>
#import <CoreAudio/AudioHardwareTapping.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include "tap.h"

#define MAX_FRAMES 16384

static void set_err(char *err, size_t len, NSString *msg, OSStatus st) {
    if (!err || !len) return;
    NSString *s = st ? [NSString stringWithFormat:@"%@ (%d)", msg, (int)st] : msg;
    strlcpy(err, s.UTF8String, len);
}

static AudioObjectPropertyAddress addr_of(AudioObjectPropertySelector sel, AudioObjectPropertyScope scope) {
    AudioObjectPropertyAddress a = { sel, scope, kAudioObjectPropertyElementMain };
    return a;
}

static NSString *device_name(AudioObjectID dev) {
    CFStringRef name = NULL;
    UInt32 size = sizeof(name);
    AudioObjectPropertyAddress a = addr_of(kAudioObjectPropertyName, kAudioObjectPropertyScopeGlobal);
    if (AudioObjectGetPropertyData(dev, &a, 0, NULL, &size, &name) != noErr || !name) return nil;
    return (__bridge_transfer NSString *)name;
}

static NSString *device_uid(AudioObjectID dev) {
    CFStringRef uid = NULL;
    UInt32 size = sizeof(uid);
    AudioObjectPropertyAddress a = addr_of(kAudioDevicePropertyDeviceUID, kAudioObjectPropertyScopeGlobal);
    if (AudioObjectGetPropertyData(dev, &a, 0, NULL, &size, &uid) != noErr || !uid) return nil;
    return (__bridge_transfer NSString *)uid;
}

static UInt32 output_channels(AudioObjectID dev) {
    AudioObjectPropertyAddress a = addr_of(kAudioDevicePropertyStreamConfiguration, kAudioObjectPropertyScopeOutput);
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(dev, &a, 0, NULL, &size) != noErr || size == 0) return 0;
    AudioBufferList *list = malloc(size);
    UInt32 n = 0;
    if (AudioObjectGetPropertyData(dev, &a, 0, NULL, &size, list) == noErr)
        for (UInt32 i = 0; i < list->mNumberBuffers; i++) n += list->mBuffers[i].mNumberChannels;
    free(list);
    return n;
}

static AudioObjectID find_output(NSString *want) {
    AudioObjectPropertyAddress a = addr_of(kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal);
    UInt32 size = 0;
    if (AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &a, 0, NULL, &size) != noErr) return kAudioObjectUnknown;
    UInt32 n = size / sizeof(AudioObjectID);
    AudioObjectID *ids = malloc(size);
    AudioObjectID found = kAudioObjectUnknown;
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &size, ids) == noErr) {
        for (UInt32 i = 0; i < n && found == kAudioObjectUnknown; i++)
            if (output_channels(ids[i]) > 0 && [device_name(ids[i]) isEqualToString:want]) found = ids[i];
    }
    free(ids);
    return found;
}

static AudioObjectID default_output(void) {
    AudioObjectID dev = kAudioObjectUnknown;
    UInt32 size = sizeof(dev);
    AudioObjectPropertyAddress a = addr_of(kAudioHardwarePropertyDefaultOutputDevice, kAudioObjectPropertyScopeGlobal);
    AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, 0, NULL, &size, &dev);
    return dev;
}

bool sfoh_default_output_name(char *buf, size_t len) {
    @autoreleasepool {
        NSString *n = device_name(default_output());
        if (!n || !buf || !len) return false;
        strlcpy(buf, n.UTF8String, len);
        return true;
    }
}

bool sfoh_output_exists(const char *name) {
    @autoreleasepool {
        return name && find_output([NSString stringWithUTF8String:name]) != kAudioObjectUnknown;
    }
}

struct sfoh_tap {
    AudioObjectID tap, agg, out;
    AudioDeviceIOProcID proc;
    sfoh_process_cb cb;
    void *ctx;
    UInt32 left, right;   // 0-based output channels the Mac uses for stereo on this device
    float *scratch;       // MAX_FRAMES interleaved stereo frames
    volatile uint64_t blocks;   // audio blocks handled (read by the engine to see that the sound still flows)
};

// One block: the tap's stereo sound in, through the correction, out to the speaker's stereo pair.
static OSStatus io_proc(AudioObjectID dev, const AudioTimeStamp *now, const AudioBufferList *in, const AudioTimeStamp *inTime,
                        AudioBufferList *out, const AudioTimeStamp *outTime, void *client) {
    (void)dev; (void)now; (void)inTime; (void)outTime;
    struct sfoh_tap *s = client;
    s->blocks++;
    if (!out) return noErr;
    for (UInt32 b = 0; b < out->mNumberBuffers; b++)
        if (out->mBuffers[b].mData) memset(out->mBuffers[b].mData, 0, out->mBuffers[b].mDataByteSize);

    // frames in this block, from the first output buffer
    if (out->mNumberBuffers == 0 || !out->mBuffers[0].mNumberChannels) return noErr;
    UInt32 frames = out->mBuffers[0].mDataByteSize / sizeof(float) / out->mBuffers[0].mNumberChannels;
    if (frames > MAX_FRAMES) frames = MAX_FRAMES;

    // the tap: one interleaved stereo buffer (or two mono ones)
    float *x = s->scratch;
    memset(x, 0, frames * 2 * sizeof(float));
    if (in && in->mNumberBuffers >= 1 && in->mBuffers[0].mData) {
        const AudioBuffer *b0 = &in->mBuffers[0];
        if (b0->mNumberChannels >= 2) {
            UInt32 nc = b0->mNumberChannels, nf = b0->mDataByteSize / sizeof(float) / nc;
            const float *p = b0->mData;
            for (UInt32 i = 0; i < frames && i < nf; i++) { x[2 * i] = p[i * nc]; x[2 * i + 1] = p[i * nc + 1]; }
        } else if (in->mNumberBuffers >= 2 && in->mBuffers[1].mData) {
            const float *l = b0->mData, *r = in->mBuffers[1].mData;
            UInt32 nf = b0->mDataByteSize / sizeof(float);
            for (UInt32 i = 0; i < frames && i < nf; i++) { x[2 * i] = l[i]; x[2 * i + 1] = r[i]; }
        }
    }

    if (s->cb) s->cb(s->ctx, x, frames);

    // put left and right on the device's stereo channels, wherever they sit among its buffers
    UInt32 base = 0;
    for (UInt32 b = 0; b < out->mNumberBuffers; b++) {
        AudioBuffer *ob = &out->mBuffers[b];
        UInt32 nc = ob->mNumberChannels;
        if (!ob->mData || !nc) { base += nc; continue; }
        float *p = ob->mData;
        UInt32 nf = ob->mDataByteSize / sizeof(float) / nc;
        for (int side = 0; side < 2; side++) {
            UInt32 ch = side ? s->right : s->left;
            if (ch < base || ch >= base + nc) continue;
            UInt32 c = ch - base;
            for (UInt32 i = 0; i < frames && i < nf; i++) p[i * nc + c] = x[2 * i + side];
        }
        base += nc;
    }
    return noErr;
}

static AudioObjectID self_process(void) {
    pid_t pid = getpid();
    AudioObjectID obj = kAudioObjectUnknown;
    UInt32 size = sizeof(obj);
    AudioObjectPropertyAddress a = addr_of(kAudioHardwarePropertyTranslatePIDToProcessObject, kAudioObjectPropertyScopeGlobal);
    AudioObjectGetPropertyData(kAudioObjectSystemObject, &a, sizeof(pid), &pid, &size, &obj);
    return obj;
}

sfoh_tap *sfoh_tap_start(const char *name, sfoh_process_cb cb, void *ctx, double *rate, char *err, size_t errlen) {
    @autoreleasepool {
        AudioObjectID out = name ? find_output([NSString stringWithUTF8String:name]) : kAudioObjectUnknown;
        if (out == kAudioObjectUnknown) { set_err(err, errlen, @"no such output device", 0); return NULL; }
        NSString *out_uid = device_uid(out);
        if (!out_uid) { set_err(err, errlen, @"no device UID", 0); return NULL; }

        // stereo, every process but this one; the original sound is muted only while it is tapped,
        // so stopping the engine gives the plain sound back at once
        AudioObjectID me = self_process();
        CATapDescription *desc = [[CATapDescription alloc] initStereoGlobalTapButExcludeProcesses:(me ? @[ @(me) ] : @[])];
        desc.name = @"Sound FOH";
        desc.privateTap = YES;
        desc.muteBehavior = CATapMutedWhenTapped;
        NSString *tap_uid = desc.UUID.UUIDString;
        AudioObjectID tap = kAudioObjectUnknown;
        OSStatus st = AudioHardwareCreateProcessTap(desc, &tap);
        if (st != noErr || tap == kAudioObjectUnknown) { set_err(err, errlen, @"AudioHardwareCreateProcessTap", st); return NULL; }

        // the speaker (clock and playback) plus the tap (input) in one private device: one clock, no drift
        NSDictionary *agg_desc = @{
            @(kAudioAggregateDeviceNameKey): @"Sound FOH",
            @(kAudioAggregateDeviceUIDKey): [@"com.sfoh.eq-" stringByAppendingString:tap_uid],
            @(kAudioAggregateDeviceMainSubDeviceKey): out_uid,
            @(kAudioAggregateDeviceIsPrivateKey): @YES,
            @(kAudioAggregateDeviceSubDeviceListKey): @[ @{ @(kAudioSubDeviceUIDKey): out_uid } ],
            @(kAudioAggregateDeviceTapListKey): @[ @{ @(kAudioSubTapUIDKey): tap_uid } ],
            @(kAudioAggregateDeviceTapAutoStartKey): @YES,
        };
        AudioObjectID agg = kAudioObjectUnknown;
        st = AudioHardwareCreateAggregateDevice((__bridge CFDictionaryRef)agg_desc, &agg);
        if (st != noErr || agg == kAudioObjectUnknown) {
            set_err(err, errlen, @"AudioHardwareCreateAggregateDevice", st);
            AudioHardwareDestroyProcessTap(tap);
            return NULL;
        }

        struct sfoh_tap *s = calloc(1, sizeof(struct sfoh_tap));
        s->tap = tap; s->agg = agg; s->out = out; s->cb = cb; s->ctx = ctx;
        s->scratch = calloc(MAX_FRAMES * 2, sizeof(float));
        s->left = 0; s->right = 1;
        UInt32 pair[2] = { 1, 2 }, size = sizeof(pair);
        AudioObjectPropertyAddress pa = addr_of(kAudioDevicePropertyPreferredChannelsForStereo, kAudioObjectPropertyScopeOutput);
        if (AudioObjectGetPropertyData(out, &pa, 0, NULL, &size, pair) == noErr && pair[0] >= 1 && pair[1] >= 1) {
            s->left = pair[0] - 1; s->right = pair[1] - 1;
        }

        Float64 sr = 0; size = sizeof(sr);
        AudioObjectPropertyAddress ra = addr_of(kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal);
        AudioObjectGetPropertyData(agg, &ra, 0, NULL, &size, &sr);
        if (rate) *rate = sr > 0 ? sr : 48000;

        st = AudioDeviceCreateIOProcID(agg, io_proc, s, &s->proc);
        if (st == noErr) st = AudioDeviceStart(agg, s->proc);
        if (st != noErr) {
            set_err(err, errlen, @"AudioDeviceStart", st);
            s->cb = NULL;
            sfoh_tap_stop(s);
            return NULL;
        }
        return s;
    }
}

bool sfoh_tap_alive(sfoh_tap *s) {
    if (!s) return false;
    UInt32 alive = 0, size = sizeof(alive);
    AudioObjectPropertyAddress a = addr_of(kAudioDevicePropertyDeviceIsAlive, kAudioObjectPropertyScopeGlobal);
    return AudioObjectGetPropertyData(s->out, &a, 0, NULL, &size, &alive) == noErr && alive;
}

uint64_t sfoh_tap_blocks(sfoh_tap *s) {
    return s ? s->blocks : 0;
}

double sfoh_tap_rate(sfoh_tap *s) {
    if (!s) return 0;
    Float64 sr = 0; UInt32 size = sizeof(sr);
    AudioObjectPropertyAddress ra = addr_of(kAudioDevicePropertyNominalSampleRate, kAudioObjectPropertyScopeGlobal);
    if (AudioObjectGetPropertyData(s->out, &ra, 0, NULL, &size, &sr) != noErr) return 0;
    return sr;
}

void sfoh_tap_stop(sfoh_tap *s) {
    if (!s) return;
    if (s->proc) { AudioDeviceStop(s->agg, s->proc); AudioDeviceDestroyIOProcID(s->agg, s->proc); }
    if (s->agg) AudioHardwareDestroyAggregateDevice(s->agg);
    if (s->tap) AudioHardwareDestroyProcessTap(s->tap);
    free(s->scratch);
    free(s);
}
