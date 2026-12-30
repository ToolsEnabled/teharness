/*
 * TEHarness MicroVM Guest Portal Daemon (PID 1 after /init module load)
 *
 * Security model:
 *  - Runs strictly inside an isolated KVM guest with zero host network (-nic none).
 *  - Phase 1 (one-shot): reads a 32-byte (64-hex) LUKS2 key over virtio-serial
 *    channel 0 (/dev/vport0p1, ai.toolsenabled.unlock.0), unlocks /dev/vda inside
 *    the guest kernel via dm-crypt, zeroizes all key memory, mounts ext4 at
 *    /workspace (formatting on first boot), and permanently closes & unlinks
 *    /dev/vport0p1. Plaintext never touches the host filesystem.
 *  - Phase 2 (persistent): serves line-delimited base64 JSON-RPC over virtio-serial
 *    channel 1 (/dev/vport0p2, ai.toolsenabled.portal.0) strictly confined to
 *    /workspace: ping, status, list, read, write, delete, exec, shutdown.
 *  - Clean shutdown: sync -> umount /workspace -> cryptsetup close ws_crypt ->
 *    reboot(LINUX_REBOOT_CMD_POWER_OFF).
 */
#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/reboot.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/reboot.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/types.h>
#include <sys/utsname.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define WORKSPACE_ROOT "/workspace"
#define UNLOCK_PORT_NAME "ai.toolsenabled.unlock.0"
#define PORTAL_PORT_NAME "ai.toolsenabled.portal.0"
#define MAX_LINE_BYTES (8 * 1024 * 1024)
#define MAX_FILE_BYTES (4 * 1024 * 1024)
#define MAX_EXEC_OUTPUT (512 * 1024)

static struct timespec g_boot_ts;
static char g_unlock_dev[PATH_MAX] = "";
static char g_portal_dev[PATH_MAX] = "";

static int find_virtio_port(const char *wanted_name, char *out_dev, size_t out_cap) {
    DIR *d = opendir("/sys/class/virtio-ports");
    if (!d) return -1;
    struct dirent *ent;
    int found = -1;
    while ((ent = readdir(d)) != NULL) {
        if (ent->d_name[0] == '.') continue;
        char name_path[PATH_MAX];
        snprintf(name_path, sizeof(name_path), "/sys/class/virtio-ports/%s/name", ent->d_name);
        FILE *f = fopen(name_path, "r");
        if (!f) continue;
        char buf[256] = "";
        if (fgets(buf, sizeof(buf), f)) {
            buf[strcspn(buf, "\r\n")] = '\0';
            if (strcmp(buf, wanted_name) == 0) {
                snprintf(out_dev, out_cap, "/dev/%s", ent->d_name);
                found = 0;
            }
        }
        fclose(f);
        if (found == 0) break;
    }
    closedir(d);
    return found;
}

static void safe_bzero(void *ptr, size_t len) {
    if (!ptr || len == 0) return;
#if defined(__GLIBC__) && (__GLIBC__ > 2 || (__GLIBC__ == 2 && __GLIBC_MINOR__ >= 25))
    explicit_bzero(ptr, len);
#else
    volatile unsigned char *p = (volatile unsigned char *)ptr;
    while (len--) *p++ = 0;
#endif
}

static int write_all(int fd, const void *buf, size_t len) {
    const unsigned char *p = (const unsigned char *)buf;
    size_t left = len;
    while (left > 0) {
        ssize_t n = write(fd, p, left);
        if (n < 0) {
            if (errno == EINTR) continue;
            if (errno == EAGAIN || errno == EWOULDBLOCK) {
                usleep(5000);
                continue;
            }
            return -1;
        }
        p += (size_t)n;
        left -= (size_t)n;
    }
    return 0;
}

static const char B64_ENC[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

static char *b64_encode(const unsigned char *src, size_t len) {
    size_t out_len = 4 * ((len + 2) / 3);
    char *out = (char *)malloc(out_len + 1);
    if (!out) return NULL;
    size_t i = 0, j = 0;
    while (i < len) {
        uint32_t a = i < len ? src[i++] : 0;
        uint32_t b = i < len ? src[i++] : 0;
        uint32_t c = i < len ? src[i++] : 0;
        uint32_t t = (a << 16) | (b << 8) | c;
        out[j++] = B64_ENC[(t >> 18) & 63];
        out[j++] = B64_ENC[(t >> 12) & 63];
        out[j++] = (i > len + 1) ? '=' : B64_ENC[(t >> 6) & 63];
        out[j++] = (i > len) ? '=' : B64_ENC[t & 63];
    }
    if (len % 3 == 1) {
        out[out_len - 2] = '=';
        out[out_len - 1] = '=';
    } else if (len % 3 == 2) {
        out[out_len - 1] = '=';
    }
    out[out_len] = '\0';
    return out;
}

static int b64_val(unsigned char c) {
    if (c >= 'A' && c <= 'Z') return c - 'A';
    if (c >= 'a' && c <= 'z') return c - 'a' + 26;
    if (c >= '0' && c <= '9') return c - '0' + 52;
    if (c == '+') return 62;
    if (c == '/') return 63;
    return -1;
}

static unsigned char *b64_decode(const char *src, size_t *out_len) {
    if (!src) { *out_len = 0; return (unsigned char *)calloc(1, 1); }
    size_t slen = strlen(src);
    if (slen == 0) { *out_len = 0; return (unsigned char *)calloc(1, 1); }
    unsigned char *out = (unsigned char *)malloc((slen * 3) / 4 + 4);
    if (!out) return NULL;
    size_t j = 0;
    uint32_t val = 0;
    int valb = -8;
    for (size_t i = 0; i < slen; i++) {
        unsigned char c = (unsigned char)src[i];
        if (c == '=' || isspace(c)) continue;
        int d = b64_val(c);
        if (d < 0) { free(out); return NULL; }
        val = (val << 6) | (uint32_t)d;
        valb += 6;
        if (valb >= 0) {
            out[j++] = (unsigned char)((val >> valb) & 0xFF);
            valb -= 8;
        }
    }
    out[j] = '\0';
    *out_len = j;
    return out;
}

static int hex_nibble(char c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

/* Simple flat JSON field extractors (all arbitrary payloads use base64) */
static int json_get_string(const char *json, const char *key, char *out, size_t out_cap) {
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return 0;
    p += strlen(pat);
    while (*p && (*p == ' ' || *p == '\t' || *p == ':')) p++;
    if (*p != '"') return 0;
    p++;
    size_t j = 0;
    while (*p && *p != '"') {
        if (*p == '\\' && p[1]) {
            p++;
        }
        if (j + 1 >= out_cap) return -1;
        out[j++] = *p++;
    }
    if (*p != '"') return -1;
    out[j] = '\0';
    return 1;
}

static char *json_get_string_alloc(const char *json, const char *key) {
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return NULL;
    p += strlen(pat);
    while (*p && (*p == ' ' || *p == '\t' || *p == ':')) p++;
    if (*p != '"') return NULL;
    p++;
    const char *start = p;
    while (*p && *p != '"') {
        if (*p == '\\' && p[1]) p += 2;
        else p++;
    }
    if (*p != '"') return NULL;
    size_t len = (size_t)(p - start);
    char *res = (char *)malloc(len + 1);
    if (!res) return NULL;
    size_t j = 0;
    for (size_t i = 0; i < len; i++) {
        if (start[i] == '\\' && i + 1 < len) i++;
        res[j++] = start[i];
    }
    res[j] = '\0';
    return res;
}

static long json_get_long(const char *json, const char *key, long fallback) {
    char pat[128];
    snprintf(pat, sizeof(pat), "\"%s\"", key);
    const char *p = strstr(json, pat);
    if (!p) return fallback;
    p += strlen(pat);
    while (*p && (*p == ' ' || *p == '\t' || *p == ':')) p++;
    if (!(*p == '-' || isdigit((unsigned char)*p))) return fallback;
    return strtol(p, NULL, 10);
}

static void json_escape_safe(const char *in, char *out, size_t cap) {
    size_t j = 0;
    for (size_t i = 0; in && in[i] && j + 2 < cap; i++) {
        unsigned char c = (unsigned char)in[i];
        if (c == '"' || c == '\\') {
            out[j++] = '\\';
            out[j++] = (char)c;
        } else if (c >= 0x20 && c < 0x7f) {
            out[j++] = (char)c;
        } else if (c == '\n') {
            out[j++] = '\\';
            out[j++] = 'n';
        } else {
            out[j++] = ' ';
        }
    }
    out[j] = '\0';
}

static int run_cmd_with_stdin(char *const argv[], const unsigned char *stdin_buf, size_t stdin_len) {
    int pipefd[2] = {-1, -1};
    if (stdin_buf && pipe(pipefd) < 0) return -1;
    pid_t pid = fork();
    if (pid < 0) {
        if (pipefd[0] >= 0) { close(pipefd[0]); close(pipefd[1]); }
        return -1;
    }
    if (pid == 0) {
        if (stdin_buf) {
            dup2(pipefd[0], STDIN_FILENO);
            close(pipefd[0]);
            close(pipefd[1]);
        }
        int devnull = open("/dev/null", O_WRONLY);
        if (devnull >= 0) {
            dup2(devnull, STDOUT_FILENO);
            dup2(devnull, STDERR_FILENO);
            close(devnull);
        }
        execv(argv[0], argv);
        _exit(127);
    }
    if (stdin_buf) {
        close(pipefd[0]);
        write_all(pipefd[1], stdin_buf, stdin_len);
        close(pipefd[1]);
    }
    int status = 0;
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    return WIFEXITED(status) ? WEXITSTATUS(status) : 128;
}

static int ensure_mapper_node(void) {
    struct stat st;
    if (stat("/dev/mapper/ws_crypt", &st) == 0) return 0;
    mkdir("/dev/mapper", 0755);
    char *dm_argv[] = {"/usr/sbin/dmsetup", "mknodes", NULL};
    if (access("/usr/sbin/dmsetup", X_OK) == 0) {
        run_cmd_with_stdin(dm_argv, NULL, 0);
        if (stat("/dev/mapper/ws_crypt", &st) == 0) return 0;
    }
    if (stat("/dev/dm-0", &st) == 0) {
        if (symlink("/dev/dm-0", "/dev/mapper/ws_crypt") == 0) return 0;
    }
    return -1;
}

static int mount_workspace_or_mkfs(void) {
    mkdir(WORKSPACE_ROOT, 0700);
    /* Fast path: existing clean or journal-recoverable ext4 filesystem */
    if (mount("/dev/mapper/ws_crypt", WORKSPACE_ROOT, "ext4", 0, NULL) == 0) {
        return 0;
    }

    /* Data-safety guard: probe existing filesystem signature via blkid BEFORE ever formatting.
     * blkid exits 0 if a filesystem signature exists, 2 if the block device is blank. */
    char *blkid_argv[] = {"/usr/sbin/blkid", "-o", "value", "-s", "TYPE", "/dev/mapper/ws_crypt", NULL};
    int brc = run_cmd_with_stdin(blkid_argv, NULL, 0);
    if (brc == 0) {
        /* Existing filesystem had dirty journal/errors after unclean shutdown: repair with e2fsck, NEVER reformat! */
        if (access("/usr/sbin/e2fsck", X_OK) == 0) {
            char *fsck_argv[] = {"/usr/sbin/e2fsck", "-p", "-f", "/dev/mapper/ws_crypt", NULL};
            run_cmd_with_stdin(fsck_argv, NULL, 0);
        }
        return mount("/dev/mapper/ws_crypt", WORKSPACE_ROOT, "ext4", 0, NULL) == 0 ? 0 : -1;
    }
    if (brc != 2) {
        /* Indeterminate blkid failure — fail closed rather than risking data loss */
        return -1;
    }

    /* Blank freshly formatted LUKS2 volume: initialize ext4 filesystem inside decrypted device */
    char *mkfs_argv[] = {"/usr/sbin/mke2fs", "-t", "ext4", "-F", "-q", "-L", "teworkspace", "/dev/mapper/ws_crypt", NULL};
    int rc = run_cmd_with_stdin(mkfs_argv, NULL, 0);
    if (rc != 0) return -1;
    if (mount("/dev/mapper/ws_crypt", WORKSPACE_ROOT, "ext4", 0, NULL) != 0) {
        return -1;
    }
    return 0;
}

static int phase1_luks2_unlock(void) {
    if (find_virtio_port(UNLOCK_PORT_NAME, g_unlock_dev, sizeof(g_unlock_dev)) != 0) {
        fprintf(stderr, "[te-guest] unlock virtio port %s not found\n", UNLOCK_PORT_NAME);
        return -1;
    }
    if (find_virtio_port(PORTAL_PORT_NAME, g_portal_dev, sizeof(g_portal_dev)) != 0) {
        fprintf(stderr, "[te-guest] portal virtio port %s not found\n", PORTAL_PORT_NAME);
        return -1;
    }
    fprintf(stderr, "[te-guest] virtio ports ready: unlock=%s portal=%s\n", g_unlock_dev, g_portal_dev);
    int fd = open(g_unlock_dev, O_RDWR);
    if (fd < 0) {
        fprintf(stderr, "[te-guest] open %s failed: %s\n", g_unlock_dev, strerror(errno));
        return -1;
    }

    char line[512];
    size_t pos = 0;
    int attempts = 0;

    while (attempts < 3) {
        struct pollfd pfd = { .fd = fd, .events = POLLIN };
        int pr = poll(&pfd, 1, 150);
        if (pr == 0) {
            if (pos == 0) {
                const char *ready = "READY_FOR_UNLOCK\n";
                write_all(fd, ready, strlen(ready));
            }
            continue;
        }
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        char ch;
        ssize_t n = read(fd, &ch, 1);
        if (n <= 0) {
            usleep(20000);
            continue;
        }
        if (ch == '\r') continue;
        if (ch != '\n') {
            if (pos + 1 < sizeof(line)) line[pos++] = ch;
            continue;
        }
        line[pos] = '\0';
        pos = 0;

        const char *hex = line;
        if (strncmp(hex, "UNLOCK ", 7) == 0) hex += 7;
        if (strlen(hex) != 64) {
            safe_bzero(line, sizeof(line));
            attempts++;
            const char *err = "UNLOCK_ERR:INVALID_KEY_LENGTH\n";
            write_all(fd, err, strlen(err));
            continue;
        }

        unsigned char key[32];
        mlock(key, sizeof(key));
        int bad_hex = 0;
        for (int i = 0; i < 32; i++) {
            int hi = hex_nibble(hex[i * 2]);
            int lo = hex_nibble(hex[i * 2 + 1]);
            if (hi < 0 || lo < 0) { bad_hex = 1; break; }
            key[i] = (unsigned char)((hi << 4) | lo);
        }
        safe_bzero(line, sizeof(line));
        if (bad_hex) {
            safe_bzero(key, sizeof(key));
            munlock(key, sizeof(key));
            attempts++;
            const char *err = "UNLOCK_ERR:INVALID_KEY_HEX\n";
            write_all(fd, err, strlen(err));
            continue;
        }

        char *cs_argv[] = {
            "/usr/sbin/cryptsetup", "open",
            "--type", "luks2",
            "--disable-locks",
            "/dev/vda", "ws_crypt",
            "--key-file", "-",
            NULL
        };
        int rc = run_cmd_with_stdin(cs_argv, key, sizeof(key));
        safe_bzero(key, sizeof(key));
        munlock(key, sizeof(key));

        if (rc != 0) {
            attempts++;
            char msg[128];
            snprintf(msg, sizeof(msg), "UNLOCK_ERR:CRYPTSETUP_EXIT_%d\n", rc);
            write_all(fd, msg, strlen(msg));
            continue;
        }

        if (ensure_mapper_node() != 0 || mount_workspace_or_mkfs() != 0) {
            char *close_argv[] = {"/usr/sbin/cryptsetup", "close", "--disable-locks", "ws_crypt", NULL};
            run_cmd_with_stdin(close_argv, NULL, 0);
            const char *err = "UNLOCK_ERR:MOUNT_FAILED\n";
            write_all(fd, err, strlen(err));
            close(fd);
            return -1;
        }

        const char *ok = "UNLOCK_OK\n";
        write_all(fd, ok, strlen(ok));
        usleep(50000);
        close(fd);
        /* Permanently remove unlock device node inside guest once unlocked */
        unlink(g_unlock_dev);
        return 0;
    }

    safe_bzero(line, sizeof(line));
    close(fd);
    return -1;
}

static int path_is_inside_workspace(const char *resolved) {
    size_t rlen = strlen(WORKSPACE_ROOT);
    if (strncmp(resolved, WORKSPACE_ROOT, rlen) != 0) return 0;
    return resolved[rlen] == '\0' || resolved[rlen] == '/';
}

/* Confines relative path strictly under /workspace, refusing traversal or symlink escape */
static int resolve_workspace_path(const char *rel_in, char *out_path, size_t out_cap, int must_exist) {
    if (!rel_in) rel_in = ".";
    while (*rel_in == '/') rel_in++;
    if (strstr(rel_in, "..") != NULL) {
        /* Reject any '..' component cleanly */
        const char *p = rel_in;
        while (*p) {
            const char *slash = strchr(p, '/');
            size_t seg = slash ? (size_t)(slash - p) : strlen(p);
            if (seg == 2 && p[0] == '.' && p[1] == '.') return -1;
            if (!slash) break;
            p = slash + 1;
        }
    }
    char joined[PATH_MAX];
    if (*rel_in == '\0' || strcmp(rel_in, ".") == 0) {
        snprintf(joined, sizeof(joined), "%s", WORKSPACE_ROOT);
    } else {
        if ((size_t)snprintf(joined, sizeof(joined), "%s/%s", WORKSPACE_ROOT, rel_in) >= sizeof(joined)) {
            return -1;
        }
    }
    char resolved[PATH_MAX];
    if (realpath(joined, resolved) != NULL) {
        if (!path_is_inside_workspace(resolved)) return -1;
        if (strlen(resolved) + 1 > out_cap) return -1;
        strcpy(out_path, resolved);
        return 0;
    }
    if (must_exist) return -1;

    /* For non-existent target (write), verify deepest existing ancestor stays inside /workspace */
    char probe[PATH_MAX];
    snprintf(probe, sizeof(probe), "%s", joined);
    while (1) {
        char *slash = strrchr(probe, '/');
        if (!slash || slash == probe) return -1;
        *slash = '\0';
        if (realpath(probe, resolved) != NULL) {
            if (!path_is_inside_workspace(resolved)) return -1;
            break;
        }
    }
    if (strlen(joined) + 1 > out_cap) return -1;
    strcpy(out_path, joined);
    return 0;
}

static int mkdir_p_inside_workspace(const char *full_file_path) {
    char tmp[PATH_MAX];
    snprintf(tmp, sizeof(tmp), "%s", full_file_path);
    char *last_slash = strrchr(tmp, '/');
    if (!last_slash) return 0;
    *last_slash = '\0';
    size_t root_len = strlen(WORKSPACE_ROOT);
    if (strlen(tmp) <= root_len) return 0;
    for (char *p = tmp + root_len + 1; *p; p++) {
        if (*p == '/') {
            *p = '\0';
            if (mkdir(tmp, 0755) != 0 && errno != EEXIST) return -1;
            *p = '/';
        }
    }
    if (mkdir(tmp, 0755) != 0 && errno != EEXIST) return -1;
    return 0;
}

static void send_err(int fd, const char *id, const char *code, const char *msg) {
    char id_esc[128], msg_esc[512];
    json_escape_safe(id, id_esc, sizeof(id_esc));
    json_escape_safe(msg, msg_esc, sizeof(msg_esc));
    char resp[1024];
    int n = snprintf(resp, sizeof(resp),
        "{\"id\":\"%s\",\"ok\":false,\"code\":\"%s\",\"error\":\"%s\"}\n",
        id_esc, code, msg_esc);
    if (n > 0) write_all(fd, resp, (size_t)n);
}

static void handle_status(int fd, const char *id) {
    struct utsname uts;
    memset(&uts, 0, sizeof(uts));
    uname(&uts);
    struct statvfs vfs;
    unsigned long long total_b = 0, free_b = 0;
    if (statvfs(WORKSPACE_ROOT, &vfs) == 0) {
        total_b = (unsigned long long)vfs.f_blocks * (unsigned long long)vfs.f_frsize;
        free_b = (unsigned long long)vfs.f_bavail * (unsigned long long)vfs.f_frsize;
    }
    struct timespec now;
    clock_gettime(CLOCK_MONOTONIC, &now);
    long uptime_sec = (long)(now.tv_sec - g_boot_ts.tv_sec);
    if (uptime_sec < 0) uptime_sec = 0;

    char id_esc[128], kern_esc[128];
    json_escape_safe(id, id_esc, sizeof(id_esc));
    json_escape_safe(uts.release, kern_esc, sizeof(kern_esc));
    char resp[1024];
    int n = snprintf(resp, sizeof(resp),
        "{\"id\":\"%s\",\"ok\":true,\"luksUnlocked\":true,\"kernel\":\"%s\",\"mount\":\"%s\","
        "\"fsTotalBytes\":%llu,\"fsFreeBytes\":%llu,\"uptimeSec\":%ld,\"pid\":%d}\n",
        id_esc, kern_esc, WORKSPACE_ROOT, total_b, free_b, uptime_sec, (int)getpid());
    if (n > 0) write_all(fd, resp, (size_t)n);
}

static void handle_list(int fd, const char *id, const char *req) {
    char *path_b64 = json_get_string_alloc(req, "path_b64");
    size_t plen = 0;
    unsigned char *rel = b64_decode(path_b64 ? path_b64 : "", &plen);
    free(path_b64);
    char target[PATH_MAX];
    if (!rel || resolve_workspace_path((const char *)rel, target, sizeof(target), 1) != 0) {
        free(rel);
        send_err(fd, id, "PATH_DENIED", "Path outside workspace or missing");
        return;
    }
    free(rel);
    DIR *dir = opendir(target);
    if (!dir) {
        send_err(fd, id, "OPENDIR_FAILED", strerror(errno));
        return;
    }
    size_t cap = 4096, len = 0;
    char *buf = (char *)malloc(cap);
    if (!buf) { closedir(dir); send_err(fd, id, "OOM", "Out of memory"); return; }
    char id_esc[128];
    json_escape_safe(id, id_esc, sizeof(id_esc));
    len += (size_t)snprintf(buf, cap, "{\"id\":\"%s\",\"ok\":true,\"entries\":[", id_esc);

    struct dirent *ent;
    int first = 1;
    while ((ent = readdir(dir)) != NULL) {
        if (strcmp(ent->d_name, ".") == 0 || strcmp(ent->d_name, "..") == 0) continue;
        char full[PATH_MAX];
        if ((size_t)snprintf(full, sizeof(full), "%s/%s", target, ent->d_name) >= sizeof(full)) continue;
        struct stat st;
        if (lstat(full, &st) != 0) continue;
        const char *ftype = S_ISDIR(st.st_mode) ? "dir" : (S_ISREG(st.st_mode) ? "file" : "other");
        char *name_b64 = b64_encode((const unsigned char *)ent->d_name, strlen(ent->d_name));
        if (!name_b64) continue;
        size_t need = strlen(name_b64) + 128;
        if (len + need + 16 >= cap) {
            cap = (cap + need) * 2;
            char *nb = (char *)realloc(buf, cap);
            if (!nb) { free(name_b64); break; }
            buf = nb;
        }
        len += (size_t)snprintf(buf + len, cap - len,
            "%s{\"name_b64\":\"%s\",\"type\":\"%s\",\"size\":%lld}",
            first ? "" : ",", name_b64, ftype, (long long)st.st_size);
        first = 0;
        free(name_b64);
    }
    closedir(dir);
    len += (size_t)snprintf(buf + len, cap - len, "]}\n");
    write_all(fd, buf, len);
    free(buf);
}

static void handle_read(int fd, const char *id, const char *req) {
    char *path_b64 = json_get_string_alloc(req, "path_b64");
    size_t plen = 0;
    unsigned char *rel = b64_decode(path_b64 ? path_b64 : "", &plen);
    free(path_b64);
    char target[PATH_MAX];
    if (!rel || resolve_workspace_path((const char *)rel, target, sizeof(target), 1) != 0) {
        free(rel);
        send_err(fd, id, "PATH_DENIED", "Path outside workspace or missing");
        return;
    }
    free(rel);
    struct stat st;
    if (stat(target, &st) != 0 || !S_ISREG(st.st_mode)) {
        send_err(fd, id, "NOT_A_FILE", "Target is not a regular file");
        return;
    }
    if (st.st_size > MAX_FILE_BYTES) {
        send_err(fd, id, "FILE_TOO_LARGE", "File exceeds 4 MiB portal read limit");
        return;
    }
    int f = open(target, O_RDONLY);
    if (f < 0) { send_err(fd, id, "OPEN_FAILED", strerror(errno)); return; }
    unsigned char *raw = (unsigned char *)malloc((size_t)st.st_size + 1);
    if (!raw) { close(f); send_err(fd, id, "OOM", "Out of memory"); return; }
    size_t got = 0;
    while (got < (size_t)st.st_size) {
        ssize_t n = read(f, raw + got, (size_t)st.st_size - got);
        if (n <= 0) break;
        got += (size_t)n;
    }
    close(f);
    char *enc = b64_encode(raw, got);
    free(raw);
    if (!enc) { send_err(fd, id, "OOM", "Out of memory"); return; }
    char id_esc[128];
    json_escape_safe(id, id_esc, sizeof(id_esc));
    size_t resp_cap = strlen(enc) + 256;
    char *resp = (char *)malloc(resp_cap);
    if (resp) {
        int n = snprintf(resp, resp_cap, "{\"id\":\"%s\",\"ok\":true,\"size\":%zu,\"data_b64\":\"%s\"}\n", id_esc, got, enc);
        if (n > 0) write_all(fd, resp, (size_t)n);
        free(resp);
    }
    free(enc);
}

static void handle_write(int fd, const char *id, const char *req) {
    char *path_b64 = json_get_string_alloc(req, "path_b64");
    char *data_b64 = json_get_string_alloc(req, "data_b64");
    size_t plen = 0, dlen = 0;
    unsigned char *rel = b64_decode(path_b64 ? path_b64 : "", &plen);
    unsigned char *data = b64_decode(data_b64 ? data_b64 : "", &dlen);
    free(path_b64);
    free(data_b64);
    char target[PATH_MAX];
    if (!rel || !data || plen == 0 || resolve_workspace_path((const char *)rel, target, sizeof(target), 0) != 0) {
        free(rel); free(data);
        send_err(fd, id, "PATH_DENIED", "Invalid workspace write path");
        return;
    }
    free(rel);
    if (dlen > MAX_FILE_BYTES) {
        free(data);
        send_err(fd, id, "FILE_TOO_LARGE", "Payload exceeds 4 MiB portal write limit");
        return;
    }
    if (mkdir_p_inside_workspace(target) != 0) {
        free(data);
        send_err(fd, id, "MKDIR_FAILED", strerror(errno));
        return;
    }
    char tmp_path[PATH_MAX];
    if ((size_t)snprintf(tmp_path, sizeof(tmp_path), "%s.tevm.tmp", target) >= sizeof(tmp_path)) {
        free(data);
        send_err(fd, id, "PATH_TOO_LONG", "Target path too long");
        return;
    }
    int f = open(tmp_path, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (f < 0) {
        free(data);
        send_err(fd, id, "OPEN_FAILED", strerror(errno));
        return;
    }
    int wrc = write_all(f, data, dlen);
    fsync(f);
    close(f);
    free(data);
    if (wrc != 0 || rename(tmp_path, target) != 0) {
        unlink(tmp_path);
        send_err(fd, id, "WRITE_FAILED", strerror(errno));
        return;
    }
    char id_esc[128];
    json_escape_safe(id, id_esc, sizeof(id_esc));
    char resp[256];
    int n = snprintf(resp, sizeof(resp), "{\"id\":\"%s\",\"ok\":true,\"bytesWritten\":%zu}\n", id_esc, dlen);
    if (n > 0) write_all(fd, resp, (size_t)n);
}

static void handle_delete(int fd, const char *id, const char *req) {
    char *path_b64 = json_get_string_alloc(req, "path_b64");
    size_t plen = 0;
    unsigned char *rel = b64_decode(path_b64 ? path_b64 : "", &plen);
    free(path_b64);
    char target[PATH_MAX];
    if (!rel || plen == 0 || resolve_workspace_path((const char *)rel, target, sizeof(target), 1) != 0 ||
        strcmp(target, WORKSPACE_ROOT) == 0) {
        free(rel);
        send_err(fd, id, "PATH_DENIED", "Refused to delete outside workspace or root");
        return;
    }
    free(rel);
    struct stat st;
    if (lstat(target, &st) != 0) {
        send_err(fd, id, "NOT_FOUND", strerror(errno));
        return;
    }
    int rc = S_ISDIR(st.st_mode) ? rmdir(target) : unlink(target);
    if (rc != 0) {
        send_err(fd, id, "DELETE_FAILED", strerror(errno));
        return;
    }
    char id_esc[128];
    json_escape_safe(id, id_esc, sizeof(id_esc));
    char resp[256];
    int n = snprintf(resp, sizeof(resp), "{\"id\":\"%s\",\"ok\":true,\"deleted\":true}\n", id_esc);
    if (n > 0) write_all(fd, resp, (size_t)n);
}

static void handle_exec(int fd, const char *id, const char *req) {
    char *cmd_b64 = json_get_string_alloc(req, "cmd_b64");
    char *cwd_b64 = json_get_string_alloc(req, "cwd_b64");
    long timeout_ms = json_get_long(req, "timeout_ms", 30000);
    if (timeout_ms < 500) timeout_ms = 500;
    if (timeout_ms > 300000) timeout_ms = 300000;

    size_t clen = 0, wlen = 0;
    unsigned char *cmd = b64_decode(cmd_b64 ? cmd_b64 : "", &clen);
    unsigned char *cwd_rel = b64_decode(cwd_b64 ? cwd_b64 : "", &wlen);
    free(cmd_b64);
    free(cwd_b64);

    if (!cmd || clen == 0) {
        free(cmd); free(cwd_rel);
        send_err(fd, id, "CMD_REQUIRED", "cmd_b64 is required");
        return;
    }
    char cwd_path[PATH_MAX];
    if (!cwd_rel || wlen == 0) {
        strcpy(cwd_path, WORKSPACE_ROOT);
    } else if (resolve_workspace_path((const char *)cwd_rel, cwd_path, sizeof(cwd_path), 1) != 0) {
        free(cmd); free(cwd_rel);
        send_err(fd, id, "CWD_DENIED", "cwd outside workspace or missing");
        return;
    }
    free(cwd_rel);

    int out_p[2], err_p[2];
    if (pipe(out_p) != 0) { free(cmd); send_err(fd, id, "PIPE_FAILED", strerror(errno)); return; }
    if (pipe(err_p) != 0) { close(out_p[0]); close(out_p[1]); free(cmd); send_err(fd, id, "PIPE_FAILED", strerror(errno)); return; }

    pid_t pid = fork();
    if (pid < 0) {
        close(out_p[0]); close(out_p[1]); close(err_p[0]); close(err_p[1]);
        free(cmd);
        send_err(fd, id, "FORK_FAILED", strerror(errno));
        return;
    }
    if (pid == 0) {
        setsid();
        dup2(out_p[1], STDOUT_FILENO);
        dup2(err_p[1], STDERR_FILENO);
        close(out_p[0]); close(out_p[1]);
        close(err_p[0]); close(err_p[1]);
        int devnull = open("/dev/null", O_RDONLY);
        if (devnull >= 0) { dup2(devnull, STDIN_FILENO); close(devnull); }
        if (chdir(cwd_path) != 0) _exit(126);
        setenv("HOME", WORKSPACE_ROOT, 1);
        setenv("PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", 1);
        setenv("TEHARNESS_MICROVM", "1", 1);
        execl("/bin/sh", "sh", "-c", (const char *)cmd, (char *)NULL);
        _exit(127);
    }
    free(cmd);
    close(out_p[1]);
    close(err_p[1]);
    fcntl(out_p[0], F_SETFL, O_NONBLOCK);
    fcntl(err_p[0], F_SETFL, O_NONBLOCK);

    unsigned char *stdout_buf = (unsigned char *)malloc(MAX_EXEC_OUTPUT + 1);
    unsigned char *stderr_buf = (unsigned char *)malloc(MAX_EXEC_OUTPUT + 1);
    size_t out_len = 0, err_len = 0;

    struct timespec start_ts, now_ts;
    clock_gettime(CLOCK_MONOTONIC, &start_ts);
    int out_open = 1, err_open = 1, timed_out = 0;
    int status = 0, exited = 0;

    while (out_open || err_open || !exited) {
        if (!exited) {
            pid_t w = waitpid(pid, &status, WNOHANG);
            if (w == pid) exited = 1;
        }
        clock_gettime(CLOCK_MONOTONIC, &now_ts);
        long elapsed = (now_ts.tv_sec - start_ts.tv_sec) * 1000L + (now_ts.tv_nsec - start_ts.tv_nsec) / 1000000L;
        if (!exited && elapsed >= timeout_ms) {
            timed_out = 1;
            kill(-pid, SIGKILL);
            kill(pid, SIGKILL);
            waitpid(pid, &status, 0);
            exited = 1;
        }

        struct pollfd pfds[2];
        int nfds = 0;
        int out_idx = -1, err_idx = -1;
        if (out_open) { out_idx = nfds; pfds[nfds].fd = out_p[0]; pfds[nfds].events = POLLIN; nfds++; }
        if (err_open) { err_idx = nfds; pfds[nfds].fd = err_p[0]; pfds[nfds].events = POLLIN; nfds++; }
        if (nfds == 0) {
            if (!exited) usleep(10000);
            continue;
        }
        int pr = poll(pfds, (nfds_t)nfds, 50);
        if (pr > 0) {
            if (out_idx >= 0 && (pfds[out_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
                char tmp[4096];
                ssize_t n = read(out_p[0], tmp, sizeof(tmp));
                if (n > 0) {
                    if (stdout_buf && out_len < MAX_EXEC_OUTPUT) {
                        size_t cp = (size_t)n;
                        if (out_len + cp > MAX_EXEC_OUTPUT) cp = MAX_EXEC_OUTPUT - out_len;
                        memcpy(stdout_buf + out_len, tmp, cp);
                        out_len += cp;
                    }
                } else if (n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) {
                    out_open = 0;
                }
            }
            if (err_idx >= 0 && (pfds[err_idx].revents & (POLLIN | POLLHUP | POLLERR))) {
                char tmp[4096];
                ssize_t n = read(err_p[0], tmp, sizeof(tmp));
                if (n > 0) {
                    if (stderr_buf && err_len < MAX_EXEC_OUTPUT) {
                        size_t cp = (size_t)n;
                        if (err_len + cp > MAX_EXEC_OUTPUT) cp = MAX_EXEC_OUTPUT - err_len;
                        memcpy(stderr_buf + err_len, tmp, cp);
                        err_len += cp;
                    }
                } else if (n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) {
                    err_open = 0;
                }
            }
        }
    }
    close(out_p[0]);
    close(err_p[0]);

    int exit_code = timed_out ? 124 : (WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status));
    char *out_b64 = b64_encode(stdout_buf ? stdout_buf : (const unsigned char *)"", out_len);
    char *err_b64 = b64_encode(stderr_buf ? stderr_buf : (const unsigned char *)"", err_len);
    free(stdout_buf);
    free(stderr_buf);

    char id_esc[128];
    json_escape_safe(id, id_esc, sizeof(id_esc));
    size_t resp_cap = (out_b64 ? strlen(out_b64) : 0) + (err_b64 ? strlen(err_b64) : 0) + 256;
    char *resp = (char *)malloc(resp_cap);
    if (resp) {
        int n = snprintf(resp, resp_cap,
            "{\"id\":\"%s\",\"ok\":true,\"exitCode\":%d,\"timedOut\":%s,\"stdout_b64\":\"%s\",\"stderr_b64\":\"%s\"}\n",
            id_esc, exit_code, timed_out ? "true" : "false", out_b64 ? out_b64 : "", err_b64 ? err_b64 : "");
        if (n > 0) write_all(fd, resp, (size_t)n);
        free(resp);
    }
    free(out_b64);
    free(err_b64);
}

static void clean_poweroff(void) {
    /* Terminate any leftover workspace children, flush & unmount ext4, close dm-crypt, power off */
    kill(-1, SIGTERM);
    usleep(100000);
    kill(-1, SIGKILL);
    sync();
    if (umount(WORKSPACE_ROOT) != 0) {
        umount2(WORKSPACE_ROOT, MNT_DETACH);
    }
    char *close_argv[] = {"/usr/sbin/cryptsetup", "close", "--disable-locks", "ws_crypt", NULL};
    run_cmd_with_stdin(close_argv, NULL, 0);
    sync();
    reboot(LINUX_REBOOT_CMD_POWER_OFF);
    _exit(0);
}

static void phase2_portal_loop(void) {
    int fd = open(g_portal_dev, O_RDWR);
    if (fd < 0) {
        fprintf(stderr, "[te-guest] open %s failed: %s\n", g_portal_dev, strerror(errno));
        clean_poweroff();
    }

    char *line = (char *)malloc(MAX_LINE_BYTES + 1);
    if (!line) clean_poweroff();
    size_t pos = 0;

    while (1) {
        char chunk[4096];
        ssize_t n = read(fd, chunk, sizeof(chunk));
        if (n <= 0) {
            /* Host client disconnected or idle — wait briefly and stay ready for next connection */
            usleep(20000);
            continue;
        }
        for (ssize_t i = 0; i < n; i++) {
            char c = chunk[i];
            if (c == '\r') continue;
            if (c != '\n') {
                if (pos < MAX_LINE_BYTES) line[pos++] = c;
                continue;
            }
            line[pos] = '\0';
            pos = 0;
            if (line[0] == '\0') continue;

            char id[128] = "0";
            char op[64] = "";
            json_get_string(line, "id", id, sizeof(id));
            json_get_string(line, "op", op, sizeof(op));

            if (strcmp(op, "ping") == 0) {
                char id_esc[128], resp[256];
                json_escape_safe(id, id_esc, sizeof(id_esc));
                int rn = snprintf(resp, sizeof(resp), "{\"id\":\"%s\",\"ok\":true,\"pong\":true}\n", id_esc);
                if (rn > 0) write_all(fd, resp, (size_t)rn);
            } else if (strcmp(op, "status") == 0) {
                handle_status(fd, id);
            } else if (strcmp(op, "list") == 0) {
                handle_list(fd, id, line);
            } else if (strcmp(op, "read") == 0) {
                handle_read(fd, id, line);
            } else if (strcmp(op, "write") == 0) {
                handle_write(fd, id, line);
            } else if (strcmp(op, "delete") == 0) {
                handle_delete(fd, id, line);
            } else if (strcmp(op, "exec") == 0) {
                handle_exec(fd, id, line);
            } else if (strcmp(op, "shutdown") == 0) {
                char id_esc[128], resp[256];
                json_escape_safe(id, id_esc, sizeof(id_esc));
                int rn = snprintf(resp, sizeof(resp), "{\"id\":\"%s\",\"ok\":true,\"shuttingDown\":true}\n", id_esc);
                if (rn > 0) write_all(fd, resp, (size_t)rn);
                usleep(50000);
                close(fd);
                free(line);
                clean_poweroff();
            } else {
                send_err(fd, id, "UNKNOWN_OP", "Unsupported portal operation");
            }
        }
    }
}

int main(void) {
    clock_gettime(CLOCK_MONOTONIC, &g_boot_ts);
    signal(SIGPIPE, SIG_IGN);

    if (phase1_luks2_unlock() != 0) {
        reboot(LINUX_REBOOT_CMD_POWER_OFF);
        return 1;
    }
    phase2_portal_loop();
    return 0;
}
