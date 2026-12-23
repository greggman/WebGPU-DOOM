/*
 * C ABI contract between Porffor AOT-compiled TypeScript (via Porffor.c)
 * and Gecko's native C++ DOM/WebGPU bridge (dom/webgpu_doom/ in Gecko).
 *
 * ZERO JavaScript engine / SpiderMonkey / JSContext* / JSObject usage crosses this boundary.
 * All Gecko DOM & WebGPU objects are represented as opaque 32-bit integer handles
 * owned by a per-Document handle table in Gecko C++ (RefPtr<nsINode>, RefPtr<webgpu::Device>, etc.).
 *
 * Stage 2 (Card #59) implements the Core Lifecycle + DOM + WebGPU Triangle subset.
 * Stage 3 (Card #60) extends this ABI to full WebGPU-DOOM (Events, rAF, Audio, Fetch, Storage, 2D Canvas).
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
 *    Direct C++ calls into mozilla::dom::{Document, Element, HTMLCanvasElement}
 * ========================================================================= */

gd_handle_t gd_document_get_body(void);
size_t gd_document_get_ready_state(char* out_buf, size_t cap);
gd_handle_t gd_document_create_element(const char* tag_utf8, size_t tag_len);
gd_handle_t gd_document_get_element_by_id(const char* id_utf8, size_t id_len);
gd_handle_t gd_document_query_selector(const char* sel_utf8, size_t sel_len);
int32_t gd_document_is_hidden(void);
gd_handle_t gd_document_get_pointer_lock_element(void);
void gd_document_exit_pointer_lock(void);

void gd_node_append_child(gd_handle_t parent, gd_handle_t child);
void gd_node_remove_child(gd_handle_t parent, gd_handle_t child);
void gd_element_set_attr(gd_handle_t el, const char* name, size_t nlen, const char* val, size_t vlen);
void gd_element_set_text_content(gd_handle_t el, const char* utf8, size_t len);
size_t gd_element_get_text_content(gd_handle_t el, char* out_buf, size_t cap);
void gd_element_set_inner_html(gd_handle_t el, const char* utf8, size_t len);
void gd_element_set_css_text(gd_handle_t el, const char* utf8, size_t len);
void gd_element_get_bounding_rect(gd_handle_t el, double* out_xywh4);
int32_t gd_element_get_client_width(gd_handle_t el);
int32_t gd_element_get_client_height(gd_handle_t el);
void gd_element_request_pointer_lock(gd_handle_t el);
void gd_element_focus(gd_handle_t el);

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

/* Returns ASCII format name (e.g. "bgra8unorm") */
const char* gd_wgpu_get_preferred_canvas_format(void);

/* Async: invokes porf_gecko_dispatch(cb_id, ok, adapter_handle, 0, 0) on main thread */
void gd_wgpu_request_adapter(int32_t power_pref, int32_t cb_id);

/* Query adapter/device limit by enum id (e.g. maxTextureArrayLayers) */
uint64_t gd_wgpu_adapter_get_limit(gd_handle_t adapter, int32_t limit_id);
uint64_t gd_wgpu_device_get_limit(gd_handle_t device, int32_t limit_id);

/* Async: invokes porf_gecko_dispatch(cb_id, ok, device_handle, 0, 0) on main thread */
void gd_wgpu_adapter_request_device(gd_handle_t adapter, uint32_t max_texture_array_layers, int32_t cb_id);

gd_handle_t gd_wgpu_device_get_queue(gd_handle_t device);
void gd_wgpu_context_configure(gd_handle_t ctx, gd_handle_t device, const char* format, int32_t alpha_mode);
gd_handle_t gd_wgpu_context_get_current_texture(gd_handle_t ctx);

gd_handle_t gd_wgpu_device_create_buffer(gd_handle_t device, const char* label, uint64_t size, uint32_t usage, int32_t mapped_at_creation);
void gd_wgpu_buffer_destroy(gd_handle_t buffer);

gd_handle_t gd_wgpu_device_create_shader_module(gd_handle_t device, const char* label, const char* wgsl_utf8, size_t wgsl_len);

/* Pipeline / BindGroup / Texture / Sampler descriptors passed via compact binary/JSON-free C structs
 * or packed descriptor buffers in Stage 2/3. Stage 2 starts with the render pipeline & pass core: */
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
  int32_t cull_mode;
  int32_t has_depth_stencil;
  const char* depth_format;
  int32_t depth_write_enabled;
  int32_t depth_compare;
} gd_wgpu_render_pipeline_desc_t;

gd_handle_t gd_wgpu_device_create_render_pipeline(gd_handle_t device, const gd_wgpu_render_pipeline_desc_t* desc);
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
void gd_wgpu_pass_set_pipeline(gd_handle_t pass, gd_handle_t pipeline);
void gd_wgpu_pass_set_bind_group(gd_handle_t pass, uint32_t slot, gd_handle_t bind_group);
void gd_wgpu_pass_set_vertex_buffer(gd_handle_t pass, uint32_t slot, gd_handle_t buffer, uint64_t offset, uint64_t size);
void gd_wgpu_pass_set_viewport(gd_handle_t pass, float x, float y, float w, float h, float min_depth, float max_depth);
void gd_wgpu_pass_set_scissor_rect(gd_handle_t pass, uint32_t x, uint32_t y, uint32_t w, uint32_t h);
void gd_wgpu_pass_draw(gd_handle_t pass, uint32_t vertex_count, uint32_t instance_count, uint32_t first_vertex, uint32_t first_instance);
void gd_wgpu_pass_end(gd_handle_t pass);

gd_handle_t gd_wgpu_encoder_finish(gd_handle_t encoder);
void gd_wgpu_queue_write_buffer(gd_handle_t queue, gd_handle_t buffer, uint64_t dst_offset, const uint8_t* data, size_t byte_len);
void gd_wgpu_queue_submit(gd_handle_t queue, const gd_handle_t* cmd_buffers, size_t count);

/* =========================================================================
 * 5. Porffor -> Gecko: Frame Loop, Timers, Events, Fetch & Storage (Stage 2/3)
 * ========================================================================= */

/* Registers a native nsARefreshObserver callback; invokes porf_gecko_dispatch(cb_id, 0, 0, timestamp_ms, 0). */
int32_t gd_window_request_animation_frame(int32_t cb_id);
void gd_window_cancel_animation_frame(int32_t raf_id);
double gd_window_get_device_pixel_ratio(void);
int32_t gd_set_timeout(int32_t cb_id, double delay_ms);
void gd_clear_timeout(int32_t timer_id);

/* Native nsIDOMEventListener registration (target_handle: 0=window, -1=document, >0=DOM element). */
void gd_add_event_listener(gd_handle_t target, const char* type, size_t type_len, int32_t cb_id);
void gd_remove_event_listener(gd_handle_t target, const char* type, size_t type_len, int32_t cb_id);

/* Local asset fetch via Gecko channel/asset dir (zero HTTP server required for about:webgpu-doom). */
void gd_fetch_bytes(const char* url_utf8, size_t url_len, int32_t cb_id);

#ifdef __cplusplus
}
#endif

#endif /* WEBGPU_DOOM_GECKO_BRIDGE_H_ */
