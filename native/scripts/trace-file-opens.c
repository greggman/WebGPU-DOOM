/*
 * Lightweight macOS DYLD_INSERT_LIBRARIES interposer for tracing exact runtime
 * file opens & dynamic library loads inside Nightly.app (Contents/Resources,
 * dylibs, omni.ja, chrome/browser assets) across parent, content, and GPU
 * processes without requiring root/dtrace/SIP changes.
 *
 * Uses a lock-guarded fixed-size FNV-1a hash table per process so each unique
 * path is emitted at most once, and writes to stderr (which is already open in
 * sandboxed macOS child processes!) with a `[fs-trace]` prefix.
 *
 * Build:
 *   clang -shared -fPIC -O2 native/scripts/trace-file-opens.c -o /tmp/gecko-cov/libtrace_opens.dylib
 */

#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define HASH_SLOTS 32768u
#define HASH_MASK (HASH_SLOTS - 1u)

static pthread_mutex_t g_lock = PTHREAD_MUTEX_INITIALIZER;
static uint64_t g_seen[HASH_SLOTS];
static int g_init_done = 0;
static const char* g_prefix = NULL;
static size_t g_prefix_len = 0;
static int g_log_fd = STDERR_FILENO;
static __thread int g_in_hook = 0;

static uint64_t fnv1a_64(const char* s) {
  uint64_t h = 14695981039346656037ULL;
  for (const unsigned char* p = (const unsigned char*)s; *p; ++p) {
    h ^= (uint64_t)(*p);
    h *= 1099511628211ULL;
  }
  return h ? h : 1ULL;
}

static int seen_insert_locked(uint64_t h) {
  uint32_t idx = (uint32_t)(h & HASH_MASK);
  for (uint32_t probe = 0; probe < 128; ++probe) {
    uint64_t cur = g_seen[idx];
    if (cur == h) return 1; /* already seen */
    if (cur == 0) {
      g_seen[idx] = h;
      return 0; /* newly inserted */
    }
    idx = (idx + 1u) & HASH_MASK;
  }
  return 0;
}

static void trace_init_locked(void) {
  if (g_init_done) return;
  g_init_done = 1;
  g_prefix = getenv("WEBGPU_DOOM_FS_TRACE_PREFIX");
  if (g_prefix) g_prefix_len = strlen(g_prefix);
  const char* dir = getenv("WEBGPU_DOOM_FS_TRACE_DIR");
  const char* use_stderr = getenv("WEBGPU_DOOM_FS_TRACE_STDERR");
  if (dir && dir[0] && (!use_stderr || use_stderr[0] == '0')) {
    char path[PATH_MAX];
    int n = snprintf(path, sizeof(path), "%s/fs-%d.log", dir, (int)getpid());
    if (n > 0 && (size_t)n < sizeof(path)) {
      int fd = open(path, O_CREAT | O_WRONLY | O_APPEND, 0644);
      if (fd >= 0) {
        g_log_fd = fd;
        return;
      }
    }
  }
  g_log_fd = STDERR_FILENO;
}

static int path_matches(const char* path) {
  if (g_prefix_len > 0 && strncmp(path, g_prefix, g_prefix_len) == 0) return 1;
  if (strstr(path, ".app/Contents/") != NULL) return 1;
  if (strstr(path, "mozilla-firefox+firefox") != NULL) return 1;
  if (strstr(path, ".dylib") != NULL) return 1;
  if (strstr(path, "omni.ja") != NULL) return 1;
  return 0;
}

static void record_path(const char* op, const char* path) {
  if (!path || !path[0] || g_in_hook) return;
  g_in_hook = 1;
  int saved_errno = errno;

  pthread_mutex_lock(&g_lock);
  if (!g_init_done) trace_init_locked();
  int match = path_matches(path);
  int emit = 0;
  int fd = g_log_fd;
  if (match) {
    uint64_t h = fnv1a_64(path) ^ (uint64_t)(unsigned char)op[0];
    emit = !seen_insert_locked(h);
  }
  pthread_mutex_unlock(&g_lock);

  if (emit && fd >= 0) {
    char resolved[PATH_MAX];
    const char* rp = realpath(path, resolved);
    char buf[PATH_MAX * 2 + 64];
    int n;
    if (rp && strcmp(rp, path) != 0) {
      n = snprintf(buf, sizeof(buf), "[fs-trace]\t%d\t%s\t%s\t->\t%s\n",
                   (int)getpid(), op, path, rp);
    } else {
      n = snprintf(buf, sizeof(buf), "[fs-trace]\t%d\t%s\t%s\n",
                   (int)getpid(), op, path);
    }
    if (n > 0) {
      size_t wlen = (size_t)n < sizeof(buf) ? (size_t)n : sizeof(buf) - 1;
      ssize_t unused = write(fd, buf, wlen);
      (void)unused;
    }
  }

  errno = saved_errno;
  g_in_hook = 0;
}

static int my_open(const char* path, int oflag, ...) {
  mode_t mode = 0;
  if (oflag & O_CREAT) {
    va_list ap;
    va_start(ap, oflag);
    mode = (mode_t)va_arg(ap, int);
    va_end(ap);
  }
  int fd = open(path, oflag, mode);
  if (fd >= 0) record_path("open", path);
  return fd;
}

static int my_openat(int dirfd, const char* path, int oflag, ...) {
  mode_t mode = 0;
  if (oflag & O_CREAT) {
    va_list ap;
    va_start(ap, oflag);
    mode = (mode_t)va_arg(ap, int);
    va_end(ap);
  }
  int fd = openat(dirfd, path, oflag, mode);
  if (fd >= 0) record_path("openat", path);
  return fd;
}

static FILE* my_fopen(const char* path, const char* mode) {
  FILE* f = fopen(path, mode);
  if (f) record_path("fopen", path);
  return f;
}

static void* my_dlopen(const char* path, int mode) {
  void* h = dlopen(path, mode);
  if (h && path) record_path("dlopen", path);
  return h;
}

struct interpose_entry {
  const void* replacement;
  const void* replacee;
};

__attribute__((used))
static const struct interpose_entry g_interposers[]
    __attribute__((section("__DATA,__interpose"))) = {
        {(const void*)my_open, (const void*)open},
        {(const void*)my_openat, (const void*)openat},
        {(const void*)my_fopen, (const void*)fopen},
        {(const void*)my_dlopen, (const void*)dlopen},
};
