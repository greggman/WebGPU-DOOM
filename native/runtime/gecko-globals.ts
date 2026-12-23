// Porffor Zero-JS Runtime Globals for Gecko Native Bridge (`about:webgpu-doom`).
// Injected via `esbuild --inject:native/runtime/gecko-globals.ts` so application
// TypeScript (`native/triangle/main.ts` and `src/main.ts`) runs 100% UNCHANGED.
//
// All DOM and WebGPU calls cross a pure C ABI (`native/bridge/gecko_bridge.h`)
// directly into Gecko's C++ `mozilla::dom::*` and `mozilla::webgpu::*` classes.
// ZERO SpiderMonkey / JSContext* / JS evaluation is used anywhere.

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
  int32_t cull_mode;
  int32_t has_depth_stencil;
  const char* depth_format;
  int32_t depth_write_enabled;
  int32_t depth_compare;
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
extern gd_handle_t gd_document_get_element_by_id(const char* id_utf8, size_t id_len);
extern gd_handle_t gd_document_query_selector(const char* sel_utf8, size_t sel_len);
extern int32_t gd_document_is_hidden(void);
extern gd_handle_t gd_document_get_pointer_lock_element(void);
extern void gd_document_exit_pointer_lock(void);

extern void gd_node_append_child(gd_handle_t parent, gd_handle_t child);
extern void gd_node_remove_child(gd_handle_t parent, gd_handle_t child);
extern void gd_element_set_attr(gd_handle_t el, const char* name, size_t nlen, const char* val, size_t vlen);
extern void gd_element_set_text_content(gd_handle_t el, const char* utf8, size_t len);
extern size_t gd_element_get_text_content(gd_handle_t el, char* out_buf, size_t cap);
extern void gd_element_set_inner_html(gd_handle_t el, const char* utf8, size_t len);
extern void gd_element_set_css_text(gd_handle_t el, const char* utf8, size_t len);
extern void gd_element_get_bounding_rect(gd_handle_t el, double* out_xywh4);
extern int32_t gd_element_get_client_width(gd_handle_t el);
extern int32_t gd_element_get_client_height(gd_handle_t el);
extern void gd_element_request_pointer_lock(gd_handle_t el);
extern void gd_element_focus(gd_handle_t el);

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
extern gd_handle_t gd_wgpu_device_create_shader_module(gd_handle_t device, const char* label, const char* wgsl_utf8, size_t wgsl_len);
extern gd_handle_t gd_wgpu_device_create_render_pipeline(gd_handle_t device, const gd_wgpu_render_pipeline_desc_t* desc);
extern gd_handle_t gd_wgpu_device_create_command_encoder(gd_handle_t device, const char* label);
extern gd_handle_t gd_wgpu_texture_create_view(gd_handle_t texture, int32_t dimension, uint32_t base_mip, uint32_t mip_count, uint32_t base_layer, uint32_t layer_count);
extern void gd_wgpu_texture_destroy(gd_handle_t texture);
extern gd_handle_t gd_wgpu_encoder_begin_render_pass(
    gd_handle_t encoder,
    const gd_wgpu_color_attachment_t* color_attachments,
    size_t color_attachment_count,
    const gd_wgpu_depth_attachment_t* depth_attachment);
extern void gd_wgpu_pass_set_pipeline(gd_handle_t pass, gd_handle_t pipeline);
extern void gd_wgpu_pass_set_bind_group(gd_handle_t pass, uint32_t slot, gd_handle_t bind_group);
extern void gd_wgpu_pass_set_vertex_buffer(gd_handle_t pass, uint32_t slot, gd_handle_t buffer, uint64_t offset, uint64_t size);
extern void gd_wgpu_pass_set_viewport(gd_handle_t pass, float x, float y, float w, float h, float min_depth, float max_depth);
extern void gd_wgpu_pass_set_scissor_rect(gd_handle_t pass, uint32_t x, uint32_t y, uint32_t w, uint32_t h);
extern void gd_wgpu_pass_draw(gd_handle_t pass, uint32_t vertex_count, uint32_t instance_count, uint32_t first_vertex, uint32_t first_instance);
extern void gd_wgpu_pass_end(gd_handle_t pass);
extern gd_handle_t gd_wgpu_encoder_finish(gd_handle_t encoder);
extern void gd_wgpu_queue_write_buffer(gd_handle_t queue, gd_handle_t buffer, uint64_t dst_offset, const uint8_t* data, size_t byte_len);
extern void gd_wgpu_queue_submit(gd_handle_t queue, const gd_handle_t* cmd_buffers, size_t count);

extern int32_t gd_window_request_animation_frame(int32_t cb_id);
extern void gd_window_cancel_animation_frame(int32_t raf_id);
extern double gd_window_get_device_pixel_ratio(void);
extern int32_t gd_set_timeout(int32_t cb_id, double delay_ms);
extern void gd_clear_timeout(int32_t timer_id);
extern void gd_add_event_listener(gd_handle_t target, const char* type, size_t type_len, int32_t cb_id);
extern void gd_remove_event_listener(gd_handle_t target, const char* type, size_t type_len, int32_t cb_id);

#define GD_TYPE_STRING 67
#define GD_TYPE_BYTESTRING 195
#define GD_TYPE_ARRAYBUFFER 143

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

function cNodeAppendChild(parent: number, child: number): void {
  Porffor.c`gd_node_append_child((gd_handle_t)GD_NUM(${parent}), (gd_handle_t)GD_NUM(${child}));`;
}

function cNodeRemoveChild(parent: number, child: number): void {
  Porffor.c`gd_node_remove_child((gd_handle_t)GD_NUM(${parent}), (gd_handle_t)GD_NUM(${child}));`;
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

function cWgpuDeviceCreateRenderPipelineBasic(
  device: number,
  label: string,
  layoutHandle: number,
  vsModule: number,
  vsEntry: string,
  fsModule: number,
  fsEntry: string,
  targetFormat: string,
  writeMask: number,
  topology: number,
  cullMode: number
): number {
  const l = '' + label;
  const ve = '' + vsEntry;
  const fe = '' + fsEntry;
  const tf = '' + targetFormat;
  let out = 0;
  Porffor.c`{
    size_t llen = 0, vlen = 0, flen = 0, tlen = 0;
    char* lu = gd_jsval_to_utf8(${l}, &llen);
    char* vu = gd_jsval_to_utf8(${ve}, &vlen);
    char* fu = gd_jsval_to_utf8(${fe}, &flen);
    char* tu = gd_jsval_to_utf8(${tf}, &tlen);
    gd_wgpu_color_target_desc_t target;
    memset(&target, 0, sizeof(target));
    target.format = tu;
    target.write_mask = (uint32_t)GD_NUM(${writeMask});
    gd_wgpu_render_pipeline_desc_t desc;
    memset(&desc, 0, sizeof(desc));
    desc.label = llen > 0 ? lu : NULL;
    desc.layout = (gd_handle_t)GD_NUM(${layoutHandle});
    desc.vertex_module = (gd_handle_t)GD_NUM(${vsModule});
    desc.vertex_entry = vlen > 0 ? vu : NULL;
    desc.fragment_module = (gd_handle_t)GD_NUM(${fsModule});
    desc.fragment_entry = flen > 0 ? fu : NULL;
    desc.targets = (desc.fragment_module != 0 && tlen > 0) ? &target : NULL;
    desc.target_count = (desc.targets != NULL) ? 1 : 0;
    desc.topology = (int32_t)GD_NUM(${topology});
    desc.cull_mode = (int32_t)GD_NUM(${cullMode});
    ${out} = (f64)gd_wgpu_device_create_render_pipeline((gd_handle_t)GD_NUM(${device}), &desc);
    free(lu);
    free(vu);
    free(fu);
    free(tu);
  }`;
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

function cWgpuEncoderBeginRenderPass1(
  encoder: number,
  view: number,
  loadOp: number,
  storeOp: number,
  r: number,
  g: number,
  b: number,
  a: number
): number {
  let out = 0;
  Porffor.c`{
    gd_wgpu_color_attachment_t ca;
    ca.view = (gd_handle_t)GD_NUM(${view});
    ca.load_op = (int32_t)GD_NUM(${loadOp});
    ca.store_op = (int32_t)GD_NUM(${storeOp});
    ca.r = GD_NUM(${r});
    ca.g = GD_NUM(${g});
    ca.b = GD_NUM(${b});
    ca.a = GD_NUM(${a});
    ${out} = (f64)gd_wgpu_encoder_begin_render_pass((gd_handle_t)GD_NUM(${encoder}), &ca, 1, NULL);
  }`;
  return out;
}

function cWgpuPassSetPipeline(pass: number, pipeline: number): void {
  Porffor.c`gd_wgpu_pass_set_pipeline((gd_handle_t)GD_NUM(${pass}), (gd_handle_t)GD_NUM(${pipeline}));`;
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

function cWgpuQueueSubmit1(queue: number, cmdBuf: number): void {
  Porffor.c`{
    gd_handle_t h = (gd_handle_t)GD_NUM(${cmdBuf});
    gd_wgpu_queue_submit((gd_handle_t)GD_NUM(${queue}), &h, 1);
  }`;
}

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

function cSetTimeout(cbId: number, delayMs: number): number {
  let out = 0;
  Porffor.c`${out} = (f64)gd_set_timeout((int32_t)GD_NUM(${cbId}), GD_NUM(${delayMs}));`;
  return out;
}

function cClearTimeout(timerId: number): void {
  Porffor.c`gd_clear_timeout((int32_t)GD_NUM(${timerId}));`;
}

// =========================================================================
// Re-entrant Callback Table & Promise Microtask Drain
// =========================================================================

type DispatchHandler = (status: number, handle: number, num0: number, num1: number) => void;

let nextCallbackId = 1;
const pendingCallbacks = new Map<number, DispatchHandler>();
let dispatchRegistered = false;

function geckoDispatch(cbId: number, status: number, handle: number, num0: number, num1: number): void {
  const fn = pendingCallbacks.get(cbId);
  if (fn) {
    pendingCallbacks.delete(cbId);
    fn(status, handle, num0, num1);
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
  pendingCallbacks.set(id, handler);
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
  return 3; // triangle-list
}

function encodeCullMode(cullMode?: string): number {
  if (cullMode === 'front') return 1;
  if (cullMode === 'back') return 2;
  return 0; // none
}

function encodeAlphaMode(alphaMode?: string): number {
  if (alphaMode === 'premultiplied') return 1;
  return 0; // opaque
}

function encodeLoadOp(loadOp?: string): number {
  return loadOp === 'clear' ? 1 : 0;
}

function encodeStoreOp(storeOp?: string): number {
  return storeOp === 'discard' ? 1 : 0;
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

// =========================================================================
// WebGPU Object Wrappers (backed by Gecko C++ RefPtr handle table)
// =========================================================================

class GeckoGPUTextureView {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
  }
}

class GeckoGPUTexture {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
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

class GeckoGPUBuffer {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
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
}

class GeckoGPURenderPipeline {
  _handle: number;
  constructor(handle: number) {
    this._handle = handle;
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
    const at = desc.colorAttachments[0];
    const viewHandle = at.view._handle;
    const loadOp = encodeLoadOp(at.loadOp);
    const storeOp = encodeStoreOp(at.storeOp);
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 1;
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
    const h = cWgpuEncoderBeginRenderPass1(this._handle, viewHandle, loadOp, storeOp, r, g, b, a);
    return new GeckoGPURenderPassEncoder(h);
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
  submit(commandBuffers: GeckoGPUCommandBuffer[]): void {
    for (let i = 0; i < commandBuffers.length; i++) {
      cWgpuQueueSubmit1(this._handle, commandBuffers[i]._handle);
    }
  }
}

class GeckoGPUDevice {
  _handle: number;
  queue: GeckoGPUQueue;
  constructor(handle: number) {
    this._handle = handle;
    this.queue = new GeckoGPUQueue(cWgpuDeviceGetQueue(handle));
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
    return new GeckoGPUBuffer(h);
  }
  createShaderModule(desc: any): GeckoGPUShaderModule {
    const label = desc.label ? '' + desc.label : '';
    const h = cWgpuDeviceCreateShaderModule(this._handle, label, desc.code);
    return new GeckoGPUShaderModule(h);
  }
  createRenderPipeline(desc: any): GeckoGPURenderPipeline {
    const label = desc.label ? '' + desc.label : '';
    const layoutHandle = desc.layout && desc.layout !== 'auto' ? desc.layout._handle : 0;
    const vsModule = desc.vertex.module._handle;
    const vsEntry = desc.vertex.entryPoint ? '' + desc.vertex.entryPoint : '';
    const fs = desc.fragment;
    const fsModule = fs ? fs.module._handle : 0;
    const fsEntry = fs && fs.entryPoint ? '' + fs.entryPoint : '';
    let targetFormat = '';
    let writeMask = 0xf;
    if (fs && fs.targets && fs.targets.length > 0 && fs.targets[0]) {
      targetFormat = '' + fs.targets[0].format;
      if (fs.targets[0].writeMask !== undefined) {
        writeMask = fs.targets[0].writeMask;
      }
    }
    const topology = desc.primitive ? encodeTopology(desc.primitive.topology) : 3;
    const cullMode = desc.primitive ? encodeCullMode(desc.primitive.cullMode) : 0;
    const h = cWgpuDeviceCreateRenderPipelineBasic(
      this._handle,
      label,
      layoutHandle,
      vsModule,
      vsEntry,
      fsModule,
      fsEntry,
      targetFormat,
      writeMask,
      topology,
      cullMode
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
  constructor(handle: number) {
    this._handle = handle;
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
  constructor(handle: number, canvas: GeckoElement) {
    this._handle = handle;
    this.canvas = canvas;
  }
  configure(config: any): void {
    const alphaMode = encodeAlphaMode(config.alphaMode);
    cWgpuContextConfigure(this._handle, config.device._handle, config.format, alphaMode);
  }
  getCurrentTexture(): GeckoGPUTexture {
    const h = cWgpuContextGetCurrentTexture(this._handle);
    return new GeckoGPUTexture(h);
  }
}

// =========================================================================
// DOM Element / Canvas / Document Wrappers
// =========================================================================

const elementCache = new Map<number, GeckoElement>();

class GeckoElement {
  _handle: number;
  _tag: string;
  constructor(handle: number, tag = '') {
    this._handle = handle;
    this._tag = tag;
  }
  get width(): number {
    return cCanvasGetWidth(this._handle);
  }
  set width(v: number) {
    cCanvasSetWidth(this._handle, v | 0);
  }
  get height(): number {
    return cCanvasGetHeight(this._handle);
  }
  set height(v: number) {
    cCanvasSetHeight(this._handle, v | 0);
  }
  get clientWidth(): number {
    return cElementGetClientWidth(this._handle);
  }
  get clientHeight(): number {
    return cElementGetClientHeight(this._handle);
  }
  get textContent(): string {
    return cElementGetTextContent(this._handle);
  }
  set textContent(v: string) {
    cElementSetTextContent(this._handle, v == null ? '' : '' + v);
  }
  set innerHTML(v: string) {
    cElementSetInnerHTML(this._handle, v == null ? '' : '' + v);
  }
  setAttribute(name: string, value: string): void {
    cElementSetAttr(this._handle, name, '' + value);
  }
  appendChild(child: GeckoElement): GeckoElement {
    cNodeAppendChild(this._handle, child._handle);
    return child;
  }
  removeChild(child: GeckoElement): GeckoElement {
    cNodeRemoveChild(this._handle, child._handle);
    return child;
  }
  getContext(type: string): GeckoGPUCanvasContext | null {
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
// Injected Browser Globals (`document`, `navigator`, `window`, `console`, rAF)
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
  log(...args: any[]): void {
    cConsoleLog(0, formatArgs(args));
  },
  info(...args: any[]): void {
    cConsoleLog(0, formatArgs(args));
  },
  debug(...args: any[]): void {
    cConsoleLog(0, formatArgs(args));
  },
  warn(...args: any[]): void {
    cConsoleLog(1, formatArgs(args));
  },
  error(...args: any[]): void {
    cConsoleLog(2, formatArgs(args));
  },
};

export const performance = {
  now(): number {
    return cPerformanceNow();
  },
};

export const document = {
  get readyState(): string {
    return cDocumentGetReadyState();
  },
  get hidden(): boolean {
    return cDocumentIsHidden() !== 0;
  },
  get body(): GeckoElement {
    const h = cDocumentGetBody();
    return wrapElement(h, 'body')!;
  },
  createElement(tag: string): GeckoElement {
    const h = cDocumentCreateElement(tag);
    return wrapElement(h, tag)!;
  },
  getElementById(id: string): GeckoElement | null {
    const h = cDocumentGetElementById(id);
    return wrapElement(h);
  },
  querySelector(selector: string): GeckoElement | null {
    const h = cDocumentQuerySelector(selector);
    return wrapElement(h);
  },
};

export const navigator = {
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
    pendingCallbacks.delete(cbId);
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
    pendingCallbacks.delete(cbId);
    timerIdToCbId.delete(timerId);
  }
  cClearTimeout(timerId);
}

export const window = {
  document,
  navigator,
  console,
  performance,
  requestAnimationFrame,
  cancelAnimationFrame,
  setTimeout,
  clearTimeout,
  get devicePixelRatio(): number {
    return cGetDevicePixelRatio();
  },
};
