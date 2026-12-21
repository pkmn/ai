// /opt/arena/bin/limit.c
// Compile on macOS: clang -O2 -Wall -Wextra -framework IOKit -framework CoreFoundation -o /opt/arena/bin/limit arena/bin/limit.c
//
// Runs strictly as `root` via sudoers on the Mac mini (intentionally fail-closed exit 126 with no
// unprivileged dev/test mode) so `proc_pid_rusage(RUSAGE_INFO_V4)` can measure and enforce the
// 14 GiB XNU `ri_phys_footprint` cap across every process owned by `p1`/`p2`, while the forked
// child clears `PRIO_DARWIN_BG`, drops privileges directly to `p1`/`p2` via `initgroups` +
// `setgid` + `setuid`, scrubs `environ`, and `execvp`s `sandbox-exec` without an intermediate
// `sudo` or `env` wrapper.
#include <CoreFoundation/CoreFoundation.h>
#include <IOKit/IOKitLib.h>
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <libproc.h>
#include <mach/mach_time.h>
#include <pwd.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/sysctl.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

#define MAX_FOOTPRINT_BYTES (14ULL * 1024ULL * 1024ULL * 1024ULL) // 14 GiB
#define MAX_PROCS           256
#define MAX_NOFILE          1024
#define POLL_INTERVAL_US    50000 // 50 ms

static volatile pid_t child_pgid = 0;
static volatile sig_atomic_t terminate_requested = 0;

static void forward_signal(int sig) {
  terminate_requested = sig;
  if (child_pgid > 0) {
    kill(-child_pgid, sig);
  }
}

static mach_timebase_info_data_t timebase_info = {0, 0};

static uint64_t mach_ticks_to_millis(uint64_t ticks) {
  if (timebase_info.denom == 0) {
    mach_timebase_info(&timebase_info);
  }
  if (timebase_info.denom == 0) return 0;
  __uint128_t nanos = ((__uint128_t)ticks * (__uint128_t)timebase_info.numer) /
                      (__uint128_t)timebase_info.denom;
  return (uint64_t)(nanos / 1000000ULL);
}

static uint64_t rusage_cpu_millis(const struct rusage *ru) {
  uint64_t user_ms = (uint64_t)ru->ru_utime.tv_sec * 1000ULL +
                     (uint64_t)ru->ru_utime.tv_usec / 1000ULL;
  uint64_t sys_ms = (uint64_t)ru->ru_stime.tv_sec * 1000ULL +
                    (uint64_t)ru->ru_stime.tv_usec / 1000ULL;
  return user_ms + sys_ms;
}

// Track peak `accumulatedGPUTime` (ns) per IORegistry `AGXDeviceUserClient` entry ID so closed
// clients or exited helper subprocesses never cause the slot's cumulative GPU total to drop.
// Entries absent from a complete scan are folded into `closed_gpu_ns` and compacted so agents
// spawning many sequential GPU clients over a long match never exhaust `MAX_GPU_CLIENTS`.
#define MAX_GPU_CLIENTS 256

typedef struct {
  uint64_t entry_id;
  uint64_t peak_ns;
  uint8_t seen;
} gpu_client_entry;

static gpu_client_entry gpu_clients[MAX_GPU_CLIENTS];
static size_t gpu_client_count = 0;
static uint64_t closed_gpu_ns = 0;

static void record_gpu_client_ns(uint64_t entry_id, uint64_t ns) {
  if (ns == 0) return;
  for (size_t i = 0; i < gpu_client_count; i++) {
    if (gpu_clients[i].entry_id == entry_id) {
      if (ns > gpu_clients[i].peak_ns) gpu_clients[i].peak_ns = ns;
      gpu_clients[i].seen = 1;
      return;
    }
  }
  if (gpu_client_count < MAX_GPU_CLIENTS) {
    gpu_clients[gpu_client_count].entry_id = entry_id;
    gpu_clients[gpu_client_count].peak_ns = ns;
    gpu_clients[gpu_client_count].seen = 1;
    gpu_client_count++;
  }
}

static uint64_t total_tracked_gpu_millis(void) {
  uint64_t total_ns = closed_gpu_ns;
  for (size_t i = 0; i < gpu_client_count; i++) {
    total_ns += gpu_clients[i].peak_ns;
  }
  return total_ns / 1000000ULL;
}

static int pid_in_kinfo(pid_t pid, const struct kinfo_proc *procs, size_t count, pid_t self_pid) {
  if (pid <= 0 || pid == self_pid) return 0;
  for (size_t i = 0; i < count; i++) {
    if (procs[i].kp_proc.p_pid == pid) return 1;
  }
  return 0;
}

static uint64_t read_client_gpu_ns(io_registry_entry_t child) {
  CFTypeRef usage_ref =
      IORegistryEntryCreateCFProperty(child, CFSTR("AppUsage"), kCFAllocatorDefault, 0);
  if (!usage_ref) return 0;
  uint64_t total_ns = 0;
  if (CFGetTypeID(usage_ref) == CFArrayGetTypeID()) {
    CFArrayRef arr = (CFArrayRef)usage_ref;
    CFIndex n = CFArrayGetCount(arr);
    for (CFIndex i = 0; i < n; i++) {
      CFTypeRef item = CFArrayGetValueAtIndex(arr, i);
      if (!item || CFGetTypeID(item) != CFDictionaryGetTypeID()) continue;
      CFTypeRef gpu_ref = CFDictionaryGetValue((CFDictionaryRef)item, CFSTR("accumulatedGPUTime"));
      if (!gpu_ref || CFGetTypeID(gpu_ref) != CFNumberGetTypeID()) continue;
      int64_t ns = 0;
      if (CFNumberGetValue((CFNumberRef)gpu_ref, kCFNumberSInt64Type, &ns) && ns > 0) {
        total_ns += (uint64_t)ns;
      }
    }
  }
  CFRelease(usage_ref);
  return total_ns;
}

// `AGXDeviceUserClient` entries are `!registered` in IORegistry, so match registered
// `IOAccelerator` parents and walk their child iterators (the same source Activity Monitor uses).
static uint64_t sum_uid_gpu_millis(const struct kinfo_proc *procs, size_t count, pid_t self_pid) {
  if (count == 0) return total_tracked_gpu_millis();
  CFMutableDictionaryRef matching = IOServiceMatching("IOAccelerator");
  if (!matching) return total_tracked_gpu_millis();
  io_iterator_t accel_iter = IO_OBJECT_NULL;
  if (IOServiceGetMatchingServices(kIOMainPortDefault, matching, &accel_iter) != KERN_SUCCESS) {
    return total_tracked_gpu_millis();
  }
  for (size_t i = 0; i < gpu_client_count; i++) {
    gpu_clients[i].seen = 0;
  }
  int walk_complete = 1;
  io_registry_entry_t accel = IO_OBJECT_NULL;
  while ((accel = IOIteratorNext(accel_iter)) != IO_OBJECT_NULL) {
    io_iterator_t child_iter = IO_OBJECT_NULL;
    if (IORegistryEntryGetChildIterator(accel, kIOServicePlane, &child_iter) == KERN_SUCCESS) {
      io_registry_entry_t child = IO_OBJECT_NULL;
      while ((child = IOIteratorNext(child_iter)) != IO_OBJECT_NULL) {
        CFTypeRef creator_ref = IORegistryEntryCreateCFProperty(
            child, CFSTR("IOUserClientCreator"), kCFAllocatorDefault, 0);
        if (creator_ref) {
          if (CFGetTypeID(creator_ref) == CFStringGetTypeID()) {
            char creator[128];
            long creator_pid = 0;
            if (CFStringGetCString((CFStringRef)creator_ref, creator, sizeof(creator),
                                   kCFStringEncodingUTF8) &&
                sscanf(creator, "pid %ld,", &creator_pid) == 1 &&
                creator_pid > 0 && creator_pid <= INT32_MAX &&
                pid_in_kinfo((pid_t)creator_pid, procs, count, self_pid)) {
              uint64_t client_ns = read_client_gpu_ns(child);
              if (client_ns > 0) {
                uint64_t entry_id = 0;
                if (IORegistryEntryGetRegistryEntryID(child, &entry_id) == KERN_SUCCESS) {
                  record_gpu_client_ns(entry_id, client_ns);
                }
              }
            }
          }
          CFRelease(creator_ref);
        }
        IOObjectRelease(child);
      }
      if (!IOIteratorIsValid(child_iter)) walk_complete = 0;
      IOObjectRelease(child_iter);
    } else {
      walk_complete = 0;
    }
    IOObjectRelease(accel);
  }
  if (!IOIteratorIsValid(accel_iter)) walk_complete = 0;
  IOObjectRelease(accel_iter);
  if (walk_complete) {
    size_t keep = 0;
    for (size_t i = 0; i < gpu_client_count; i++) {
      if (gpu_clients[i].seen) {
        gpu_clients[keep++] = gpu_clients[i];
      } else {
        closed_gpu_ns += gpu_clients[i].peak_ns;
      }
    }
    gpu_client_count = keep;
  }
  return total_tracked_gpu_millis();
}

static void sum_uid_usage(uid_t target_uid,
                          uint64_t *out_bytes,
                          uint64_t *out_cpu_millis,
                          uint64_t *out_gpu_millis) {
  *out_bytes = 0;
  *out_cpu_millis = 0;
  *out_gpu_millis = total_tracked_gpu_millis();
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_UID, (int)target_uid};
  size_t buf_size = 0;
  if (sysctl(mib, 4, NULL, &buf_size, NULL, 0) < 0 || buf_size == 0) {
    return;
  }

  // Allocate with headroom and retry with doubled buffer if child forks between sysctl calls
  buf_size += 16 * sizeof(struct kinfo_proc);
  struct kinfo_proc *procs = NULL;
  for (int attempt = 0; attempt < 3; attempt++) {
    procs = malloc(buf_size);
    if (!procs) return;
    size_t req_size = buf_size;
    if (sysctl(mib, 4, procs, &req_size, NULL, 0) == 0) {
      buf_size = req_size;
      break;
    }
    free(procs);
    procs = NULL;
    if (errno != ENOMEM) return;
    buf_size *= 2;
  }
  if (!procs) return;

  size_t count = buf_size / sizeof(struct kinfo_proc);
  uint64_t total_bytes = 0;
  uint64_t total_cpu_ticks = 0;
  pid_t self_pid = getpid();

  for (size_t i = 0; i < count; i++) {
    pid_t p = procs[i].kp_proc.p_pid;
    if (p <= 0 || p == self_pid) continue;

    struct rusage_info_v4 ru;
    if (proc_pid_rusage(p, RUSAGE_INFO_V4, (rusage_info_t *)&ru) == 0) {
      total_bytes += ru.ri_phys_footprint;
      // Include reaped child CPU time (`ri_child_*`) so short-lived worker subprocesses
      // spawned and waited between 50ms polls are still accounted for without double-counting
      // live children (XNU only folds child ticks into `ri_child_*` upon `wait`).
      total_cpu_ticks += ru.ri_user_time + ru.ri_system_time +
                         ru.ri_child_user_time + ru.ri_child_system_time;
    }
  }

  *out_gpu_millis = sum_uid_gpu_millis(procs, count, self_pid);
  free(procs);
  *out_bytes = total_bytes;
  *out_cpu_millis = mach_ticks_to_millis(total_cpu_ticks);
}

static void kill_all_target_procs(uid_t target_uid, pid_t child_pg) {
  if (child_pg > 0) {
    kill(-child_pg, SIGKILL);
  }

  pid_t self_pid = getpid();
  for (int pass = 0; pass < 6; pass++) {
    int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_UID, (int)target_uid};
    size_t buf_size = 0;
    if (sysctl(mib, 4, NULL, &buf_size, NULL, 0) < 0 || buf_size == 0) {
      return;
    }
    buf_size += 16 * sizeof(struct kinfo_proc);
    struct kinfo_proc *procs = NULL;
    for (int attempt = 0; attempt < 3; attempt++) {
      procs = malloc(buf_size);
      if (!procs) return;
      size_t req_size = buf_size;
      if (sysctl(mib, 4, procs, &req_size, NULL, 0) == 0) {
        buf_size = req_size;
        break;
      }
      free(procs);
      procs = NULL;
      if (errno != ENOMEM) return;
      buf_size *= 2;
    }
    if (!procs) return;

    size_t count = buf_size / sizeof(struct kinfo_proc);
    size_t alive = 0;
    for (size_t i = 0; i < count; i++) {
      pid_t p = procs[i].kp_proc.p_pid;
      if (p > 0 && p != self_pid) {
        kill(p, SIGKILL);
        alive++;
      }
    }
    free(procs);
    if (alive == 0) return;
    usleep(5000);
  }
}

static int read_state_u64(int dir_fd, const char *file_name, unsigned long long *out) {
  int fd = openat(dir_fd, file_name, O_RDONLY | O_NOFOLLOW);
  if (fd < 0) return 0;
  char buf[48];
  ssize_t n = read(fd, buf, sizeof(buf) - 1);
  close(fd);
  if (n <= 0) return 0;
  buf[n] = '\0';
  char *end = NULL;
  unsigned long long val = strtoull(buf, &end, 10);
  if (end == buf) return 0;
  *out = val;
  return 1;
}

static void write_state_u64_inner(
  const char *prefix,
  const char *slot,
  unsigned long long value,
  int monotonic_max
) {
  // Write authoritative telemetry atomically to `/opt/arena/state/peak_ram_%s`,
  // `/opt/arena/state/cpu_millis_%s`, and `/opt/arena/state/gpu_millis_%s` via
  // `O_DIRECTORY | O_NOFOLLOW`, a temp file, and `renameat` so symlink swaps fail closed and
  // `arbiter.ts` never observes an ENOENT or truncated gap.
  int dir_fd = open("/opt/arena/state", O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (dir_fd < 0) return;
  char file_name[48];
  char tmp_name[80];
  snprintf(file_name, sizeof(file_name), "%s_%s", prefix, slot);
  if (monotonic_max) {
    unsigned long long prev = 0;
    if (read_state_u64(dir_fd, file_name, &prev) && prev >= value) {
      close(dir_fd);
      return;
    }
  }
  snprintf(tmp_name, sizeof(tmp_name), "%s_%s.tmp.%ld", prefix, slot, (long)getpid());
  (void)unlinkat(dir_fd, tmp_name, 0);
  int fd = openat(dir_fd, tmp_name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0644);
  if (fd < 0) {
    close(dir_fd);
    return;
  }
  (void)fchmod(fd, 0644);
  char buf[32];
  int len = snprintf(buf, sizeof(buf), "%llu\n", value);
  int ok = 0;
  if (len > 0) {
    ssize_t written = write(fd, buf, (size_t)len);
    ok = (written == (ssize_t)len);
  }
  close(fd);
  if (!ok || renameat(dir_fd, tmp_name, dir_fd, file_name) != 0) {
    (void)unlinkat(dir_fd, tmp_name, 0);
  }
  close(dir_fd);
}

static void write_state_u64(const char *prefix, const char *slot, unsigned long long value) {
  write_state_u64_inner(prefix, slot, value, 0);
}

static void write_state_u64_max(const char *prefix, const char *slot, unsigned long long value) {
  write_state_u64_inner(prefix, slot, value, 1);
}

static void clear_state_file(const char *prefix, const char *slot) {
  int dir_fd = open("/opt/arena/state", O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (dir_fd < 0) return;
  char file_name[48];
  snprintf(file_name, sizeof(file_name), "%s_%s", prefix, slot);
  (void)unlinkat(dir_fd, file_name, 0);
  close(dir_fd);
}

static int slot_launcher_alive(const char *slot) {
  int dir_fd = open("/opt/arena/state", O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (dir_fd < 0) return 0;
  char file_name[48];
  snprintf(file_name, sizeof(file_name), "limit_pid_%s", slot);
  unsigned long long raw_pid = 0;
  int found = read_state_u64(dir_fd, file_name, &raw_pid);
  close(dir_fd);
  if (!found || raw_pid == 0 || raw_pid > (unsigned long long)INT32_MAX) return 0;
  pid_t launcher_pid = (pid_t)raw_pid;
  if (kill(launcher_pid, 0) != 0) return 0;
  char path[PROC_PIDPATHINFO_MAXSIZE];
  int path_len = proc_pidpath(launcher_pid, path, (uint32_t)sizeof(path));
  if (path_len <= 0) return 0;
  if ((size_t)path_len >= sizeof(path)) path_len = (int)sizeof(path) - 1;
  path[path_len] = '\0';
  return strcmp(path, "/opt/arena/bin/limit") == 0;
}

static void write_peak_ram(const char *slot, uint64_t peak_bytes) {
  unsigned long long mib = (unsigned long long)((peak_bytes + (1024ULL * 1024ULL - 1ULL)) /
                                                (1024ULL * 1024ULL));
  write_state_u64_max("peak_ram", slot, mib);
}

static void write_cpu_millis(const char *slot, uint64_t cpu_millis) {
  write_state_u64_max("cpu_millis", slot, (unsigned long long)cpu_millis);
}

static void write_gpu_millis(const char *slot, uint64_t gpu_millis) {
  write_state_u64_max("gpu_millis", slot, (unsigned long long)gpu_millis);
}

static int is_apple_xpc_helper(pid_t ppid, const char *path) {
  if (ppid != 1 || !path) return 0;
  return strcmp(path, "/usr/sbin/distnoted") == 0 ||
         strcmp(path, "/usr/sbin/cfprefsd") == 0 ||
         strncmp(path, "/usr/libexec/", 13) == 0 ||
         strncmp(path, "/System/Library/", 16) == 0;
}

typedef struct {
  pid_t pid;
  char state;
} slot_proc_entry;

static int cmp_slot_proc(const void *a, const void *b) {
  const slot_proc_entry *pa = (const slot_proc_entry *)a;
  const slot_proc_entry *pb = (const slot_proc_entry *)b;
  if (pa->pid != pb->pid) return pa->pid < pb->pid ? -1 : 1;
  return (int)pa->state - (int)pb->state;
}

static char proc_state_char(char p_stat) {
  switch (p_stat) {
    case SSTOP: return 'T';
    case SZOMB: return 'Z';
    case SRUN: return 'R';
    case SSLEEP: return 'S';
    case SIDL: return 'I';
    default: return '?';
  }
}

static int list_non_xpc_uid_procs(
  uid_t target_uid,
  slot_proc_entry **out_entries,
  size_t *out_count
) {
  *out_entries = NULL;
  *out_count = 0;
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_UID, (int)target_uid};
  size_t buf_size = 0;
  if (sysctl(mib, 4, NULL, &buf_size, NULL, 0) < 0) return -1;
  if (buf_size == 0) return 0;

  buf_size += 16 * sizeof(struct kinfo_proc);
  struct kinfo_proc *procs = NULL;
  for (int attempt = 0; attempt < 3; attempt++) {
    procs = malloc(buf_size);
    if (!procs) return -1;
    size_t req_size = buf_size;
    if (sysctl(mib, 4, procs, &req_size, NULL, 0) == 0) {
      buf_size = req_size;
      break;
    }
    int saved_errno = errno;
    free(procs);
    procs = NULL;
    if (saved_errno != ENOMEM) {
      errno = saved_errno;
      return -1;
    }
    buf_size *= 2;
  }
  if (!procs) return -1;

  size_t count = buf_size / sizeof(struct kinfo_proc);
  slot_proc_entry *entries = count > 0 ? calloc(count, sizeof(slot_proc_entry)) : NULL;
  if (count > 0 && !entries) {
    free(procs);
    return -1;
  }
  size_t kept = 0;
  pid_t self_pid = getpid();
  for (size_t i = 0; i < count; i++) {
    pid_t p = procs[i].kp_proc.p_pid;
    if (p <= 0 || p == self_pid) continue;
    pid_t ppid = procs[i].kp_eproc.e_ppid;
    char path[PROC_PIDPATHINFO_MAXSIZE];
    int path_len = proc_pidpath(p, path, (uint32_t)sizeof(path));
    if (path_len > 0) {
      if ((size_t)path_len >= sizeof(path)) path_len = (int)sizeof(path) - 1;
      path[path_len] = '\0';
      if (is_apple_xpc_helper(ppid, path)) continue;
    }
    entries[kept].pid = p;
    entries[kept].state = proc_state_char(procs[i].kp_proc.p_stat);
    kept++;
  }
  free(procs);
  if (kept > 1) qsort(entries, kept, sizeof(slot_proc_entry), cmp_slot_proc);
  *out_entries = entries;
  *out_count = kept;
  return 0;
}

static uint64_t monotonic_millis(void) {
  return mach_ticks_to_millis(mach_absolute_time());
}

// Directly pause all non-XPC UID processes in one root invocation and synchronously flush
// `peak_ram`/`cpu_millis`/`gpu_millis` so `arbiter.ts` observes zero 50ms poll lag on turn end.
static int pause_uid_slot(const char *slot, uid_t target_uid) {
  uint64_t start_ms = monotonic_millis();
  int saw_procs = 0;
  for (int i = 0; i < 200; i++) {
    slot_proc_entry *entries = NULL;
    size_t count = 0;
    if (list_non_xpc_uid_procs(target_uid, &entries, &count) != 0) {
      fprintf(stderr, "Failed to list processes for UID %s\n", slot);
      return 1;
    }
    free(entries);
    if (count > 0) {
      saw_procs = 1;
      break;
    }
    if (!slot_launcher_alive(slot)) {
      return 0;
    }
    if (monotonic_millis() - start_ms >= 5000ULL) break;
    usleep(25000);
  }
  if (!saw_procs) {
    fprintf(stderr, "Timed out waiting for UID %s processes to start\n", slot);
    return 1;
  }

  uint64_t freeze_start_ms = monotonic_millis();
  slot_proc_entry *prev_entries = NULL;
  size_t prev_count = 0;
  int converged = 0;

  for (int i = 0; i < 80; i++) {
    slot_proc_entry *entries = NULL;
    size_t count = 0;
    if (list_non_xpc_uid_procs(target_uid, &entries, &count) != 0) {
      free(prev_entries);
      fprintf(stderr, "Failed to list processes for UID %s\n", slot);
      return 1;
    }
    if (count == 0) {
      free(entries);
      converged = 1;
      break;
    }
    int all_stopped = 1;
    for (size_t j = 0; j < count; j++) {
      if (entries[j].state != 'T' && entries[j].state != 'Z') {
        (void)kill(entries[j].pid, SIGSTOP);
        all_stopped = 0;
      }
    }
    if (all_stopped) {
      int same = prev_entries != NULL && prev_count == count;
      if (same) {
        for (size_t j = 0; j < count; j++) {
          if (prev_entries[j].pid != entries[j].pid ||
              prev_entries[j].state != entries[j].state) {
            same = 0;
            break;
          }
        }
      }
      free(prev_entries);
      prev_entries = entries;
      prev_count = count;
      if (same) {
        converged = 1;
        break;
      }
    } else {
      free(prev_entries);
      prev_entries = NULL;
      prev_count = 0;
      free(entries);
    }
    if (monotonic_millis() - freeze_start_ms >= 4000ULL) break;
    usleep(15000);
  }
  free(prev_entries);

  if (!converged) {
    fprintf(stderr, "Failed to freeze all processes for UID %s\n", slot);
    return 1;
  }

  uint64_t used = 0;
  uint64_t cpu_ms = 0;
  uint64_t gpu_ms = 0;
  sum_uid_usage(target_uid, &used, &cpu_ms, &gpu_ms);
  if (used > 0) write_peak_ram(slot, used);
  if (cpu_ms > 0) write_cpu_millis(slot, cpu_ms);
  if (gpu_ms > 0) write_gpu_millis(slot, gpu_ms);
  return 0;
}

static int resume_uid_slot(uid_t target_uid) {
  slot_proc_entry *entries = NULL;
  size_t count = 0;
  if (list_non_xpc_uid_procs(target_uid, &entries, &count) != 0) return 1;
  for (size_t i = 0; i < count; i++) {
    if (entries[i].state != 'Z') {
      (void)kill(entries[i].pid, SIGCONT);
    }
  }
  free(entries);
  return 0;
}

// List UID processes using immutable kernel `proc_pidpath()` rather than `ps -o comm=`
// (which reports mutable `argv[0]` on macOS) so agents cannot spoof Apple XPC helper paths.
static int print_uid_procs(uid_t target_uid) {
  int mib[4] = {CTL_KERN, KERN_PROC, KERN_PROC_UID, (int)target_uid};
  size_t buf_size = 0;
  if (sysctl(mib, 4, NULL, &buf_size, NULL, 0) < 0) {
    perror("sysctl KERN_PROC_UID size");
    return 1;
  }
  if (buf_size == 0) {
    return 0;
  }

  buf_size += 16 * sizeof(struct kinfo_proc);
  struct kinfo_proc *procs = NULL;
  for (int attempt = 0; attempt < 3; attempt++) {
    procs = malloc(buf_size);
    if (!procs) {
      fprintf(stderr, "Out of memory listing processes\n");
      return 1;
    }
    size_t req_size = buf_size;
    if (sysctl(mib, 4, procs, &req_size, NULL, 0) == 0) {
      buf_size = req_size;
      break;
    }
    int saved_errno = errno;
    free(procs);
    procs = NULL;
    if (saved_errno != ENOMEM) {
      errno = saved_errno;
      perror("sysctl KERN_PROC_UID");
      return 1;
    }
    buf_size *= 2;
  }
  if (!procs) {
    fprintf(stderr, "Failed to size process table for UID %u\n", (unsigned)target_uid);
    return 1;
  }

  size_t count = buf_size / sizeof(struct kinfo_proc);
  pid_t self_pid = getpid();
  for (size_t i = 0; i < count; i++) {
    pid_t p = procs[i].kp_proc.p_pid;
    if (p <= 0 || p == self_pid) continue;
    pid_t ppid = procs[i].kp_eproc.e_ppid;
    char st = proc_state_char(procs[i].kp_proc.p_stat);
    char path[PROC_PIDPATHINFO_MAXSIZE];
    int path_len = proc_pidpath(p, path, (uint32_t)sizeof(path));
    if (path_len > 0) {
      if ((size_t)path_len >= sizeof(path)) path_len = (int)sizeof(path) - 1;
      path[path_len] = '\0';
      for (int j = 0; j < path_len; j++) {
        if ((unsigned char)path[j] < 0x20 || path[j] == 0x7f) {
          path[j] = '?';
        }
      }
    }
    printf("%d %d %c %s\n", (int)p, (int)ppid, st, path_len > 0 ? path : "-");
  }

  free(procs);
  return 0;
}

int main(int argc, char **argv) {
  // Fail closed before `fork()`: require root, dedicated slot `p1`/`p2` (UID >= 500), and
  // `/usr/bin/sandbox-exec -f /opt/arena/etc/sandbox.sb`.
  if (geteuid() != 0) {
    fprintf(stderr, "limit must run as root via sudoers\n");
    return 126;
  }
  if (
    argc == 3 &&
    (strcmp(argv[1], "--procs") == 0 ||
      strcmp(argv[1], "--pause") == 0 ||
      strcmp(argv[1], "--resume") == 0)
  ) {
    const char *slot = argv[2];
    if (strcmp(slot, "p1") != 0 && strcmp(slot, "p2") != 0) {
      fprintf(stderr, "Invalid slot: %s\n", slot);
      return 126;
    }
    struct passwd *target_pw = getpwnam(slot);
    if (target_pw == NULL || target_pw->pw_uid < 500) {
      fprintf(stderr, "Failed to resolve unprivileged slot user: %s\n", slot);
      return 126;
    }
    if (strcmp(argv[1], "--pause") == 0) {
      return pause_uid_slot(slot, target_pw->pw_uid);
    }
    if (strcmp(argv[1], "--resume") == 0) {
      return resume_uid_slot(target_pw->pw_uid);
    }
    return print_uid_procs(target_pw->pw_uid);
  }
  if (argc < 6 || (strcmp(argv[1], "p1") != 0 && strcmp(argv[1], "p2") != 0)) {
    fprintf(
      stderr,
      "Usage: %s <p1|p2> /usr/bin/sandbox-exec -f /opt/arena/etc/sandbox.sb <args...>\n",
      argv[0]
    );
    return 126;
  }
  const char *slot = argv[1];
  struct passwd *target_pw = getpwnam(slot);
  if (target_pw == NULL || target_pw->pw_uid < 500) {
    fprintf(stderr, "Failed to resolve unprivileged slot user: %s\n", slot);
    return 126;
  }
  if (strcmp(argv[2], "/usr/bin/sandbox-exec") != 0 ||
      strcmp(argv[3], "-f") != 0 ||
      strcmp(argv[4], "/opt/arena/etc/sandbox.sb") != 0) {
    fprintf(stderr, "limit must execute /usr/bin/sandbox-exec -f /opt/arena/etc/sandbox.sb\n");
    return 126;
  }

  uid_t target_uid = target_pw->pw_uid;

  // Clear LaunchDaemon background QoS (`PRIO_DARWIN_BG` / `IOPOL_THROTTLE`) so agents get full
  // M-series P-core scheduling rather than E-core background throttling.
  (void)setpriority(PRIO_DARWIN_PROCESS, 0, 0);
  (void)setiopolicy_np(IOPOL_TYPE_DISK, IOPOL_SCOPE_PROCESS, IOPOL_DEFAULT);

  signal(SIGINT, forward_signal);
  signal(SIGTERM, forward_signal);
  signal(SIGHUP, forward_signal);

  pid_t pid = fork();
  if (pid < 0) {
    perror("fork");
    return 1;
  }

  if (pid == 0) {
    setpgid(0, 0);
    (void)setpriority(PRIO_DARWIN_PROCESS, 0, 0);
    (void)setiopolicy_np(IOPOL_TYPE_DISK, IOPOL_SCOPE_PROCESS, IOPOL_DEFAULT);

    char scratch[64];
    snprintf(scratch, sizeof(scratch), "/Volumes/%c%c/scratch", slot[0] - 32, slot[1]);

    if (initgroups(target_pw->pw_name, target_pw->pw_gid) != 0 ||
        setgid(target_pw->pw_gid) != 0 ||
        setuid(target_pw->pw_uid) != 0 ||
        getuid() != target_pw->pw_uid ||
        geteuid() != target_pw->pw_uid ||
        setuid(0) == 0) {
      perror("privilege drop failed");
      _exit(126);
    }

    struct rlimit rl_nproc = {MAX_PROCS, MAX_PROCS};
    struct rlimit rl_nofile = {MAX_NOFILE, MAX_NOFILE};
    struct rlimit rl_core = {0, 0};
    if (setrlimit(RLIMIT_NPROC, &rl_nproc) != 0 ||
        setrlimit(RLIMIT_NOFILE, &rl_nofile) != 0 ||
        setrlimit(RLIMIT_CORE, &rl_core) != 0 ||
        chdir(scratch) != 0) {
      perror("sandbox resource/workdir setup failed");
      _exit(126);
    }

    static char *empty_env[] = {NULL};
    environ = empty_env;
    setenv("HOME", scratch, 1);
    setenv("TMPDIR", scratch, 1);
    setenv("XDG_CACHE_HOME", scratch, 1);
    setenv("PKMN_STATS_DIR", "/opt/arena/stats", 1);
    setenv("PATH", "/opt/homebrew/bin:/usr/bin:/bin", 1);
    setenv("LANG", "C.UTF-8", 1);
    setenv("PYTHONHASHSEED", "0", 1);
    setenv("OMP_NUM_THREADS", "10", 1);
    setenv("MKL_NUM_THREADS", "10", 1);
    setenv("TORCH_NUM_THREADS", "10", 1);
    setenv("RAYON_NUM_THREADS", "10", 1);
    setenv("ARENA_MEMORY_LIMIT_MB", "14336", 1);

    execvp(argv[2], &argv[2]);
    perror("execvp");
    _exit(127);
  }

  child_pgid = pid;
  setpgid(pid, pid);
  write_state_u64("limit_pid", slot, (unsigned long long)getpid());
  uint64_t peak_bytes = 0;
  uint64_t last_written_mib = 0;
  uint64_t peak_cpu_millis = 0;
  uint64_t last_written_cpu = 0;
  uint64_t peak_gpu_millis = 0;
  uint64_t last_written_gpu = 0;

  while (1) {
    if (terminate_requested) {
      kill_all_target_procs(target_uid, child_pgid);
    }

    int status = 0;
    struct rusage child_ru;
    memset(&child_ru, 0, sizeof(child_ru));
    pid_t w = wait4(pid, &status, terminate_requested ? 0 : WNOHANG, &child_ru);
    if (w < 0) {
      if (errno == EINTR) continue;
      kill_all_target_procs(target_uid, child_pgid);
      clear_state_file("limit_pid", slot);
      write_peak_ram(slot, peak_bytes);
      write_cpu_millis(slot, peak_cpu_millis);
      if (peak_gpu_millis > 0) write_gpu_millis(slot, peak_gpu_millis);
      return 1;
    }
    if (w == pid) {
      if (child_ru.ru_maxrss > 0 && (uint64_t)child_ru.ru_maxrss > peak_bytes) {
        peak_bytes = (uint64_t)child_ru.ru_maxrss;
      }
      uint64_t exit_cpu = rusage_cpu_millis(&child_ru);
      if (exit_cpu > peak_cpu_millis) peak_cpu_millis = exit_cpu;
      kill_all_target_procs(target_uid, child_pgid);
      clear_state_file("limit_pid", slot);
      write_peak_ram(slot, peak_bytes);
      write_cpu_millis(slot, peak_cpu_millis);
      if (peak_gpu_millis > 0) write_gpu_millis(slot, peak_gpu_millis);
      if (WIFEXITED(status)) return WEXITSTATUS(status);
      if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
      return 1;
    }

    uint64_t used = 0;
    uint64_t cpu_ms = 0;
    uint64_t gpu_ms = 0;
    sum_uid_usage(target_uid, &used, &cpu_ms, &gpu_ms);
    if (used > peak_bytes) {
      peak_bytes = used;
      uint64_t current_mib = (peak_bytes + (1024ULL * 1024ULL - 1ULL)) / (1024ULL * 1024ULL);
      if (current_mib > last_written_mib) {
        last_written_mib = current_mib;
        write_peak_ram(slot, peak_bytes);
      }
    }
    if (cpu_ms > peak_cpu_millis) {
      peak_cpu_millis = cpu_ms;
      if (peak_cpu_millis >= last_written_cpu + 50) {
        last_written_cpu = peak_cpu_millis;
        write_cpu_millis(slot, peak_cpu_millis);
      }
    }
    if (gpu_ms > peak_gpu_millis) {
      peak_gpu_millis = gpu_ms;
      if (last_written_gpu == 0 || peak_gpu_millis >= last_written_gpu + 50) {
        last_written_gpu = peak_gpu_millis;
        write_gpu_millis(slot, peak_gpu_millis);
      }
    }
    if (used > MAX_FOOTPRINT_BYTES) {
      fprintf(stderr,
              "ARENA_OOM: UID %u exceeded 14 GiB physical footprint (%llu bytes)\n",
              (unsigned)target_uid, (unsigned long long)used);
      kill_all_target_procs(target_uid, child_pgid);
      struct rusage oom_ru;
      memset(&oom_ru, 0, sizeof(oom_ru));
      if (wait4(pid, NULL, 0, &oom_ru) == pid) {
        if (oom_ru.ru_maxrss > 0 && (uint64_t)oom_ru.ru_maxrss > peak_bytes) {
          peak_bytes = (uint64_t)oom_ru.ru_maxrss;
        }
        uint64_t oom_cpu = rusage_cpu_millis(&oom_ru);
        if (oom_cpu > peak_cpu_millis) peak_cpu_millis = oom_cpu;
      }
      write_peak_ram(slot, peak_bytes);
      write_cpu_millis(slot, peak_cpu_millis);
      if (peak_gpu_millis > 0) write_gpu_millis(slot, peak_gpu_millis);
      clear_state_file("limit_pid", slot);
      return 137; // Standard SIGKILL / OOM exit code (128 + 9)
    }

    usleep(POLL_INTERVAL_US);
  }
}
