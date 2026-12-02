# Research: Nested NVIDIA GPU Passthrough Inside Embedded DinD

**Issue:** `andrielson/rtx-workspace#58`
**Date:** 2026-12-02
**Scope:** Technical feasibility of passing NVIDIA GPUs (`--gpus` / CDI) into nested containers inside an embedded **rootless** `dockerd` running within `rtx-workspace`, host/outer-container requirements, in-workspace prerequisites (Image contract vs. `docker` Bundle), and comparison against embedded **rootful** DinD.

## Executive Summary

- **Rootless DinD + nested NVIDIA GPU is NOT reliably feasible on standard hosts.** Although modern Docker Engine (v28.3+ / v29.x) and NVIDIA Container Toolkit (v1.18+ / v1.20.x) largely solved *single-level* rootless Docker GPU passthrough via Container Device Interface (CDI), **nesting** a rootless `dockerd` inside an outer GPU-enabled container hits a Linux kernel restriction (`mount_too_revealing()` in `fs/namespace.c`): the host NVIDIA Container Toolkit creates overmounts under `/proc/driver/nvidia` (a `tmpfs` + GPU submounts in legacy mode, or a bind-mounted `/proc/driver/nvidia/params` via `disable-device-node-modification` in CDI/JIT-CDI mode since v1.17.8). Because those locked submounts sit on `/proc` in the outer container's mount namespace, **any child user namespace inside `rtx-workspace` is forbidden by the kernel from mounting a fresh `procfs` (`EPERM`)** — breaking both `runc` container creation (even for non-GPU nested containers) and `nvidia-cdi-hook update-ldcache`.
- Bypassing that kernel blocker requires either (a) modifying the host's NVIDIA Container Toolkit / kernel driver module configuration (`--disable-hook disable-device-node-modification` or `NVreg_ModifyDeviceFiles=0`, plus host CDI mode) alongside unconfined outer security options, or (b) running the outer container with `privileged: true` and unmounting `/proc/driver/nvidia*` before launching `dockerd-rootless.sh` — which negates the security rationale for rootless DinD.
- **Rootful DinD (`privileged: true` outer container) + nested NVIDIA GPU via CDI IS technically feasible and straightforward.** Because the outer container stays in the initial user namespace with real `CAP_SYS_ADMIN` and `CAP_MKNOD`, Linux does not apply `mount_too_revealing()`, `runc` can create device nodes and manage device cgroups natively, and `nvidia-container-toolkit-base` + guarded boot-time `nvidia-ctk cdi generate` integrates cleanly while degrading to a no-op on GPU-less hosts.
- **Recommendation for decision ticket `#60`:** If `rtx-workspace` adopts **rootless DinD**, rule nested GPU passthrough out of scope (developers already have direct GPU access in the outer workspace container). Keep nested GPU passthrough in scope **only** if `rtx-workspace` chooses **rootful privileged DinD**.

---

## 1. Rootless DinD + NVIDIA GPU Feasibility & Exact Failure Modes

### 1.1 Showstopper: `/proc/driver/nvidia` Overmounts Break Nested `mount("proc", ...)` in User Namespaces

When the host's NVIDIA Container Toolkit injects GPU access into the outer `rtx-workspace` container, it creates mounts underneath `/proc` to prevent user-space NVIDIA libraries (`libnvidia-ml.so` / `nvidia-smi`) from attempting to create or modify device nodes:

- **Host in legacy mode (`nvidia-container-cli`):** `libnvidia-container`'s `nvc_driver_mount()` mounts a `tmpfs` over `/proc/driver/nvidia` (containing a rewritten `params` file with `ModifyDeviceFiles: 0`, plus `version` and `registry`) and bind-mounts `/proc/driver/nvidia/gpus/<busid>` underneath it ([`NVIDIA/libnvidia-container` `src/nvc_mount.c`](https://github.com/NVIDIA/libnvidia-container/blob/master/src/nvc_mount.c)).
- **Host in CDI / JIT-CDI mode (toolkit v1.17.8+):** The `disable-device-node-modification` CDI hook inspects `/proc/driver/nvidia/params` on the host; whenever `ModifyDeviceFiles: 1` (the NVIDIA kernel driver default), it creates a modified `nvct-params` file on a scratch `tmpfs` and bind-mounts it read-only over `/proc/driver/nvidia/params` inside the outer container ([`NVIDIA/nvidia-container-toolkit` `cmd/nvidia-cdi-hook/disable-device-node-modification/params_linux.go`](https://github.com/NVIDIA/nvidia-container-toolkit/blob/master/cmd/nvidia-cdi-hook/disable-device-node-modification/params_linux.go), [`disable-device-node-modification.go`](https://github.com/NVIDIA/nvidia-container-toolkit/blob/master/cmd/nvidia-cdi-hook/disable-device-node-modification/disable-device-node-modification.go)).

In Linux, mounting a fresh `procfs` inside a non-initial user namespace is gated by `mount_too_revealing()` / `mnt_already_visible()` in [`fs/namespace.c`](https://github.com/torvalds/linux/blob/master/fs/namespace.c) (documented in [`user_namespaces(7)`](https://man7.org/linux/man-pages/man7/user_namespaces.7.html)). If any mount in the current mount namespace covers a subpath of `/proc` (making those submounts "locked" once cloned into a child user namespace), the kernel rejects `mount("proc", target, "proc", ...)` with `EPERM` (`Operation not permitted`) because a fresh `procfs` mount would reveal the hidden paths underneath.

Inside `rtx-workspace`, running `dockerd-rootless.sh` creates a child user namespace via `RootlessKit` ([`moby/moby` `contrib/dockerd-rootless.sh`](https://github.com/moby/moby/blob/master/contrib/dockerd-rootless.sh)). Two separate components then fail with `EPERM`:

1. **`runc` container startup (affects ALL nested containers, even non-GPU ones):** Even if the outer container passes `--security-opt systempaths=unconfined` (or `--privileged`) to clear Docker's own `/proc` `MaskedPaths` and `ReadonlyPaths`, the NVIDIA overmounts on `/proc/driver/nvidia*` remain. Starting any nested container in the rootless daemon fails with `mount "proc" to "/proc": Operation not permitted` ([`NVIDIA/nvidia-container-toolkit#168`](https://github.com/NVIDIA/nvidia-container-toolkit/issues/168), [`opencontainers/runc#1658`](https://github.com/opencontainers/runc/issues/1658)).
2. **`nvidia-cdi-hook update-ldcache`:** During CDI container creation, `update-ldcache` re-execs in new namespaces (`CLONE_NEWNS | CLONE_NEWPID | ...`) and calls `unix.Mount("proc", target, "proc", 0, "")` before `pivot_root` and `ldconfig` ([`NVIDIA/nvidia-container-toolkit` `internal/ldconfig/ldconfig_linux.go`](https://github.com/NVIDIA/nvidia-container-toolkit/blob/master/internal/ldconfig/ldconfig_linux.go)). It hits the exact same `EPERM` whenever `/proc` carries locked overmounts.

**Only ways around this kernel constraint:**

- Configure the **host** to use CDI mode with `--disable-hook disable-device-node-modification` (or load the host `nvidia` kernel module with `NVreg_ModifyDeviceFiles=0`), and start `rtx-workspace` with `--security-opt systempaths=unconfined` (plus `seccomp=unconfined` and `apparmor=unconfined` for `RootlessKit`). This imposes non-standard host-wide configuration on every deployment.
- Or run `rtx-workspace` with `privileged: true` (real `CAP_SYS_ADMIN` in the initial user namespace) and unmount `/proc/driver/nvidia*` before starting `dockerd-rootless.sh` — which forfeits the entire isolation benefit of rootless DinD.

### 1.2 Legacy `--gpus` Hook vs. Native CDI in Rootless Docker

Assuming the `/proc` overmount blocker above were resolved, the GPU injection path itself behaves very differently between legacy mode and CDI mode:

| Mechanism | Rootless Behavior | Exact Failure Modes & Primary Sources |
| --- | --- | --- |
| **Legacy prestart hook** (`nvidia-container-runtime-hook` / `nvidia-container-cli`) | **Fragile / broken by default** | Attempts to modify cgroup v1 `devices.allow` or query/attach cgroup v2 `BPF_CGROUP_DEVICE` filters, failing with `bpf_prog_query(BPF_CGROUP_DEVICE) failed: operation not permitted` ([`NVIDIA/nvidia-container-toolkit#1487`](https://github.com/NVIDIA/nvidia-container-toolkit/issues/1487), [`#189`](https://github.com/NVIDIA/nvidia-container-toolkit/issues/189), [`#290`](https://github.com/NVIDIA/nvidia-container-toolkit/issues/290)). Requires `no-cgroups = true` in `/etc/nvidia-container-runtime/config.toml` ([NVIDIA Install Guide — Rootless Mode](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html)). In toolkit v1.18.0, a regression caused implicit `--gpus all` to ignore `no-cgroups = true` unless `--runtime=nvidia` or `"default-runtime": "nvidia"` was explicitly configured (`#1487`). Also attempts `load-kmods` by default (`LoadKmods: true` in [`api/config/v1/config.go`](https://github.com/NVIDIA/nvidia-container-toolkit/blob/master/api/config/v1/config.go)), which fails without root/kernel-module privileges. |
| **Native CDI** (`nvidia-ctk` + `nvidia-cdi-hook` + Docker Engine CDI driver) | **Supported in single-level rootless Docker (v28.3+ / v29.x)** | NVIDIA explicitly recommends CDI for rootless Docker ([NVIDIA CDI Support](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/cdi-support.html)). Moby's `ToRootless()` strips `spec.Linux.Resources.Devices = nil` (or all `Resources` when systemd cgroup v2 delegation is absent), avoiding BPF device-cgroup failures ([`moby/moby` `daemon/internal/rootless/specconv/specconv_linux.go`](https://github.com/moby/moby/blob/master/daemon/internal/rootless/specconv/specconv_linux.go)). CDI is enabled by default since Docker Engine 28.3.0 ([`moby/moby#49963`](https://github.com/moby/moby/pull/49963)). Since [`moby/moby#51624`](https://github.com/moby/moby/pull/51624) (Dec 2025), rootless `dockerd` resolves symlinks on `cdi-spec-dirs` ([`daemon/cdi.go`](https://github.com/moby/moby/blob/master/daemon/cdi.go)) and automatically reads `$XDG_CONFIG_HOME/cdi` and `$XDG_RUNTIME_DIR/cdi` in addition to `/etc/cdi` and `/var/run/cdi` (fixing [`moby/moby#47676`](https://github.com/moby/moby/issues/47676) / [`NVIDIA/nvidia-container-toolkit#434`](https://github.com/NVIDIA/nvidia-container-toolkit/issues/434)). Since [`moby/moby#50228`](https://github.com/moby/moby/pull/50228) (Jan 2026), Docker's `"nvidia"` driver tries **`nvidia.cdi` first** whenever `nvidia-cdi-hook` is on `$PATH` ([`daemon/devices_nvidia_linux.go`](https://github.com/moby/moby/blob/master/daemon/devices_nvidia_linux.go)), so `--gpus all` maps transparently to `nvidia.com/gpu=all` without `nvidia-container-cli` or `no-cgroups`. |

### 1.3 Device Node Creation (`CAP_MKNOD`) and Permissions Under User Namespaces

- **`mknod` vs. bind-mount:** Processes in a non-initial user namespace cannot call `mknod(2)` to create character or block device nodes (Linux requires `CAP_MKNOD` in the initial user namespace). `runc` accommodates this automatically in `createDevices()` ([`opencontainers/runc` `libcontainer/rootfs_linux.go`](https://github.com/opencontainers/runc/blob/master/libcontainer/rootfs_linux.go)): when `userns.RunningInUserNS()` is true, `runc` creates an empty file and **bind-mounts** the device node from the daemon's `/dev/` into the nested container's `/dev/`.
- **Device existence & cgroup ceiling:** Every device node referenced by the CDI spec (`/dev/nvidia0`, `/dev/nvidiactl`, `/dev/nvidia-uvm`, `/dev/nvidia-uvm-tools`, `/dev/nvidia-modeset`, `/dev/dri/renderD*`) must already exist in `rtx-workspace`'s `/dev/` and be permitted by the **outer container's** kernel device cgroup (which is inherited hierarchically by all nested processes).
- **Host `/dev/nvidia*` ownership and mode:** By default, the NVIDIA Linux driver creates `/dev/nvidia*` as `0666 root:root` (`NVreg_DeviceFileMode=0666`), which remains readable/writable inside a rootless user namespace even though host UID/GID `0` maps to unmapped `nobody` (`65534`). However, on hosts or distributions configured with `NVreg_DeviceFileMode=0660` and `NVreg_DeviceFileGID=<video>` (e.g., Gentoo, openSUSE, or hardened servers), the host `video` GID is unmapped inside `RootlessKit`'s user namespace, causing `Failed to initialize NVML: Insufficient Permissions` ([`NVIDIA/nvidia-container-toolkit#210`](https://github.com/NVIDIA/nvidia-container-toolkit/issues/210), [`#268`](https://github.com/NVIDIA/nvidia-container-toolkit/issues/268)). A rootless daemon cannot `chmod` or `chown` host-owned device nodes.

### 1.4 Driver `.so` Discovery (`nvidia-ctk cdi generate`) and `ldconfig` Inside an Outer Container

When `nvidia-ctk cdi generate` runs inside `rtx-workspace` ([`cmd/nvidia-ctk/cdi/generate/generate.go`](https://github.com/NVIDIA/nvidia-container-toolkit/blob/master/cmd/nvidia-ctk/cdi/generate/generate.go), [`pkg/nvcdi/lib-nvml.go`](https://github.com/NVIDIA/nvidia-container-toolkit/blob/master/pkg/nvcdi/lib-nvml.go), [`pkg/nvcdi/driver-nvml.go`](https://github.com/NVIDIA/nvidia-container-toolkit/blob/master/pkg/nvcdi/driver-nvml.go), [`internal/lookup/root/root.go`](https://github.com/NVIDIA/nvidia-container-toolkit/blob/master/internal/lookup/root/root.go)):

1. It initializes NVML (`libnvidia-ml.so.1`) to enumerate visible GPUs and query the driver version, and infers the driver library directories by locating `libcuda.so.<ver>` / `libnvidia-ml.so.<ver>` through the system library locator (`/etc/ld.so.cache` and standard multiarch library paths).
2. Because the outer host's NVIDIA Container Toolkit bind-mounted the host driver's `*.so.<ver>` libraries into `rtx-workspace` (e.g., `/usr/lib/x86_64-linux-gnu/`) and updated `rtx-workspace`'s `/etc/ld.so.cache`, `nvidia-ctk cdi generate` **does** find the bind-mounted libraries and `nvidia-smi` inside the outer container and emits a valid CDI spec pointing to those paths inside `rtx-workspace`.
3. **Capability ceiling:** Inner CDI generation can only re-export the libraries, binaries, and device nodes that the **outer** host exposed to `rtx-workspace`. If the host uses legacy mode with default `NVIDIA_DRIVER_CAPABILITIES` (`compute,utility`), inner containers will not receive `graphics` (OpenGL/EGL/Vulkan), `video` (Video Codec SDK), `display`, or `compat32` libraries, nor `/dev/nvidia-modeset` ([NVIDIA Specialized Configurations](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/docker-specialized.html)). (When the host uses CDI mode, `getVersionLibs()` matches all `*.so.<ver>` libraries by default.)
4. **Toolkit version independence:** As NVIDIA maintainers confirmed in [`NVIDIA/nvidia-container-toolkit#1788`](https://github.com/NVIDIA/nvidia-container-toolkit/issues/1788), the `nvidia-ctk` and `nvidia-cdi-hook` binaries do **not** need to match the host kernel driver version — only the user-mode driver `.so` files do (which the outer host already bind-mounts). The toolkit binaries can live directly inside the workspace image.
5. **Host kernel modules must be pre-loaded:** Neither rootless nor unprivileged containers can run `nvidia-modprobe` to load `nvidia_uvm` on demand. If the host has not initialized the driver (e.g., via `nvidia-persistenced` or running `nvidia-smi` at host boot), `/dev/nvidia-uvm` and `/dev/nvidia-uvm-tools` will be absent and NVML initialization fails ([`NVIDIA/nvidia-container-toolkit#1036`](https://github.com/NVIDIA/nvidia-container-toolkit/issues/1036)).

---

## 2. Host & Outer-Container Requirements

To pass GPUs into nested containers inside `rtx-workspace`, the host Docker / Compose deployment must provide more than standard GPU reservation:

### Common requirements (both Rootful and Rootless DinD)

1. **GPU reservation on the outer container:** Standard Compose `deploy.resources.reservations.devices` (`driver: nvidia`, `count: all`, `capabilities: [gpu]`) or CDI `--device=nvidia.com/gpu=all`.
2. **Driver capability superset (if host uses legacy mode):** Set `NVIDIA_DRIVER_CAPABILITIES=all` (or the desired list, e.g., `compute,utility,video,graphics`) on the outer container so the host mounts all driver `.so` libraries that nested containers might need — remember `NVIDIA_DRIVER_CAPABILITIES` *replaces* rather than appends to the default `compute,utility` ([NVIDIA Specialized Configurations](https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/docker-specialized.html)).
3. **Host kernel modules initialized before container boot:** `nvidia`, `nvidia_uvm` (and `nvidia_modeset` for graphics) must be loaded on the host before `rtx-workspace` starts so `/dev/nvidia-uvm` and `/dev/nvidia-uvm-tools` exist (`#1036`).

### Additional requirements for Rootful DinD

- **`privileged: true`** on the outer `rtx-workspace` service (standard requirement for `docker:dind`).
  - Stays in the initial user namespace with full `CAP_SYS_ADMIN` / `CAP_MKNOD`, so Linux's `mount_too_revealing()` does **not** trigger on `/proc/driver/nvidia*`.
  - Still requires the host NVIDIA Container Toolkit GPU reservation (not just `privileged: true` alone): `privileged: true` exposes `/dev/nvidia*`, but does **not** bind-mount the host's matching `libcuda.so.<ver>`, `libnvidia-ml.so.<ver>`, and `nvidia-smi`.

### Additional requirements for Rootless DinD (if attempted despite fragility)

- **Outer container security relaxation:** Even without GPUs, `docker:dind-rootless` requires `privileged: true` ([`docker-library/docker#291`](https://github.com/docker-library/docker/issues/291)) or at minimum `--security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined` plus nested user-namespace permission (on Ubuntu 24.04+/26.04 hosts with `kernel.apparmor_restrict_unprivileged_userns=1`).
- **Host `/proc/driver/nvidia` overmount elimination:** Either:
  - Host runs NVIDIA Container Toolkit in CDI mode with `--disable-hook disable-device-node-modification` (or host kernel parameter `NVreg_ModifyDeviceFiles=0`) so no locked mount is placed under `/proc`; **or**
  - Outer container runs `privileged: true` and unmounts `/proc/driver/nvidia*` before launching `dockerd-rootless.sh`.
- **World-accessible host device nodes:** Host `/dev/nvidia*` must be mode `0666` (NVIDIA default), not `0660 root:video` (`#210`, `#268`).

---

## 3. In-Workspace Prerequisites & GPU-less Host Behavior

### 3.1 Image Contract vs. `docker` Bundle Placement

Per `CONTEXT.md`, the **Image contract** (`src/Dockerfile` + `src/docker-entrypoint.sh`) delivers system-level runtime plumbing on `ubuntu:26.04`, while **Bundles** in the **Bootstrap script** (`src/user-install.sh`) install user-level Nix profiles and Carve-outs under `/nix/ubuntu`.

- **Recommended package:** **`nvidia-container-toolkit-base`** (not the full `nvidia-container-toolkit` metapackage). Per [`packaging/debian/control`](https://github.com/NVIDIA/nvidia-container-toolkit/blob/master/packaging/debian/control), `nvidia-container-toolkit-base` has **no** dependency on `libnvidia-container-tools` / `libnvidia-container1` and installs only the static Go binaries (`nvidia-ctk`, `nvidia-cdi-hook`, `nvidia-container-runtime`). With Docker Engine 29+ (`moby/moby#50228`), `nvidia-cdi-hook` on `$PATH` + a CDI spec is all Docker needs for both `--device=nvidia.com/gpu=all` and `--gpus all`.
- **Where it belongs — Image contract, not `docker` Bundle:**
  1. `nvidia-cdi-hook` is invoked by `runc` using an absolute path baked into the generated CDI YAML (`--nvidia-cdi-hook-path`, defaulting to `/usr/bin/nvidia-cdi-hook` in [`api/config/v1/config.go`](https://github.com/NVIDIA/nvidia-container-toolkit/blob/master/api/config/v1/config.go)). Keeping it at `/usr/bin/` in the Image contract avoids path coupling to `/nix/ubuntu/.nix-profile/bin` (which rootful `dockerd`/`runc` does not inherit in its default `PATH`).
  2. Packaging via NVIDIA's official Ubuntu apt repository in `src/Dockerfile` integrates natively with `ubuntu:26.04`'s glibc `/etc/ld.so.cache` and `/usr/lib/x86_64-linux-gnu/` where the outer host mounts `libnvidia-ml.so.1`. By contrast, `nixpkgs#nvidia-container-toolkit` is tailored to NixOS's `/run/opengl-driver` layout and has known non-standard library path issues ([`NixOS/nixpkgs#419597`](https://github.com/NixOS/nixpkgs/issues/419597), [`#473545`](https://github.com/NixOS/nixpkgs/issues/473545)).
  3. Because the CDI spec encodes host driver versions and GPU UUIDs that change across host reboots and driver upgrades, CDI spec generation **must run at every boot / daemon start** (in `src/docker-entrypoint.sh` or the embedded `dockerd` startup wrapper) into an ephemeral path (`/var/run/cdi/nvidia.yaml` for rootful, or `$XDG_RUNTIME_DIR/cdi/nvidia.yaml` for rootless) — never baked at build time and never persisted inside the `/nix` volume.

### 3.2 `daemon.json` Configuration

- **Docker Engine >= 28.3 (and >= 29.x with PR `#50228` + `#51624`):**
  - CDI is enabled by default (`features.cdi` is no longer needed).
  - **Rootful (`/etc/docker/daemon.json`):** Default `cdi-spec-dirs` (`/etc/cdi`, `/var/run/cdi`) work out of the box. Optionally add `"runtimes": { "nvidia": { "path": "nvidia-container-runtime", "args": [] } }` via `nvidia-ctk runtime configure --runtime=docker` only if compatibility with explicit `--runtime=nvidia` is desired.
  - **Rootless (`$HOME/.config/docker/daemon.json`):** Docker >= 29.x (post-`#51624`) scans `$XDG_CONFIG_HOME/cdi` and `$XDG_RUNTIME_DIR/cdi` automatically. (Older Docker 27–28 requires explicit `"cdi-spec-dirs"` pointing to user-writable paths or `/etc/cdi`, `/var/run/cdi`.)
  - **Legacy fallback (only if supporting Docker < 29 without CDI `--gpus`):** Requires full `nvidia-container-toolkit` package, `/etc/nvidia-container-runtime/config.toml` with `no-cgroups = true` and `load-kmods = false`, and `"default-runtime": "nvidia"` in rootless `daemon.json` (`#1487`).

### 3.3 Graceful Degradation on GPU-less Hosts

Nested GPU plumbing degrades cleanly to a **no-op** on hosts without NVIDIA GPUs (such as CI runners executing the Tests stack):

1. **Boot-time probe:** Before invoking `nvidia-ctk cdi generate`, check for `/dev/nvidiactl` (character device) and `libnvidia-ml.so.1` (or `nvidia-smi`).
2. **When absent (GPU-less host):** Remove any stale `/var/run/cdi/nvidia.yaml` (or `$XDG_RUNTIME_DIR/cdi/nvidia.yaml`) and skip generation.
3. **Daemon behavior:** Moby's `createCDICache()` in [`daemon/cdi.go`](https://github.com/moby/moby/blob/master/daemon/cdi.go) explicitly ignores `os.ErrNotExist` for missing CDI directories and starts `dockerd` without error. Non-GPU nested containers run identically; only a nested container explicitly requesting `--gpus` or `--device=nvidia.com/gpu=...` fails at `docker run` with `CDI device injection failed: unresolvable CDI devices nvidia.com/gpu=...` — the exact expected error on a GPU-less host.
4. **Resilience on generation error:** If a GPU node exists but `nvidia-ctk cdi generate` returns non-zero (e.g., host `nvidia_uvm` not loaded yet), log a warning and allow `dockerd` and `sshd` to start normally so the workspace never bricks on a driver hiccup.

---

## 4. Rootless DinD vs. Rootful DinD Comparison

| Dimension | Embedded **Rootless** DinD | Embedded **Rootful** DinD |
| --- | --- | --- |
| **Outer container privileges** | Still requires `privileged: true` **or** `seccomp=unconfined` + `apparmor=unconfined` + `systempaths=unconfined` + nested userns ([`docker-library/docker#291`](https://github.com/docker-library/docker/issues/291)). | Requires `privileged: true`. |
| **Effect of host `/proc/driver/nvidia` overmounts** | **Fatal (`EPERM`)** on `mount("proc", ...)` for `runc` and `update-ldcache` (`fs/namespace.c` `mount_too_revealing()`, [`#168`](https://github.com/NVIDIA/nvidia-container-toolkit/issues/168), [`runc#1658`](https://github.com/opencontainers/runc/issues/1658)). Breaks even non-GPU nested containers unless host disables `disable-device-node-modification` (CDI) or outer container is `privileged: true` and unmounts `/proc/driver/nvidia*`. | **No issue.** Outer container remains in initial user namespace with real `CAP_SYS_ADMIN`; `mount("proc", ...)` succeeds despite `/proc/driver/nvidia*` overmounts. |
| **Device node creation (`mknod`) & cgroups** | Cannot `mknod` (`runc` falls back to bind-mounting `/dev/nvidia*`); cannot enforce per-container device cgroup rules (`ToRootless` clears `Resources.Devices`). Legacy hook fails on BPF cgroups without `no-cgroups = true` (`#1487`). | Native `mknod` and cgroup v1/v2 device filtering work natively. |
| **Host `/dev/nvidia*` permission sensitivity** | Breaks with `NVML: Insufficient Permissions` if host uses `0660 root:video` instead of `0666` (`#210`, `#268`). | Works regardless of `0660 root:video` because inner `dockerd` runs as real UID 0. |
| **`--gpus all` via CDI (Docker >= 29 + `nvidia-container-toolkit-base`)** | Works *only* if host `/proc` overmount blocker and `/dev/nvidia*` permissions are resolved externally. | **Works out of the box** with `nvidia-container-toolkit-base` + boot-time `nvidia-ctk cdi generate --output=/var/run/cdi/nvidia.yaml`. |
| **GPU-less host degradation** | Graceful no-op (if guarded). | Graceful no-op (if guarded). |
| **Overall nested GPU verdict** | **Not viable without host-side workarounds or outer `--privileged` + unmount** (defeating rootless isolation). Recommend ruling nested GPU **out of scope** if DinD is rootless. | **Viable and low-complexity** (~1 apt package in Image contract + guarded boot-time CDI generation). Recommend keeping nested GPU **in scope** if DinD is rootful. |

---

## Sources

- NVIDIA Container Toolkit — Installation Guide (Rootless mode & `no-cgroups`): https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/install-guide.html
- NVIDIA Container Toolkit — Support for Container Device Interface (CDI / JIT-CDI / `nvidia-cdi-refresh`): https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/cdi-support.html
- NVIDIA Container Toolkit — Specialized Configurations (`NVIDIA_VISIBLE_DEVICES`, `NVIDIA_DRIVER_CAPABILITIES`): https://docs.nvidia.com/datacenter/cloud-native/container-toolkit/latest/docker-specialized.html
- `NVIDIA/nvidia-container-toolkit` source (`api/config/v1/config.go`, `cmd/nvidia-ctk/cdi/generate/generate.go`, `pkg/nvcdi/lib-nvml.go`, `pkg/nvcdi/driver-nvml.go`, `pkg/nvcdi/common-nvml.go`, `pkg/nvcdi/full-gpu-nvml.go`, `internal/lookup/root/root.go`, `internal/ldconfig/ldconfig.go`, `internal/ldconfig/ldconfig_linux.go`, `cmd/nvidia-cdi-hook/disable-device-node-modification/params_linux.go`, `packaging/debian/control`): https://github.com/NVIDIA/nvidia-container-toolkit
- `NVIDIA/nvidia-container-toolkit` issues:
  - `#168` (Nested container `mount "proc" to "/proc": Operation not permitted` due to `/proc/driver/nvidia` overmounts): https://github.com/NVIDIA/nvidia-container-toolkit/issues/168
  - `#189` (Rootless Docker cgroup v2 & `no-cgroups`): https://github.com/NVIDIA/nvidia-container-toolkit/issues/189
  - `#210` & `#268` (Rootless `Failed to initialize NVML: Insufficient Permissions` when `/dev/nvidia*` is `0660 root:video`): https://github.com/NVIDIA/nvidia-container-toolkit/issues/210 , https://github.com/NVIDIA/nvidia-container-toolkit/issues/268
  - `#290` (Nested Docker in unprivileged vs. privileged container cgroup `devices.allow` error): https://github.com/NVIDIA/nvidia-container-toolkit/issues/290
  - `#434` (Rootless Docker CDI spec directory resolution): https://github.com/NVIDIA/nvidia-container-toolkit/issues/434
  - `#1036` (Rootless Docker NVML driver not loaded until host initializes driver): https://github.com/NVIDIA/nvidia-container-toolkit/issues/1036
  - `#1487` (v1.18.0 rootless Docker `bpf_prog_query(BPF_CGROUP_DEVICE)` regression on `--gpus all`): https://github.com/NVIDIA/nvidia-container-toolkit/issues/1487
  - `#1788` (CDI in DinD — toolkit binaries do not need to match host driver version): https://github.com/NVIDIA/nvidia-container-toolkit/issues/1788
- `NVIDIA/libnvidia-container` source (`src/nvc_mount.c` — `mount_procfs()` overmounting `/proc/driver/nvidia` and `mount_device()`): https://github.com/NVIDIA/libnvidia-container/blob/master/src/nvc_mount.c
- `moby/moby` source & PRs:
  - `contrib/dockerd-rootless.sh`, `daemon/cdi.go`, `daemon/devices_nvidia_linux.go`, `daemon/oci_linux.go`, `daemon/internal/rootless/specconv/specconv_linux.go`: https://github.com/moby/moby
  - `#47676` (Rootless Docker CDI spec access): https://github.com/moby/moby/issues/47676
  - `#48541` (Dockerd rootless `/etc/cdi` and `/var/run/cdi`): https://github.com/moby/moby/pull/48541
  - `#49963` (Enable CDI by default in Docker Engine 28.3+): https://github.com/moby/moby/pull/49963
  - `#50228` (Use CDI device driver first to handle `--gpus` for NVIDIA devices): https://github.com/moby/moby/pull/50228
  - `#51624` (Rootless CDI: read `$XDG_CONFIG_HOME/cdi` and `$XDG_RUNTIME_DIR/cdi` + `EvalSymlinks`): https://github.com/moby/moby/pull/51624
- `opencontainers/runc` source & issues:
  - `libcontainer/rootfs_linux.go` (`createDevices()` bind-mounting device nodes in user namespaces instead of `mknod`): https://github.com/opencontainers/runc/blob/master/libcontainer/rootfs_linux.go
  - `#1658` (Rootless container inside Docker failing `mount("proc", ...)` with `EPERM`): https://github.com/opencontainers/runc/issues/1658
- `docker-library/docker` issue `#291` (`docker:dind-rootless` privilege requirements): https://github.com/docker-library/docker/issues/291
- Container Device Interface (CDI) Specification (`SPEC.md` v1.1.0): https://github.com/cncf-tags/container-device-interface/blob/master/SPEC.md
- Linux kernel `fs/namespace.c` (`mount_too_revealing()` / `mnt_already_visible()`) and `user_namespaces(7)`: https://github.com/torvalds/linux/blob/master/fs/namespace.c , https://man7.org/linux/man-pages/man7/user_namespaces.7.html
- Nixpkgs NVIDIA Container Toolkit issues (`#419597`, `#473545`): https://github.com/NixOS/nixpkgs/issues/419597 , https://github.com/NixOS/nixpkgs/issues/473545
