// Porffor Zero-JS Runtime Globals for Gecko Native Bridge (`about:webgpu-doom`).
// Injected via `esbuild --inject:native/runtime/gecko-globals.ts` so application
// TypeScript (`native/triangle/main.ts` and `src/main.ts`) runs 100% UNCHANGED.
//
// All DOM, WebGPU, Event, Fetch, Storage, and Web Audio calls cross a pure C ABI
// (`native/bridge/gecko_bridge.h`) directly into Gecko's C++ subsystems.
// OPL2 MUS music runs natively via the Porffor-compiled `MusicPlayer` (zero JS AudioWorklet).
// ZERO SpiderMonkey / JSContext* / JS evaluation is used anywhere.

import { MusicPlayer } from '../../src/music.js';

declare const Porffor: {
  c(strings: TemplateStringsArray, ...values: any[]): void;
};
declare function __Porffor_promise_runReactions(): void;
declare function __Porffor_promise_runJobs(): void;

Porffor.c`
#include <stddef.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

typedef int32_t gd_handle_t;

typedef struct gd_wgpu_sampler_desc {
  const char* label;
  int32_t address_mode_u;
  int32_t address_mode_v;
  int32_t address_mode_w;
  int32_t mag_filter;
  int32_t min_filter;
  int32_t mipmap_filter;
  float lod_min_clamp;
  float lod_max_clamp;
  uint16_t max_anisotropy;
  int32_t compare;
} gd_wgpu_sampler_desc_t;

typedef struct gd_wgpu_bgl_entry {
  uint32_t binding;
  uint32_t visibility;
  int32_t kind;
  int32_t buffer_type;
  int32_t buffer_has_dyn_offset;
  uint64_t buffer_min_binding_size;
  int32_t sampler_type;
  int32_t texture_sample_type;
  int32_t texture_view_dim;
  int32_t texture_multisampled;
} gd_wgpu_bgl_entry_t;

typedef struct gd_wgpu_bg_entry {
  uint32_t binding;
  int32_t kind;
  gd_handle_t handle;
  uint64_t offset;
  uint64_t size;
} gd_wgpu_bg_entry_t;

typedef struct gd_wgpu_color_target_desc {
  const char* format;
  int32_t has_blend;
  int32_t color_src_factor;
  int32_t color_dst_factor;
  int32_t color_op;
  int32_t alpha_src_factor;
  int32_t alpha_dst_factor;
  int32_t alpha_op;
  uint32_t write_mask;
} gd_wgpu_color_target_desc_t;

typedef struct gd_wgpu_vertex_attr_desc {
  uint32_t shader_location;
  uint64_t offset;
  int32_t format;
} gd_wgpu_vertex_attr_desc_t;

typedef struct gd_wgpu_vertex_buf_layout_desc {
  uint64_t array_stride;
  int32_t step_mode;
  const gd_wgpu_vertex_attr_desc_t* attrs;
  size_t attr_count;
} gd_wgpu_vertex_buf_layout_desc_t;

typedef struct gd_wgpu_render_pipeline_desc {
  const char* label;
  gd_handle_t layout;
  gd_handle_t vertex_module;
  const char* vertex_entry;
  const gd_wgpu_vertex_buf_layout_desc_t* vertex_buffers;
  size_t vertex_buffer_count;
  gd_handle_t fragment_module;
  const char* fragment_entry;
  const gd_wgpu_color_target_desc_t* targets;
  size_t target_count;
  int32_t topology;
  int32_t front_face;
  int32_t cull_mode;
  int32_t has_depth_stencil;
  const char* depth_format;
  int32_t depth_write_enabled;
  int32_t depth_compare;
  int32_t depth_bias;
} gd_wgpu_render_pipeline_desc_t;

typedef struct gd_wgpu_color_attachment {
  gd_handle_t view;
  int32_t load_op;
  int32_t store_op;
  double r, g, b, a;
} gd_wgpu_color_attachment_t;

typedef struct gd_wgpu_depth_attachment {
  gd_handle_t view;
  int32_t depth_load_op;
  int32_t depth_store_op;
  float depth_clear_value;
} gd_wgpu_depth_attachment_t;

extern void gd_console_log(int32_t level, const char* utf8, size_t len);
extern uint64_t gd_get_js_eval_count(void);
extern double gd_performance_now(void);
extern void gd_release_handle(gd_handle_t handle);

extern gd_handle_t gd_document_get_body(void);
extern size_t gd_document_get_ready_state(char* out_buf, size_t cap);
extern gd_handle_t gd_document_create_element(const char* tag_utf8, size_t tag_len);
extern gd_handle_t gd_document_create_text_node(const char* text_utf8, size_t text_len);
extern gd_handle_t gd_document_get_element_by_id(const char* id_utf8, size_t id_len);
extern gd_handle_t gd_document_query_selector(const char* sel_utf8, size_t sel_len);
extern int32_t gd_document_is_hidden(void);
extern gd_handle_t gd_document_get_active_element(void);
extern gd_handle_t gd_document_get_pointer_lock_element(void);
extern void gd_document_exit_pointer_lock(void);

extern void gd_node_append_child(gd_handle_t parent, gd_handle_t child);
extern void gd_node_remove_child(gd_handle_t parent, gd_handle_t child);
extern void gd_node_insert_before(gd_handle_t parent, gd_handle_t child, gd_handle_t ref_child);
extern void gd_node_replace_children(gd_handle_t parent);
extern int32_t gd_node_contains(gd_handle_t parent, gd_handle_t other);
extern gd_handle_t gd_node_get_parent(gd_handle_t node);
extern uint32_t gd_node_get_child_element_count(gd_handle_t node);
extern gd_handle_t gd_node_get_child_element_at(gd_handle_t node, uint32_t index);

extern size_t gd_element_get_tag_name(gd_handle_t el, char* out_buf, size_t cap);
extern gd_handle_t gd_element_query_selector(gd_handle_t el, const char* sel_utf8, size_t sel_len);
extern gd_handle_t gd_element_closest(gd_handle_t el, const char* sel_utf8, size_t sel_len);
extern void gd_element_set_attr(gd_handle_t el, const char* name, size_t nlen, const char* val, size_t vlen);
extern size_t gd_element_get_attr(gd_handle_t el, const char* name, size_t nlen, char* out_buf, size_t cap, int32_t* out_found);
extern int32_t gd_element_has_attr(gd_handle_t el, const char* name, size_t nlen);
extern void gd_element_remove_attr(gd_handle_t el, const char* name, size_t nlen);
extern void gd_element_set_text_content(gd_handle_t el, const char* utf8, size_t len);
extern size_t gd_element_get_text_content(gd_handle_t el, char* out_buf, size_t cap);
extern void gd_element_set_inner_html(gd_handle_t el, const char* utf8, size_t len);
extern void gd_element_set_css_text(gd_handle_t el, const char* utf8, size_t len);
extern void gd_element_set_style_prop(gd_handle_t el, const char* prop, size_t plen, const char* val, size_t vlen);
extern void gd_element_remove_style_prop(gd_handle_t el, const char* prop, size_t plen);
extern size_t gd_element_get_style_prop(gd_handle_t el, const char* prop, size_t plen, char* out_buf, size_t cap);
extern void gd_element_get_bounding_rect(gd_handle_t el, double* out_rect6);
extern int32_t gd_element_get_client_width(gd_handle_t el);
extern int32_t gd_element_get_client_height(gd_handle_t el);
extern void gd_element_request_pointer_lock(gd_handle_t el, int32_t unadjusted_movement);
extern void gd_element_focus(gd_handle_t el);
extern void gd_element_blur(gd_handle_t el);

extern size_t gd_element_get_value(gd_handle_t el, char* out_buf, size_t cap);
extern void gd_element_set_value(gd_handle_t el, const char* val, size_t vlen);
extern int32_t gd_element_get_checked(gd_handle_t el);
extern void gd_element_set_checked(gd_handle_t el, int32_t checked);
extern int32_t gd_element_get_disabled(gd_handle_t el);
extern void gd_element_set_disabled(gd_handle_t el, int32_t disabled);

extern uint32_t gd_canvas_get_width(gd_handle_t canvas);
extern uint32_t gd_canvas_get_height(gd_handle_t canvas);
extern void gd_canvas_set_width(gd_handle_t canvas, uint32_t width);
extern void gd_canvas_set_height(gd_handle_t canvas, uint32_t height);
extern gd_handle_t gd_canvas_get_webgpu_context(gd_handle_t canvas);

extern const char* gd_wgpu_get_preferred_canvas_format(void);
extern void gd_wgpu_request_adapter(int32_t power_pref, int32_t cb_id);
extern uint64_t gd_wgpu_adapter_get_limit(gd_handle_t adapter, int32_t limit_id);
extern uint64_t gd_wgpu_device_get_limit(gd_handle_t device, int32_t limit_id);
extern void gd_wgpu_adapter_request_device(gd_handle_t adapter, uint32_t max_texture_array_layers, int32_t cb_id);
extern gd_handle_t gd_wgpu_device_get_queue(gd_handle_t device);
extern void gd_wgpu_context_configure(gd_handle_t ctx, gd_handle_t device, const char* format, int32_t alpha_mode);
extern gd_handle_t gd_wgpu_context_get_current_texture(gd_handle_t ctx);
extern gd_handle_t gd_wgpu_device_create_buffer(gd_handle_t device, const char* label, uint64_t size, uint32_t usage, int32_t mapped_at_creation);
extern void gd_wgpu_buffer_destroy(gd_handle_t buffer);
extern gd_handle_t gd_wgpu_device_create_texture(
    gd_handle_t device, const char* label, uint32_t width, uint32_t height,
    uint32_t depth_or_layers, uint32_t mip_level_count, uint32_t sample_count,
    int32_t dimension, const char* format, uint32_t usage);
extern gd_handle_t gd_wgpu_device_create_sampler(gd_handle_t device, const gd_wgpu_sampler_desc_t* desc);
extern gd_handle_t gd_wgpu_device_create_bind_group_layout(gd_handle_t device, const char* label, const gd_wgpu_bgl_entry_t* entries, size_t entry_count);
extern gd_handle_t gd_wgpu_device_create_pipeline_layout(gd_handle_t device, const char* label, const gd_handle_t* bgl_handles, size_t bgl_count);
extern gd_handle_t gd_wgpu_device_create_bind_group(gd_handle_t device, const char* label, gd_handle_t layout, const gd_wgpu_bg_entry_t* entries, size_t entry_count);
extern gd_handle_t gd_wgpu_device_create_shader_module(gd_handle_t device, const char* label, const char* wgsl_utf8, size_t wgsl_len);
extern gd_handle_t gd_wgpu_device_create_render_pipeline(gd_handle_t device, const gd_wgpu_render_pipeline_desc_t* desc);
extern gd_handle_t gd_wgpu_pipeline_get_bind_group_layout(gd_handle_t pipeline, uint32_t index);
extern gd_handle_t gd_wgpu_device_create_command_encoder(gd_handle_t device, const char* label);
extern gd_handle_t gd_wgpu_texture_create_view(gd_handle_t texture, int32_t dimension, uint32_t base_mip, uint32_t mip_count, uint32_t base_layer, uint32_t layer_count);
extern void gd_wgpu_texture_destroy(gd_handle_t texture);
extern gd_handle_t gd_wgpu_encoder_begin_render_pass(
    gd_handle_t encoder,
    const gd_wgpu_color_attachment_t* color_attachments,
    size_t color_attachment_count,
    const gd_wgpu_depth_attachment_t* depth_attachment);
extern void gd_wgpu_encoder_copy_texture_to_texture(
    gd_handle_t encoder,
    gd_handle_t src_tex, uint32_t src_mip, uint32_t sx, uint32_t sy, uint32_t sz,
    gd_handle_t dst_tex, uint32_t dst_mip, uint32_t dx, uint32_t dy, uint32_t dz,
    uint32_t width, uint32_t height, uint32_t depth_or_layers);
extern void gd_wgpu_pass_set_pipeline(gd_handle_t pass, gd_handle_t pipeline);
extern void gd_wgpu_pass_set_bind_group(gd_handle_t pass, uint32_t slot, gd_handle_t bind_group, const uint32_t* dynamic_offsets, size_t dynamic_offset_count);
extern void gd_wgpu_pass_set_vertex_buffer(gd_handle_t pass, uint32_t slot, gd_handle_t buffer, uint64_t offset, uint64_t size);
extern void gd_wgpu_pass_set_viewport(gd_handle_t pass, float x, float y, float w, float h, float min_depth, float max_depth);
extern void gd_wgpu_pass_set_scissor_rect(gd_handle_t pass, uint32_t x, uint32_t y, uint32_t w, uint32_t h);
extern void gd_wgpu_pass_draw(gd_handle_t pass, uint32_t vertex_count, uint32_t instance_count, uint32_t first_vertex, uint32_t first_instance);
extern void gd_wgpu_pass_end(gd_handle_t pass);
extern gd_handle_t gd_wgpu_encoder_finish(gd_handle_t encoder);
extern void gd_wgpu_queue_write_buffer(gd_handle_t queue, gd_handle_t buffer, uint64_t dst_offset, const uint8_t* data, size_t byte_len);
extern void gd_wgpu_queue_write_texture(
    gd_handle_t queue, gd_handle_t texture, uint32_t mip_level,
    uint32_t origin_x, uint32_t origin_y, uint32_t origin_z,
    const uint8_t* data, size_t data_byte_len, uint64_t data_offset,
    uint32_t bytes_per_row, uint32_t rows_per_image,
    uint32_t copy_w, uint32_t copy_h, uint32_t copy_depth);
extern void gd_wgpu_queue_submit(gd_handle_t queue, const gd_handle_t* cmd_buffers, size_t count);

extern int32_t gd_window_request_animation_frame(int32_t cb_id);
extern void gd_window_cancel_animation_frame(int32_t raf_id);
extern double gd_window_get_device_pixel_ratio(void);
extern void gd_window_get_inner_size(double* out_wh2);
extern size_t gd_window_get_location(char* out_buf, size_t cap);
extern int32_t gd_set_timeout(int32_t cb_id, double delay_ms);
extern void gd_clear_timeout(int32_t timer_id);

extern void gd_add_event_listener(gd_handle_t target, const char* type, size_t type_len, int32_t capture, int32_t cb_id);
extern void gd_remove_event_listener(gd_handle_t target, const char* type, size_t type_len, int32_t capture, int32_t cb_id);
extern void gd_event_prevent_default(gd_handle_t ev);
extern void gd_event_stop_propagation(gd_handle_t ev);
extern void gd_event_stop_immediate_propagation(gd_handle_t ev);
extern gd_handle_t gd_event_get_target(gd_handle_t ev);
extern void gd_event_get_key_info(
    gd_handle_t ev,
    char* code_buf, size_t code_cap, size_t* out_code_len,
    char* key_buf, size_t key_cap, size_t* out_key_len,
    int32_t* out_flags);
extern void gd_event_get_mouse_info(gd_handle_t ev, double* out_doubles4, int32_t* out_ints3);

extern void gd_fetch_bytes(const char* url_utf8, size_t url_len, int32_t cb_id);
extern void gd_bytes_copy(gd_handle_t bytes_handle, uint8_t* dst, size_t dst_len);

extern size_t gd_storage_get_item(const char* key, size_t klen, char* out_buf, size_t cap, int32_t* out_found);
extern void gd_storage_set_item(const char* key, size_t klen, const char* val, size_t vlen);
extern void gd_storage_remove_item(const char* key, size_t klen);
extern void gd_storage_clear(void);

extern gd_handle_t gd_audio_create_context(void);
extern gd_handle_t gd_audio_get_destination(gd_handle_t ctx);
extern float gd_audio_get_sample_rate(gd_handle_t ctx);
extern double gd_audio_get_current_time(gd_handle_t ctx);
extern int32_t gd_audio_get_state(gd_handle_t ctx);
extern void gd_audio_resume(gd_handle_t ctx);
extern void gd_audio_suspend(gd_handle_t ctx);
extern gd_handle_t gd_audio_create_gain(gd_handle_t ctx);
extern gd_handle_t gd_audio_create_panner(gd_handle_t ctx);
extern gd_handle_t gd_audio_create_buffer_source(gd_handle_t ctx);
extern gd_handle_t gd_audio_create_buffer(gd_handle_t ctx, uint32_t channels, uint32_t length, float sample_rate, const float* samples_ch0);
extern void gd_audio_param_set_value(gd_handle_t node, int32_t param_kind, float val);
extern void gd_audio_node_connect(gd_handle_t src, gd_handle_t dst);
extern void gd_audio_node_disconnect(gd_handle_t node);
extern void gd_audio_source_set_buffer(gd_handle_t src, gd_handle_t audio_buf);
extern void gd_audio_source_start(gd_handle_t src, double when);
extern void gd_audio_source_stop(gd_handle_t src);
extern void gd_audio_source_set_onended(gd_handle_t src, int32_t cb_id);

#define GD_TYPE_STRING 67
#define GD_TYPE_BYTESTRING 195
#define GD_TYPE_ARRAYBUFFER 13
#define GD_TYPE_SHAREDARRAYBUFFER 14
#define GD_TYPE_UINT8CLAMPEDARRAY 80
#define GD_TYPE_INT8ARRAY 82
#define GD_TYPE_INT16ARRAY 84
#define GD_TYPE_INT32ARRAY 86
#define GD_TYPE_FLOAT16ARRAY 89
#define GD_TYPE_FLOAT32ARRAY 90
#define GD_TYPE_FLOAT64ARRAY 91

static inline f64 gd_num_f64(f64 v) { return v; }
static inline f64 gd_num_i32(i32 v) { return (f64)v; }
static inline f64 gd_num_u32(u32 v) { return (f64)v; }
static inline f64 gd_num_jv(jsval v) { return porf_jv_val(v); }
#define GD_NUM(x) _Generic((x), jsval: gd_num_jv, i32: gd_num_i32, u32: gd_num_u32, default: gd_num_f64)(x)

static char* gd_jsval_to_utf8(jsval v, size_t* out_len) {
  const i32 ty = porf_jv_type(v);
  if (ty != GD_TYPE_BYTESTRING && ty != GD_TYPE_STRING) {
    char* empty = (char*)malloc(1);
    empty[0] = 0;
    if (out_len) *out_len = 0;
    return empty;
  }
  const u32 ptr = porf_jv_ptr(v);
  const u32 n = *(u32*)(MEM + ptr);
  const u8* b = (const u8*)(MEM + ptr + 4);
  if (ty == GD_TYPE_BYTESTRING) {
    size_t cap = 0;
    for (u32 i = 0; i < n; i++) cap += (b[i] < 0x80) ? 1 : 2;
    char* out = (char*)malloc(cap + 1);
    size_t p = 0;
    for (u32 i = 0; i < n; i++) {
      u8 c = b[i];
      if (c < 0x80) {
        out[p++] = (char)c;
      } else {
        out[p++] = (char)(0xC0 | (c >> 6));
        out[p++] = (char)(0x80 | (c & 0x3F));
      }
    }
    out[p] = 0;
    if (out_len) *out_len = p;
    return out;
  }
  const u16* w = (const u16*)b;
  size_t cap = (size_t)n * 3 + 1;
  char* out = (char*)malloc(cap);
  size_t p = 0;
  for (u32 i = 0; i < n; i++) {
    u32 c = w[i];
    if (c < 0x80) {
      out[p++] = (char)c;
    } else if (c < 0x800) {
      out[p++] = (char)(0xC0 | (c >> 6));
      out[p++] = (char)(0x80 | (c & 0x3F));
    } else if (c >= 0xD800 && c < 0xDC00 && i + 1 < n && (w[i + 1] & 0xFC00) == 0xDC00) {
      c = 0x10000 + ((c - 0xD800) << 10) + (w[i + 1] - 0xDC00);
      i++;
      out[p++] = (char)(0xF0 | (c >> 18));
      out[p++] = (char)(0x80 | ((c >> 12) & 0x3F));
      out[p++] = (char)(0x80 | ((c >> 6) & 0x3F));
      out[p++] = (char)(0x80 | (c & 0x3F));
    } else {
      out[p++] = (char)(0xE0 | (c >> 12));
      out[p++] = (char)(0x80 | ((c >> 6) & 0x3F));
      out[p++] = (char)(0x80 | (c & 0x3F));
    }
  }
  out[p] = 0;
  if (out_len) *out_len = p;
  return out;
}

static int gd_jsval_to_bytes(jsval v, const uint8_t** out_ptr, size_t* out_byte_len, size_t* out_bpe) {
  const i32 ty = porf_jv_type(v);
  if (ty == GD_TYPE_ARRAYBUFFER || ty == GD_TYPE_SHAREDARRAYBUFFER) {
    const u32 ptr = porf_jv_ptr(v);
    const i32 blen = *(const i32*)(MEM + ptr);
    if (blen < 0) return 0;
    *out_ptr = (const uint8_t*)(MEM + ptr + 8);
    *out_byte_len = (size_t)blen;
    if (out_bpe) *out_bpe = 1;
    return 1;
  }
  if (ty >= GD_TYPE_UINT8CLAMPEDARRAY && ty <= GD_TYPE_FLOAT64ARRAY) {
    const u32 ptr = porf_jv_ptr(v);
    const i32 elem_len = *(const i32*)(MEM + ptr + 0);
    const u32 data_ptr = *(const u32*)(MEM + ptr + 4);
    const i32 byte_off = *(const i32*)(MEM + ptr + 8);
    const u32 buf_ptr = data_ptr - (u32)byte_off - 4u;
    const i32 buf_len = *(const i32*)(MEM + buf_ptr);
    if (buf_len < 0) return 0;
    size_t bpe = 1;
    if (ty <= GD_TYPE_INT8ARRAY) bpe = 1;
    else if (ty <= GD_TYPE_INT16ARRAY || ty == GD_TYPE_FLOAT16ARRAY) bpe = 2;
    else if (ty <= GD_TYPE_INT32ARRAY || ty == GD_TYPE_FLOAT32ARRAY) bpe = 4;
    else bpe = 8;
    size_t count = 0;
    if (elem_len >= 0) {
      count = (size_t)elem_len;
    } else {
      const i32 fixed = *(const i32*)(MEM + ptr + 12);
      if (fixed >= 0) count = (size_t)fixed;
      else if (byte_off <= buf_len) count = (size_t)(buf_len - byte_off) / bpe;
    }
    *out_ptr = (const uint8_t*)(MEM + data_ptr + 4);
    *out_byte_len = count * bpe;
    if (out_bpe) *out_bpe = bpe;
    return 1;
  }
  return 0;
}

/* Staging buffers for variable-length WebGPU descriptors (zero per-call malloc). */
static gd_wgpu_bgl_entry_t g_bgl_entries[32];
static size_t g_bgl_count = 0;

static gd_handle_t g_pl_bgls[8];
static size_t g_pl_count = 0;

static gd_wgpu_bg_entry_t g_bg_entries[32];
static size_t g_bg_count = 0;

static gd_wgpu_vertex_buf_layout_desc_t g_rp_vbs[8];
static gd_wgpu_vertex_attr_desc_t g_rp_attrs[8][16];
static size_t g_rp_vb_count = 0;

static gd_wgpu_color_target_desc_t g_rp_targets[8];
static char g_rp_target_fmts[8][32];
static size_t g_rp_target_count = 0;

static gd_wgpu_color_attachment_t g_pass_colors[8];
static size_t g_pass_color_count = 0;

static gd_handle_t g_submit_bufs[16];
static size_t g_submit_count = 0;

static uint32_t g_dyn_offsets[16];
static size_t g_dyn_offset_count = 0;

/* Scratch buffers for struct outputs from Gecko (rect, key info, mouse info). */
static double g_scratch_d6[6];
static int32_t g_scratch_i4[4];
static char g_scratch_str_a[128];
static char g_scratch_str_b[128];
static size_t g_scratch_len_a = 0;
static size_t g_scratch_len_b = 0;

static jsval g_gd_dispatch_fn = { 0.0, 0 };
static i32 g_gd_dispatch_ready = 0;

void porf_gecko_set_dispatch(jsval fn) {
  g_gd_dispatch_fn = fn;
  g_gd_dispatch_ready = 1;
  porf_gc_native_root_add(fn.val, (i32)fn.type);
}

void porf_gecko_dispatch(int32_t cb_id, int32_t status, gd_handle_t handle, double num0, double num1) {
  if (!g_gd_dispatch_ready) return;
  void* prev_top = porf_c_stack_top;
  volatile int anchor = 0;
  porf_c_stack_top = (void*)&anchor;
  jsbits argv[5];
  argv[0] = porf_pack(porf_box_num((f64)cb_id));
  argv[1] = porf_pack(porf_box_num((f64)status));
  argv[2] = porf_pack(porf_box_num((f64)handle));
  argv[3] = porf_pack(porf_box_num((f64)num0));
  argv[4] = porf_pack(porf_box_num((f64)num1));
  porf_call_dynamic(g_gd_dispatch_fn, JV_UNDEFINED, JV_UNDEFINED, 5, argv);
  porf_c_stack_top = prev_top;
}
`;

// =========================================================================
// Low-level C FFI wrappers (top-level non-capturing functions for Porffor.c)
// =========================================================================

function cRegisterDispatch(fn: (cbId: number, status: number, handle: number, num0: number, num1: number) => void): void {
  Porffor.c`porf_gecko_set_dispatch(${fn});`;
}

function cConsoleLog(level: number, msg: string): void {
  const s = '' + msg;
  Porffor.c`{
    size_t len = 0;
    char* utf8 = gd_jsval_to_utf8(${s}, &len);
    gd_console_log((int32_t)GD_NUM(${level}), utf8, len);
    free(utf8);
  }`;
}

function cPerformanceNow(): number {
  let out = 0;
  Porffor.c`${out} = gd_performance_now();`;
  return out;
}

function cReleaseHandle(handle: number): void {
  Porffor.c`gd_release_handle((gd_handle_t)GD_NUM(${handle}));`;
}

// --- DOM C FFI ---

function cDocumentGetBody(): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_document_get_body();`;
  return out;
}

function cDocumentGetReadyState(): string {
  let out: any;
  Porffor.c`{
    char buf[64];
    size_t n = gd_document_get_ready_state(buf, sizeof(buf));
    ${out} = porf_bstr_of(buf, (u32)n);
  }`;
  return out;
}

function cDocumentCreateElement(tag: string): number {
  const s = '' + tag;
  let out = 0;
  Porffor.c`{
    size_t len = 0;
    char* utf8 = gd_jsval_to_utf8(${s}, &len);
    ${out} = (f64)gd_document_create_element(utf8, len);
    free(utf8);
  }`;
  return out;
}

function cDocumentCreateTextNode(text: string): number {
  const s = '' + text;
  let out = 0;
  Porffor.c`{
    size_t len = 0;
    char* utf8 = gd_jsval_to_utf8(${s}, &len);
    ${out} = (f64)gd_document_create_text_node(utf8, len);
    free(utf8);
  }`;
  return out;
}

function cDocumentGetElementById(id: string): number {
  const s = '' + id;
  let out = 0;
  Porffor.c`{
    size_t len = 0;
    char* utf8 = gd_jsval_to_utf8(${s}, &len);
    ${out} = (f64)gd_document_get_element_by_id(utf8, len);
    free(utf8);
  }`;
  return out;
}

function cDocumentQuerySelector(sel: string): number {
  const s = '' + sel;
  let out = 0;
  Porffor.c`{
    size_t len = 0;
    char* utf8 = gd_jsval_to_utf8(${s}, &len);
    ${out} = (f64)gd_document_query_selector(utf8, len);
    free(utf8);
  }`;
  return out;
}

function cDocumentIsHidden(): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_document_is_hidden();`;
  return out;
}

function cDocumentGetActiveElement(): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_document_get_active_element();`;
  return out;
}

function cDocumentGetPointerLockElement(): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_document_get_pointer_lock_element();`;
  return out;
}

function cDocumentExitPointerLock(): void {
  Porffor.c`gd_document_exit_pointer_lock();`;
}

function cNodeAppendChild(parent: number, child: number): void {
  Porffor.c`gd_node_append_child((gd_handle_t)GD_NUM(${parent}), (gd_handle_t)GD_NUM(${child}));`;
}

function cNodeRemoveChild(parent: number, child: number): void {
  Porffor.c`gd_node_remove_child((gd_handle_t)GD_NUM(${parent}), (gd_handle_t)GD_NUM(${child}));`;
}

function cNodeInsertBefore(parent: number, child: number, refChild: number): void {
  Porffor.c`gd_node_insert_before((gd_handle_t)GD_NUM(${parent}), (gd_handle_t)GD_NUM(${child}), (gd_handle_t)GD_NUM(${refChild}));`;
}

function cNodeReplaceChildren(parent: number): void {
  Porffor.c`gd_node_replace_children((gd_handle_t)GD_NUM(${parent}));`;
}

function cNodeContains(parent: number, other: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_node_contains((gd_handle_t)GD_NUM(${parent}), (gd_handle_t)GD_NUM(${other}));`;
  return out;
}

function cNodeGetParent(node: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_node_get_parent((gd_handle_t)GD_NUM(${node}));`;
  return out;
}

function cNodeGetChildElementCount(node: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_node_get_child_element_count((gd_handle_t)GD_NUM(${node}));`;
  return out;
}

function cNodeGetChildElementAt(node: number, idx: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_node_get_child_element_at((gd_handle_t)GD_NUM(${node}), (uint32_t)GD_NUM(${idx}));`;
  return out;
}

function cElementGetTagName(el: number): string {
  let out: any;
  Porffor.c`{
    char buf[64];
    size_t n = gd_element_get_tag_name((gd_handle_t)GD_NUM(${el}), buf, sizeof(buf));
    ${out} = porf_bstr_of(buf, (u32)n);
  }`;
  return out;
}

function cElementQuerySelector(el: number, sel: string): number {
  const s = '' + sel;
  let out = 0;
  Porffor.c`{
    size_t len = 0;
    char* utf8 = gd_jsval_to_utf8(${s}, &len);
    ${out} = (f64)gd_element_query_selector((gd_handle_t)GD_NUM(${el}), utf8, len);
    free(utf8);
  }`;
  return out;
}

function cElementClosest(el: number, sel: string): number {
  const s = '' + sel;
  let out = 0;
  Porffor.c`{
    size_t len = 0;
    char* utf8 = gd_jsval_to_utf8(${s}, &len);
    ${out} = (f64)gd_element_closest((gd_handle_t)GD_NUM(${el}), utf8, len);
    free(utf8);
  }`;
  return out;
}

function cElementSetAttr(el: number, name: string, val: string): void {
  const n = '' + name;
  const v = '' + val;
  Porffor.c`{
    size_t nlen = 0, vlen = 0;
    char* nu = gd_jsval_to_utf8(${n}, &nlen);
    char* vu = gd_jsval_to_utf8(${v}, &vlen);
    gd_element_set_attr((gd_handle_t)GD_NUM(${el}), nu, nlen, vu, vlen);
    free(nu);
    free(vu);
  }`;
}

function cElementGetAttr(el: number, name: string): string | null {
  const n = '' + name;
  let found = 0;
  let out: any;
  Porffor.c`{
    size_t nlen = 0;
    char* nu = gd_jsval_to_utf8(${n}, &nlen);
    char buf[4096];
    int32_t f = 0;
    size_t len = gd_element_get_attr((gd_handle_t)GD_NUM(${el}), nu, nlen, buf, sizeof(buf), &f);
    free(nu);
    ${found} = (f64)f;
    ${out} = f ? porf_bstr_of(buf, (u32)len) : JV_UNDEFINED;
  }`;
  return found ? out : null;
}

function cElementHasAttr(el: number, name: string): number {
  const n = '' + name;
  let out = 0;
  Porffor.c`{
    size_t nlen = 0;
    char* nu = gd_jsval_to_utf8(${n}, &nlen);
    ${out} = (f64)gd_element_has_attr((gd_handle_t)GD_NUM(${el}), nu, nlen);
    free(nu);
  }`;
  return out;
}

function cElementRemoveAttr(el: number, name: string): void {
  const n = '' + name;
  Porffor.c`{
    size_t nlen = 0;
    char* nu = gd_jsval_to_utf8(${n}, &nlen);
    gd_element_remove_attr((gd_handle_t)GD_NUM(${el}), nu, nlen);
    free(nu);
  }`;
}

function cElementSetTextContent(el: number, text: string): void {
  const s = '' + text;
  Porffor.c`{
    size_t len = 0;
    char* utf8 = gd_jsval_to_utf8(${s}, &len);
    gd_element_set_text_content((gd_handle_t)GD_NUM(${el}), utf8, len);
    free(utf8);
  }`;
}

function cElementGetTextContent(el: number): string {
  let out: any;
  Porffor.c`{
    char buf[4096];
    size_t n = gd_element_get_text_content((gd_handle_t)GD_NUM(${el}), buf, sizeof(buf));
    ${out} = porf_bstr_of(buf, (u32)n);
  }`;
  return out;
}

function cElementSetInnerHTML(el: number, html: string): void {
  const s = '' + html;
  Porffor.c`{
    size_t len = 0;
    char* utf8 = gd_jsval_to_utf8(${s}, &len);
    gd_element_set_inner_html((gd_handle_t)GD_NUM(${el}), utf8, len);
    free(utf8);
  }`;
}

function cElementSetCssText(el: number, css: string): void {
  const s = '' + css;
  Porffor.c`{
    size_t len = 0;
    char* utf8 = gd_jsval_to_utf8(${s}, &len);
    gd_element_set_css_text((gd_handle_t)GD_NUM(${el}), utf8, len);
    free(utf8);
  }`;
}

function cElementSetStyleProp(el: number, prop: string, val: string): void {
  const p = '' + prop;
  const v = '' + val;
  Porffor.c`{
    size_t plen = 0, vlen = 0;
    char* pu = gd_jsval_to_utf8(${p}, &plen);
    char* vu = gd_jsval_to_utf8(${v}, &vlen);
    if (vlen == 0) {
      gd_element_remove_style_prop((gd_handle_t)GD_NUM(${el}), pu, plen);
    } else {
      gd_element_set_style_prop((gd_handle_t)GD_NUM(${el}), pu, plen, vu, vlen);
    }
    free(pu);
    free(vu);
  }`;
}

function cElementGetStyleProp(el: number, prop: string): string {
  const p = '' + prop;
  let out: any;
  Porffor.c`{
    size_t plen = 0;
    char* pu = gd_jsval_to_utf8(${p}, &plen);
    char buf[512];
    size_t n = gd_element_get_style_prop((gd_handle_t)GD_NUM(${el}), pu, plen, buf, sizeof(buf));
    free(pu);
    ${out} = porf_bstr_of(buf, (u32)n);
  }`;
  return out;
}

function cElementReadBoundingRect(el: number): void {
  Porffor.c`gd_element_get_bounding_rect((gd_handle_t)GD_NUM(${el}), g_scratch_d6);`;
}

function cScratchD(idx: number): number {
  let out = 0;
  Porffor.c`${out} = g_scratch_d6[(int)GD_NUM(${idx})];`;
  return out;
}

function cScratchI(idx: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)g_scratch_i4[(int)GD_NUM(${idx})];`;
  return out;
}

function cScratchStrA(): string {
  let out: any;
  Porffor.c`${out} = porf_bstr_of(g_scratch_str_a, (u32)g_scratch_len_a);`;
  return out;
}

function cScratchStrB(): string {
  let out: any;
  Porffor.c`${out} = porf_bstr_of(g_scratch_str_b, (u32)g_scratch_len_b);`;
  return out;
}

function cElementGetClientWidth(el: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_element_get_client_width((gd_handle_t)GD_NUM(${el}));`;
  return out;
}

function cElementGetClientHeight(el: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_element_get_client_height((gd_handle_t)GD_NUM(${el}));`;
  return out;
}

function cElementRequestPointerLock(el: number, unadjusted: number): void {
  Porffor.c`gd_element_request_pointer_lock((gd_handle_t)GD_NUM(${el}), (int32_t)GD_NUM(${unadjusted}));`;
}

function cElementFocus(el: number): void {
  Porffor.c`gd_element_focus((gd_handle_t)GD_NUM(${el}));`;
}

function cElementBlur(el: number): void {
  Porffor.c`gd_element_blur((gd_handle_t)GD_NUM(${el}));`;
}

function cElementGetValue(el: number): string {
  let out: any;
  Porffor.c`{
    size_t cap = 65536;
    char* buf = (char*)malloc(cap);
    size_t n = buf ? gd_element_get_value((gd_handle_t)GD_NUM(${el}), buf, cap) : 0;
    ${out} = porf_bstr_of(buf ? buf : "", (u32)n);
    if (buf) free(buf);
  }`;
  return out;
}

function cElementSetValue(el: number, val: string): void {
  const v = '' + val;
  Porffor.c`{
    size_t vlen = 0;
    char* vu = gd_jsval_to_utf8(${v}, &vlen);
    gd_element_set_value((gd_handle_t)GD_NUM(${el}), vu, vlen);
    free(vu);
  }`;
}

function cElementGetChecked(el: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_element_get_checked((gd_handle_t)GD_NUM(${el}));`;
  return out;
}

function cElementSetChecked(el: number, checked: number): void {
  Porffor.c`gd_element_set_checked((gd_handle_t)GD_NUM(${el}), (int32_t)GD_NUM(${checked}));`;
}

function cElementGetDisabled(el: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_element_get_disabled((gd_handle_t)GD_NUM(${el}));`;
  return out;
}

function cElementSetDisabled(el: number, disabled: number): void {
  Porffor.c`gd_element_set_disabled((gd_handle_t)GD_NUM(${el}), (int32_t)GD_NUM(${disabled}));`;
}

function cCanvasGetWidth(canvas: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_canvas_get_width((gd_handle_t)GD_NUM(${canvas}));`;
  return out;
}

function cCanvasGetHeight(canvas: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_canvas_get_height((gd_handle_t)GD_NUM(${canvas}));`;
  return out;
}

function cCanvasSetWidth(canvas: number, w: number): void {
  Porffor.c`gd_canvas_set_width((gd_handle_t)GD_NUM(${canvas}), (uint32_t)GD_NUM(${w}));`;
}

function cCanvasSetHeight(canvas: number, h: number): void {
  Porffor.c`gd_canvas_set_height((gd_handle_t)GD_NUM(${canvas}), (uint32_t)GD_NUM(${h}));`;
}

function cCanvasGetWebGPUContext(canvas: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_canvas_get_webgpu_context((gd_handle_t)GD_NUM(${canvas}));`;
  return out;
}

// --- WebGPU C FFI ---

function cWgpuGetPreferredCanvasFormat(): string {
  let out: any;
  Porffor.c`{
    const char* fmt = gd_wgpu_get_preferred_canvas_format();
    ${out} = porf_bstr_of(fmt, (u32)strlen(fmt));
  }`;
  return out;
}

function cWgpuRequestAdapter(powerPref: number, cbId: number): void {
  Porffor.c`gd_wgpu_request_adapter((int32_t)GD_NUM(${powerPref}), (int32_t)GD_NUM(${cbId}));`;
}

function cWgpuAdapterGetLimit(adapter: number, limitId: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_wgpu_adapter_get_limit((gd_handle_t)GD_NUM(${adapter}), (int32_t)GD_NUM(${limitId}));`;
  return out;
}

function cWgpuDeviceGetLimit(device: number, limitId: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_wgpu_device_get_limit((gd_handle_t)GD_NUM(${device}), (int32_t)GD_NUM(${limitId}));`;
  return out;
}

function cWgpuAdapterRequestDevice(adapter: number, maxLayers: number, cbId: number): void {
  Porffor.c`gd_wgpu_adapter_request_device((gd_handle_t)GD_NUM(${adapter}), (uint32_t)GD_NUM(${maxLayers}), (int32_t)GD_NUM(${cbId}));`;
}

function cWgpuDeviceGetQueue(device: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_wgpu_device_get_queue((gd_handle_t)GD_NUM(${device}));`;
  return out;
}

function cWgpuContextConfigure(ctx: number, device: number, format: string, alphaMode: number): void {
  const fmt = '' + format;
  Porffor.c`{
    size_t len = 0;
    char* utf8 = gd_jsval_to_utf8(${fmt}, &len);
    gd_wgpu_context_configure((gd_handle_t)GD_NUM(${ctx}), (gd_handle_t)GD_NUM(${device}), utf8, (int32_t)GD_NUM(${alphaMode}));
    free(utf8);
  }`;
}

function cWgpuContextGetCurrentTexture(ctx: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_wgpu_context_get_current_texture((gd_handle_t)GD_NUM(${ctx}));`;
  return out;
}

function cWgpuDeviceCreateTexture(
  device: number,
  label: string,
  width: number,
  height: number,
  depthOrLayers: number,
  mipLevelCount: number,
  sampleCount: number,
  dimension: number,
  format: string,
  usage: number
): number {
  const l = '' + label;
  const f = '' + format;
  let out = 0;
  Porffor.c`{
    size_t llen = 0, flen = 0;
    char* lu = gd_jsval_to_utf8(${l}, &llen);
    char* fu = gd_jsval_to_utf8(${f}, &flen);
    ${out} = (f64)gd_wgpu_device_create_texture(
      (gd_handle_t)GD_NUM(${device}),
      llen > 0 ? lu : NULL,
      (uint32_t)GD_NUM(${width}),
      (uint32_t)GD_NUM(${height}),
      (uint32_t)GD_NUM(${depthOrLayers}),
      (uint32_t)GD_NUM(${mipLevelCount}),
      (uint32_t)GD_NUM(${sampleCount}),
      (int32_t)GD_NUM(${dimension}),
      fu,
      (uint32_t)GD_NUM(${usage})
    );
    free(lu);
    free(fu);
  }`;
  return out;
}

function cWgpuDeviceCreateSampler(
  device: number,
  label: string,
  addrU: number,
  addrV: number,
  addrW: number,
  magF: number,
  minF: number,
  mipF: number,
  lodMin: number,
  lodMax: number,
  maxAniso: number,
  compare: number
): number {
  const l = '' + label;
  let out = 0;
  Porffor.c`{
    size_t llen = 0;
    char* lu = gd_jsval_to_utf8(${l}, &llen);
    gd_wgpu_sampler_desc_t sd;
    sd.label = llen > 0 ? lu : NULL;
    sd.address_mode_u = (int32_t)GD_NUM(${addrU});
    sd.address_mode_v = (int32_t)GD_NUM(${addrV});
    sd.address_mode_w = (int32_t)GD_NUM(${addrW});
    sd.mag_filter = (int32_t)GD_NUM(${magF});
    sd.min_filter = (int32_t)GD_NUM(${minF});
    sd.mipmap_filter = (int32_t)GD_NUM(${mipF});
    sd.lod_min_clamp = (float)GD_NUM(${lodMin});
    sd.lod_max_clamp = (float)GD_NUM(${lodMax});
    sd.max_anisotropy = (uint16_t)GD_NUM(${maxAniso});
    sd.compare = (int32_t)GD_NUM(${compare});
    ${out} = (f64)gd_wgpu_device_create_sampler((gd_handle_t)GD_NUM(${device}), &sd);
    free(lu);
  }`;
  return out;
}

function cWgpuBglReset(): void {
  Porffor.c`g_bgl_count = 0;`;
}

function cWgpuBglPush(
  binding: number,
  visibility: number,
  kind: number,
  bufType: number,
  bufDyn: number,
  bufMin: number,
  sampType: number,
  texSample: number,
  texDim: number,
  texMulti: number
): void {
  Porffor.c`if (g_bgl_count < 32) {
    gd_wgpu_bgl_entry_t* e = &g_bgl_entries[g_bgl_count++];
    e->binding = (uint32_t)GD_NUM(${binding});
    e->visibility = (uint32_t)GD_NUM(${visibility});
    e->kind = (int32_t)GD_NUM(${kind});
    e->buffer_type = (int32_t)GD_NUM(${bufType});
    e->buffer_has_dyn_offset = (int32_t)GD_NUM(${bufDyn});
    e->buffer_min_binding_size = (uint64_t)GD_NUM(${bufMin});
    e->sampler_type = (int32_t)GD_NUM(${sampType});
    e->texture_sample_type = (int32_t)GD_NUM(${texSample});
    e->texture_view_dim = (int32_t)GD_NUM(${texDim});
    e->texture_multisampled = (int32_t)GD_NUM(${texMulti});
  }`;
}

function cWgpuBglFinish(device: number, label: string): number {
  const l = '' + label;
  let out = 0;
  Porffor.c`{
    size_t llen = 0;
    char* lu = gd_jsval_to_utf8(${l}, &llen);
    ${out} = (f64)gd_wgpu_device_create_bind_group_layout(
      (gd_handle_t)GD_NUM(${device}),
      llen > 0 ? lu : NULL,
      g_bgl_entries,
      g_bgl_count
    );
    free(lu);
  }`;
  return out;
}

function cWgpuPlReset(): void {
  Porffor.c`g_pl_count = 0;`;
}

function cWgpuPlPush(bgl: number): void {
  Porffor.c`if (g_pl_count < 8) g_pl_bgls[g_pl_count++] = (gd_handle_t)GD_NUM(${bgl});`;
}

function cWgpuPlFinish(device: number, label: string): number {
  const l = '' + label;
  let out = 0;
  Porffor.c`{
    size_t llen = 0;
    char* lu = gd_jsval_to_utf8(${l}, &llen);
    ${out} = (f64)gd_wgpu_device_create_pipeline_layout(
      (gd_handle_t)GD_NUM(${device}),
      llen > 0 ? lu : NULL,
      g_pl_bgls,
      g_pl_count
    );
    free(lu);
  }`;
  return out;
}

function cWgpuBgReset(): void {
  Porffor.c`g_bg_count = 0;`;
}

function cWgpuBgPush(binding: number, kind: number, handle: number, offset: number, size: number): void {
  Porffor.c`if (g_bg_count < 32) {
    gd_wgpu_bg_entry_t* e = &g_bg_entries[g_bg_count++];
    e->binding = (uint32_t)GD_NUM(${binding});
    e->kind = (int32_t)GD_NUM(${kind});
    e->handle = (gd_handle_t)GD_NUM(${handle});
    e->offset = (uint64_t)GD_NUM(${offset});
    e->size = (uint64_t)GD_NUM(${size});
  }`;
}

function cWgpuBgFinish(device: number, label: string, layout: number): number {
  const l = '' + label;
  let out = 0;
  Porffor.c`{
    size_t llen = 0;
    char* lu = gd_jsval_to_utf8(${l}, &llen);
    ${out} = (f64)gd_wgpu_device_create_bind_group(
      (gd_handle_t)GD_NUM(${device}),
      llen > 0 ? lu : NULL,
      (gd_handle_t)GD_NUM(${layout}),
      g_bg_entries,
      g_bg_count
    );
    free(lu);
  }`;
  return out;
}

function cWgpuTextureCreateView(
  texture: number,
  dimension: number,
  baseMip: number,
  mipCount: number,
  baseLayer: number,
  layerCount: number
): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_wgpu_texture_create_view(
    (gd_handle_t)GD_NUM(${texture}),
    (int32_t)GD_NUM(${dimension}),
    (uint32_t)GD_NUM(${baseMip}),
    (uint32_t)GD_NUM(${mipCount}),
    (uint32_t)GD_NUM(${baseLayer}),
    (uint32_t)GD_NUM(${layerCount})
  );`;
  return out;
}

function cWgpuTextureDestroy(texture: number): void {
  Porffor.c`gd_wgpu_texture_destroy((gd_handle_t)GD_NUM(${texture}));`;
}

function cWgpuDeviceCreateBuffer(device: number, label: string, size: number, usage: number, mapped: number): number {
  const l = '' + label;
  let out = 0;
  Porffor.c`{
    size_t len = 0;
    char* lu = gd_jsval_to_utf8(${l}, &len);
    ${out} = (f64)gd_wgpu_device_create_buffer(
      (gd_handle_t)GD_NUM(${device}),
      len > 0 ? lu : NULL,
      (uint64_t)GD_NUM(${size}),
      (uint32_t)GD_NUM(${usage}),
      (int32_t)GD_NUM(${mapped})
    );
    free(lu);
  }`;
  return out;
}

function cWgpuBufferDestroy(buffer: number): void {
  Porffor.c`gd_wgpu_buffer_destroy((gd_handle_t)GD_NUM(${buffer}));`;
}

function cWgpuDeviceCreateShaderModule(device: number, label: string, code: string): number {
  const l = '' + label;
  const c = '' + code;
  let out = 0;
  Porffor.c`{
    size_t llen = 0, clen = 0;
    char* lu = gd_jsval_to_utf8(${l}, &llen);
    char* cu = gd_jsval_to_utf8(${c}, &clen);
    ${out} = (f64)gd_wgpu_device_create_shader_module(
      (gd_handle_t)GD_NUM(${device}),
      llen > 0 ? lu : NULL,
      cu,
      clen
    );
    free(lu);
    free(cu);
  }`;
  return out;
}

function cWgpuRpReset(): void {
  Porffor.c`g_rp_vb_count = 0; g_rp_target_count = 0;`;
}

function cWgpuRpBeginVertexBuf(arrayStride: number, stepMode: number): void {
  Porffor.c`if (g_rp_vb_count < 8) {
    size_t idx = g_rp_vb_count++;
    g_rp_vbs[idx].array_stride = (uint64_t)GD_NUM(${arrayStride});
    g_rp_vbs[idx].step_mode = (int32_t)GD_NUM(${stepMode});
    g_rp_vbs[idx].attrs = g_rp_attrs[idx];
    g_rp_vbs[idx].attr_count = 0;
  }`;
}

function cWgpuRpPushVertexAttr(shaderLocation: number, offset: number, format: number): void {
  Porffor.c`if (g_rp_vb_count > 0) {
    size_t vb = g_rp_vb_count - 1;
    if (g_rp_vbs[vb].attr_count < 16) {
      size_t ai = g_rp_vbs[vb].attr_count++;
      g_rp_attrs[vb][ai].shader_location = (uint32_t)GD_NUM(${shaderLocation});
      g_rp_attrs[vb][ai].offset = (uint64_t)GD_NUM(${offset});
      g_rp_attrs[vb][ai].format = (int32_t)GD_NUM(${format});
    }
  }`;
}

function cWgpuRpPushTarget(
  format: string,
  hasBlend: number,
  cSrc: number,
  cDst: number,
  cOp: number,
  aSrc: number,
  aDst: number,
  aOp: number,
  writeMask: number
): void {
  const f = '' + format;
  Porffor.c`if (g_rp_target_count < 8) {
    size_t ti = g_rp_target_count++;
    size_t flen = 0;
    char* fu = gd_jsval_to_utf8(${f}, &flen);
    size_t copy = flen < 31 ? flen : 31;
    memcpy(g_rp_target_fmts[ti], fu, copy);
    g_rp_target_fmts[ti][copy] = 0;
    free(fu);
    gd_wgpu_color_target_desc_t* t = &g_rp_targets[ti];
    t->format = g_rp_target_fmts[ti];
    t->has_blend = (int32_t)GD_NUM(${hasBlend});
    t->color_src_factor = (int32_t)GD_NUM(${cSrc});
    t->color_dst_factor = (int32_t)GD_NUM(${cDst});
    t->color_op = (int32_t)GD_NUM(${cOp});
    t->alpha_src_factor = (int32_t)GD_NUM(${aSrc});
    t->alpha_dst_factor = (int32_t)GD_NUM(${aDst});
    t->alpha_op = (int32_t)GD_NUM(${aOp});
    t->write_mask = (uint32_t)GD_NUM(${writeMask});
  }`;
}

function cWgpuRpFinish(
  device: number,
  label: string,
  layoutHandle: number,
  vsModule: number,
  vsEntry: string,
  fsModule: number,
  fsEntry: string,
  topology: number,
  frontFace: number,
  cullMode: number,
  hasDepth: number,
  depthFormat: string,
  depthWrite: number,
  depthCompare: number,
  depthBias: number
): number {
  const l = '' + label;
  const ve = '' + vsEntry;
  const fe = '' + fsEntry;
  const df = '' + depthFormat;
  let out = 0;
  Porffor.c`{
    size_t llen = 0, vlen = 0, flen = 0, dlen = 0;
    char* lu = gd_jsval_to_utf8(${l}, &llen);
    char* vu = gd_jsval_to_utf8(${ve}, &vlen);
    char* fu = gd_jsval_to_utf8(${fe}, &flen);
    char* du = gd_jsval_to_utf8(${df}, &dlen);
    gd_wgpu_render_pipeline_desc_t desc;
    memset(&desc, 0, sizeof(desc));
    desc.label = llen > 0 ? lu : NULL;
    desc.layout = (gd_handle_t)GD_NUM(${layoutHandle});
    desc.vertex_module = (gd_handle_t)GD_NUM(${vsModule});
    desc.vertex_entry = vlen > 0 ? vu : NULL;
    desc.vertex_buffers = g_rp_vb_count > 0 ? g_rp_vbs : NULL;
    desc.vertex_buffer_count = g_rp_vb_count;
    desc.fragment_module = (gd_handle_t)GD_NUM(${fsModule});
    desc.fragment_entry = flen > 0 ? fu : NULL;
    desc.targets = (desc.fragment_module != 0 && g_rp_target_count > 0) ? g_rp_targets : NULL;
    desc.target_count = (desc.targets != NULL) ? g_rp_target_count : 0;
    desc.topology = (int32_t)GD_NUM(${topology});
    desc.front_face = (int32_t)GD_NUM(${frontFace});
    desc.cull_mode = (int32_t)GD_NUM(${cullMode});
    desc.has_depth_stencil = (int32_t)GD_NUM(${hasDepth});
    desc.depth_format = dlen > 0 ? du : "depth24plus";
    desc.depth_write_enabled = (int32_t)GD_NUM(${depthWrite});
    desc.depth_compare = (int32_t)GD_NUM(${depthCompare});
    desc.depth_bias = (int32_t)GD_NUM(${depthBias});
    ${out} = (f64)gd_wgpu_device_create_render_pipeline((gd_handle_t)GD_NUM(${device}), &desc);
    free(lu);
    free(vu);
    free(fu);
    free(du);
  }`;
  return out;
}

function cWgpuPipelineGetBindGroupLayout(pipeline: number, index: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_wgpu_pipeline_get_bind_group_layout((gd_handle_t)GD_NUM(${pipeline}), (uint32_t)GD_NUM(${index}));`;
  return out;
}

function cWgpuDeviceCreateCommandEncoder(device: number, label: string): number {
  const l = '' + label;
  let out = 0;
  Porffor.c`{
    size_t len = 0;
    char* lu = gd_jsval_to_utf8(${l}, &len);
    ${out} = (f64)gd_wgpu_device_create_command_encoder((gd_handle_t)GD_NUM(${device}), len > 0 ? lu : NULL);
    free(lu);
  }`;
  return out;
}

function cWgpuPassReset(): void {
  Porffor.c`g_pass_color_count = 0;`;
}

function cWgpuPassPushColor(view: number, loadOp: number, storeOp: number, r: number, g: number, b: number, a: number): void {
  Porffor.c`if (g_pass_color_count < 8) {
    gd_wgpu_color_attachment_t* ca = &g_pass_colors[g_pass_color_count++];
    ca->view = (gd_handle_t)GD_NUM(${view});
    ca->load_op = (int32_t)GD_NUM(${loadOp});
    ca->store_op = (int32_t)GD_NUM(${storeOp});
    ca->r = GD_NUM(${r});
    ca->g = GD_NUM(${g});
    ca->b = GD_NUM(${b});
    ca->a = GD_NUM(${a});
  }`;
}

function cWgpuEncoderBeginRenderPass(
  encoder: number,
  hasDepth: number,
  depthView: number,
  depthLoadOp: number,
  depthStoreOp: number,
  depthClear: number
): number {
  let out = 0;
  Porffor.c`{
    gd_wgpu_depth_attachment_t da;
    const gd_wgpu_depth_attachment_t* dap = NULL;
    if ((int32_t)GD_NUM(${hasDepth}) != 0) {
      da.view = (gd_handle_t)GD_NUM(${depthView});
      da.depth_load_op = (int32_t)GD_NUM(${depthLoadOp});
      da.depth_store_op = (int32_t)GD_NUM(${depthStoreOp});
      da.depth_clear_value = (float)GD_NUM(${depthClear});
      dap = &da;
    }
    ${out} = (f64)gd_wgpu_encoder_begin_render_pass(
      (gd_handle_t)GD_NUM(${encoder}),
      g_pass_colors,
      g_pass_color_count,
      dap
    );
  }`;
  return out;
}

function cWgpuEncoderCopyTexToTex(
  encoder: number,
  srcTex: number, srcMip: number, sx: number, sy: number, sz: number,
  dstTex: number, dstMip: number, dx: number, dy: number, dz: number,
  w: number, h: number, d: number
): void {
  Porffor.c`gd_wgpu_encoder_copy_texture_to_texture(
    (gd_handle_t)GD_NUM(${encoder}),
    (gd_handle_t)GD_NUM(${srcTex}), (uint32_t)GD_NUM(${srcMip}),
    (uint32_t)GD_NUM(${sx}), (uint32_t)GD_NUM(${sy}), (uint32_t)GD_NUM(${sz}),
    (gd_handle_t)GD_NUM(${dstTex}), (uint32_t)GD_NUM(${dstMip}),
    (uint32_t)GD_NUM(${dx}), (uint32_t)GD_NUM(${dy}), (uint32_t)GD_NUM(${dz}),
    (uint32_t)GD_NUM(${w}), (uint32_t)GD_NUM(${h}), (uint32_t)GD_NUM(${d})
  );`;
}

function cWgpuPassSetPipeline(pass: number, pipeline: number): void {
  Porffor.c`gd_wgpu_pass_set_pipeline((gd_handle_t)GD_NUM(${pass}), (gd_handle_t)GD_NUM(${pipeline}));`;
}

function cWgpuDynReset(): void {
  Porffor.c`g_dyn_offset_count = 0;`;
}

function cWgpuDynPush(v: number): void {
  Porffor.c`if (g_dyn_offset_count < 16) g_dyn_offsets[g_dyn_offset_count++] = (uint32_t)GD_NUM(${v});`;
}

function cWgpuPassSetBindGroup(pass: number, slot: number, bindGroup: number): void {
  Porffor.c`gd_wgpu_pass_set_bind_group(
    (gd_handle_t)GD_NUM(${pass}),
    (uint32_t)GD_NUM(${slot}),
    (gd_handle_t)GD_NUM(${bindGroup}),
    g_dyn_offset_count > 0 ? g_dyn_offsets : NULL,
    g_dyn_offset_count
  );`;
}

function cWgpuPassSetVertexBuffer(pass: number, slot: number, buffer: number, offset: number, size: number): void {
  Porffor.c`gd_wgpu_pass_set_vertex_buffer(
    (gd_handle_t)GD_NUM(${pass}),
    (uint32_t)GD_NUM(${slot}),
    (gd_handle_t)GD_NUM(${buffer}),
    (uint64_t)GD_NUM(${offset}),
    (uint64_t)GD_NUM(${size})
  );`;
}

function cWgpuPassSetViewport(pass: number, x: number, y: number, w: number, h: number, minD: number, maxD: number): void {
  Porffor.c`gd_wgpu_pass_set_viewport(
    (gd_handle_t)GD_NUM(${pass}),
    (float)GD_NUM(${x}), (float)GD_NUM(${y}),
    (float)GD_NUM(${w}), (float)GD_NUM(${h}),
    (float)GD_NUM(${minD}), (float)GD_NUM(${maxD})
  );`;
}

function cWgpuPassSetScissorRect(pass: number, x: number, y: number, w: number, h: number): void {
  Porffor.c`gd_wgpu_pass_set_scissor_rect(
    (gd_handle_t)GD_NUM(${pass}),
    (uint32_t)GD_NUM(${x}), (uint32_t)GD_NUM(${y}),
    (uint32_t)GD_NUM(${w}), (uint32_t)GD_NUM(${h})
  );`;
}

function cWgpuPassDraw(pass: number, vertexCount: number, instanceCount: number, firstVertex: number, firstInstance: number): void {
  Porffor.c`gd_wgpu_pass_draw(
    (gd_handle_t)GD_NUM(${pass}),
    (uint32_t)GD_NUM(${vertexCount}),
    (uint32_t)GD_NUM(${instanceCount}),
    (uint32_t)GD_NUM(${firstVertex}),
    (uint32_t)GD_NUM(${firstInstance})
  );`;
}

function cWgpuPassEnd(pass: number): void {
  Porffor.c`gd_wgpu_pass_end((gd_handle_t)GD_NUM(${pass}));`;
}

function cWgpuEncoderFinish(encoder: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_wgpu_encoder_finish((gd_handle_t)GD_NUM(${encoder}));`;
  return out;
}

function cWgpuQueueWriteBuffer(
  queue: number,
  buffer: number,
  dstOffset: number,
  data: any,
  dataOffset: number,
  hasSize: number,
  size: number
): void {
  Porffor.c`{
    const uint8_t* ptr = NULL;
    size_t total_bytes = 0;
    size_t bpe = 1;
    if (gd_jsval_to_bytes(${data}, &ptr, &total_bytes, &bpe)) {
      size_t off_bytes = (size_t)GD_NUM(${dataOffset}) * bpe;
      if (off_bytes < total_bytes) {
        size_t avail = total_bytes - off_bytes;
        size_t req = ((int32_t)GD_NUM(${hasSize}) != 0) ? ((size_t)GD_NUM(${size}) * bpe) : avail;
        if (req > avail) req = avail;
        if (req > 0) {
          gd_wgpu_queue_write_buffer(
            (gd_handle_t)GD_NUM(${queue}),
            (gd_handle_t)GD_NUM(${buffer}),
            (uint64_t)GD_NUM(${dstOffset}),
            ptr + off_bytes,
            req
          );
        }
      }
    }
  }`;
}

function cWgpuQueueWriteTexture(
  queue: number,
  texture: number,
  mipLevel: number,
  ox: number, oy: number, oz: number,
  data: any,
  dataOffset: number,
  bytesPerRow: number,
  rowsPerImage: number,
  w: number, h: number, d: number
): void {
  Porffor.c`{
    const uint8_t* ptr = NULL;
    size_t total_bytes = 0;
    size_t bpe = 1;
    if (gd_jsval_to_bytes(${data}, &ptr, &total_bytes, &bpe)) {
      gd_wgpu_queue_write_texture(
        (gd_handle_t)GD_NUM(${queue}),
        (gd_handle_t)GD_NUM(${texture}),
        (uint32_t)GD_NUM(${mipLevel}),
        (uint32_t)GD_NUM(${ox}), (uint32_t)GD_NUM(${oy}), (uint32_t)GD_NUM(${oz}),
        ptr,
        total_bytes,
        (uint64_t)GD_NUM(${dataOffset}),
        (uint32_t)GD_NUM(${bytesPerRow}),
        (uint32_t)GD_NUM(${rowsPerImage}),
        (uint32_t)GD_NUM(${w}), (uint32_t)GD_NUM(${h}), (uint32_t)GD_NUM(${d})
      );
    }
  }`;
}

function cWgpuSubmitReset(): void {
  Porffor.c`g_submit_count = 0;`;
}

function cWgpuSubmitPush(cmdBuf: number): void {
  Porffor.c`if (g_submit_count < 16) g_submit_bufs[g_submit_count++] = (gd_handle_t)GD_NUM(${cmdBuf});`;
}

function cWgpuSubmitFinish(queue: number): void {
  Porffor.c`if (g_submit_count > 0) gd_wgpu_queue_submit((gd_handle_t)GD_NUM(${queue}), g_submit_bufs, g_submit_count);`;
}

// --- Window, Events, Fetch, Storage, Audio C FFI ---

function cRequestAnimationFrame(cbId: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_window_request_animation_frame((int32_t)GD_NUM(${cbId}));`;
  return out;
}

function cCancelAnimationFrame(rafId: number): void {
  Porffor.c`gd_window_cancel_animation_frame((int32_t)GD_NUM(${rafId}));`;
}

function cGetDevicePixelRatio(): number {
  let out = 0;
  Porffor.c`${out} = gd_window_get_device_pixel_ratio();`;
  return out;
}

function cReadWindowInnerSize(): void {
  Porffor.c`gd_window_get_inner_size(g_scratch_d6);`;
}

function cWindowGetLocation(): string {
  let out: any;
  Porffor.c`{
    char buf[1024];
    size_t n = gd_window_get_location(buf, sizeof(buf));
    ${out} = porf_bstr_of(buf, (u32)n);
  }`;
  return out;
}

function cSetTimeout(cbId: number, delayMs: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_set_timeout((int32_t)GD_NUM(${cbId}), GD_NUM(${delayMs}));`;
  return out;
}

function cClearTimeout(timerId: number): void {
  Porffor.c`gd_clear_timeout((int32_t)GD_NUM(${timerId}));`;
}

function cAddEventListener(target: number, type: string, capture: number, cbId: number): void {
  const t = '' + type;
  Porffor.c`{
    size_t len = 0;
    char* tu = gd_jsval_to_utf8(${t}, &len);
    gd_add_event_listener((gd_handle_t)GD_NUM(${target}), tu, len, (int32_t)GD_NUM(${capture}), (int32_t)GD_NUM(${cbId}));
    free(tu);
  }`;
}

function cRemoveEventListener(target: number, type: string, capture: number, cbId: number): void {
  const t = '' + type;
  Porffor.c`{
    size_t len = 0;
    char* tu = gd_jsval_to_utf8(${t}, &len);
    gd_remove_event_listener((gd_handle_t)GD_NUM(${target}), tu, len, (int32_t)GD_NUM(${capture}), (int32_t)GD_NUM(${cbId}));
    free(tu);
  }`;
}

function cEventPreventDefault(ev: number): void {
  Porffor.c`gd_event_prevent_default((gd_handle_t)GD_NUM(${ev}));`;
}

function cEventStopPropagation(ev: number): void {
  Porffor.c`gd_event_stop_propagation((gd_handle_t)GD_NUM(${ev}));`;
}

function cEventStopImmediatePropagation(ev: number): void {
  Porffor.c`gd_event_stop_immediate_propagation((gd_handle_t)GD_NUM(${ev}));`;
}

function cEventGetTarget(ev: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_event_get_target((gd_handle_t)GD_NUM(${ev}));`;
  return out;
}

function cEventReadKeyInfo(ev: number): void {
  Porffor.c`{
    g_scratch_len_a = 0;
    g_scratch_len_b = 0;
    g_scratch_i4[0] = 0;
    gd_event_get_key_info(
      (gd_handle_t)GD_NUM(${ev}),
      g_scratch_str_a, sizeof(g_scratch_str_a), &g_scratch_len_a,
      g_scratch_str_b, sizeof(g_scratch_str_b), &g_scratch_len_b,
      &g_scratch_i4[0]
    );
  }`;
}

function cEventReadMouseInfo(ev: number): void {
  Porffor.c`gd_event_get_mouse_info((gd_handle_t)GD_NUM(${ev}), g_scratch_d6, g_scratch_i4);`;
}

function cFetchBytes(url: string, cbId: number): void {
  const u = '' + url;
  Porffor.c`{
    size_t len = 0;
    char* uu = gd_jsval_to_utf8(${u}, &len);
    gd_fetch_bytes(uu, len, (int32_t)GD_NUM(${cbId}));
    free(uu);
  }`;
}

function cBytesCopyToArrayBuffer(bytesHandle: number, ab: ArrayBuffer, byteLen: number): void {
  Porffor.c`{
    const u32 ptr = porf_jv_ptr(${ab});
    uint8_t* dst = (uint8_t*)(MEM + ptr + 8);
    gd_bytes_copy((gd_handle_t)GD_NUM(${bytesHandle}), dst, (size_t)GD_NUM(${byteLen}));
  }`;
}

function cStorageGetItem(key: string): string | null {
  const k = '' + key;
  let found = 0;
  let out: any;
  Porffor.c`{
    size_t klen = 0;
    char* ku = gd_jsval_to_utf8(${k}, &klen);
    size_t cap = 262144;
    char* buf = (char*)malloc(cap);
    int32_t f = 0;
    size_t n = gd_storage_get_item(ku, klen, buf, cap, &f);
    free(ku);
    ${found} = (f64)f;
    ${out} = f ? porf_bstr_of(buf, (u32)n) : JV_UNDEFINED;
    free(buf);
  }`;
  return found ? out : null;
}

function cStorageSetItem(key: string, val: string): void {
  const k = '' + key;
  const v = '' + val;
  Porffor.c`{
    size_t klen = 0, vlen = 0;
    char* ku = gd_jsval_to_utf8(${k}, &klen);
    char* vu = gd_jsval_to_utf8(${v}, &vlen);
    gd_storage_set_item(ku, klen, vu, vlen);
    free(ku);
    free(vu);
  }`;
}

function cStorageRemoveItem(key: string): void {
  const k = '' + key;
  Porffor.c`{
    size_t klen = 0;
    char* ku = gd_jsval_to_utf8(${k}, &klen);
    gd_storage_remove_item(ku, klen);
    free(ku);
  }`;
}

function cStorageClear(): void {
  Porffor.c`gd_storage_clear();`;
}

// --- Web Audio C FFI ---

function cAudioCreateContext(): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_audio_create_context();`;
  return out;
}

function cAudioGetDestination(ctx: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_audio_get_destination((gd_handle_t)GD_NUM(${ctx}));`;
  return out;
}

function cAudioGetSampleRate(ctx: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_audio_get_sample_rate((gd_handle_t)GD_NUM(${ctx}));`;
  return out;
}

function cAudioGetCurrentTime(ctx: number): number {
  let out = 0;
  Porffor.c`${out} = gd_audio_get_current_time((gd_handle_t)GD_NUM(${ctx}));`;
  return out;
}

function cAudioGetState(ctx: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_audio_get_state((gd_handle_t)GD_NUM(${ctx}));`;
  return out;
}

function cAudioResume(ctx: number): void {
  Porffor.c`gd_audio_resume((gd_handle_t)GD_NUM(${ctx}));`;
}

function cAudioSuspend(ctx: number): void {
  Porffor.c`gd_audio_suspend((gd_handle_t)GD_NUM(${ctx}));`;
}

function cAudioCreateGain(ctx: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_audio_create_gain((gd_handle_t)GD_NUM(${ctx}));`;
  return out;
}

function cAudioCreatePanner(ctx: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_audio_create_panner((gd_handle_t)GD_NUM(${ctx}));`;
  return out;
}

function cAudioCreateBufferSource(ctx: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_audio_create_buffer_source((gd_handle_t)GD_NUM(${ctx}));`;
  return out;
}

function cAudioCreateBuffer(ctx: number, channels: number, length: number, sampleRate: number, samples: Float32Array): number {
  let out = 0;
  Porffor.c`{
    const uint8_t* ptr = NULL;
    size_t blen = 0;
    size_t bpe = 4;
    if (gd_jsval_to_bytes(${samples}, &ptr, &blen, &bpe)) {
      ${out} = (f64)gd_audio_create_buffer(
        (gd_handle_t)GD_NUM(${ctx}),
        (uint32_t)GD_NUM(${channels}),
        (uint32_t)GD_NUM(${length}),
        (float)GD_NUM(${sampleRate}),
        (const float*)ptr
      );
    } else {
      ${out} = 0.0;
    }
  }`;
  return out;
}

function cAudioParamSetValue(node: number, kind: number, val: number): void {
  Porffor.c`gd_audio_param_set_value((gd_handle_t)GD_NUM(${node}), (int32_t)GD_NUM(${kind}), (float)GD_NUM(${val}));`;
}

function cAudioNodeConnect(src: number, dst: number): void {
  Porffor.c`gd_audio_node_connect((gd_handle_t)GD_NUM(${src}), (gd_handle_t)GD_NUM(${dst}));`;
}

function cAudioNodeDisconnect(node: number): void {
  Porffor.c`gd_audio_node_disconnect((gd_handle_t)GD_NUM(${node}));`;
}

function cAudioSourceSetBuffer(src: number, buf: number): void {
  Porffor.c`gd_audio_source_set_buffer((gd_handle_t)GD_NUM(${src}), (gd_handle_t)GD_NUM(${buf}));`;
}

function cAudioSourceStart(src: number, when: number): void {
  Porffor.c`gd_audio_source_start((gd_handle_t)GD_NUM(${src}), GD_NUM(${when}));`;
}

function cAudioSourceStop(src: number): void {
  Porffor.c`gd_audio_source_stop((gd_handle_t)GD_NUM(${src}));`;
}

function cAudioSourceSetOnEnded(src: number, cbId: number): void {
  Porffor.c`gd_audio_source_set_onended((gd_handle_t)GD_NUM(${src}), (int32_t)GD_NUM(${cbId}));`;
}

// =========================================================================
// Re-entrant Callback Table & Promise Microtask Drain
// =========================================================================

type DispatchHandler = (status: number, handle: number, num0: number, num1: number) => void;

let nextCallbackId = 1;
const oneShotCallbacks = new Map<number, DispatchHandler>();
const persistentCallbacks = new Map<number, DispatchHandler>();
let dispatchRegistered = false;

function geckoDispatch(cbId: number, status: number, handle: number, num0: number, num1: number): void {
  const one = oneShotCallbacks.get(cbId);
  if (one) {
    oneShotCallbacks.delete(cbId);
    one(status, handle, num0, num1);
  } else {
    const per = persistentCallbacks.get(cbId);
    if (per) {
      per(status, handle, num0, num1);
    }
  }
  __Porffor_promise_runReactions();
  __Porffor_promise_runJobs();
}

function ensureDispatchRegistered(): void {
  if (!dispatchRegistered) {
    dispatchRegistered = true;
    cRegisterDispatch(geckoDispatch);
  }
}

function registerOneShotCallback(handler: DispatchHandler): number {
  ensureDispatchRegistered();
  const id = nextCallbackId++;
  oneShotCallbacks.set(id, handler);
  return id;
}

function registerPersistentCallback(handler: DispatchHandler): number {
  ensureDispatchRegistered();
  const id = nextCallbackId++;
  persistentCallbacks.set(id, handler);
  return id;
}

ensureDispatchRegistered();

// =========================================================================
// WebGPU Enum Constants & Conversion Helpers
// =========================================================================

export const GPUBufferUsage = {
  MAP_READ: 0x0001,
  MAP_WRITE: 0x0002,
  COPY_SRC: 0x0004,
  COPY_DST: 0x0008,
  INDEX: 0x0010,
  VERTEX: 0x0020,
  UNIFORM: 0x0040,
  STORAGE: 0x0080,
  INDIRECT: 0x0100,
  QUERY_RESOLVE: 0x0200,
};

export const GPUTextureUsage = {
  COPY_SRC: 0x01,
  COPY_DST: 0x02,
  TEXTURE_BINDING: 0x04,
  STORAGE_BINDING: 0x08,
  RENDER_ATTACHMENT: 0x10,
  TRANSIENT_ATTACHMENT: 0x20,
};

export const GPUShaderStage = {
  VERTEX: 0x1,
  FRAGMENT: 0x2,
  COMPUTE: 0x4,
};

export const GPUMapMode = {
  READ: 0x0001,
  WRITE: 0x0002,
};

export const GPUColorWrite = {
  RED: 0x1,
  GREEN: 0x2,
  BLUE: 0x4,
  ALPHA: 0x8,
  ALL: 0xf,
};

function encodeTopology(topology?: string): number {
  if (topology === 'point-list') return 0;
  if (topology === 'line-list') return 1;
  if (topology === 'line-strip') return 2;
  if (topology === 'triangle-strip') return 4;
  return 3;
}

function encodeCullMode(cullMode?: string): number {
  if (cullMode === 'front') return 1;
  if (cullMode === 'back') return 2;
  return 0;
}

function encodeAlphaMode(alphaMode?: string): number {
  return alphaMode === 'premultiplied' ? 1 : 0;
}

function encodeLoadOp(loadOp?: string): number {
  return loadOp === 'clear' ? 1 : 0;
}

function encodeStoreOp(storeOp?: string): number {
  return storeOp === 'discard' ? 1 : 0;
}

function encodeTextureDim(dim?: string): number {
  if (dim === '1d') return 0;
  if (dim === '3d') return 2;
  return 1;
}

function encodeTextureViewDim(dim?: string): number {
  if (dim === '1d') return 0;
  if (dim === '2d') return 1;
  if (dim === '2d-array') return 2;
  if (dim === 'cube') return 3;
  if (dim === 'cube-array') return 4;
  if (dim === '3d') return 5;
  return -1;
}

function encodeAddressMode(m?: string): number {
  if (m === 'repeat') return 1;
  if (m === 'mirror-repeat') return 2;
  return 0;
}

function encodeFilterMode(m?: string): number {
  return m === 'linear' ? 1 : 0;
}

function encodeCompare(c?: string): number {
  if (c === 'never') return 0;
  if (c === 'less') return 1;
  if (c === 'equal') return 2;
  if (c === 'less-equal') return 3;
  if (c === 'greater') return 4;
  if (c === 'not-equal') return 5;
  if (c === 'greater-equal') return 6;
  return 7; // always
}

function encodeVertexFormat(f?: string): number {
  if (f === 'float32') return 0;
  if (f === 'float32x2') return 1;
  if (f === 'float32x3') return 2;
  if (f === 'float32x4') return 3;
  if (f === 'uint32') return 4;
  if (f === 'sint32') return 5;
  if (f === 'unorm8x4') return 6;
  if (f === 'uint32x2') return 7;
  if (f === 'uint32x3') return 8;
  if (f === 'uint32x4') return 9;
  return 0;
}

function encodeBlendFactor(f?: string): number {
  if (f === 'zero') return 0;
  if (f === 'one') return 1;
  if (f === 'src') return 2;
  if (f === 'one-minus-src') return 3;
  if (f === 'src-alpha') return 4;
  if (f === 'one-minus-src-alpha') return 5;
  if (f === 'dst') return 6;
  if (f === 'one-minus-dst') return 7;
  if (f === 'dst-alpha') return 8;
  if (f === 'one-minus-dst-alpha') return 9;
  if (f === 'src-alpha-saturated') return 10;
  if (f === 'constant') return 11;
  if (f === 'one-minus-constant') return 12;
  return 1;
}

function encodeBlendOp(op?: string): number {
  if (op === 'subtract') return 1;
  if (op === 'reverse-subtract') return 2;
  if (op === 'min') return 3;
  if (op === 'max') return 4;
  return 0;
}

function parseExtent3D(size: any): [number, number, number] {
  if (Array.isArray(size)) {
    return [size[0] ?? 1, size[1] ?? 1, size[2] ?? 1];
  }
  return [
    size?.width ?? 1,
    size?.height ?? 1,
    size?.depthOrArrayLayers ?? 1,
  ];
}

function parseOrigin3D(origin: any): [number, number, number] {
  if (!origin) return [0, 0, 0];
  if (Array.isArray(origin)) {
    return [origin[0] ?? 0, origin[1] ?? 0, origin[2] ?? 0];
  }
  return [origin.x ?? 0, origin.y ?? 0, origin.z ?? 0];
}

// =========================================================================
// WebGPU Object Wrappers (backed by Gecko C++ RefPtr handle table)
// =========================================================================

class GeckoGPUTextureView {
  _handle: number;
  _kind = 'textureView';
  constructor(handle: number) {
    this._handle = handle;
  }
}

class GeckoGPUTexture {
  _handle: number;
  width: number;
  height: number;
  depthOrArrayLayers: number;
  format: string;
  constructor(handle: number, width = 1, height = 1, depthOrArrayLayers = 1, format = 'bgra8unorm') {
    this._handle = handle;
    this.width = width;
    this.height = height;
    this.depthOrArrayLayers = depthOrArrayLayers;
    this.format = format;
  }
  createView(desc?: any): GeckoGPUTextureView {
    const dim = desc && desc.dimension ? encodeTextureViewDim(desc.dimension) : -1;
    const baseMip = desc && desc.baseMipLevel ? desc.baseMipLevel : 0;
    const mipCount = desc && desc.mipLevelCount ? desc.mipLevelCount : 0;
    const baseLayer = desc && desc.baseArrayLayer ? desc.baseArrayLayer : 0;
    const layerCount = desc && desc.arrayLayerCount ? desc.arrayLayerCount : 0;
    const h = cWgpuTextureCreateView(this._handle, dim, baseMip, mipCount, baseLayer, layerCount);
    return new GeckoGPUTextureView(h);
  }
  destroy(): void {
    cWgpuTextureDestroy(this._handle);
  }
}

class GeckoGPUSampler {
  _handle: number;
  _kind = 'sampler';
  constructor(handle: number) {
    this._handle = handle;
  }
}

class GeckoGPUBuffer {
  _handle: number;
  _kind = 'buffer';
  size: number;
  constructor(handle: number, size = 0) {
    this._handle = handle;
    this.size = size;
  }
  destroy(): void {
    cWgpuBufferDestroy(this._handle);
  }
}

class GeckoGPUShaderModule {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
  async getCompilationInfo(): Promise<{ messages: any[] }> {
    return { messages: [] };
  }
}

class GeckoGPUBindGroupLayout {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
}

class GeckoGPUPipelineLayout {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
}

class GeckoGPUBindGroup {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
}

class GeckoGPURenderPipeline {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
  getBindGroupLayout(index: number): GeckoGPUBindGroupLayout {
    return new GeckoGPUBindGroupLayout(cWgpuPipelineGetBindGroupLayout(this._handle, index));
  }
}

class GeckoGPUCommandBuffer {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
}

class GeckoGPURenderPassEncoder {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
  setPipeline(pipeline: GeckoGPURenderPipeline): void {
    cWgpuPassSetPipeline(this._handle, pipeline._handle);
  }
  setBindGroup(slot: number, bindGroup: GeckoGPUBindGroup | null, dynamicOffsets?: number[]): void {
    cWgpuDynReset();
    if (dynamicOffsets && dynamicOffsets.length > 0) {
      for (let i = 0; i < dynamicOffsets.length; i++) {
        cWgpuDynPush(dynamicOffsets[i]);
      }
    }
    cWgpuPassSetBindGroup(this._handle, slot, bindGroup ? bindGroup._handle : 0);
  }
  setVertexBuffer(slot: number, buffer: GeckoGPUBuffer | null, offset = 0, size = 0): void {
    cWgpuPassSetVertexBuffer(this._handle, slot, buffer ? buffer._handle : 0, offset, size);
  }
  setViewport(x: number, y: number, w: number, h: number, minDepth = 0, maxDepth = 1): void {
    cWgpuPassSetViewport(this._handle, x, y, w, h, minDepth, maxDepth);
  }
  setScissorRect(x: number, y: number, w: number, h: number): void {
    cWgpuPassSetScissorRect(this._handle, x, y, w, h);
  }
  draw(vertexCount: number, instanceCount = 1, firstVertex = 0, firstInstance = 0): void {
    cWgpuPassDraw(this._handle, vertexCount, instanceCount, firstVertex, firstInstance);
  }
  end(): void {
    cWgpuPassEnd(this._handle);
  }
}

class GeckoGPUCommandEncoder {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
  beginRenderPass(desc: any): GeckoGPURenderPassEncoder {
    cWgpuPassReset();
    const cas = desc.colorAttachments || [];
    for (let i = 0; i < cas.length; i++) {
      const at = cas[i];
      if (!at) {
        cWgpuPassPushColor(0, 0, 0, 0, 0, 0, 1);
        continue;
      }
      const viewHandle = at.view ? at.view._handle : 0;
      const loadOp = encodeLoadOp(at.loadOp);
      const storeOp = encodeStoreOp(at.storeOp);
      let r = 0, g = 0, b = 0, a = 1;
      if (at.clearValue) {
        if (Array.isArray(at.clearValue)) {
          r = at.clearValue[0] ?? 0;
          g = at.clearValue[1] ?? 0;
          b = at.clearValue[2] ?? 0;
          a = at.clearValue[3] ?? 1;
        } else {
          r = at.clearValue.r ?? 0;
          g = at.clearValue.g ?? 0;
          b = at.clearValue.b ?? 0;
          a = at.clearValue.a ?? 1;
        }
      }
      cWgpuPassPushColor(viewHandle, loadOp, storeOp, r, g, b, a);
    }
    const ds = desc.depthStencilAttachment;
    let hasDepth = 0;
    let dView = 0;
    let dLoad = 0;
    let dStore = 0;
    let dClear = 1.0;
    if (ds && ds.view) {
      hasDepth = 1;
      dView = ds.view._handle;
      dLoad = encodeLoadOp(ds.depthLoadOp);
      dStore = encodeStoreOp(ds.depthStoreOp);
      dClear = ds.depthClearValue ?? 1.0;
    }
    const h = cWgpuEncoderBeginRenderPass(this._handle, hasDepth, dView, dLoad, dStore, dClear);
    return new GeckoGPURenderPassEncoder(h);
  }
  copyTextureToTexture(src: any, dst: any, copySize: any): void {
    const [sx, sy, sz] = parseOrigin3D(src.origin);
    const [dx, dy, dz] = parseOrigin3D(dst.origin);
    const [w, h, d] = parseExtent3D(copySize);
    cWgpuEncoderCopyTexToTex(
      this._handle,
      src.texture._handle, src.mipLevel ?? 0, sx, sy, sz,
      dst.texture._handle, dst.mipLevel ?? 0, dx, dy, dz,
      w, h, d
    );
  }
  finish(_desc?: any): GeckoGPUCommandBuffer {
    const h = cWgpuEncoderFinish(this._handle);
    return new GeckoGPUCommandBuffer(h);
  }
}

class GeckoGPUQueue {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
  writeBuffer(buffer: GeckoGPUBuffer, bufferOffset: number, data: any, dataOffset = 0, size?: number): void {
    const hasSize = size !== undefined && size !== null ? 1 : 0;
    cWgpuQueueWriteBuffer(this._handle, buffer._handle, bufferOffset, data, dataOffset || 0, hasSize, hasSize ? size! : 0);
  }
  writeTexture(destination: any, data: any, dataLayout: any, size: any): void {
    const [ox, oy, oz] = parseOrigin3D(destination.origin);
    const [w, h, d] = parseExtent3D(size);
    cWgpuQueueWriteTexture(
      this._handle,
      destination.texture._handle,
      destination.mipLevel ?? 0,
      ox, oy, oz,
      data,
      dataLayout?.offset ?? 0,
      dataLayout?.bytesPerRow ?? 0,
      dataLayout?.rowsPerImage ?? 0,
      w, h, d
    );
  }
  copyExternalImageToTexture(_src: any, _dst: any, _size: any): void {
    // 2D-canvas / ImageBitmap copy (used only by optional HD/PBR/Christmas banner overlays).
  }
  submit(commandBuffers: GeckoGPUCommandBuffer[]): void {
    if (!commandBuffers || commandBuffers.length === 0) return;
    cWgpuSubmitReset();
    for (let i = 0; i < commandBuffers.length; i++) {
      cWgpuSubmitPush(commandBuffers[i]._handle);
    }
    cWgpuSubmitFinish(this._handle);
  }
}

class GeckoGPUDevice {
  _handle: number;
  queue: GeckoGPUQueue;
  limits: Record<string, number>;
  lost: Promise<{ reason: string; message: string }>;
  constructor(handle: number) {
    this._handle = handle;
    this.queue = new GeckoGPUQueue(cWgpuDeviceGetQueue(handle));
    this.limits = {
      maxTextureArrayLayers: cWgpuDeviceGetLimit(handle, 0) || 2048,
      minUniformBufferOffsetAlignment: cWgpuDeviceGetLimit(handle, 1) || 256,
      maxTextureDimension2D: cWgpuDeviceGetLimit(handle, 2) || 8192,
      maxBufferSize: cWgpuDeviceGetLimit(handle, 3) || 268435456,
      maxStorageBufferBindingSize: cWgpuDeviceGetLimit(handle, 4) || 134217728,
    };
    this.lost = new Promise(() => {});
  }
  addEventListener(_type: string, _fn: any): void {}
  removeEventListener(_type: string, _fn: any): void {}
  pushErrorScope(_filter: string): void {}
  async popErrorScope(): Promise<null> {
    return null;
  }
  createBuffer(desc: any): GeckoGPUBuffer {
    const label = desc.label ? '' + desc.label : '';
    const h = cWgpuDeviceCreateBuffer(
      this._handle,
      label,
      desc.size,
      desc.usage,
      desc.mappedAtCreation ? 1 : 0
    );
    return new GeckoGPUBuffer(h, desc.size);
  }
  createTexture(desc: any): GeckoGPUTexture {
    const label = desc.label ? '' + desc.label : '';
    const [w, h, d] = parseExtent3D(desc.size);
    const dim = encodeTextureDim(desc.dimension);
    const fmt = '' + desc.format;
    const handle = cWgpuDeviceCreateTexture(
      this._handle,
      label,
      w, h, d,
      desc.mipLevelCount ?? 1,
      desc.sampleCount ?? 1,
      dim,
      fmt,
      desc.usage
    );
    return new GeckoGPUTexture(handle, w, h, d, fmt);
  }
  createSampler(desc?: any): GeckoGPUSampler {
    const d = desc || {};
    const label = d.label ? '' + d.label : '';
    const h = cWgpuDeviceCreateSampler(
      this._handle,
      label,
      encodeAddressMode(d.addressModeU),
      encodeAddressMode(d.addressModeV),
      encodeAddressMode(d.addressModeW),
      encodeFilterMode(d.magFilter),
      encodeFilterMode(d.minFilter),
      encodeFilterMode(d.mipmapFilter),
      d.lodMinClamp ?? 0,
      d.lodMaxClamp ?? 32,
      d.maxAnisotropy ?? 1,
      d.compare ? encodeCompare(d.compare) : -1
    );
    return new GeckoGPUSampler(h);
  }
  createBindGroupLayout(desc: any): GeckoGPUBindGroupLayout {
    cWgpuBglReset();
    const entries = desc.entries || [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.buffer) {
        let bt = 0;
        if (e.buffer.type === 'storage') bt = 1;
        else if (e.buffer.type === 'read-only-storage') bt = 2;
        cWgpuBglPush(
          e.binding, e.visibility, 0,
          bt, e.buffer.hasDynamicOffset ? 1 : 0, e.buffer.minBindingSize ?? 0,
          0, 0, 1, 0
        );
      } else if (e.sampler) {
        let st = 0;
        if (e.sampler.type === 'non-filtering') st = 1;
        else if (e.sampler.type === 'comparison') st = 2;
        cWgpuBglPush(e.binding, e.visibility, 1, 0, 0, 0, st, 0, 1, 0);
      } else if (e.texture) {
        let ts = 0;
        if (e.texture.sampleType === 'unfilterable-float') ts = 1;
        else if (e.texture.sampleType === 'depth') ts = 2;
        else if (e.texture.sampleType === 'sint') ts = 3;
        else if (e.texture.sampleType === 'uint') ts = 4;
        const vd = e.texture.viewDimension ? encodeTextureViewDim(e.texture.viewDimension) : 1;
        cWgpuBglPush(e.binding, e.visibility, 2, 0, 0, 0, 0, ts, vd, e.texture.multisampled ? 1 : 0);
      }
    }
    const h = cWgpuBglFinish(this._handle, desc.label ? '' + desc.label : '');
    return new GeckoGPUBindGroupLayout(h);
  }
  createPipelineLayout(desc: any): GeckoGPUPipelineLayout {
    cWgpuPlReset();
    const bgls = desc.bindGroupLayouts || [];
    for (let i = 0; i < bgls.length; i++) {
      cWgpuPlPush(bgls[i] ? bgls[i]._handle : 0);
    }
    const h = cWgpuPlFinish(this._handle, desc.label ? '' + desc.label : '');
    return new GeckoGPUPipelineLayout(h);
  }
  createBindGroup(desc: any): GeckoGPUBindGroup {
    cWgpuBgReset();
    const entries = desc.entries || [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      const r = e.resource;
      if (r && r.buffer) {
        cWgpuBgPush(e.binding, 0, r.buffer._handle, r.offset ?? 0, r.size ?? 0);
      } else if (r && r._kind === 'sampler') {
        cWgpuBgPush(e.binding, 1, r._handle, 0, 0);
      } else if (r && r._kind === 'textureView') {
        cWgpuBgPush(e.binding, 2, r._handle, 0, 0);
      } else if (r && r._kind === 'buffer') {
        cWgpuBgPush(e.binding, 0, r._handle, 0, 0);
      }
    }
    const h = cWgpuBgFinish(this._handle, desc.label ? '' + desc.label : '', desc.layout._handle);
    return new GeckoGPUBindGroup(h);
  }
  createShaderModule(desc: any): GeckoGPUShaderModule {
    const label = desc.label ? '' + desc.label : '';
    const h = cWgpuDeviceCreateShaderModule(this._handle, label, desc.code);
    return new GeckoGPUShaderModule(h);
  }
  createRenderPipeline(desc: any): GeckoGPURenderPipeline {
    cWgpuRpReset();
    const vbs = desc.vertex?.buffers;
    if (vbs && vbs.length > 0) {
      for (let i = 0; i < vbs.length; i++) {
        const vb = vbs[i];
        if (!vb) continue;
        cWgpuRpBeginVertexBuf(vb.arrayStride, vb.stepMode === 'instance' ? 1 : 0);
        const attrs = vb.attributes || [];
        for (let j = 0; j < attrs.length; j++) {
          const a = attrs[j];
          cWgpuRpPushVertexAttr(a.shaderLocation, a.offset, encodeVertexFormat(a.format));
        }
      }
    }
    const fs = desc.fragment;
    if (fs && fs.targets) {
      for (let i = 0; i < fs.targets.length; i++) {
        const t = fs.targets[i];
        if (!t) continue;
        const bl = t.blend;
        const hasBlend = bl ? 1 : 0;
        const wm = t.writeMask !== undefined ? t.writeMask : 0xf;
        cWgpuRpPushTarget(
          '' + t.format,
          hasBlend,
          bl ? encodeBlendFactor(bl.color?.srcFactor) : 1,
          bl ? encodeBlendFactor(bl.color?.dstFactor) : 0,
          bl ? encodeBlendOp(bl.color?.operation) : 0,
          bl ? encodeBlendFactor(bl.alpha?.srcFactor) : 1,
          bl ? encodeBlendFactor(bl.alpha?.dstFactor) : 0,
          bl ? encodeBlendOp(bl.alpha?.operation) : 0,
          wm
        );
      }
    }
    const ds = desc.depthStencil;
    const h = cWgpuRpFinish(
      this._handle,
      desc.label ? '' + desc.label : '',
      desc.layout && desc.layout !== 'auto' ? desc.layout._handle : 0,
      desc.vertex.module._handle,
      desc.vertex.entryPoint ? '' + desc.vertex.entryPoint : '',
      fs ? fs.module._handle : 0,
      fs && fs.entryPoint ? '' + fs.entryPoint : '',
      desc.primitive ? encodeTopology(desc.primitive.topology) : 3,
      desc.primitive && desc.primitive.frontFace === 'cw' ? 1 : 0,
      desc.primitive ? encodeCullMode(desc.primitive.cullMode) : 0,
      ds ? 1 : 0,
      ds && ds.format ? '' + ds.format : 'depth24plus',
      ds && ds.depthWriteEnabled ? 1 : 0,
      ds && ds.depthCompare ? encodeCompare(ds.depthCompare) : 7,
      ds && ds.depthBias ? ds.depthBias : 0
    );
    return new GeckoGPURenderPipeline(h);
  }
  createCommandEncoder(desc?: any): GeckoGPUCommandEncoder {
    const label = desc && desc.label ? '' + desc.label : '';
    const h = cWgpuDeviceCreateCommandEncoder(this._handle, label);
    return new GeckoGPUCommandEncoder(h);
  }
}

class GeckoGPUAdapter {
  _handle: number;
  limits: Record<string, number>;
  constructor(handle: number) {
    this._handle = handle;
    this.limits = {
      maxTextureArrayLayers: cWgpuAdapterGetLimit(handle, 0) || 2048,
      minUniformBufferOffsetAlignment: cWgpuAdapterGetLimit(handle, 1) || 256,
      maxTextureDimension2D: cWgpuAdapterGetLimit(handle, 2) || 8192,
      maxBufferSize: cWgpuAdapterGetLimit(handle, 3) || 268435456,
      maxStorageBufferBindingSize: cWgpuAdapterGetLimit(handle, 4) || 134217728,
    };
  }
  requestDevice(desc?: any): Promise<GeckoGPUDevice> {
    const maxLayers =
      desc && desc.requiredLimits && desc.requiredLimits.maxTextureArrayLayers
        ? desc.requiredLimits.maxTextureArrayLayers
        : 0;
    const adapterHandle = this._handle;
    return new Promise((resolve, reject) => {
      const cbId = registerOneShotCallback((status, deviceHandle) => {
        if (status > 0 && deviceHandle > 0) {
          resolve(new GeckoGPUDevice(deviceHandle));
        } else {
          reject(new Error('GPUAdapter.requestDevice failed'));
        }
      });
      cWgpuAdapterRequestDevice(adapterHandle, maxLayers, cbId);
    });
  }
}

class GeckoGPUCanvasContext {
  _handle: number;
  canvas: GeckoElement;
  _format = 'bgra8unorm';
  constructor(handle: number, canvas: GeckoElement) {
    this._handle = handle;
    this.canvas = canvas;
  }
  configure(config: any): void {
    this._format = '' + config.format;
    const alphaMode = encodeAlphaMode(config.alphaMode);
    cWgpuContextConfigure(this._handle, config.device._handle, this._format, alphaMode);
  }
  getCurrentTexture(): GeckoGPUTexture {
    const h = cWgpuContextGetCurrentTexture(this._handle);
    return new GeckoGPUTexture(h, this.canvas.width, this.canvas.height, 1, this._format);
  }
}

// =========================================================================
// Native DOM Events
// =========================================================================

class GeckoEvent {
  _handle: number;
  type: string;
  target: GeckoElement | null;
  code: string;
  key: string;
  repeat: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  metaKey: boolean;
  clientX: number;
  clientY: number;
  movementX: number;
  movementY: number;
  button: number;
  buttons: number;
  detail: number;
  pointerId: number;
  constructor(handle: number, type: string) {
    this._handle = handle;
    this.type = type;
    const targetH = cEventGetTarget(handle);
    this.target = targetH > 0 ? wrapElement(targetH) : null;
    this.code = '';
    this.key = '';
    this.repeat = false;
    this.altKey = false;
    this.ctrlKey = false;
    this.shiftKey = false;
    this.metaKey = false;
    this.clientX = 0;
    this.clientY = 0;
    this.movementX = 0;
    this.movementY = 0;
    this.button = 0;
    this.buttons = 0;
    this.detail = 0;
    this.pointerId = 1;

    if (type === 'keydown' || type === 'keyup' || type === 'keypress') {
      cEventReadKeyInfo(handle);
      this.code = cScratchStrA();
      this.key = cScratchStrB();
      const fl = cScratchI(0) | 0;
      this.repeat = (fl & 1) !== 0;
      this.altKey = (fl & 2) !== 0;
      this.ctrlKey = (fl & 4) !== 0;
      this.shiftKey = (fl & 8) !== 0;
      this.metaKey = (fl & 16) !== 0;
    } else if (
      type === 'mousedown' || type === 'mouseup' || type === 'mousemove' ||
      type === 'click' || type === 'contextmenu' ||
      type === 'pointerdown' || type === 'pointerup' || type === 'pointermove' || type === 'pointercancel'
    ) {
      cEventReadMouseInfo(handle);
      this.clientX = cScratchD(0);
      this.clientY = cScratchD(1);
      this.movementX = cScratchD(2);
      this.movementY = cScratchD(3);
      this.button = cScratchI(0) | 0;
      this.buttons = cScratchI(1) | 0;
      this.detail = cScratchI(2) | 0;
    }
  }
  preventDefault(): void {
    cEventPreventDefault(this._handle);
  }
  stopPropagation(): void {
    cEventStopPropagation(this._handle);
  }
  stopImmediatePropagation(): void {
    cEventStopImmediatePropagation(this._handle);
  }
}

interface ListenerRecord {
  target: number;
  type: string;
  capture: boolean;
  fn: (e: any) => void;
  cbId: number;
}

const listenerRecords: ListenerRecord[] = [];

function normalizeCapture(options?: any): boolean {
  if (typeof options === 'boolean') return options;
  if (options && typeof options === 'object') return Boolean(options.capture);
  return false;
}

function addNativeListener(target: number, type: string, fn: any, options?: any): void {
  if (typeof fn !== 'function') return;
  const capture = normalizeCapture(options);
  for (let i = 0; i < listenerRecords.length; i++) {
    const r = listenerRecords[i];
    if (r.target === target && r.type === type && r.capture === capture && r.fn === fn) {
      return;
    }
  }
  const cbId = registerPersistentCallback((_status, evHandle) => {
    const ev = new GeckoEvent(evHandle, type);
    fn(ev);
  });
  listenerRecords.push({ target, type, capture, fn, cbId });
  cAddEventListener(target, type, capture ? 1 : 0, cbId);
}

function removeNativeListener(target: number, type: string, fn: any, options?: any): void {
  const capture = normalizeCapture(options);
  for (let i = listenerRecords.length - 1; i >= 0; i--) {
    const r = listenerRecords[i];
    if (r.target === target && r.type === type && r.capture === capture && r.fn === fn) {
      cRemoveEventListener(target, type, capture ? 1 : 0, r.cbId);
      persistentCallbacks.delete(r.cbId);
      listenerRecords.splice(i, 1);
    }
  }
}

// =========================================================================
// DOM Element / Style / ClassList / Dataset / Document Wrappers
// =========================================================================

class GeckoStyle {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
  set cssText(v: string) {
    cElementSetCssText(this._handle, v == null ? '' : '' + v);
  }
  get cssText(): string {
    return cElementGetAttr(this._handle, 'style') ?? '';
  }
  setProperty(prop: string, val: string): void {
    cElementSetStyleProp(this._handle, prop, val == null ? '' : '' + val);
  }
  removeProperty(prop: string): void {
    cElementSetStyleProp(this._handle, prop, '');
  }
  getPropertyValue(prop: string): string {
    return cElementGetStyleProp(this._handle, prop);
  }
  get display(): string { return cElementGetStyleProp(this._handle, 'display'); }
  set display(v: string) { cElementSetStyleProp(this._handle, 'display', v); }
  get top(): string { return cElementGetStyleProp(this._handle, 'top'); }
  set top(v: string) { cElementSetStyleProp(this._handle, 'top', v); }
  get left(): string { return cElementGetStyleProp(this._handle, 'left'); }
  set left(v: string) { cElementSetStyleProp(this._handle, 'left', v); }
  get right(): string { return cElementGetStyleProp(this._handle, 'right'); }
  set right(v: string) { cElementSetStyleProp(this._handle, 'right', v); }
  get bottom(): string { return cElementGetStyleProp(this._handle, 'bottom'); }
  set bottom(v: string) { cElementSetStyleProp(this._handle, 'bottom', v); }
  get width(): string { return cElementGetStyleProp(this._handle, 'width'); }
  set width(v: string) { cElementSetStyleProp(this._handle, 'width', v); }
  get height(): string { return cElementGetStyleProp(this._handle, 'height'); }
  set height(v: string) { cElementSetStyleProp(this._handle, 'height', v); }
  get maxHeight(): string { return cElementGetStyleProp(this._handle, 'max-height'); }
  set maxHeight(v: string) { cElementSetStyleProp(this._handle, 'max-height', v); }
  get color(): string { return cElementGetStyleProp(this._handle, 'color'); }
  set color(v: string) { cElementSetStyleProp(this._handle, 'color', v); }
  get background(): string { return cElementGetStyleProp(this._handle, 'background'); }
  set background(v: string) { cElementSetStyleProp(this._handle, 'background', v); }
  get backgroundColor(): string { return cElementGetStyleProp(this._handle, 'background-color'); }
  set backgroundColor(v: string) { cElementSetStyleProp(this._handle, 'background-color', v); }
  get borderColor(): string { return cElementGetStyleProp(this._handle, 'border-color'); }
  set borderColor(v: string) { cElementSetStyleProp(this._handle, 'border-color', v); }
  get flexBasis(): string { return cElementGetStyleProp(this._handle, 'flex-basis'); }
  set flexBasis(v: string) { cElementSetStyleProp(this._handle, 'flex-basis', v); }
  get opacity(): string { return cElementGetStyleProp(this._handle, 'opacity'); }
  set opacity(v: string) { cElementSetStyleProp(this._handle, 'opacity', v); }
  get position(): string { return cElementGetStyleProp(this._handle, 'position'); }
  set position(v: string) { cElementSetStyleProp(this._handle, 'position', v); }
  get cursor(): string { return cElementGetStyleProp(this._handle, 'cursor'); }
  set cursor(v: string) { cElementSetStyleProp(this._handle, 'cursor', v); }
  get touchAction(): string { return cElementGetStyleProp(this._handle, 'touch-action'); }
  set touchAction(v: string) { cElementSetStyleProp(this._handle, 'touch-action', v); }
}

class GeckoClassList {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
  _tokens(): string[] {
    const raw = cElementGetAttr(this._handle, 'class') ?? '';
    const trimmed = raw.trim();
    if (!trimmed) return [];
    return trimmed.split(/\s+/);
  }
  _save(tokens: string[]): void {
    cElementSetAttr(this._handle, 'class', tokens.join(' '));
  }
  contains(cls: string): boolean {
    return this._tokens().indexOf(cls) >= 0;
  }
  add(...names: string[]): void {
    const tokens = this._tokens();
    let changed = false;
    for (let i = 0; i < names.length; i++) {
      const c = names[i];
      if (c && tokens.indexOf(c) < 0) {
        tokens.push(c);
        changed = true;
      }
    }
    if (changed) this._save(tokens);
  }
  remove(...names: string[]): void {
    const tokens = this._tokens();
    const out: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      if (names.indexOf(tokens[i]) < 0) out.push(tokens[i]);
    }
    if (out.length !== tokens.length) this._save(out);
  }
  toggle(cls: string, force?: boolean): boolean {
    const has = this.contains(cls);
    const want = force !== undefined ? Boolean(force) : !has;
    if (want && !has) this.add(cls);
    else if (!want && has) this.remove(cls);
    return want;
  }
}

function camelToDataAttr(prop: string): string {
  let out = 'data-';
  for (let i = 0; i < prop.length; i++) {
    const ch = prop[i];
    if (ch >= 'A' && ch <= 'Z') {
      out += '-' + ch.toLowerCase();
    } else {
      out += ch;
    }
  }
  return out;
}

function createDataset(handle: number): Record<string, string | undefined> {
  return new Proxy({} as Record<string, string | undefined>, {
    get(_t, prop) {
      if (typeof prop !== 'string') return undefined;
      const v = cElementGetAttr(handle, camelToDataAttr(prop));
      return v === null ? undefined : v;
    },
    set(_t, prop, val) {
      if (typeof prop !== 'string') return true;
      cElementSetAttr(handle, camelToDataAttr(prop), '' + val);
      return true;
    },
    deleteProperty(_t, prop) {
      if (typeof prop !== 'string') return true;
      cElementRemoveAttr(handle, camelToDataAttr(prop));
      return true;
    },
  });
}

const elementCache = new Map<number, GeckoElement>();

class GeckoElement {
  _handle: number;
  _tag: string;
  _style: GeckoStyle | null = null;
  _classList: GeckoClassList | null = null;
  _dataset: Record<string, string | undefined> | null = null;
  isContentEditable = false;
  spellcheck = false;
  selectionStart = 0;
  selectionEnd = 0;
  files: any = null;

  constructor(handle: number, tag = '') {
    this._handle = handle;
    this._tag = tag ? tag.toUpperCase() : '';
  }
  get ownerDocument(): any { return document; }
  get isConnected(): boolean {
    return this._handle === document.body._handle || document.body.contains(this);
  }
  get tagName(): string {
    if (!this._tag) this._tag = cElementGetTagName(this._handle).toUpperCase();
    return this._tag;
  }
  get nodeName(): string { return this.tagName; }
  get style(): GeckoStyle {
    if (!this._style) this._style = new GeckoStyle(this._handle);
    return this._style;
  }
  get classList(): GeckoClassList {
    if (!this._classList) this._classList = new GeckoClassList(this._handle);
    return this._classList;
  }
  get dataset(): Record<string, string | undefined> {
    if (!this._dataset) this._dataset = createDataset(this._handle);
    return this._dataset;
  }
  get id(): string { return cElementGetAttr(this._handle, 'id') ?? ''; }
  set id(v: string) { cElementSetAttr(this._handle, 'id', '' + v); }
  get className(): string { return cElementGetAttr(this._handle, 'class') ?? ''; }
  set className(v: string) { cElementSetAttr(this._handle, 'class', '' + v); }
  get title(): string { return cElementGetAttr(this._handle, 'title') ?? ''; }
  set title(v: string) { cElementSetAttr(this._handle, 'title', '' + v); }
  get type(): string { return cElementGetAttr(this._handle, 'type') ?? ''; }
  set type(v: string) { cElementSetAttr(this._handle, 'type', '' + v); }
  get htmlFor(): string { return cElementGetAttr(this._handle, 'for') ?? ''; }
  set htmlFor(v: string) { cElementSetAttr(this._handle, 'for', '' + v); }
  get min(): string { return cElementGetAttr(this._handle, 'min') ?? ''; }
  set min(v: string) { cElementSetAttr(this._handle, 'min', '' + v); }
  get max(): string { return cElementGetAttr(this._handle, 'max') ?? ''; }
  set max(v: string) { cElementSetAttr(this._handle, 'max', '' + v); }
  get step(): string { return cElementGetAttr(this._handle, 'step') ?? ''; }
  set step(v: string) { cElementSetAttr(this._handle, 'step', '' + v); }
  get href(): string { return cElementGetAttr(this._handle, 'href') ?? ''; }
  set href(v: string) { cElementSetAttr(this._handle, 'href', '' + v); }
  get accept(): string { return cElementGetAttr(this._handle, 'accept') ?? ''; }
  set accept(v: string) { cElementSetAttr(this._handle, 'accept', '' + v); }
  get placeholder(): string { return cElementGetAttr(this._handle, 'placeholder') ?? ''; }
  set placeholder(v: string) { cElementSetAttr(this._handle, 'placeholder', '' + v); }
  get autocomplete(): string { return cElementGetAttr(this._handle, 'autocomplete') ?? ''; }
  set autocomplete(v: string) { cElementSetAttr(this._handle, 'autocomplete', '' + v); }
  get maxLength(): number {
    const s = cElementGetAttr(this._handle, 'maxlength');
    return s ? (parseInt(s, 10) || -1) : -1;
  }
  set maxLength(v: number) { cElementSetAttr(this._handle, 'maxlength', '' + (v | 0)); }
  get hidden(): boolean { return cElementHasAttr(this._handle, 'hidden') !== 0; }
  set hidden(v: boolean) {
    if (v) cElementSetAttr(this._handle, 'hidden', '');
    else cElementRemoveAttr(this._handle, 'hidden');
  }
  get value(): string { return cElementGetValue(this._handle); }
  set value(v: string) { cElementSetValue(this._handle, v == null ? '' : '' + v); }
  get checked(): boolean { return cElementGetChecked(this._handle) !== 0; }
  set checked(v: boolean) { cElementSetChecked(this._handle, v ? 1 : 0); }
  get disabled(): boolean { return cElementGetDisabled(this._handle) !== 0; }
  set disabled(v: boolean) { cElementSetDisabled(this._handle, v ? 1 : 0); }
  get width(): number { return cCanvasGetWidth(this._handle); }
  set width(v: number) { cCanvasSetWidth(this._handle, v | 0); }
  get height(): number { return cCanvasGetHeight(this._handle); }
  set height(v: number) { cCanvasSetHeight(this._handle, v | 0); }
  get clientWidth(): number { return cElementGetClientWidth(this._handle); }
  get clientHeight(): number { return cElementGetClientHeight(this._handle); }
  get textContent(): string { return cElementGetTextContent(this._handle); }
  set textContent(v: string) { cElementSetTextContent(this._handle, v == null ? '' : '' + v); }
  set innerHTML(v: string) { cElementSetInnerHTML(this._handle, v == null ? '' : '' + v); }
  get parentNode(): GeckoElement | null { return wrapElement(cNodeGetParent(this._handle)); }
  get parentElement(): GeckoElement | null { return this.parentNode; }
  get children(): GeckoElement[] {
    const n = cNodeGetChildElementCount(this._handle);
    const out: GeckoElement[] = [];
    for (let i = 0; i < n; i++) {
      const el = wrapElement(cNodeGetChildElementAt(this._handle, i));
      if (el) out.push(el);
    }
    return out;
  }
  get options(): GeckoElement[] {
    return this.children;
  }
  getAttribute(name: string): string | null { return cElementGetAttr(this._handle, name); }
  setAttribute(name: string, value: string): void { cElementSetAttr(this._handle, name, '' + value); }
  removeAttribute(name: string): void { cElementRemoveAttr(this._handle, name); }
  hasAttribute(name: string): boolean { return cElementHasAttr(this._handle, name) !== 0; }
  querySelector(selector: string): GeckoElement | null {
    return wrapElement(cElementQuerySelector(this._handle, selector));
  }
  querySelectorAll(_selector: string): GeckoElement[] {
    return [];
  }
  closest(selector: string): GeckoElement | null {
    return wrapElement(cElementClosest(this._handle, selector));
  }
  contains(other: any): boolean {
    if (!other || typeof other._handle !== 'number') return false;
    return cNodeContains(this._handle, other._handle) !== 0;
  }
  appendChild(child: GeckoElement): GeckoElement {
    const oldParent = cNodeGetParent(child._handle);
    if (oldParent > 0) cNodeRemoveChild(oldParent, child._handle);
    cNodeAppendChild(this._handle, child._handle);
    return child;
  }
  append(...nodes: Array<GeckoElement | string | null | undefined>): void {
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n == null) continue;
      if (typeof n === 'string') {
        const tn = wrapElement(cDocumentCreateTextNode(n), '#text');
        if (tn) cNodeAppendChild(this._handle, tn._handle);
      } else {
        const oldParent = cNodeGetParent(n._handle);
        if (oldParent > 0) cNodeRemoveChild(oldParent, n._handle);
        cNodeAppendChild(this._handle, n._handle);
      }
    }
  }
  removeChild(child: GeckoElement): GeckoElement {
    cNodeRemoveChild(this._handle, child._handle);
    return child;
  }
  insertBefore(child: GeckoElement, refChild: GeckoElement | null): GeckoElement {
    cNodeInsertBefore(this._handle, child._handle, refChild ? refChild._handle : 0);
    return child;
  }
  replaceChildren(...nodes: GeckoElement[]): void {
    cNodeReplaceChildren(this._handle);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (!n) continue;
      const oldParent = cNodeGetParent(n._handle);
      if (oldParent > 0) cNodeRemoveChild(oldParent, n._handle);
      cNodeAppendChild(this._handle, n._handle);
    }
  }
  remove(): void {
    const p = this.parentNode;
    if (p) p.removeChild(this);
  }
  getBoundingClientRect(): { left: number; top: number; right: number; bottom: number; width: number; height: number; x: number; y: number } {
    cElementReadBoundingRect(this._handle);
    const left = cScratchD(0);
    const top = cScratchD(1);
    const right = cScratchD(2);
    const bottom = cScratchD(3);
    const width = cScratchD(4);
    const height = cScratchD(5);
    return { left, top, right, bottom, width, height, x: left, y: top };
  }
  getClientRects(): Array<{ left: number; top: number; right: number; bottom: number; width: number; height: number; x: number; y: number }> {
    const r = this.getBoundingClientRect();
    return (r.width > 0 || r.height > 0) ? [r] : [];
  }
  focus(_opts?: any): void {
    cElementFocus(this._handle);
  }
  blur(): void {
    cElementBlur(this._handle);
  }
  click(): void {}
  requestPointerLock(opts?: any): Promise<void> {
    cElementRequestPointerLock(this._handle, opts && opts.unadjustedMovement ? 1 : 0);
    return Promise.resolve();
  }
  hasPointerCapture(_pointerId: number): boolean { return false; }
  setPointerCapture(_pointerId: number): void {}
  releasePointerCapture(_pointerId: number): void {}
  addEventListener(type: string, fn: any, options?: any): void {
    addNativeListener(this._handle, type, fn, options);
  }
  removeEventListener(type: string, fn: any, options?: any): void {
    removeNativeListener(this._handle, type, fn, options);
  }
  getContext(type: string): any {
    if (type === 'webgpu') {
      const ctxHandle = cCanvasGetWebGPUContext(this._handle);
      if (ctxHandle <= 0) return null;
      return new GeckoGPUCanvasContext(ctxHandle, this);
    }
    return null;
  }
}

function wrapElement(handle: number, tag = ''): GeckoElement | null {
  if (handle <= 0) return null;
  const existing = elementCache.get(handle);
  if (existing) return existing;
  const el = new GeckoElement(handle, tag);
  elementCache.set(handle, el);
  return el;
}

// =========================================================================
// Pure-TS Web Utilities (atob, btoa, URLSearchParams, URL, TextDecoder, Blob, Response)
// =========================================================================

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function atob(input: string): string {
  const s = ('' + input).replace(/[\t\n\f\r ]+/g, '');
  let out = '';
  let buf = 0;
  let bits = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '=') break;
    const idx = B64_CHARS.indexOf(ch);
    if (idx < 0) continue;
    buf = (buf << 6) | idx;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out += String.fromCharCode((buf >> bits) & 0xff);
    }
  }
  return out;
}

export function btoa(input: string): string {
  const s = '' + input;
  let out = '';
  for (let i = 0; i < s.length; i += 3) {
    const a = s.charCodeAt(i) & 0xff;
    const b = i + 1 < s.length ? s.charCodeAt(i + 1) & 0xff : 0;
    const c = i + 2 < s.length ? s.charCodeAt(i + 2) & 0xff : 0;
    const trip = (a << 16) | (b << 8) | c;
    out += B64_CHARS[(trip >> 18) & 63];
    out += B64_CHARS[(trip >> 12) & 63];
    out += i + 1 < s.length ? B64_CHARS[(trip >> 6) & 63] : '=';
    out += i + 2 < s.length ? B64_CHARS[trip & 63] : '=';
  }
  return out;
}

export class URLSearchParams {
  _entries: Array<[string, string]> = [];
  constructor(init?: string | URLSearchParams | Record<string, string>) {
    if (typeof init === 'string') {
      const s = init.startsWith('?') ? init.slice(1) : init;
      if (s.length > 0) {
        const parts = s.split('&');
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          if (!part) continue;
          const eq = part.indexOf('=');
          const rawK = eq >= 0 ? part.slice(0, eq) : part;
          const rawV = eq >= 0 ? part.slice(eq + 1) : '';
          let k = rawK.replace(/\+/g, ' ');
          let v = rawV.replace(/\+/g, ' ');
          try { k = decodeURIComponent(k); } catch {}
          try { v = decodeURIComponent(v); } catch {}
          this._entries.push([k, v]);
        }
      }
    } else if (init instanceof URLSearchParams) {
      for (const pair of init._entries) this._entries.push([pair[0], pair[1]]);
    }
  }
  get(name: string): string | null {
    for (let i = 0; i < this._entries.length; i++) {
      if (this._entries[i][0] === name) return this._entries[i][1];
    }
    return null;
  }
  has(name: string): boolean {
    return this.get(name) !== null;
  }
  set(name: string, value: string): void {
    let found = false;
    const out: Array<[string, string]> = [];
    for (let i = 0; i < this._entries.length; i++) {
      if (this._entries[i][0] === name) {
        if (!found) {
          out.push([name, '' + value]);
          found = true;
        }
      } else {
        out.push(this._entries[i]);
      }
    }
    if (!found) out.push([name, '' + value]);
    this._entries = out;
  }
  delete(name: string): void {
    this._entries = this._entries.filter((p) => p[0] !== name);
  }
  append(name: string, value: string): void {
    this._entries.push([name, '' + value]);
  }
  getAll(name: string): string[] {
    const out: string[] = [];
    for (let i = 0; i < this._entries.length; i++) {
      if (this._entries[i][0] === name) out.push(this._entries[i][1]);
    }
    return out;
  }
  forEach(cb: (value: string, key: string, parent: URLSearchParams) => void): void {
    for (let i = 0; i < this._entries.length; i++) {
      cb(this._entries[i][1], this._entries[i][0], this);
    }
  }
  entries(): Array<[string, string]> {
    return this._entries.slice();
  }
  keys(): string[] {
    return this._entries.map((p) => p[0]);
  }
  values(): string[] {
    return this._entries.map((p) => p[1]);
  }
  [Symbol.iterator](): Iterator<[string, string]> {
    return this._entries[Symbol.iterator]();
  }
  toString(): string {
    return this._entries
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
  }
}

export class URL {
  href: string;
  pathname: string;
  search: string;
  hash: string;
  origin: string;
  searchParams: URLSearchParams;
  constructor(url: string, base?: string) {
    const full = base && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url)
      ? base.replace(/[^/]*$/, '') + url.replace(/^\.\//, '')
      : url;
    this.href = full;
    const hIdx = full.indexOf('#');
    const noHash = hIdx >= 0 ? full.slice(0, hIdx) : full;
    this.hash = hIdx >= 0 ? full.slice(hIdx) : '';
    const qIdx = noHash.indexOf('?');
    this.search = qIdx >= 0 ? noHash.slice(qIdx) : '';
    this.pathname = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
    this.origin = 'null';
    this.searchParams = new URLSearchParams(this.search);
  }
  toString(): string {
    return this.href;
  }
}

export class TextDecoder {
  decode(input?: ArrayBuffer | ArrayBufferView): string {
    if (!input) return '';
    const bytes = input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    let out = '';
    for (let i = 0; i < bytes.length; i++) {
      const b0 = bytes[i];
      if (b0 < 0x80) {
        out += String.fromCharCode(b0);
      } else if ((b0 & 0xe0) === 0xc0 && i + 1 < bytes.length) {
        out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[++i] & 0x3f));
      } else if ((b0 & 0xf0) === 0xe0 && i + 2 < bytes.length) {
        out += String.fromCharCode(((b0 & 0x0f) << 12) | ((bytes[++i] & 0x3f) << 6) | (bytes[++i] & 0x3f));
      } else if ((b0 & 0xf8) === 0xf0 && i + 3 < bytes.length) {
        const cp = ((b0 & 0x07) << 18) | ((bytes[++i] & 0x3f) << 12) | ((bytes[++i] & 0x3f) << 6) | (bytes[++i] & 0x3f);
        const u = cp - 0x10000;
        out += String.fromCharCode(0xd800 + (u >> 10), 0xdc00 + (u & 0x3ff));
      }
    }
    return out;
  }
}

export class TextEncoder {
  encode(str = ''): Uint8Array {
    const bytes: number[] = [];
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      if (c < 0x80) bytes.push(c);
      else if (c < 0x800) {
        bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      } else {
        bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return new Uint8Array(bytes);
  }
}

export class Blob {
  type: string;
  _bytes: Uint8Array;
  constructor(parts: any[] = [], opts?: { type?: string }) {
    this.type = opts?.type ?? '';
    let total = 0;
    const chunks: Uint8Array[] = [];
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      let u8: Uint8Array;
      if (p instanceof Uint8Array) u8 = p;
      else if (p instanceof ArrayBuffer) u8 = new Uint8Array(p);
      else if (ArrayBuffer.isView(p)) u8 = new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
      else u8 = new TextEncoder().encode('' + p);
      chunks.push(u8);
      total += u8.byteLength;
    }
    const merged = new Uint8Array(total);
    let off = 0;
    for (let i = 0; i < chunks.length; i++) {
      merged.set(chunks[i], off);
      off += chunks[i].byteLength;
    }
    this._bytes = merged;
  }
  get size(): number { return this._bytes.byteLength; }
  async arrayBuffer(): Promise<ArrayBuffer> {
    return this._bytes.slice().buffer;
  }
}

export class Headers {
  _map = new Map<string, string>();
  constructor(init?: Record<string, string>) {
    if (init) {
      for (const k of Object.keys(init)) this._map.set(k.toLowerCase(), '' + init[k]);
    }
  }
  get(name: string): string | null {
    return this._map.get(name.toLowerCase()) ?? null;
  }
  has(name: string): boolean {
    return this._map.has(name.toLowerCase());
  }
  set(name: string, val: string): void {
    this._map.set(name.toLowerCase(), '' + val);
  }
}

export class Response {
  status: number;
  statusText: string;
  ok: boolean;
  headers: Headers;
  _buf: ArrayBuffer;
  constructor(body: ArrayBuffer | { _bytes?: Uint8Array } | null = null, init?: { status?: number; statusText?: string; headers?: Record<string, string> }) {
    this.status = init?.status ?? 200;
    this.statusText = init?.statusText ?? '';
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new Headers(init?.headers);
    if (body instanceof ArrayBuffer) {
      this._buf = body;
    } else if (body && typeof body === 'object' && (body as any)._bytes instanceof Uint8Array) {
      const u8: Uint8Array = (body as any)._bytes;
      this._buf = u8.slice().buffer;
    } else {
      this._buf = new ArrayBuffer(0);
    }
  }
  async arrayBuffer(): Promise<ArrayBuffer> {
    return this._buf;
  }
  async text(): Promise<string> {
    return new TextDecoder().decode(this._buf);
  }
  async json(): Promise<any> {
    return JSON.parse(await this.text());
  }
  async blob(): Promise<Blob> {
    return new Blob([this._buf]);
  }
}

// Minimal RFC 1950 zlib stored-block CompressionStream / DecompressionStream
// shim so `postprocess-editor.ts` URL share/inflate degrades cleanly offline.
function adler32(data: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < data.length; i++) {
    a = (a + data[i]) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function zlibStoreDeflate(src: Uint8Array): Uint8Array {
  const maxBlock = 65535;
  const blocks = Math.max(1, Math.ceil(src.length / maxBlock));
  const out = new Uint8Array(2 + src.length + blocks * 5 + 4);
  out[0] = 0x78;
  out[1] = 0x01;
  let pos = 2;
  let off = 0;
  for (let b = 0; b < blocks; b++) {
    const len = Math.min(maxBlock, src.length - off);
    const isFinal = b === blocks - 1 ? 1 : 0;
    out[pos++] = isFinal;
    out[pos++] = len & 0xff;
    out[pos++] = (len >> 8) & 0xff;
    const nlen = (~len) & 0xffff;
    out[pos++] = nlen & 0xff;
    out[pos++] = (nlen >> 8) & 0xff;
    if (len > 0) {
      out.set(src.subarray(off, off + len), pos);
      pos += len;
      off += len;
    }
  }
  const sum = adler32(src);
  out[pos++] = (sum >>> 24) & 0xff;
  out[pos++] = (sum >>> 16) & 0xff;
  out[pos++] = (sum >>> 8) & 0xff;
  out[pos++] = sum & 0xff;
  return out.subarray(0, pos);
}

function zlibStoreInflate(src: Uint8Array): Uint8Array {
  if (src.length < 6) return new Uint8Array(0);
  let pos = 2;
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (pos < src.length - 4) {
    const hdr = src[pos++];
    const btype = (hdr >> 1) & 3;
    if (btype !== 0 || pos + 4 > src.length) break;
    const len = src[pos] | (src[pos + 1] << 8);
    pos += 4;
    if (pos + len > src.length) break;
    chunks.push(src.subarray(pos, pos + len));
    total += len;
    pos += len;
    if (hdr & 1) break;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (let i = 0; i < chunks.length; i++) {
    out.set(chunks[i], off);
    off += chunks[i].length;
  }
  return out;
}

export class CompressionStream {
  readable: { _bytes: Uint8Array };
  writable: { getWriter(): { write(chunk: Uint8Array): Promise<void>; close(): Promise<void> } };
  constructor(_format: string) {
    const chunks: Uint8Array[] = [];
    const readable = { _bytes: new Uint8Array(0) };
    this.readable = readable;
    this.writable = {
      getWriter() {
        return {
          write(chunk: Uint8Array): Promise<void> {
            chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
            return Promise.resolve();
          },
          close(): Promise<void> {
            let total = 0;
            for (let i = 0; i < chunks.length; i++) total += chunks[i].length;
            const merged = new Uint8Array(total);
            let off = 0;
            for (let i = 0; i < chunks.length; i++) {
              merged.set(chunks[i], off);
              off += chunks[i].length;
            }
            readable._bytes = zlibStoreDeflate(merged);
            return Promise.resolve();
          },
        };
      },
    };
  }
}

export class DecompressionStream {
  readable: { _bytes: Uint8Array };
  writable: { getWriter(): { write(chunk: Uint8Array): Promise<void>; close(): Promise<void> } };
  constructor(_format: string) {
    const chunks: Uint8Array[] = [];
    const readable = { _bytes: new Uint8Array(0) };
    this.readable = readable;
    this.writable = {
      getWriter() {
        return {
          write(chunk: Uint8Array): Promise<void> {
            chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk));
            return Promise.resolve();
          },
          close(): Promise<void> {
            let total = 0;
            for (let i = 0; i < chunks.length; i++) total += chunks[i].length;
            const merged = new Uint8Array(total);
            let off = 0;
            for (let i = 0; i < chunks.length; i++) {
              merged.set(chunks[i], off);
              off += chunks[i].length;
            }
            readable._bytes = zlibStoreInflate(merged);
            return Promise.resolve();
          },
        };
      },
    };
  }
}

export class Event {
  type: string;
  defaultPrevented = false;
  constructor(type: string) {
    this.type = '' + type;
  }
  preventDefault(): void { this.defaultPrevented = true; }
  stopPropagation(): void {}
  stopImmediatePropagation(): void {}
}

export class CustomEvent extends Event {
  detail: any;
  constructor(type: string, init?: { detail?: any }) {
    super(type);
    this.detail = init?.detail;
  }
}

export function fetch(url: string, _init?: any): Promise<Response> {
  return new Promise((resolve) => {
    const cbId = registerOneShotCallback((status, bytesHandle, byteLen) => {
      if (status >= 200 && status < 300 && bytesHandle > 0) {
        const len = Math.max(0, Math.floor(byteLen));
        const ab = new ArrayBuffer(len);
        cBytesCopyToArrayBuffer(bytesHandle, ab, len);
        resolve(new Response(ab, { status }));
      } else {
        resolve(new Response(null, { status: status || 404 }));
      }
    });
    cFetchBytes('' + url, cbId);
  });
}

// =========================================================================
// Native Web Audio + Zero-JS Porffor OPL2 MusicPlayer
// =========================================================================

class GeckoAudioParam {
  _nodeHandle: number;
  _kind: number;
  _value: number;
  constructor(nodeHandle: number, kind: number, initial: number) {
    this._nodeHandle = nodeHandle;
    this._kind = kind;
    this._value = initial;
  }
  get value(): number { return this._value; }
  set value(v: number) {
    this._value = v;
    cAudioParamSetValue(this._nodeHandle, this._kind, v);
  }
}

class GeckoAudioNode {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
  connect(dst: GeckoAudioNode): GeckoAudioNode {
    if (this._handle > 0 && dst && dst._handle > 0) {
      cAudioNodeConnect(this._handle, dst._handle);
    }
    return dst;
  }
  disconnect(): void {
    if (this._handle > 0) cAudioNodeDisconnect(this._handle);
  }
}

class GeckoGainNode extends GeckoAudioNode {
  gain: GeckoAudioParam;
  constructor(handle: number) {
    super(handle);
    this.gain = new GeckoAudioParam(handle, 0, 1.0);
  }
}

class GeckoStereoPannerNode extends GeckoAudioNode {
  pan: GeckoAudioParam;
  constructor(handle: number) {
    super(handle);
    this.pan = new GeckoAudioParam(handle, 1, 0.0);
  }
}

class GeckoAudioBuffer {
  _ctxHandle: number;
  numberOfChannels: number;
  length: number;
  sampleRate: number;
  _channelData: Float32Array;
  _nativeHandle = 0;
  constructor(ctxHandle: number, channels: number, length: number, sampleRate: number) {
    this._ctxHandle = ctxHandle;
    this.numberOfChannels = channels;
    this.length = length;
    this.sampleRate = sampleRate;
    this._channelData = new Float32Array(length);
  }
  getChannelData(_ch: number): Float32Array {
    return this._channelData;
  }
  _ensureNative(): number {
    if (this._nativeHandle <= 0 && this._ctxHandle > 0) {
      this._nativeHandle = cAudioCreateBuffer(
        this._ctxHandle,
        this.numberOfChannels,
        this.length,
        this.sampleRate,
        this._channelData
      );
    }
    return this._nativeHandle;
  }
}

class GeckoAudioBufferSourceNode extends GeckoAudioNode {
  _buffer: GeckoAudioBuffer | null = null;
  _onended: (() => void) | null = null;
  _released = false;
  constructor(handle: number) {
    super(handle);
  }
  get buffer(): GeckoAudioBuffer | null { return this._buffer; }
  set buffer(b: GeckoAudioBuffer | null) {
    this._buffer = b;
    if (this._handle > 0 && b) {
      const bh = b._ensureNative();
      if (bh > 0) cAudioSourceSetBuffer(this._handle, bh);
    }
  }
  get onended(): (() => void) | null { return this._onended; }
  set onended(fn: (() => void) | null) {
    this._onended = fn;
  }
  start(when = 0): void {
    if (this._handle <= 0) return;
    const self = this;
    const cbId = registerOneShotCallback(() => {
      const cb = self._onended;
      self._onended = null;
      if (cb) cb();
      if (!self._released && self._handle > 0) {
        self._released = true;
        cReleaseHandle(self._handle);
        self._handle = 0;
      }
    });
    cAudioSourceSetOnEnded(this._handle, cbId);
    cAudioSourceStart(this._handle, when);
  }
  stop(): void {
    if (this._handle > 0) {
      cAudioSourceStop(this._handle);
    }
    if (!this._released && this._handle > 0) {
      selfReleaseAudioHandle(this._handle);
      this._released = true;
      this._handle = 0;
    }
  }
}

function selfReleaseAudioHandle(h: number): void {
  if (h > 0) cReleaseHandle(h);
}

export class AudioContext {
  _handle: number;
  destination: GeckoAudioNode;
  sampleRate: number;
  audioWorklet: { addModule(url: string): Promise<void> };
  constructor() {
    this._handle = cAudioCreateContext();
    this.destination = new GeckoAudioNode(cAudioGetDestination(this._handle));
    this.sampleRate = cAudioGetSampleRate(this._handle) || 48000;
    this.audioWorklet = {
      addModule(_url: string): Promise<void> {
        // MusicPlayer runs directly as Porffor-compiled native ARM64 code (zero JS AudioWorklet).
        return Promise.resolve();
      },
    };
  }
  get currentTime(): number {
    return this._handle > 0 ? cAudioGetCurrentTime(this._handle) : 0;
  }
  get state(): string {
    if (this._handle <= 0) return 'suspended';
    const st = cAudioGetState(this._handle);
    if (st === 1) return 'running';
    if (st === 2) return 'closed';
    return 'suspended';
  }
  resume(): Promise<void> {
    if (this._handle > 0) cAudioResume(this._handle);
    return Promise.resolve();
  }
  suspend(): Promise<void> {
    if (this._handle > 0) cAudioSuspend(this._handle);
    return Promise.resolve();
  }
  createGain(): GeckoGainNode {
    return new GeckoGainNode(cAudioCreateGain(this._handle));
  }
  createStereoPanner(): GeckoStereoPannerNode {
    return new GeckoStereoPannerNode(cAudioCreatePanner(this._handle));
  }
  createBufferSource(): GeckoAudioBufferSourceNode {
    return new GeckoAudioBufferSourceNode(cAudioCreateBufferSource(this._handle));
  }
  createBuffer(channels: number, length: number, sampleRate: number): GeckoAudioBuffer {
    return new GeckoAudioBuffer(this._handle, channels, length, sampleRate);
  }
}

// Zero-JS native replacement for `AudioWorkletNode('music-processor')`:
// Drives WebGPU-DOOM's real OPL2 `MusicPlayer` compiled AOT by Porffor and
// schedules seamless PCM chunks directly into Gecko's native C++ AudioContext.
export class AudioWorkletNode extends GeckoAudioNode {
  _ctx: AudioContext;
  _player: MusicPlayer | null = null;
  _playing = false;
  _paused = false;
  _pumpScheduled = false;
  _nextTime = 0;
  _chunkBuf: Float32Array;
  port: { postMessage(msg: any, _transfer?: any[]): void };

  constructor(ctx: AudioContext, _name: string, options?: any) {
    super(cAudioCreateGain(ctx._handle));
    this._ctx = ctx;
    this._chunkBuf = new Float32Array(4096);
    const genmidi = options?.processorOptions?.genmidi;
    if (genmidi) {
      this._player = new MusicPlayer(genmidi, ctx.sampleRate || 48000);
    }
    const self = this;
    this.port = {
      postMessage(msg: any): void {
        if (!self._player || !msg) return;
        if (msg.type === 'play') {
          self._player.play({ score: new Uint8Array(msg.score), instruments: [] }, Boolean(msg.loop));
          self._playing = true;
          self._paused = false;
          self._nextTime = 0;
          self._ensurePump();
        } else if (msg.type === 'stop') {
          self._player.stop();
          self._playing = false;
        } else if (msg.type === 'pause') {
          self._player.pause();
          self._paused = true;
        } else if (msg.type === 'resume') {
          self._player.resume();
          self._paused = false;
          self._nextTime = 0;
          self._ensurePump();
        }
      },
    };
  }

  _ensurePump(): void {
    if (this._pumpScheduled || !this._playing) return;
    this._pumpScheduled = true;
    const self = this;
    setTimeout(() => {
      self._pumpScheduled = false;
      self._tickPump();
    }, 30);
  }

  _tickPump(): void {
    if (!this._playing || !this._player || this._ctx._handle <= 0) return;
    if (!this._paused && this._ctx.state === 'running') {
      const sr = this._ctx.sampleRate || 48000;
      const now = this._ctx.currentTime;
      if (this._nextTime < now + 0.015) {
        this._nextTime = now + 0.03;
      }
      const chunkDur = this._chunkBuf.length / sr;
      let pushed = 0;
      while (this._nextTime < now + 0.22 && pushed < 3) {
        this._player.generate(this._chunkBuf);
        const bufH = cAudioCreateBuffer(this._ctx._handle, 1, this._chunkBuf.length, sr, this._chunkBuf);
        const srcH = cAudioCreateBufferSource(this._ctx._handle);
        if (bufH > 0 && srcH > 0) {
          cAudioSourceSetBuffer(srcH, bufH);
          cAudioNodeConnect(srcH, this._handle);
          const cbId = registerOneShotCallback(() => {
            cReleaseHandle(srcH);
            cReleaseHandle(bufH);
          });
          cAudioSourceSetOnEnded(srcH, cbId);
          cAudioSourceStart(srcH, this._nextTime);
        } else {
          if (bufH > 0) cReleaseHandle(bufH);
          if (srcH > 0) cReleaseHandle(srcH);
        }
        this._nextTime += chunkDur;
        pushed++;
      }
    }
    this._ensurePump();
  }
}

// =========================================================================
// Injected Browser Globals (`document`, `navigator`, `window`, `location`,
// `history`, `localStorage`, `Stats`, `console`, `performance`, rAF, timers)
// =========================================================================

function formatArgs(args: any[]): string {
  let out = '';
  for (let i = 0; i < args.length; i++) {
    if (i > 0) out += ' ';
    const v = args[i];
    out += v === undefined ? 'undefined' : v === null ? 'null' : '' + v;
  }
  return out;
}

export const console = {
  log(...args: any[]): void { cConsoleLog(0, formatArgs(args)); },
  info(...args: any[]): void { cConsoleLog(0, formatArgs(args)); },
  debug(...args: any[]): void { cConsoleLog(0, formatArgs(args)); },
  warn(...args: any[]): void { cConsoleLog(1, formatArgs(args)); },
  error(...args: any[]): void { cConsoleLog(2, formatArgs(args)); },
};

export const performance = {
  now(): number { return cPerformanceNow(); },
};

function parseCurrentLocation(): { href: string; pathname: string; search: string; hash: string } {
  const raw = cWindowGetLocation() || 'about:webgpu-doom';
  const hIdx = raw.indexOf('#');
  const noHash = hIdx >= 0 ? raw.slice(0, hIdx) : raw;
  const hash = hIdx >= 0 ? raw.slice(hIdx) : '';
  const qIdx = noHash.indexOf('?');
  const search = qIdx >= 0 ? noHash.slice(qIdx) : '';
  const pathname = qIdx >= 0 ? noHash.slice(0, qIdx) : noHash;
  return { href: raw, pathname, search, hash };
}

const locState = parseCurrentLocation();

export const location = {
  get href(): string { return locState.href; },
  get pathname(): string { return locState.pathname; },
  get search(): string { return locState.search; },
  get hash(): string { return locState.hash; },
  set hash(v: string) {
    locState.hash = v ? (v.startsWith('#') ? v : '#' + v) : '';
    locState.href = locState.pathname + locState.search + locState.hash;
  },
  reload(): void {},
  replace(url: string): void {
    history.replaceState(null, '', url);
  },
};

export const history = {
  replaceState(_state: any, _title: string, url?: string | null): void {
    if (typeof url === 'string') {
      const hIdx = url.indexOf('#');
      const noHash = hIdx >= 0 ? url.slice(0, hIdx) : url;
      if (hIdx >= 0) locState.hash = url.slice(hIdx);
      if (noHash.startsWith('?')) {
        locState.search = noHash;
      } else {
        const qIdx = noHash.indexOf('?');
        locState.search = qIdx >= 0 ? noHash.slice(qIdx) : '';
      }
      locState.href = locState.pathname + locState.search + locState.hash;
    }
  },
};

export const localStorage = {
  getItem(key: string): string | null { return cStorageGetItem(key); },
  setItem(key: string, val: string): void { cStorageSetItem(key, '' + val); },
  removeItem(key: string): void { cStorageRemoveItem(key); },
  clear(): void { cStorageClear(); },
};

let docTitle = 'WebGPU Doom';

export const document = {
  get title(): string { return docTitle; },
  set title(v: string) { docTitle = '' + v; },
  get readyState(): string { return cDocumentGetReadyState(); },
  get hidden(): boolean { return cDocumentIsHidden() !== 0; },
  get body(): GeckoElement { return wrapElement(cDocumentGetBody(), 'body')!; },
  get activeElement(): GeckoElement | null { return wrapElement(cDocumentGetActiveElement()); },
  get pointerLockElement(): GeckoElement | null { return wrapElement(cDocumentGetPointerLockElement()); },
  exitPointerLock(): void { cDocumentExitPointerLock(); },
  createElement(tag: string): GeckoElement { return wrapElement(cDocumentCreateElement(tag), tag)!; },
  createElementNS(_ns: string, tag: string): GeckoElement { return wrapElement(cDocumentCreateElement(tag), tag)!; },
  createTextNode(text: string): GeckoElement { return wrapElement(cDocumentCreateTextNode(text), '#text')!; },
  getElementById(id: string): GeckoElement | null { return wrapElement(cDocumentGetElementById(id)); },
  querySelector(selector: string): GeckoElement | null { return wrapElement(cDocumentQuerySelector(selector)); },
  addEventListener(type: string, fn: any, options?: any): void { addNativeListener(-1, type, fn, options); },
  removeEventListener(type: string, fn: any, options?: any): void { removeNativeListener(-1, type, fn, options); },
};

export const navigator = {
  maxTouchPoints: 0,
  gpu: {
    getPreferredCanvasFormat(): string {
      return cWgpuGetPreferredCanvasFormat();
    },
    requestAdapter(options?: any): Promise<GeckoGPUAdapter | null> {
      let powerPref = 0;
      if (options && options.powerPreference === 'low-power') powerPref = 1;
      else if (options && options.powerPreference === 'high-performance') powerPref = 2;
      return new Promise((resolve) => {
        const cbId = registerOneShotCallback((status, adapterHandle) => {
          if (status > 0 && adapterHandle > 0) {
            resolve(new GeckoGPUAdapter(adapterHandle));
          } else {
            resolve(null);
          }
        });
        cWgpuRequestAdapter(powerPref, cbId);
      });
    },
  },
  clipboard: {
    writeText(_text: string): Promise<void> {
      return Promise.resolve();
    },
  },
};

const rafIdToCbId = new Map<number, number>();

export function requestAnimationFrame(callback: (time: number) => void): number {
  const cbId = registerOneShotCallback((_status, _handle, timestampMs) => {
    callback(timestampMs);
  });
  const rafId = cRequestAnimationFrame(cbId);
  rafIdToCbId.set(rafId, cbId);
  return rafId;
}

export function cancelAnimationFrame(rafId: number): void {
  const cbId = rafIdToCbId.get(rafId);
  if (cbId !== undefined) {
    oneShotCallbacks.delete(cbId);
    rafIdToCbId.delete(rafId);
  }
  cCancelAnimationFrame(rafId);
}

const timerIdToCbId = new Map<number, number>();

export function setTimeout(callback: () => void, delayMs = 0): number {
  const cbId = registerOneShotCallback(() => {
    callback();
  });
  const timerId = cSetTimeout(cbId, delayMs);
  timerIdToCbId.set(timerId, cbId);
  return timerId;
}

export function clearTimeout(timerId: number): void {
  const cbId = timerIdToCbId.get(timerId);
  if (cbId !== undefined) {
    oneShotCallbacks.delete(cbId);
    timerIdToCbId.delete(timerId);
  }
  cClearTimeout(timerId);
}

export function addEventListener(type: string, fn: any, options?: any): void {
  addNativeListener(0, type, fn, options);
}

export function removeEventListener(type: string, fn: any, options?: any): void {
  removeNativeListener(0, type, fn, options);
}

export function dispatchEvent(ev: Event): boolean {
  if (!ev) return false;
  const snapshot = listenerRecords.slice();
  for (let i = 0; i < snapshot.length; i++) {
    const r = snapshot[i];
    if (r.target === 0 && r.type === ev.type) {
      r.fn(ev);
    }
  }
  return !ev.defaultPrevented;
}

export class Stats {
  REVISION = 16;
  dom: GeckoElement;
  domElement: GeckoElement;
  _enabled: boolean;
  _frames = 0;
  _prevTime = 0;
  constructor() {
    this.dom = document.createElement('div');
    this.domElement = this.dom;
    const params = new URLSearchParams(location.search);
    this._enabled = Boolean(params.get('stats'));
    if (!this._enabled) {
      this.dom.style.display = 'none';
    } else {
      this.dom.style.cssText =
        'position:fixed;top:40px;left:8px;z-index:10000;padding:3px 7px;' +
        'background:rgba(0,0,0,0.75);color:#0f0;font:bold 11px monospace;border-radius:3px;pointer-events:none;';
      this.dom.textContent = 'NATIVE 0 FPS';
      this._prevTime = performance.now();
    }
  }
  showPanel(_id: number): void {}
  begin(): void {}
  end(): number {
    if (!this._enabled) return 0;
    this._frames++;
    const now = performance.now();
    if (now >= this._prevTime + 1000) {
      const fps = Math.round((this._frames * 1000) / Math.max(1, now - this._prevTime));
      this.dom.textContent = `NATIVE ${fps} FPS (0 JS)`;
      this._frames = 0;
      this._prevTime = now;
    }
    return now;
  }
}

export function matchMedia(query: string): {
  media: string;
  matches: boolean;
  addEventListener: (_type: string, _fn: any) => void;
  removeEventListener: (_type: string, _fn: any) => void;
  addListener: (_fn: any) => void;
  removeListener: (_fn: any) => void;
} {
  const q = '' + query;
  let matches = false;
  if (q.indexOf('pointer: fine') >= 0 || q.indexOf('hover: hover') >= 0) {
    matches = true;
  } else if (q.indexOf('pointer: coarse') >= 0 || q.indexOf('hover: none') >= 0) {
    matches = false;
  } else {
    cReadWindowInnerSize();
    const w = cScratchD(0);
    const h = cScratchD(1);
    if (w > 0 && q.indexOf('max-width: 760px') >= 0 && w <= 760) matches = true;
    if (h > 0 && q.indexOf('max-height: 500px') >= 0 && h <= 500) matches = true;
  }
  return {
    media: q,
    matches,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
  };
}

export const window: Record<string, any> = {
  document,
  navigator,
  console,
  performance,
  location,
  history,
  localStorage,
  fetch,
  Response,
  Headers,
  Blob,
  CompressionStream,
  DecompressionStream,
  Event,
  CustomEvent,
  URL,
  URLSearchParams,
  TextDecoder,
  TextEncoder,
  atob,
  btoa,
  Stats,
  AudioContext,
  AudioWorkletNode,
  GPUBufferUsage,
  GPUTextureUsage,
  GPUShaderStage,
  GPUMapMode,
  GPUColorWrite,
  matchMedia,
  requestAnimationFrame,
  cancelAnimationFrame,
  setTimeout,
  clearTimeout,
  addEventListener,
  removeEventListener,
  dispatchEvent,
  get devicePixelRatio(): number {
    return cGetDevicePixelRatio();
  },
  get innerWidth(): number {
    cReadWindowInnerSize();
    return cScratchD(0);
  },
  get innerHeight(): number {
    cReadWindowInnerSize();
    return cScratchD(1);
  },
};
window.window = window;
window.self = window;

// Mirror browser globals onto globalThis so modules using `globalThis.localStorage`,
// `globalThis.document`, `globalThis.fetch`, etc. resolve identically to browsers.
const g = globalThis as Record<string, any>;
g.window = window;
g.self = window;
g.document = document;
g.navigator = navigator;
g.console = console;
g.performance = performance;
g.location = location;
g.history = history;
g.localStorage = localStorage;
g.fetch = fetch;
g.Response = Response;
g.Headers = Headers;
g.Blob = Blob;
g.CompressionStream = CompressionStream;
g.DecompressionStream = DecompressionStream;
g.Event = Event;
g.CustomEvent = CustomEvent;
g.URL = URL;
g.URLSearchParams = URLSearchParams;
g.TextDecoder = TextDecoder;
g.TextEncoder = TextEncoder;
g.atob = atob;
g.btoa = btoa;
g.Stats = Stats;
g.AudioContext = AudioContext;
g.AudioWorkletNode = AudioWorkletNode;
g.GPUBufferUsage = GPUBufferUsage;
g.GPUTextureUsage = GPUTextureUsage;
g.GPUShaderStage = GPUShaderStage;
g.GPUMapMode = GPUMapMode;
g.GPUColorWrite = GPUColorWrite;
g.matchMedia = matchMedia;
g.requestAnimationFrame = requestAnimationFrame;
g.cancelAnimationFrame = cancelAnimationFrame;
g.setTimeout = setTimeout;
g.clearTimeout = clearTimeout;
g.addEventListener = addEventListener;
g.removeEventListener = removeEventListener;
g.dispatchEvent = dispatchEvent;
