#ifndef VISUAL_REGRESSION_SDL_ENDIAN_H
#define VISUAL_REGRESSION_SDL_ENDIAN_H

#include <stdint.h>

#define SDL_LIL_ENDIAN 1234
#define SDL_BIG_ENDIAN 4321

#if defined(__BYTE_ORDER__) && __BYTE_ORDER__ == __ORDER_BIG_ENDIAN__
#define SDL_BYTEORDER SDL_BIG_ENDIAN
#else
#define SDL_BYTEORDER SDL_LIL_ENDIAN
#endif

static inline uint16_t SDL_Swap16(uint16_t x) {
    return (uint16_t)((x << 8) | (x >> 8));
}

static inline uint32_t SDL_Swap32(uint32_t x) {
    return ((x << 24) & 0xff000000u) |
           ((x << 8)  & 0x00ff0000u) |
           ((x >> 8)  & 0x0000ff00u) |
           ((x >> 24) & 0x000000ffu);
}

#if SDL_BYTEORDER == SDL_LIL_ENDIAN
#define SDL_SwapLE16(x) ((uint16_t)(x))
#define SDL_SwapLE32(x) ((uint32_t)(x))
#define SDL_SwapBE16(x) SDL_Swap16((uint16_t)(x))
#define SDL_SwapBE32(x) SDL_Swap32((uint32_t)(x))
#else
#define SDL_SwapLE16(x) SDL_Swap16((uint16_t)(x))
#define SDL_SwapLE32(x) SDL_Swap32((uint32_t)(x))
#define SDL_SwapBE16(x) ((uint16_t)(x))
#define SDL_SwapBE32(x) ((uint32_t)(x))
#endif

#endif
