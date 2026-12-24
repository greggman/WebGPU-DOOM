#ifndef VISUAL_REGRESSION_SDL_FILESYSTEM_H
#define VISUAL_REGRESSION_SDL_FILESYSTEM_H

#include <stdlib.h>

char *VR_GetPrefPath(const char *org, const char *app);
#define SDL_GetPrefPath(org, app) VR_GetPrefPath((org), (app))
#define SDL_free free

#endif
