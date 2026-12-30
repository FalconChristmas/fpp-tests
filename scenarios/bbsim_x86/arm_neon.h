/* The few NEON operations FPP's BeagleBone outputs use, in plain C++, so
 * bbsim.py can build them on x86. Little endian, as every Beagle is. */
#pragma once
#include <stdint.h>
#include <string.h>

typedef struct { uint8_t v[8]; } uint8x8_t;
typedef struct { uint16_t v[4]; } uint16x4_t;
typedef struct { uint32_t v[2]; } uint32x2_t;
typedef struct { uint32_t v[4]; } uint32x4_t;
typedef struct { uint8x8_t val[2]; } uint8x8x2_t;
typedef struct { uint16x4_t val[2]; } uint16x4x2_t;
typedef struct { uint32x2_t val[2]; } uint32x2x2_t;

static inline uint8x8_t vld1_u8(const uint8_t* p) { uint8x8_t r; memcpy(&r, p, 8); return r; }
static inline void vst1_u8(uint8_t* p, uint8x8_t a) { memcpy(p, &a, 8); }
static inline uint32x4_t vld1q_u32(const uint32_t* p) { uint32x4_t r; memcpy(&r, p, 16); return r; }
static inline void vst1q_u32(uint32_t* p, uint32x4_t a) { memcpy(p, &a, 16); }
static inline uint32x4_t vdupq_n_u32(uint32_t x) { uint32x4_t r = { { x, x, x, x } }; return r; }
static inline uint32x4_t vorrq_u32(uint32x4_t a, uint32x4_t b) {
    for (int i = 0; i < 4; i++) a.v[i] |= b.v[i];
    return a;
}
static inline uint8x8_t vshr_n_u8(uint8x8_t a, int n) {
    for (int i = 0; i < 8; i++) a.v[i] = (uint8_t)(a.v[i] >> n);
    return a;
}
static inline uint8x8_t vand_u8(uint8x8_t a, uint8x8_t b) {
    for (int i = 0; i < 8; i++) a.v[i] &= b.v[i];
    return a;
}
/* shift left and insert: the low n bits of a are kept */
static inline uint8x8_t vsli_n_u8(uint8x8_t a, uint8x8_t b, int n) {
    for (int i = 0; i < 8; i++) a.v[i] = (uint8_t)((a.v[i] & ((1 << n) - 1)) | (b.v[i] << n));
    return a;
}
#define BBSIM_VTRN(name, T, N) \
    static inline T##x2_t name(T a, T b) { \
        T##x2_t r; \
        for (int i = 0; i < N; i += 2) { \
            r.val[0].v[i] = a.v[i]; \
            r.val[0].v[i + 1] = b.v[i]; \
            r.val[1].v[i] = a.v[i + 1]; \
            r.val[1].v[i + 1] = b.v[i + 1]; \
        } \
        return r; \
    }
typedef uint8x8x2_t uint8x8_tx2_t;
typedef uint16x4x2_t uint16x4_tx2_t;
typedef uint32x2x2_t uint32x2_tx2_t;
BBSIM_VTRN(vtrn_u8, uint8x8_t, 8)
BBSIM_VTRN(vtrn_u16, uint16x4_t, 4)
BBSIM_VTRN(vtrn_u32, uint32x2_t, 2)
static inline uint16x4_t vreinterpret_u16_u8(uint8x8_t a) { uint16x4_t r; memcpy(&r, &a, 8); return r; }
static inline uint32x2_t vreinterpret_u32_u16(uint16x4_t a) { uint32x2_t r; memcpy(&r, &a, 8); return r; }
static inline uint8x8_t vreinterpret_u8_u32(uint32x2_t a) { uint8x8_t r; memcpy(&r, &a, 8); return r; }
