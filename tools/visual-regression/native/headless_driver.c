/*
 * Headless Chocolate Doom 3.1.1 capture driver for WebGPU-DOOM visual regression tests.
 *
 * Replaces only Chocolate Doom's platform I/O and networking layers (SDL video,
 * audio, input, timer, net) so the unmodified vanilla Doom 1.9 playsim and
 * software renderer (src/doom/*.c) run completely headless at 1000+ tics/sec,
 * dumping exact 320x200 RGBA PNGs and per-tic telemetry JSON.
 *
 * Zero external dependencies beyond a C99 compiler, zlib (-lz), and libm (-lm).
 */

#include <ctype.h>
#include <errno.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <zlib.h>

#include "config.h"
#include "doomtype.h"
#include "doomkeys.h"
#include "d_event.h"
#include "d_loop.h"
#include "d_mode.h"
#include "d_ticcmd.h"
#include "i_cdmus.h"
#include "i_endoom.h"
#include "i_input.h"
#include "i_joystick.h"
#include "i_sound.h"
#include "i_system.h"
#include "i_timer.h"
#include "i_video.h"
#include "m_argv.h"
#include "m_misc.h"
#include "net_client.h"
#include "net_defs.h"
#include "net_gui.h"
#include "net_io.h"
#include "net_server.h"
#include "v_video.h"
#include "w_wad.h"
#include "z_zone.h"

/* Doom engine headers for telemetry & defaults */
#include "doom/am_map.h"
#include "doom/d_main.h"
#include "doom/d_player.h"
#include "doom/doomdef.h"
#include "doom/doomstat.h"
#include "doom/m_menu.h"
#include "doom/m_random.h"
#include "doom/p_local.h"

extern int prndindex;
extern int show_diskicon;
extern int showMessages;
void D_DoomMain(void);

/* ============================================================================
 * Minimal RFC-2083 RGBA PNG Writer (uses standard zlib compress2 + crc32)
 * ============================================================================ */

static void write_be32(FILE *f, uint32_t v)
{
    uint8_t b[4] = {
        (uint8_t)((v >> 24) & 0xff),
        (uint8_t)((v >> 16) & 0xff),
        (uint8_t)((v >> 8) & 0xff),
        (uint8_t)(v & 0xff),
    };
    fwrite(b, 1, 4, f);
}

static int write_png_chunk(FILE *f, const char type[4], const uint8_t *data, uint32_t len)
{
    uint32_t c;
    write_be32(f, len);
    fwrite(type, 1, 4, f);
    if (len > 0)
    {
        fwrite(data, 1, len, f);
    }
    c = (uint32_t)crc32(0L, Z_NULL, 0);
    c = (uint32_t)crc32(c, (const Bytef *)type, 4);
    if (len > 0)
    {
        c = (uint32_t)crc32(c, (const Bytef *)data, len);
    }
    write_be32(f, c);
    return ferror(f) ? -1 : 0;
}

static int write_rgba_png(const char *path, int width, int height, const uint8_t *rgba)
{
    static const uint8_t sig[8] = {137, 80, 78, 71, 13, 10, 26, 10};
    size_t stride = (size_t)width * 4;
    size_t raw_len = (size_t)height * (stride + 1);
    uint8_t *raw = (uint8_t *)malloc(raw_len);
    uLongf comp_len = compressBound((uLong)raw_len);
    uint8_t *comp = (uint8_t *)malloc(comp_len);
    uint8_t ihdr[13];
    FILE *f = NULL;
    int y;

    if (!raw || !comp)
    {
        free(raw);
        free(comp);
        return -1;
    }

    for (y = 0; y < height; y++)
    {
        raw[y * (stride + 1)] = 0; /* filter type 0 (None) */
        memcpy(raw + y * (stride + 1) + 1, rgba + (size_t)y * stride, stride);
    }

    if (compress2(comp, &comp_len, raw, (uLong)raw_len, Z_DEFAULT_COMPRESSION) != Z_OK)
    {
        free(raw);
        free(comp);
        return -1;
    }
    free(raw);

    f = fopen(path, "wb");
    if (!f)
    {
        free(comp);
        return -1;
    }

    fwrite(sig, 1, 8, f);
    ihdr[0] = (uint8_t)((width >> 24) & 0xff);
    ihdr[1] = (uint8_t)((width >> 16) & 0xff);
    ihdr[2] = (uint8_t)((width >> 8) & 0xff);
    ihdr[3] = (uint8_t)(width & 0xff);
    ihdr[4] = (uint8_t)((height >> 24) & 0xff);
    ihdr[5] = (uint8_t)((height >> 16) & 0xff);
    ihdr[6] = (uint8_t)((height >> 8) & 0xff);
    ihdr[7] = (uint8_t)(height & 0xff);
    ihdr[8] = 8; /* bit depth */
    ihdr[9] = 6; /* RGBA */
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    write_png_chunk(f, "IHDR", ihdr, 13);
    write_png_chunk(f, "IDAT", comp, (uint32_t)comp_len);
    write_png_chunk(f, "IEND", NULL, 0);

    free(comp);
    if (fclose(f) != 0)
    {
        return -1;
    }
    return 0;
}

/* ============================================================================
 * Capture Configuration, Scripted Inputs, and Telemetry Manifest
 * ============================================================================ */

#define VR_MAX_CAPTURES 512
#define VR_MAX_SCRIPT_TICS 32768
#define VR_MAX_SCRIPT_EVENTS 2048

typedef struct
{
    boolean present;
    int8_t forwardmove;
    int8_t sidemove;
    int16_t angleturn;
    uint8_t buttons;
} vr_cmd_t;

typedef enum
{
    VR_EV_CHEAT,
    VR_EV_KEY
} vr_ev_kind_t;

typedef struct
{
    int tic;
    vr_ev_kind_t kind;
    int keycode;
    char text[64];
} vr_event_t;

typedef struct
{
    char file[256];
    char kind[16];
    char map[16];
    int levelTime;
    int gametic;
    int x;
    int y;
    int z;
    int viewZ;
    uint32_t angle;
    int health;
    int armorPoints;
    int readyWeapon;
    boolean weaponOwned[NUMWEAPONS];
    int ammo[NUMAMMO];
    int palette;
    int extraLight;
    boolean automapActive;
    int prndIndex;
} vr_record_t;

static char vr_out_dir[512] = "";
static char vr_pref_dir[512] = "/tmp/chocolate-doom-headless-pref/";
static int vr_capture_tics[VR_MAX_CAPTURES];
static int vr_num_capture_tics = 0;
static int vr_max_capture_tic = -1;
static boolean vr_capture_title = false;
/* Title-screen page to capture (vanilla D_PageDrawer lump name), e.g. TITLEPIC or CREDIT. */
static char vr_capture_page[9] = "TITLEPIC";
static int vr_screenblocks = 10;
static int vr_show_messages = 1;

static vr_cmd_t vr_script_cmds[VR_MAX_SCRIPT_TICS];
static boolean vr_has_script = false;
static int vr_script_max_tic = -1;
static vr_event_t vr_script_events[VR_MAX_SCRIPT_EVENTS];
static int vr_num_script_events = 0;

static vr_record_t vr_records[VR_MAX_CAPTURES];
static int vr_num_records = 0;
static boolean vr_manifest_written = false;

static byte vr_palette[256 * 3];
static int vr_palette_row = 0;
static boolean vr_palette_initialized = false;

static boolean vr_loop_started = false;
static boolean vr_ran_tic = false;
static boolean vr_in_wipe = false;
static boolean vr_pending_wipe_capture = false;
static int vr_scenario_tic = 0;
static int vr_virtual_tics = 0;

static int cmp_int(const void *a, const void *b)
{
    int ia = *(const int *)a;
    int ib = *(const int *)b;
    return (ia > ib) - (ia < ib);
}

static void vr_mkdir_p(const char *path)
{
    char tmp[512];
    char *p;
    size_t len;

    if (!path || !path[0])
        return;
    snprintf(tmp, sizeof(tmp), "%s", path);
    len = strlen(tmp);
    if (len > 1 && tmp[len - 1] == '/')
        tmp[len - 1] = '\0';
    for (p = tmp + 1; *p; p++)
    {
        if (*p == '/')
        {
            *p = '\0';
            mkdir(tmp, 0755);
            *p = '/';
        }
    }
    mkdir(tmp, 0755);
}

static void vr_load_script(const char *path)
{
    FILE *f = fopen(path, "r");
    char line[256];

    if (!f)
    {
        fprintf(stderr, "[doom-native-capture] failed to open script '%s': %s\n", path, strerror(errno));
        exit(1);
    }

    memset(vr_script_cmds, 0, sizeof(vr_script_cmds));
    vr_num_script_events = 0;
    vr_has_script = true;

    while (fgets(line, sizeof(line), f))
    {
        char *s = line;
        while (*s == ' ' || *s == '\t')
            s++;
        if (*s == '\0' || *s == '\n' || *s == '\r' || *s == '#')
            continue;

        if (strncmp(s, "CMD ", 4) == 0)
        {
            int tic = 0, fwd = 0, side = 0, turn = 0, btn = 0;
            if (sscanf(s + 4, "%d %d %d %d %d", &tic, &fwd, &side, &turn, &btn) == 5)
            {
                if (tic >= 0 && tic < VR_MAX_SCRIPT_TICS)
                {
                    vr_script_cmds[tic].present = true;
                    vr_script_cmds[tic].forwardmove = (int8_t)fwd;
                    vr_script_cmds[tic].sidemove = (int8_t)side;
                    vr_script_cmds[tic].angleturn = (int16_t)turn;
                    vr_script_cmds[tic].buttons = (uint8_t)btn;
                    if (tic > vr_script_max_tic)
                        vr_script_max_tic = tic;
                }
            }
        }
        else if (strncmp(s, "CHEAT ", 6) == 0)
        {
            int tic = 0;
            char text[64];
            if (sscanf(s + 6, "%d %63s", &tic, text) == 2 && vr_num_script_events < VR_MAX_SCRIPT_EVENTS)
            {
                vr_event_t *ev = &vr_script_events[vr_num_script_events++];
                ev->tic = tic;
                ev->kind = VR_EV_CHEAT;
                ev->keycode = 0;
                snprintf(ev->text, sizeof(ev->text), "%s", text);
                if (tic > vr_script_max_tic)
                    vr_script_max_tic = tic;
            }
        }
        else if (strncmp(s, "KEY ", 4) == 0)
        {
            int tic = 0, keycode = 0;
            if (sscanf(s + 4, "%d %d", &tic, &keycode) == 2 && vr_num_script_events < VR_MAX_SCRIPT_EVENTS)
            {
                vr_event_t *ev = &vr_script_events[vr_num_script_events++];
                ev->tic = tic;
                ev->kind = VR_EV_KEY;
                ev->keycode = keycode;
                ev->text[0] = '\0';
                if (tic > vr_script_max_tic)
                    vr_script_max_tic = tic;
            }
        }
    }

    fclose(f);
}

static void vr_parse_capture_tics(const char *arg)
{
    const char *p = arg;
    vr_num_capture_tics = 0;
    vr_max_capture_tic = -1;

    while (*p && vr_num_capture_tics < VR_MAX_CAPTURES)
    {
        char *end = NULL;
        long val = strtol(p, &end, 10);
        if (end == p)
            break;
        vr_capture_tics[vr_num_capture_tics++] = (int)val;
        if ((int)val > vr_max_capture_tic)
            vr_max_capture_tic = (int)val;
        p = end;
        while (*p == ',' || *p == ' ')
            p++;
    }

    if (vr_num_capture_tics > 1)
    {
        qsort(vr_capture_tics, (size_t)vr_num_capture_tics, sizeof(int), cmp_int);
    }
}

static boolean vr_should_capture_tic(int lt)
{
    int i;
    for (i = 0; i < vr_num_capture_tics; i++)
    {
        if (vr_capture_tics[i] == lt)
            return true;
    }
    return false;
}

static boolean vr_already_captured_tic(int lt)
{
    int i;
    for (i = 0; i < vr_num_records; i++)
    {
        if (strcmp(vr_records[i].kind, "level") == 0 && vr_records[i].levelTime == lt)
            return true;
    }
    return false;
}

static void vr_write_manifest(void)
{
    char path[600];
    FILE *f;
    int i, j;

    if (vr_manifest_written || !vr_out_dir[0])
        return;
    vr_manifest_written = true;

    vr_mkdir_p(vr_out_dir);
    snprintf(path, sizeof(path), "%s/manifest.json", vr_out_dir);
    f = fopen(path, "w");
    if (!f)
    {
        fprintf(stderr, "[doom-native-capture] failed to write manifest '%s'\n", path);
        return;
    }

    fprintf(f, "{\n  \"engine\": \"chocolate-doom-3.1.1\",\n  \"width\": %d,\n  \"height\": %d,\n  \"frames\": [\n",
            SCREENWIDTH, SCREENHEIGHT);

    for (i = 0; i < vr_num_records; i++)
    {
        const vr_record_t *r = &vr_records[i];
        fprintf(f, "    {\n");
        fprintf(f, "      \"file\": \"%s\",\n", r->file);
        fprintf(f, "      \"kind\": \"%s\",\n", r->kind);
        fprintf(f, "      \"map\": \"%s\",\n", r->map);
        fprintf(f, "      \"levelTime\": %d,\n", r->levelTime);
        fprintf(f, "      \"gametic\": %d,\n", r->gametic);
        fprintf(f, "      \"x\": %d,\n", r->x);
        fprintf(f, "      \"y\": %d,\n", r->y);
        fprintf(f, "      \"z\": %d,\n", r->z);
        fprintf(f, "      \"viewZ\": %d,\n", r->viewZ);
        fprintf(f, "      \"angle\": %u,\n", r->angle);
        fprintf(f, "      \"health\": %d,\n", r->health);
        fprintf(f, "      \"armorPoints\": %d,\n", r->armorPoints);
        fprintf(f, "      \"readyWeapon\": %d,\n", r->readyWeapon);
        fprintf(f, "      \"weaponOwned\": [");
        for (j = 0; j < NUMWEAPONS; j++)
            fprintf(f, "%s%s", j ? ", " : "", r->weaponOwned[j] ? "true" : "false");
        fprintf(f, "],\n");
        fprintf(f, "      \"ammo\": [");
        for (j = 0; j < NUMAMMO; j++)
            fprintf(f, "%s%d", j ? ", " : "", r->ammo[j]);
        fprintf(f, "],\n");
        fprintf(f, "      \"palette\": %d,\n", r->palette);
        fprintf(f, "      \"extraLight\": %d,\n", r->extraLight);
        fprintf(f, "      \"automapActive\": %s,\n", r->automapActive ? "true" : "false");
        fprintf(f, "      \"prndIndex\": %d\n", r->prndIndex);
        fprintf(f, "    }%s\n", (i + 1 < vr_num_records) ? "," : "");
    }

    fprintf(f, "  ]\n}\n");
    fclose(f);
}

static void vr_capture_current_framebuffer(const char *kind, const char *filename)
{
    uint8_t rgba[SCREENWIDTH * SCREENHEIGHT * 4];
    char fullpath[600];
    int i, j;
    vr_record_t *rec;

    if (!I_VideoBuffer || !vr_out_dir[0] || vr_num_records >= VR_MAX_CAPTURES)
        return;

    if (!vr_palette_initialized)
    {
        byte *pal = (byte *)W_CacheLumpName("PLAYPAL", PU_CACHE);
        if (pal)
        {
            memcpy(vr_palette, pal, sizeof(vr_palette));
            vr_palette_row = 0;
            vr_palette_initialized = true;
        }
    }

    for (i = 0; i < SCREENWIDTH * SCREENHEIGHT; i++)
    {
        int idx = I_VideoBuffer[i];
        rgba[i * 4 + 0] = vr_palette[idx * 3 + 0];
        rgba[i * 4 + 1] = vr_palette[idx * 3 + 1];
        rgba[i * 4 + 2] = vr_palette[idx * 3 + 2];
        rgba[i * 4 + 3] = 255;
    }

    vr_mkdir_p(vr_out_dir);
    snprintf(fullpath, sizeof(fullpath), "%s/%s", vr_out_dir, filename);
    if (write_rgba_png(fullpath, SCREENWIDTH, SCREENHEIGHT, rgba) != 0)
    {
        fprintf(stderr, "[doom-native-capture] failed to write PNG '%s'\n", fullpath);
        exit(1);
    }

    rec = &vr_records[vr_num_records++];
    memset(rec, 0, sizeof(*rec));
    snprintf(rec->file, sizeof(rec->file), "%s", filename);
    snprintf(rec->kind, sizeof(rec->kind), "%s", kind);
    snprintf(rec->map, sizeof(rec->map), "E%dM%d", gameepisode, gamemap);
    rec->levelTime = leveltime;
    rec->gametic = gametic;
    rec->palette = vr_palette_row;
    rec->automapActive = automapactive ? true : false;
    rec->prndIndex = prndindex;

    if (gamestate == GS_LEVEL && consoleplayer >= 0 && consoleplayer < MAXPLAYERS)
    {
        player_t *pl = &players[consoleplayer];
        rec->health = pl->health;
        rec->armorPoints = pl->armorpoints;
        rec->readyWeapon = (int)pl->readyweapon;
        rec->viewZ = pl->viewz;
        rec->extraLight = pl->extralight;
        for (j = 0; j < NUMWEAPONS; j++)
            rec->weaponOwned[j] = pl->weaponowned[j] ? true : false;
        for (j = 0; j < NUMAMMO; j++)
            rec->ammo[j] = pl->ammo[j];
        if (pl->mo)
        {
            rec->x = pl->mo->x;
            rec->y = pl->mo->y;
            rec->z = pl->mo->z;
            rec->angle = (uint32_t)pl->mo->angle;
        }
    }
}

static void vr_maybe_capture_and_exit(void)
{
    if (vr_capture_title)
    {
        if (gamestate == GS_DEMOSCREEN && gametic >= 1)
        {
            /*
             * The demo loop always opens on TITLEPIC. For other pages draw the
             * requested lump exactly as vanilla D_PageDrawer would.
             */
            if (strcmp(vr_capture_page, "TITLEPIC") != 0)
                V_DrawPatch(0, 0, W_CacheLumpName(vr_capture_page, PU_CACHE));
            vr_capture_current_framebuffer("title", "title.png");
            vr_write_manifest();
            exit(0);
        }
        return;
    }

    if (gamestate == GS_LEVEL && leveltime >= 1)
    {
        if (vr_should_capture_tic(leveltime) && !vr_already_captured_tic(leveltime))
        {
            char fname[64];
            snprintf(fname, sizeof(fname), "tic_%06d.png", leveltime);
            vr_capture_current_framebuffer("level", fname);
        }

        if (vr_max_capture_tic > 0 && leveltime >= vr_max_capture_tic)
        {
            vr_write_manifest();
            exit(0);
        }
    }

    /* Safety bound in case a scenario never reaches max_capture_tic (e.g. map exit). */
    if (vr_max_capture_tic > 0 && gametic > vr_max_capture_tic + 200)
    {
        vr_write_manifest();
        exit(0);
    }
}

/* ============================================================================
 * Platform Shim Helper (SDL_GetPrefPath)
 * ============================================================================ */

char *VR_GetPrefPath(const char *org, const char *app)
{
    (void)org;
    (void)app;
    vr_mkdir_p(vr_pref_dir);
    return strdup(vr_pref_dir);
}

/* ============================================================================
 * Video Subsystem (i_video.h) — Pure Offscreen 320x200 Framebuffer
 * ============================================================================ */

char *video_driver = "headless";
boolean screenvisible = true;
int vanilla_keyboard_mapping = 1;
boolean screensaver_mode = false;
int usegamma = 0;
pixel_t *I_VideoBuffer = NULL;

int screen_width = SCREENWIDTH;
int screen_height = SCREENHEIGHT;
int fullscreen = 0;
int aspect_ratio_correct = 1;
int integer_scaling = 0;
int smooth_pixel_scaling = 0;
int vga_porch_flash = 0;
int force_software_renderer = 1;
int png_screenshots = 0;
char *window_position = "";
unsigned int joywait = 0;
int usemouse = 0;

void I_InitGraphics(void)
{
    if (!I_VideoBuffer)
    {
        I_VideoBuffer = (pixel_t *)calloc(SCREENWIDTH * SCREENHEIGHT, sizeof(pixel_t));
    }
    /* Force canonical vanilla settings regardless of any config file. */
    screenblocks = vr_screenblocks;
    show_diskicon = 0;
    showMessages = vr_show_messages;
    usegamma = 0;
    R_SetViewSize(screenblocks, detailLevel);
}

void I_GraphicsCheckCommandLine(void) {}
void I_ShutdownGraphics(void) {}

void I_SetPalette(byte *palette)
{
    int i;
    byte *playpal;

    if (!palette)
        return;

    for (i = 0; i < 256 * 3; i++)
    {
        vr_palette[i] = gammatable[usegamma][palette[i]];
    }
    vr_palette_initialized = true;

    /* Identify which PLAYPAL row (0..13) is active for telemetry. */
    playpal = (byte *)W_CacheLumpName("PLAYPAL", PU_CACHE);
    if (playpal)
    {
        int row;
        vr_palette_row = 0;
        for (row = 0; row < 14; row++)
        {
            if (memcmp(palette, playpal + row * 768, 768) == 0)
            {
                vr_palette_row = row;
                break;
            }
        }
    }
}

int I_GetPaletteIndex(int r, int g, int b)
{
    int best = 0;
    int best_diff = 0x7fffffff;
    int i;
    for (i = 0; i < 256; i++)
    {
        int dr = r - vr_palette[i * 3 + 0];
        int dg = g - vr_palette[i * 3 + 1];
        int db = b - vr_palette[i * 3 + 2];
        int diff = dr * dr + dg * dg + db * db;
        if (diff < best_diff)
        {
            best_diff = diff;
            best = i;
        }
    }
    return best;
}

void I_UpdateNoBlit(void) {}

void I_StartFrame(void)
{
    /*
     * If the previous game tic triggered a screen-melt wipe (e.g. title screen
     * or level start tic 1), the melt has just finished and I_VideoBuffer now
     * holds the exact complete destination image BEFORE the next tic runs.
     */
    if (vr_pending_wipe_capture)
    {
        vr_pending_wipe_capture = false;
        vr_in_wipe = false;
        vr_maybe_capture_and_exit();
    }
}

void I_FinishUpdate(void)
{
    if (vr_ran_tic)
    {
        vr_ran_tic = false;
        if (vr_in_wipe)
        {
            vr_pending_wipe_capture = true;
        }
        else
        {
            vr_maybe_capture_and_exit();
        }
    }
}

void I_ReadScreen(pixel_t *scr)
{
    if (I_VideoBuffer && scr)
        memcpy(scr, I_VideoBuffer, SCREENWIDTH * SCREENHEIGHT);
}

void I_BeginRead(void) {}
void I_SetWindowTitle(const char *title) { (void)title; }
void I_CheckIsScreensaver(void) {}
void I_SetGrabMouseCallback(grabmouse_callback_t func) { (void)func; }
void I_DisplayFPSDots(boolean dots_on) { (void)dots_on; }
void I_BindVideoVariables(void) {}
void I_InitWindowTitle(void) {}
void I_RegisterWindowIcon(const unsigned int *icon, int width, int height)
{
    (void)icon; (void)width; (void)height;
}
void I_InitWindowIcon(void) {}
void I_StartTic(void) {}
void I_EnableLoadingDisk(int xoffs, int yoffs) { (void)xoffs; (void)yoffs; }
void I_GetWindowPosition(int *x, int *y, int w, int h)
{
    if (x) *x = 0;
    if (y) *y = 0;
    (void)w; (void)h;
}

/* ============================================================================
 * Input, Timer, Joystick, CD, Endoom Stubs
 * ============================================================================ */

float mouse_acceleration = 2.0f;
int mouse_threshold = 10;
void I_BindInputVariables(void) {}
void I_ReadMouse(void) {}
void I_StartTextInput(int x1, int y1, int x2, int y2) { (void)x1; (void)y1; (void)x2; (void)y2; }
void I_StopTextInput(void) {}
void I_HandleKeyboardEvent(SDL_Event *sdlevent) { (void)sdlevent; }
void I_HandleMouseEvent(SDL_Event *sdlevent) { (void)sdlevent; }

int I_GetTime(void)
{
    return ++vr_virtual_tics;
}

int I_GetTimeMS(void)
{
    return (vr_virtual_tics * 1000) / TICRATE;
}

void I_Sleep(int ms)
{
    (void)ms;
    /* D_RunFrame only calls I_Sleep inside the screen-melt wipe loop. */
    vr_in_wipe = true;
}

void I_InitTimer(void) { vr_virtual_tics = 0; }
void I_WaitVBL(int count) { (void)count; }

int use_analog = 0;
int joystick_turn_sensitivity = 10;
int joystick_move_sensitivity = 10;
int joystick_look_sensitivity = 10;
void I_InitJoystick(void) {}
void I_ShutdownJoystick(void) {}
void I_UpdateJoystick(void) {}
void I_BindJoystickVariables(void) {}

int cd_Error = 0;
int I_CDMusInit(void) { return -1; }
void I_CDMusPrintStartup(void) {}
int I_CDMusPlay(int track) { (void)track; return -1; }
int I_CDMusStop(void) { return 0; }
int I_CDMusResume(void) { return 0; }
int I_CDMusSetVolume(int volume) { (void)volume; return 0; }
int I_CDMusFirstTrack(void) { return 0; }
int I_CDMusLastTrack(void) { return 0; }
int I_CDMusTrackLength(int track) { (void)track; return 0; }

void I_Endoom(byte *data) { (void)data; }

/* ============================================================================
 * Audio Stubs (i_sound.h) — Headless Silent
 * ============================================================================ */

int snd_sfxdevice = SNDDEVICE_NONE;
int snd_musicdevice = SNDDEVICE_NONE;
int snd_samplerate = 44100;
int snd_cachesize = 64 * 1024 * 1024;
int snd_maxslicetime_ms = 28;
char *snd_musiccmd = "";
int snd_pitchshift = 0;
char *snd_dmxoption = "";
int use_libsamplerate = 0;
float libsamplerate_scale = 0.65f;
int opl_io_port = 0x388;
char *music_pack_path = "";
char *timidity_cfg_path = "";

void I_InitSound(GameMission_t mission) { (void)mission; }
void I_ShutdownSound(void) {}
int I_GetSfxLumpNum(sfxinfo_t *sfxinfo)
{
    char namebuf[16];
    snprintf(namebuf, sizeof(namebuf), "ds%s", sfxinfo->name);
    return W_CheckNumForName(namebuf);
}
void I_UpdateSound(void) {}
void I_UpdateSoundParams(int channel, int vol, int sep) { (void)channel; (void)vol; (void)sep; }
int I_StartSound(sfxinfo_t *sfxinfo, int channel, int vol, int sep, int pitch)
{
    (void)sfxinfo; (void)channel; (void)vol; (void)sep; (void)pitch;
    return -1;
}
void I_StopSound(int channel) { (void)channel; }
boolean I_SoundIsPlaying(int channel) { (void)channel; return false; }
void I_PrecacheSounds(sfxinfo_t *sounds, int num_sounds) { (void)sounds; (void)num_sounds; }
void I_InitMusic(void) {}
void I_ShutdownMusic(void) {}
void I_SetMusicVolume(int volume) { (void)volume; }
void I_PauseSong(void) {}
void I_ResumeSong(void) {}
void *I_RegisterSong(void *data, int len) { (void)data; (void)len; return NULL; }
void I_UnRegisterSong(void *handle) { (void)handle; }
void I_PlaySong(void *handle, boolean looping) { (void)handle; (void)looping; }
void I_StopSong(void) {}
boolean I_MusicIsPlaying(void) { return false; }
void I_BindSoundVariables(void) {}
void I_SetOPLDriverVer(opl_driver_ver_t ver) { (void)ver; }
void I_OPL_DevMessages(char *s, size_t n) { if (s && n) s[0] = '\0'; }
void I_InitTimidityConfig(void) {}

/* ============================================================================
 * System Interface (i_system.h)
 * ============================================================================ */

static ticcmd_t emptycmd;

void I_Init(void) {}

byte *I_ZoneBase(int *size)
{
    int sz = 32 * 1024 * 1024;
    byte *ptr = (byte *)malloc((size_t)sz);
    if (!ptr)
        I_Error("I_ZoneBase: failed to allocate %d bytes", sz);
    *size = sz;
    return ptr;
}

boolean I_ConsoleStdout(void) { return false; }
ticcmd_t *I_BaseTiccmd(void) { return &emptycmd; }

void I_Quit(void)
{
    vr_write_manifest();
    exit(0);
}

void I_Error(const char *error, ...)
{
    va_list argptr;
    va_start(argptr, error);
    fprintf(stderr, "[doom-native-capture] ERROR: ");
    vfprintf(stderr, error, argptr);
    fprintf(stderr, "\n");
    va_end(argptr);
    vr_write_manifest();
    exit(1);
}

void I_Tactile(int on, int off, int total) { (void)on; (void)off; (void)total; }

void *I_Realloc(void *ptr, size_t size)
{
    void *n = realloc(ptr, size);
    if (!n && size != 0)
        I_Error("I_Realloc: failed to allocate %zu bytes", size);
    return n;
}

boolean I_GetMemoryValue(unsigned int offset, void *value, int size)
{
    (void)offset;
    memset(value, 0, (size_t)size);
    return true;
}

void I_AtExit(atexit_func_t func, boolean run_if_error)
{
    (void)func;
    (void)run_if_error;
}

void I_BindVariables(void) {}
void I_PrintStartupBanner(const char *gamedescription) { (void)gamedescription; }
void I_PrintBanner(const char *text) { (void)text; }
void I_PrintDivider(void) {}

/* ============================================================================
 * Deterministic Single-Player Loop (d_loop.h + net_* stubs)
 * ============================================================================ */

static loop_interface_t *vr_loop_cb = NULL;
boolean singletics = true;
int gametic = 0;
int ticdup = 1;
fixed_t offsetms = 0;

boolean net_client_connected = false;
boolean net_client_received_wait_data = false;
net_waitdata_t net_client_wait_data;
char *net_client_reject_reason = "";
boolean net_waiting_for_launch = false;
char *net_player_name = "Player";
sha1_digest_t net_server_wad_sha1sum;
sha1_digest_t net_server_deh_sha1sum;
unsigned int net_server_is_freedoom = 0;
sha1_digest_t net_local_wad_sha1sum;
sha1_digest_t net_local_deh_sha1sum;
unsigned int net_local_is_freedoom = 0;
boolean drone = false;

void NET_Init(void) {}
void NET_BindVariables(void) {}
void NET_CL_Run(void) {}
void NET_SV_Run(void) {}
void NET_SV_Shutdown(void) {}
void NET_CL_Disconnect(void) {}
void NET_DedicatedServer(void) {}
void NET_LANQuery(void) {}
void NET_MasterQuery(void) {}
void NET_QueryAddress(const char *addr) { (void)addr; }

void D_RegisterLoopCallbacks(loop_interface_t *i) { vr_loop_cb = i; }
void NetUpdate(void) {}
void D_QuitNetGame(void) {}

boolean D_InitNetGame(net_connect_data_t *connect_data)
{
    (void)connect_data;
    return false;
}

void D_StartNetGame(net_gamesettings_t *settings, netgame_startup_callback_t callback)
{
    (void)callback;
    settings->num_players = 1;
    settings->consoleplayer = 0;
    settings->ticdup = 1;
    settings->extratics = 0;
}

boolean D_NonVanillaRecord(boolean conditional, const char *feature)
{
    (void)feature;
    return conditional;
}

boolean D_NonVanillaPlayback(boolean conditional, int lumpnum, const char *feature)
{
    (void)lumpnum;
    (void)feature;
    return conditional;
}

void D_ReceiveTic(ticcmd_t *ticcmds, boolean *playeringame_arg)
{
    (void)ticcmds;
    (void)playeringame_arg;
}

void D_StartGameLoop(void)
{
    vr_loop_started = true;
}

static void vr_inject_script_events(int tic)
{
    int i;
    for (i = 0; i < vr_num_script_events; i++)
    {
        const vr_event_t *sev = &vr_script_events[i];
        if (sev->tic != tic)
            continue;

        if (sev->kind == VR_EV_CHEAT)
        {
            const char *c;
            for (c = sev->text; *c; c++)
            {
                event_t ev;
                memset(&ev, 0, sizeof(ev));
                ev.type = ev_keydown;
                /* data1=256 (>= NUMKEYS) ensures cheats hit ST_Responder without
                 * touching gamekeydown[] or triggering unbound (0) keybinds. */
                ev.data1 = 256;
                ev.data2 = (int)(unsigned char)(*c);
                ev.data3 = ev.data2;
                D_PostEvent(&ev);
            }
        }
        else if (sev->kind == VR_EV_KEY)
        {
            event_t ev;
            memset(&ev, 0, sizeof(ev));
            ev.type = ev_keydown;
            ev.data1 = sev->keycode;
            ev.data2 = (sev->keycode > 0 && sev->keycode < 128) ? sev->keycode : 0;
            ev.data3 = ev.data2;
            D_PostEvent(&ev);

            ev.type = ev_keyup;
            D_PostEvent(&ev);
        }
    }
}

void TryRunTics(void)
{
    ticcmd_t cmds[NET_MAXPLAYERS];
    boolean ingame[NET_MAXPLAYERS];

    /* Skip the pre-loop TryRunTics() inside D_DoomLoop() before D_StartGameLoop(). */
    if (!vr_loop_started || !vr_loop_cb)
        return;

    /* Inject scheduled events for this 0-based scenario tic before ProcessEvents(). */
    if (vr_has_script)
    {
        vr_inject_script_events(vr_scenario_tic);
    }

    I_StartTic();
    vr_loop_cb->ProcessEvents();
    vr_loop_cb->RunMenu();

    memset(cmds, 0, sizeof(cmds));
    memset(ingame, 0, sizeof(ingame));
    ingame[0] = true;

    if (vr_has_script)
    {
        if (vr_scenario_tic >= 0 && vr_scenario_tic < VR_MAX_SCRIPT_TICS
            && vr_script_cmds[vr_scenario_tic].present)
        {
            const vr_cmd_t *sc = &vr_script_cmds[vr_scenario_tic];
            cmds[0].forwardmove = sc->forwardmove;
            cmds[0].sidemove = sc->sidemove;
            cmds[0].angleturn = sc->angleturn;
            cmds[0].buttons = sc->buttons;
        }
    }
    else
    {
        vr_loop_cb->BuildTiccmd(&cmds[0], gametic);
    }

    vr_loop_cb->RunTic(cmds, ingame);
    gametic++;
    vr_scenario_tic++;
    vr_ran_tic = true;
    vr_in_wipe = false;
}

/* ============================================================================
 * Entry Point
 * ============================================================================ */

int main(int argc, char **argv)
{
    int i;
    myargc = argc;
    myargv = argv;
    M_SetExeDir();

    for (i = 1; i < argc; i++)
    {
        if (strcmp(argv[i], "-capture-out") == 0 && i + 1 < argc)
        {
            snprintf(vr_out_dir, sizeof(vr_out_dir), "%s", argv[++i]);
        }
        else if (strcmp(argv[i], "-capture-tics") == 0 && i + 1 < argc)
        {
            vr_parse_capture_tics(argv[++i]);
        }
        else if (strcmp(argv[i], "-capture-title") == 0)
        {
            vr_capture_title = true;
        }
        else if (strcmp(argv[i], "-capture-page") == 0 && i + 1 < argc)
        {
            const char *page = argv[++i];
            if (strcmp(page, "TITLEPIC") != 0 && strcmp(page, "CREDIT") != 0)
            {
                fprintf(stderr, "Unsupported -capture-page: %s (expected TITLEPIC or CREDIT)\n", page);
                return 1;
            }
            snprintf(vr_capture_page, sizeof(vr_capture_page), "%s", page);
        }
        else if (strcmp(argv[i], "-capture-script") == 0 && i + 1 < argc)
        {
            vr_load_script(argv[++i]);
        }
        else if (strcmp(argv[i], "-screenblocks") == 0 && i + 1 < argc)
        {
            vr_screenblocks = atoi(argv[++i]);
        }
        else if (strcmp(argv[i], "-nomessages") == 0)
        {
            vr_show_messages = 0;
        }
        else if (strcmp(argv[i], "-prefdir") == 0 && i + 1 < argc)
        {
            snprintf(vr_pref_dir, sizeof(vr_pref_dir), "%s/", argv[++i]);
        }
    }

    if (vr_out_dir[0] && strcmp(vr_pref_dir, "/tmp/chocolate-doom-headless-pref/") == 0)
    {
        snprintf(vr_pref_dir, sizeof(vr_pref_dir), "%s/.pref/", vr_out_dir);
    }

    D_DoomMain();
    return 0;
}
