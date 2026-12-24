/*
 * C ABI contract between Porffor AOT-compiled TypeScript (via Porffor.c)
 * and Gecko's native C++ DOM/WebGPU/Events/Audio/Fetch bridge (dom/webgpu_doom/).
 *
 * ZERO JavaScript engine / SpiderMonkey / JSContext* / JSObject usage crosses this boundary.
 * All Gecko DOM, WebGPU, Event, ByteBuffer, and Web Audio objects are represented as opaque
 * 32-bit integer handles owned by a per-Document handle table in Gecko C++ (RefPtr<nsINode>,
 * RefPtr<webgpu::Device>, RefPtr<dom::AudioContext>, etc.).
 */
#ifndef WEBGPU_DOOM_GECKO_BRIDGE_H_
#define WEBGPU_DOOM_GECKO_BRIDGE_H_

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef int32_t gd_handle_t;
#define GD_HANDLE_NULL ((gd_handle_t)0)

/* =========================================================================
 * 1. Gecko -> Porffor Entry Points (exported by Porffor-compiled archive)
 * ========================================================================= */

/* Called once by Gecko at ScriptLoader::DeferCheckpointReached() on about:webgpu-doom. */
int porf_embed_main(int argc, char** argv);

/* Re-entrant async/event callback dispatcher exported by native/runtime/gecko-globals.ts.
 * Saves/restores porf_c_stack_top, invokes the registered Porffor closure, and drains
 * __Porffor_promise_runReactions() + __Porffor_promise_runJobs(). */
void porf_gecko_dispatch(int32_t cb_id, int32_t status, gd_handle_t handle, double num0, double num1);

/* =========================================================================
 * 2. Porffor -> Gecko: Diagnostics & Zero-JS Verification
 * ========================================================================= */

void gd_console_log(int32_t level, const char* utf8, size_t len);
uint64_t gd_get_js_eval_count(void); /* Must always return 0 on about:webgpu-doom */
double gd_performance_now(void);
void gd_release_handle(gd_handle_t handle);

/* =========================================================================
 * 3. Porffor -> Gecko: Native DOM APIs (Document / Element / HTMLCanvasElement)
 *    Direct C++ calls into mozilla::dom::{Document, Element, HTMLCanvasElement, ...}
 * ========================================================================= */

gd_handle_t gd_document_get_body(void);
size_t gd_document_get_ready_state(char* out_buf, size_t cap);
gd_handle_t gd_document_create_element(const char* tag_utf8, size_t tag_len);
gd_handle_t gd_document_create_text_node(const char* text_utf8, size_t text_len);
gd_handle_t gd_document_get_element_by_id(const char* id_utf8, size_t id_len);
gd_handle_t gd_document_query_selector(const char* sel_utf8, size_t sel_len);
int32_t gd_document_is_hidden(void);
gd_handle_t gd_document_get_active_element(void);
gd_handle_t gd_document_get_pointer_lock_element(void);
void gd_document_exit_pointer_lock(void);

void gd_node_append_child(gd_handle_t parent, gd_handle_t child);
void gd_node_remove_child(gd_handle_t parent, gd_handle_t child);
void gd_node_insert_before(gd_handle_t parent, gd_handle_t child, gd_handle_t ref_child);
void gd_node_replace_children(gd_handle_t parent);
int32_t gd_node_contains(gd_handle_t parent, gd_handle_t other);
gd_handle_t gd_node_get_parent(gd_handle_t node);
uint32_t gd_node_get_child_element_count(gd_handle_t node);
gd_handle_t gd_node_get_child_element_at(gd_handle_t node, uint32_t index);

size_t gd_element_get_tag_name(gd_handle_t el, char* out_buf, size_t cap);
gd_handle_t gd_element_query_selector(gd_handle_t el, const char* sel_utf8, size_t sel_len);
gd_handle_t gd_element_closest(gd_handle_t el, const char* sel_utf8, size_t sel_len);
void gd_element_set_attr(gd_handle_t el, const char* name, size_t nlen, const char* val, size_t vlen);
size_t gd_element_get_attr(gd_handle_t el, const char* name, size_t nlen, char* out_buf, size_t cap, int32_t* out_found);
int32_t gd_element_has_attr(gd_handle_t el, const char* name, size_t nlen);
void gd_element_remove_attr(gd_handle_t el, const char* name, size_t nlen);
void gd_element_set_text_content(gd_handle_t el, const char* utf8, size_t len);
size_t gd_element_get_text_content(gd_handle_t el, char* out_buf, size_t cap);
void gd_element_set_inner_html(gd_handle_t el, const char* utf8, size_t len);
void gd_element_set_css_text(gd_handle_t el, const char* utf8, size_t len);
void gd_element_set_style_prop(gd_handle_t el, const char* prop, size_t plen, const char* val, size_t vlen);
void gd_element_remove_style_prop(gd_handle_t el, const char* prop, size_t plen);
size_t gd_element_get_style_prop(gd_handle_t el, const char* prop, size_t plen, char* out_buf, size_t cap);
/* Writes 6 doubles: [left, top, right, bottom, width, height] */
void gd_element_get_bounding_rect(gd_handle_t el, double* out_rect6);
int32_t gd_element_get_client_width(gd_handle_t el);
int32_t gd_element_get_client_height(gd_handle_t el);
void gd_element_request_pointer_lock(gd_handle_t el, int32_t unadjusted_movement);
void gd_element_focus(gd_handle_t el);
void gd_element_blur(gd_handle_t el);

/* Form controls (HTMLInputElement, HTMLSelectElement, HTMLOptionElement, HTMLButtonElement) */
size_t gd_element_get_value(gd_handle_t el, char* out_buf, size_t cap);
void gd_element_set_value(gd_handle_t el, const char* val, size_t vlen);
int32_t gd_element_get_checked(gd_handle_t el);
void gd_element_set_checked(gd_handle_t el, int32_t checked);
int32_t gd_element_get_disabled(gd_handle_t el);
void gd_element_set_disabled(gd_handle_t el, int32_t disabled);

uint32_t gd_canvas_get_width(gd_handle_t canvas);
uint32_t gd_canvas_get_height(gd_handle_t canvas);
void gd_canvas_set_width(gd_handle_t canvas, uint32_t width);
void gd_canvas_set_height(gd_handle_t canvas, uint32_t height);
/* Calls HTMLCanvasElement::GetContext(u"webgpu"_ns, ...) with ZERO JSContext* */
gd_handle_t gd_canvas_get_webgpu_context(gd_handle_t canvas);

/* =========================================================================
 * 4. Porffor -> Gecko: Native WebGPU APIs (mozilla::webgpu::* over Metal/wgpu)
 *    Zero dom::Promise, zero JSContext*, zero SpiderMonkey TypedArray wrappers
 * ========================================================================= */

const char* gd_wgpu_get_preferred_canvas_format(void);
void gd_wgpu_request_adapter(int32_t power_pref, int32_t cb_id);

/* limit_id: 0=maxTextureArrayLayers, 1=minUniformBufferOffsetAlignment,
 *           2=maxTextureDimension2D, 3=maxBufferSize, 4=maxStorageBufferBindingSize */
uint64_t gd_wgpu_adapter_get_limit(gd_handle_t adapter, int32_t limit_id);
uint64_t gd_wgpu_device_get_limit(gd_handle_t device, int32_t limit_id);

void gd_wgpu_adapter_request_device(gd_handle_t adapter, uint32_t max_texture_array_layers, int32_t cb_id);

gd_handle_t gd_wgpu_device_get_queue(gd_handle_t device);
void gd_wgpu_context_configure(gd_handle_t ctx, gd_handle_t device, const char* format, int32_t alpha_mode);
gd_handle_t gd_wgpu_context_get_current_texture(gd_handle_t ctx);

gd_handle_t gd_wgpu_device_create_buffer(gd_handle_t device, const char* label, uint64_t size, uint32_t usage, int32_t mapped_at_creation);
void gd_wgpu_buffer_destroy(gd_handle_t buffer);

gd_handle_t gd_wgpu_device_create_texture(
    gd_handle_t device,
    const char* label,
    uint32_t width,
    uint32_t height,
    uint32_t depth_or_layers,
    uint32_t mip_level_count,
    uint32_t sample_count,
    int32_t dimension, /* 0=1d, 1=2d, 2=3d */
    const char* format,
    uint32_t usage);

typedef struct gd_wgpu_sampler_desc {
  const char* label;
  int32_t address_mode_u; /* 0=clamp-to-edge, 1=repeat, 2=mirror-repeat */
  int32_t address_mode_v;
  int32_t address_mode_w;
  int32_t mag_filter;     /* 0=nearest, 1=linear */
  int32_t min_filter;     /* 0=nearest, 1=linear */
  int32_t mipmap_filter;  /* 0=nearest, 1=linear */
  float lod_min_clamp;
  float lod_max_clamp;
  uint16_t max_anisotropy;
  int32_t compare;        /* -1=none, else 0..7 GPUCompareFunction */
} gd_wgpu_sampler_desc_t;

gd_handle_t gd_wgpu_device_create_sampler(gd_handle_t device, const gd_wgpu_sampler_desc_t* desc);

typedef struct gd_wgpu_bgl_entry {
  uint32_t binding;
  uint32_t visibility;
  int32_t kind;                  /* 0=buffer, 1=sampler, 2=texture */
  int32_t buffer_type;           /* 0=uniform, 1=storage, 2=read-only-storage */
  int32_t buffer_has_dyn_offset;
  uint64_t buffer_min_binding_size;
  int32_t sampler_type;          /* 0=filtering, 1=non-filtering, 2=comparison */
  int32_t texture_sample_type;   /* 0=float, 1=unfilterable-float, 2=depth, 3=sint, 4=uint */
  int32_t texture_view_dim;      /* 0=1d, 1=2d, 2=2d-array, 3=cube, 4=cube-array, 5=3d */
  int32_t texture_multisampled;
} gd_wgpu_bgl_entry_t;

gd_handle_t gd_wgpu_device_create_bind_group_layout(
    gd_handle_t device,
    const char* label,
    const gd_wgpu_bgl_entry_t* entries,
    size_t entry_count);

gd_handle_t gd_wgpu_device_create_pipeline_layout(
    gd_handle_t device,
    const char* label,
    const gd_handle_t* bgl_handles,
    size_t bgl_count);

typedef struct gd_wgpu_bg_entry {
  uint32_t binding;
  int32_t kind;        /* 0=buffer, 1=sampler, 2=textureView */
  gd_handle_t handle;
  uint64_t offset;
  uint64_t size;       /* 0 => omit (bind to end of buffer) */
} gd_wgpu_bg_entry_t;

gd_handle_t gd_wgpu_device_create_bind_group(
    gd_handle_t device,
    const char* label,
    gd_handle_t layout,
    const gd_wgpu_bg_entry_t* entries,
    size_t entry_count);

gd_handle_t gd_wgpu_device_create_shader_module(gd_handle_t device, const char* label, const char* wgsl_utf8, size_t wgsl_len);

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
  int32_t format; /* 0=float32, 1=float32x2, 2=float32x3, 3=float32x4, 4=uint32, 5=sint32, 6=unorm8x4 */
} gd_wgpu_vertex_attr_desc_t;

typedef struct gd_wgpu_vertex_buf_layout_desc {
  uint64_t array_stride;
  int32_t step_mode; /* 0=vertex, 1=instance */
  const gd_wgpu_vertex_attr_desc_t* attrs;
  size_t attr_count;
} gd_wgpu_vertex_buf_layout_desc_t;

typedef struct gd_wgpu_render_pipeline_desc {
  const char* label;
  gd_handle_t layout; /* GD_HANDLE_NULL => auto layout */
  gd_handle_t vertex_module;
  const char* vertex_entry;
  const gd_wgpu_vertex_buf_layout_desc_t* vertex_buffers;
  size_t vertex_buffer_count;
  gd_handle_t fragment_module;
  const char* fragment_entry;
  const gd_wgpu_color_target_desc_t* targets;
  size_t target_count;
  int32_t topology;
  int32_t front_face; /* 0=ccw, 1=cw */
  int32_t cull_mode;
  int32_t has_depth_stencil;
  const char* depth_format;
  int32_t depth_write_enabled;
  int32_t depth_compare;
  int32_t depth_bias;
} gd_wgpu_render_pipeline_desc_t;

gd_handle_t gd_wgpu_device_create_render_pipeline(gd_handle_t device, const gd_wgpu_render_pipeline_desc_t* desc);
gd_handle_t gd_wgpu_pipeline_get_bind_group_layout(gd_handle_t pipeline, uint32_t index);
gd_handle_t gd_wgpu_device_create_command_encoder(gd_handle_t device, const char* label);

gd_handle_t gd_wgpu_texture_create_view(gd_handle_t texture, int32_t dimension, uint32_t base_mip, uint32_t mip_count, uint32_t base_layer, uint32_t layer_count);
void gd_wgpu_texture_destroy(gd_handle_t texture);

typedef struct gd_wgpu_color_attachment {
  gd_handle_t view;
  int32_t load_op;   /* 0=load, 1=clear */
  int32_t store_op;  /* 0=store, 1=discard */
  double r, g, b, a;
} gd_wgpu_color_attachment_t;

typedef struct gd_wgpu_depth_attachment {
  gd_handle_t view;
  int32_t depth_load_op;
  int32_t depth_store_op;
  float depth_clear_value;
} gd_wgpu_depth_attachment_t;

gd_handle_t gd_wgpu_encoder_begin_render_pass(
    gd_handle_t encoder,
    const gd_wgpu_color_attachment_t* color_attachments,
    size_t color_attachment_count,
    const gd_wgpu_depth_attachment_t* depth_attachment);
void gd_wgpu_encoder_copy_texture_to_texture(
    gd_handle_t encoder,
    gd_handle_t src_tex, uint32_t src_mip, uint32_t sx, uint32_t sy, uint32_t sz,
    gd_handle_t dst_tex, uint32_t dst_mip, uint32_t dx, uint32_t dy, uint32_t dz,
    uint32_t width, uint32_t height, uint32_t depth_or_layers);
void gd_wgpu_pass_set_pipeline(gd_handle_t pass, gd_handle_t pipeline);
void gd_wgpu_pass_set_bind_group(gd_handle_t pass, uint32_t slot, gd_handle_t bind_group, const uint32_t* dynamic_offsets, size_t dynamic_offset_count);
void gd_wgpu_pass_set_vertex_buffer(gd_handle_t pass, uint32_t slot, gd_handle_t buffer, uint64_t offset, uint64_t size);
void gd_wgpu_pass_set_viewport(gd_handle_t pass, float x, float y, float w, float h, float min_depth, float max_depth);
void gd_wgpu_pass_set_scissor_rect(gd_handle_t pass, uint32_t x, uint32_t y, uint32_t w, uint32_t h);
void gd_wgpu_pass_draw(gd_handle_t pass, uint32_t vertex_count, uint32_t instance_count, uint32_t first_vertex, uint32_t first_instance);
void gd_wgpu_pass_end(gd_handle_t pass);

gd_handle_t gd_wgpu_encoder_finish(gd_handle_t encoder);
void gd_wgpu_queue_write_buffer(gd_handle_t queue, gd_handle_t buffer, uint64_t dst_offset, const uint8_t* data, size_t byte_len);
void gd_wgpu_queue_write_texture(
    gd_handle_t queue,
    gd_handle_t texture,
    uint32_t mip_level,
    uint32_t origin_x, uint32_t origin_y, uint32_t origin_z,
    const uint8_t* data, size_t data_byte_len,
    uint64_t data_offset,
    uint32_t bytes_per_row,
    uint32_t rows_per_image,
    uint32_t copy_w, uint32_t copy_h, uint32_t copy_depth);
void gd_wgpu_queue_submit(gd_handle_t queue, const gd_handle_t* cmd_buffers, size_t count);

/* =========================================================================
 * 5. Porffor -> Gecko: Frame Loop, Timers, Window, Events, Fetch & Storage
 * ========================================================================= */

int32_t gd_window_request_animation_frame(int32_t cb_id);
void gd_window_cancel_animation_frame(int32_t raf_id);
double gd_window_get_device_pixel_ratio(void);
void gd_window_get_inner_size(double* out_wh2);
size_t gd_window_get_location(char* out_buf, size_t cap);
int32_t gd_set_timeout(int32_t cb_id, double delay_ms);
void gd_clear_timeout(int32_t timer_id);

/* Native nsIDOMEventListener registration (target: 0=window, -1=document, >0=DOM element). */
void gd_add_event_listener(gd_handle_t target, const char* type, size_t type_len, int32_t capture, int32_t cb_id);
void gd_remove_event_listener(gd_handle_t target, const char* type, size_t type_len, int32_t capture, int32_t cb_id);

void gd_event_prevent_default(gd_handle_t ev);
void gd_event_stop_propagation(gd_handle_t ev);
void gd_event_stop_immediate_propagation(gd_handle_t ev);
gd_handle_t gd_event_get_target(gd_handle_t ev);
/* flags bitmask: 1=repeat, 2=altKey, 4=ctrlKey, 8=shiftKey, 16=metaKey */
void gd_event_get_key_info(
    gd_handle_t ev,
    char* code_buf, size_t code_cap, size_t* out_code_len,
    char* key_buf, size_t key_cap, size_t* out_key_len,
    int32_t* out_flags);
/* out_doubles4: [clientX, clientY, movementX, movementY]; out_ints3: [button, buttons, detail] */
void gd_event_get_mouse_info(gd_handle_t ev, double* out_doubles4, int32_t* out_ints3);

/* Local/chrome asset fetch (zero HTTP server required for about:webgpu-doom). */
void gd_fetch_bytes(const char* url_utf8, size_t url_len, int32_t cb_id);
void gd_bytes_copy(gd_handle_t bytes_handle, uint8_t* dst, size_t dst_len);

/* Persistent storage */
size_t gd_storage_get_item(const char* key, size_t klen, char* out_buf, size_t cap, int32_t* out_found);
void gd_storage_set_item(const char* key, size_t klen, const char* val, size_t vlen);
void gd_storage_remove_item(const char* key, size_t klen);
void gd_storage_clear(void);

/* =========================================================================
 * 6. Porffor -> Gecko: Native Web Audio (mozilla::dom::AudioContext, ZERO JS)
 * ========================================================================= */

gd_handle_t gd_audio_create_context(void);
gd_handle_t gd_audio_get_destination(gd_handle_t ctx);
float gd_audio_get_sample_rate(gd_handle_t ctx);
double gd_audio_get_current_time(gd_handle_t ctx);
int32_t gd_audio_get_state(gd_handle_t ctx); /* 0=suspended, 1=running, 2=closed */
void gd_audio_resume(gd_handle_t ctx);
void gd_audio_suspend(gd_handle_t ctx);
gd_handle_t gd_audio_create_gain(gd_handle_t ctx);
gd_handle_t gd_audio_create_panner(gd_handle_t ctx);
gd_handle_t gd_audio_create_buffer_source(gd_handle_t ctx);
gd_handle_t gd_audio_create_buffer(gd_handle_t ctx, uint32_t channels, uint32_t length, float sample_rate, const float* samples_ch0);
void gd_audio_param_set_value(gd_handle_t node, int32_t param_kind, float val); /* 0=gain, 1=pan */
void gd_audio_node_connect(gd_handle_t src, gd_handle_t dst);
void gd_audio_node_disconnect(gd_handle_t node);
void gd_audio_source_set_buffer(gd_handle_t src, gd_handle_t audio_buf);
void gd_audio_source_start(gd_handle_t src, double when);
void gd_audio_source_stop(gd_handle_t src);
void gd_audio_source_set_onended(gd_handle_t src, int32_t cb_id);

#ifdef __cplusplus
}
#endif

#endif /* WEBGPU_DOOM_GECKO_BRIDGE_H_ */
