# Rootless Docker-in-Docker inside `rtx-workspace` (Ubuntu 26.04)

Research for issue #56: technical requirements, Nix vs. apt split, non-systemd daemon lifecycle, `/nix` single-volume storage, networking, and rootful fallback baseline for running an embedded rootless Docker daemon (`dockerd`) inside the `rtx-workspace` Ubuntu 26.04 container without systemd and without `sudo`.

## Executive Summary

Running an embedded **rootless `dockerd`** inside `rtx-workspace` is viable and fits the repository's **Image contract** and **Default profile** cleanly:

- **Image contract (`src/Dockerfile`, apt)**: Only `uidmap` (providing setuid/file-cap `newuidmap` and `newgidmap`), subordinate ID ranges in `/etc/subuid` and `/etc/subgid` for `ubuntu` (e.g. `ubuntu:100000:65536`), and a writable runtime directory (e.g. `/run/user/1000` or `$HOME/.docker/run`) must live in the image. The Nix store is read-only and cannot carry setuid bits or `cap_setuid`/`cap_setgid` file capabilities, so `uidmap` cannot be installed via Nix.
- **Default profile (`src/user-install.sh`, `DOCKER` Bundle)**: Replacing `nixpkgs#docker-client` with `nixpkgs#docker` delivers a self-sufficient, wrapped rootless stack on both `x86_64-linux` and `aarch64-linux`: `docker` (with `docker-compose` and `docker-buildx` CLI plugins pre-wired via `DOCKER_CLI_PLUGIN_DIRS`), `dockerd`, `dockerd-rootless` (wrapped `contrib/dockerd-rootless.sh`), `containerd`, `containerd-shim-runc-v2`, `runc`, `docker-init` (`tini-static`), `rootlesskit`, `slirp4netns`, `fuse-overlayfs`, `iptables`, `iproute2`, `nftables` (Docker 29+), and `util-linuxMinimal`. No vendor static binaries are needed.
- **Host / outer container runtime flags**: Least-privilege outer flags are `--security-opt seccomp=unconfined`, `--security-opt apparmor=unconfined`, `--security-opt systempaths=unconfined` (required for inner `/proc` mounts), plus `--device /dev/net/tun` (for `slirp4netns`/`pasta` TAP networking) and `--device /dev/fuse` (only if falling back to `fuse-overlayfs`). `--privileged` is the short equivalent used by `docker:dind-rootless` and `moby/buildkit:rootless`.
- **Non-systemd startup**: `dockerd-rootless` runs directly as `ubuntu` without systemd or `dbus-user-session` as long as `XDG_RUNTIME_DIR` is set and writable (e.g. `/run/user/1000` or `/tmp/docker-run-1000`) and `DOCKER_HOST=unix://$XDG_RUNTIME_DIR/docker.sock` is exported.
- **Storage on `/nix`**: Because `/nix` is a Docker named volume (ext4/xfs on the host, **not** the container's overlayfs rootfs), storing `data-root` at `/nix/ubuntu/.local/share/docker` avoids overlay-on-overlay issues. On Linux kernel >= 5.11, native unprivileged `overlay2` works directly; `fuse-overlayfs` is the fallback for older kernels (4.18–5.10) or restricted filesystems. State survives container recreation automatically inside the single `/nix` volume.
- **Networking**: `slirp4netns` + `builtin` port driver is the default in `dockerd-rootless` (already bundled in `nixpkgs#docker`). Published ports bind on the container's loopback/interfaces (>= 1024) and work transparently over SSH port forwarding (`ssh -L`).

---

## 1. Host & Container Runtime Prerequisites

Running rootless `dockerd` inside an outer Docker container requires the outer container to permit nested user, mount, PID, and network namespaces, as well as filesystem mounts inside those namespaces.

### Outer Container Runtime Flags

| Mechanism | Required for | Least-privilege flag | Notes |
| --- | --- | --- | --- |
| Syscalls (`unshare`, `clone`, `mount`, `pivot_root`) | RootlessKit + `runc` | `--security-opt seccomp=unconfined` | Docker's default seccomp profile blocks `unshare` and `mount` ([moby/buildkit `docs/rootless.md`](https://github.com/moby/buildkit/blob/master/docs/rootless.md#docker)). |
| AppArmor mount / userns restrictions | Inner mounts & userns | `--security-opt apparmor=unconfined` | Required on AppArmor hosts (including Ubuntu 24.04+ hosts where `kernel.apparmor_restrict_unprivileged_userns=1` is enabled). |
| Unmasked `/proc` | Inner PID namespaces (`runc` / BuildKit) | `--security-opt systempaths=unconfined` | Without this, inner `mount proc:/proc` fails with `operation not permitted` ([moby/buildkit `docs/rootless.md`](https://github.com/moby/buildkit/blob/master/docs/rootless.md#error-mount-procproc-via-procself-fd6-flags-0xe-operation-not-permitted)). |
| TUN/TAP device | `slirp4netns` / `pasta` networking | `--device /dev/net/tun` | Needed to create `tap0` inside the rootless network namespace. |
| FUSE device | `fuse-overlayfs` storage driver | `--device /dev/fuse` | Only needed if native `overlay2` is unavailable and `fuse-overlayfs` is used. |
| Shorthand alternative | All of the above | `--privileged` | Official `docker:dind-rootless` and `moby/buildkit:rootless` document `--privileged` as the concise option when running rootless inside a container ([moby/buildkit `docs/rootless.md`](https://github.com/moby/buildkit/blob/master/docs/rootless.md#docker)). |

### Host Kernel Prerequisites

- **User namespaces enabled**: `user.max_user_namespaces` > 0 (e.g. `28633` or higher) and on Debian-derived kernels `kernel.unprivileged_userns_clone=1` ([docker-library/docker `dockerd-entrypoint.sh`](https://github.com/docker-library/docker/blob/master/dockerd-entrypoint.sh)).
- **Ubuntu 24.04+ hosts**: `kernel.apparmor_restrict_unprivileged_userns=1` blocks unprivileged userns unless the outer container runs with `--security-opt apparmor=unconfined` (or `--privileged`), or the host sets `kernel.apparmor_restrict_unprivileged_userns=0` ([Docker Rootless Troubleshoot](https://docs.docker.com/engine/security/rootless/troubleshoot/)).
- **Kernel >= 5.11**: Enables native unprivileged `overlay2` inside user namespaces. Kernel 4.18–5.10 requires `fuse-overlayfs` + `--device /dev/fuse` ([Docker Rootless Troubleshoot](https://docs.docker.com/engine/security/rootless/troubleshoot/)).

### Inner Container Prerequisites (`/etc/subuid` and `/etc/subgid`)

RootlessKit requires at least 65,536 subordinate UIDs and GIDs for `ubuntu` (UID 1000) in `/etc/subuid` and `/etc/subgid` ([Docker Rootless Prerequisites](https://docs.docker.com/engine/security/rootless/), [RootlessKit README](https://github.com/rootless-containers/rootlesskit/blob/master/README.md#subuid)):

```text
ubuntu:100000:65536
```

In `docker-library/docker`'s [`Dockerfile-dind-rootless.template`](https://github.com/docker-library/docker/blob/master/Dockerfile-dind-rootless.template), these entries are written at image build time into `/etc/subuid` and `/etc/subgid`.

---

## 2. Nix (`DOCKER` Bundle) vs. apt (`Image contract`) Split

### What MUST Live in `src/Dockerfile` (apt / Image contract)

1. **`uidmap` (`newuidmap` and `newgidmap`)**:
   - RootlessKit executes `newuidmap(1)` and `newgidmap(1)` to write multi-UID/GID ranges into `/proc/<pid>/uid_map` and `/proc/<pid>/gid_map` ([RootlessKit README](https://github.com/rootless-containers/rootlesskit/blob/master/README.md#what-rootlesskit-actually-does)).
   - Both binaries require either the setuid-root bit or `cap_setuid=ep` / `cap_setgid=ep` file capabilities ([Docker Rootless Docs](https://docs.docker.com/engine/security/rootless/)).
   - **Why Nix cannot provide them**: The Nix store (`/nix/store`) is read-only and owned by `ubuntu` in `rtx-workspace`'s single-user Nix setup; Nix store derivations cannot carry setuid bits or Linux file capabilities. Therefore, `uidmap` **must** be installed via `apt-get` in `src/Dockerfile`.
2. **`/etc/subuid` and `/etc/subgid` entries for `ubuntu`**:
   - Must be provisioned as root in `src/Dockerfile` (e.g. `ubuntu:100000:65536` in both files).
3. **Writable `XDG_RUNTIME_DIR` parent (optional but clean)**:
   - Creating `/run/user/1000` owned by `ubuntu:ubuntu` (mode `0700`) in `src/Dockerfile` or `src/docker-entrypoint.sh` matches the standard Linux convention used by `docker:dind-rootless` (`mkdir /run/user && chmod 1777 /run/user` in [`Dockerfile-dind-rootless.template`](https://github.com/docker-library/docker/blob/master/Dockerfile-dind-rootless.template)). Note that `/run` is ephemeral across container restarts, which is desirable for sockets and PID/state files.

### What Lives in `src/user-install.sh` (`DOCKER` Bundle, Nix)

Inspecting [`pkgs/applications/virtualization/docker/default.nix`](https://github.com/NixOS/nixpkgs/blob/master/pkgs/applications/virtualization/docker/default.nix) in `NixOS/nixpkgs` shows that `nixpkgs#docker` (currently `docker_29` = `29.4.0` on `nixpkgs-unstable`, with `docker_28` = `28.5.2` also available) is **completely self-sufficient** for rootless Docker on both `x86_64-linux` and `aarch64-linux`:

- **`$out/bin/docker`**: CLI binary wrapped with `DOCKER_CLI_PLUGIN_DIRS` pointing to `docker-buildx` and `docker-compose` (`buildxSupport ? true`, `composeSupport ? true`), plus bash/fish/zsh shell completions.
- **`$out/bin/dockerd`**: Daemon binary wrapped with `PATH` containing:
  - `containerd`, `containerd-shim-runc-v2`, `runc`, `docker-init` (`tini-static`)
  - `iproute2`, `iptables`, `e2fsprogs`, `xz`, `xfsprogs`, `procps`, `util-linuxMinimal`, `gitMinimal`
  - `nftables` (linked/available in Docker 29+)
- **`$out/bin/dockerd-rootless`**: Wrapped `contrib/dockerd-rootless.sh` with `PATH` prefixed with all daemon tools above **plus** `extraUserPath`:
  - `rootlesskit`
  - `slirp4netns`
  - `fuse-overlayfs`

#### Nix-specific Caveats

1. **Binary name**: Nixpkgs installs the wrapped rootless launcher as `dockerd-rootless` (without the `.sh` suffix), while the unwrapped script sits at `$out/libexec/docker/dockerd-rootless.sh`.
2. **`PATH` for `newuidmap`/`newgidmap`**: `makeWrapper` uses `--prefix PATH : ...`, so `/usr/bin` (where apt's `newuidmap` and `newgidmap` live) remains on `PATH` and is found by `rootlesskit`.
3. **Optional `pasta` driver**: `nixpkgs#docker` bundles `slirp4netns` in `extraUserPath`, not `passt` (`pasta`). If `pasta` is desired later, `nixpkgs#passt` can be added to the `DOCKER` Bundle alongside `nixpkgs#docker`.
4. **No vendor static binaries needed**: Because `nixpkgs#docker` already wraps `dockerd-rootless` with matching versions of `moby`, `containerd`, `runc`, `rootlesskit`, `slirp4netns`, `fuse-overlayfs`, `docker-compose`, and `docker-buildx`, there is no need to carve out Docker's static rootless tarball (`https://get.docker.com/rootless`).

---

## 3. Non-Systemd Daemon Startup & Lifecycle

`rtx-workspace` runs `sshd` as PID 1 (via `exec /usr/sbin/sshd -D -e -f /etc/sshd/sshd_config_ubuntu` in `src/docker-entrypoint.sh`) with **no systemd** and **no `dbus-user-session`**.

### How `dockerd-rootless` Works Without Systemd

From [`contrib/dockerd-rootless.sh`](https://github.com/moby/moby/blob/master/contrib/dockerd-rootless.sh):

1. It checks that `XDG_RUNTIME_DIR` is set and writable and that `HOME` exists.
2. It verifies `id -u` != `0` (must run as `ubuntu`, never root).
3. It re-execs itself inside `rootlesskit`:
   ```sh
   exec rootlesskit \
     --state-dir=$DOCKERD_ROOTLESS_ROOTLESSKIT_STATE_DIR \
     --net=slirp4netns --mtu=65520 \
     --slirp4netns-sandbox=auto \
     --slirp4netns-seccomp=auto \
     --disable-host-loopback --port-driver=builtin \
     --copy-up=/etc --copy-up=/run \
     --propagation=rslave \
     --detach-netns \
     "$0" "$@"
   ```
4. Inside the RootlessKit child namespace, it removes stale `/run/docker`, `/run/containerd`, and `/run/xtables.lock`, enables IPv4/IPv6 forwarding in the detached netns via `nsenter`, and `exec`s `dockerd`.
5. `dockerd` listens on `unix://$XDG_RUNTIME_DIR/docker.sock` by default when running rootless, and stores its data in `$HOME/.local/share/docker` (unless overridden via `--data-root` or `~/.config/docker/daemon.json`).

### Required Environment Variables

| Variable | Value | Purpose |
| --- | --- | --- |
| `XDG_RUNTIME_DIR` | `/run/user/1000` (or `/tmp/docker-run-1000`) | Required by `dockerd-rootless`; holds `docker.sock` and `dockerd-rootless/` state dir. Must be writable by `ubuntu` and ideally ephemeral (cleared on container restart). |
| `DOCKER_HOST` | `unix:///run/user/1000/docker.sock` | Tells `docker`, `docker compose`, and `docker buildx` to talk to the rootless daemon instead of `/var/run/docker.sock`. |

Note on `dbus-user-session` and cgroups: `dbus-user-session` is only required for systemd user-session cgroup v2 delegation (resource limits like `--cpus` / `--memory`). Without systemd/dbus, `dockerd-rootless` runs normally with cgroup driver `none` (containers run without per-container cgroup resource limits).

### On-Demand Lifecycle Without `sudo`

Because `ubuntu` owns the entire rootless process tree (`rootlesskit` -> `dockerd` -> `containerd`), `ubuntu` can start, check, and stop the daemon cleanly without `sudo`:

- **Start (background)**: Ensure `XDG_RUNTIME_DIR` exists (`mkdir --parents --mode=700 "${XDG_RUNTIME_DIR}"`), clean stale PID/state if no daemon is running, and launch `dockerd-rootless` detached (e.g. `nohup dockerd-rootless > "${XDG_RUNTIME_DIR}/dockerd.log" 2>&1 &`).
- **Status / readiness**: `docker info > /dev/null 2>&1` (with `DOCKER_HOST` set) or checking `"${XDG_RUNTIME_DIR}/dockerd-rootless/child_pid"` + `kill -0`.
- **Stop**: Send `SIGTERM` to the `rootlesskit` parent PID (which propagates shutdown cleanly to `dockerd` and `containerd`).

---

## 4. Single-Volume Storage (`/nix`) & Storage Drivers

In `rtx-workspace`, `VOLUME /nix` is the single persistent named volume, and `ubuntu`'s home is `/nix/ubuntu` (symlinked from `/home/ubuntu`).

### Default `data-root` Placement

Rootless `dockerd` defaults its `data-root` to `$HOME/.local/share/docker` — which in `rtx-workspace` resolves to **`/nix/ubuntu/.local/share/docker`**, automatically inside the `/nix` named volume.

### Storage Drivers & Overlay-on-Overlay Behavior

Because `/nix` is a Docker named volume backed directly by the host filesystem (typically `ext4` or `xfs`, **not** the outer container's `overlay2` rootfs), placing `data-root` under `/nix` **avoids overlay-on-overlay entirely**:

| Driver | Kernel requirement | Device requirement | Behavior on `/nix` volume |
| --- | --- | --- | --- |
| `overlay2` (native) | Linux >= 5.11 | None | **Recommended default.** Unprivileged overlayfs in user namespaces works natively on ext4/xfs volumes with near-native performance ([Red Hat Blog](https://www.redhat.com/en/blog/podman-rootless-overlay), [Docker Rootless Troubleshoot](https://docs.docker.com/engine/security/rootless/troubleshoot/)). |
| `fuse-overlayfs` | Linux >= 4.18 | `--device /dev/fuse` | **Automatic fallback** when native `overlay2` is unavailable (older kernels or host filesystems that disallow unprivileged overlayfs). Bundled in `nixpkgs#docker`. |
| `vfs` | Any | None | Last-resort fallback; copies full layers on every operation (high disk usage and slow). |

### Persistence Across Container Recreation

- Images, layers, build cache, and inner Docker volumes under `/nix/ubuntu/.local/share/docker` **survive outer container recreation** because they live on the `/nix` named volume.
- Ephemeral runtime state (`docker.sock`, `dockerd-rootless/` state dir, PID files) should stay on `/run/user/1000` (outside `/nix`), so a recreated container starts with a clean runtime directory and no stale socket/lock files.

---

## 5. Networking & Compose/Buildx Inside Rootless DinD

### Network & Port Drivers

From [`contrib/dockerd-rootless.sh`](https://github.com/moby/moby/blob/master/contrib/dockerd-rootless.sh):

| Network driver | Default port driver | Availability in `nixpkgs#docker` | Notes |
| --- | --- | --- | --- |
| `slirp4netns` | `builtin` | **Bundled (default)** | MTU 65520, fast port forwarding, no SUID, works out of the box with `--device /dev/net/tun`. |
| `pasta` (`passt`) | `implicit` | Requires `nixpkgs#passt` | Experimental; fast port forwarding and source IP preservation, but has known AppArmor caveats on some Ubuntu hosts ([RootlessKit Pasta docs](https://zread.ai/rootless-containers/rootlesskit/13-pasta-experimental-driver)). |
| `gvisor-tap-vsock` | `builtin` | Fallback if `slirp4netns` absent | Not needed when `slirp4netns` is bundled. |

### Published Ports & SSH Port Forwarding

- Inner containers published with `-p 8080:80` (or `-p 127.0.0.1:8080:80`) bind on the outer `rtx-workspace` container's loopback/interfaces via RootlessKit's `builtin` port driver.
- Because the developer connects to `rtx-workspace` over SSH, `ssh -L 8080:127.0.0.1:8080 <workspace>` (or VS Code Remote-SSH automatic port forwarding) forwards directly to `127.0.0.1:8080` inside the workspace container, reaching the inner container transparently.
- **Privileged ports (< 1024)**: Cannot be bound by rootless `dockerd` unless `net.ipv4.ip_unprivileged_port_start=0` is set in the outer container's network namespace. Using ports >= 1024 works with zero extra configuration.
- **Container IPs**: Inner container bridge IPs (e.g. `172.17.0.x`) exist only inside RootlessKit's network namespace and are not directly reachable from the outer container; always use `-p` port publishing ([Docker Rootless Troubleshoot](https://docs.docker.com/engine/security/rootless/troubleshoot/)).

### `iptables` / `nftables` on Ubuntu 26.04

- `nixpkgs#docker` (Docker 29.4.0) includes both `iptables` (in `extraPath`) and `nftables` (in `buildInputs`).
- Inside RootlessKit's network namespace, `ubuntu` has `CAP_NET_ADMIN` within the user namespace, so `dockerd` configures NAT/bridge rules inside its own netns without affecting the host or outer container.
- `contrib/dockerd-rootless.sh` explicitly enables `net.ipv4.ip_forward=1` and `net.ipv6.conf.all.forwarding=1` inside the detached netns via `nsenter`, which is required when Docker uses `--firewall-backend=nftables`.

### `docker compose` and `docker buildx`

- Both `docker-compose` and `docker-buildx` are pre-wired into `nixpkgs#docker`'s `DOCKER_CLI_PLUGIN_DIRS`, so `docker compose` and `docker buildx` work out of the box against `DOCKER_HOST=unix:///run/user/1000/docker.sock`.
- `docker buildx` using the default `docker` driver builds directly through the rootless `dockerd`'s embedded BuildKit without spawning a second nested container.

---

## 6. Rootful Fallback Baseline (Under No-`sudo` Constraint)

Strictly as a fallback comparison if rootless hits a hard blocker:

- **Privileges**: An embedded rootful `dockerd` **must** run as `root` (UID 0) and requires `--privileged` on the outer container.
- **No-`sudo` impact**: Because `ubuntu` has no `sudo`, `ubuntu` **cannot** start, stop, or restart a rootful `dockerd` on demand. Instead, `src/docker-entrypoint.sh` (which runs as `root` before `exec sshd`) would have to start and supervise `dockerd` (requiring a process supervisor or background daemon management alongside `sshd`), and add `ubuntu` to the `docker` group in `/etc/group` so SSH sessions can access `/var/run/docker.sock`.
- **Security trade-off**: Giving `ubuntu` access to a rootful `/var/run/docker.sock` inside a `--privileged` container is equivalent to giving `ubuntu` full root on the outer container (and effectively the host). Rootless `dockerd` avoids both the entrypoint supervision complexity and the rootful socket privilege escalation.

---

## Primary Sources

- Docker Official Docs — [Rootless mode](https://docs.docker.com/engine/security/rootless/)
- Docker Official Docs — [Rootless mode troubleshooting](https://docs.docker.com/engine/security/rootless/troubleshoot/)
- Moby source — [`contrib/dockerd-rootless.sh`](https://github.com/moby/moby/blob/master/contrib/dockerd-rootless.sh)
- Docker Official Images — [`Dockerfile-dind-rootless.template`](https://github.com/docker-library/docker/blob/master/Dockerfile-dind-rootless.template) and [`dockerd-entrypoint.sh`](https://github.com/docker-library/docker/blob/master/dockerd-entrypoint.sh)
- RootlessKit — [`README.md`](https://github.com/rootless-containers/rootlesskit/blob/master/README.md)
- BuildKit — [`docs/rootless.md`](https://github.com/moby/buildkit/blob/master/docs/rootless.md)
- Nixpkgs — [`pkgs/applications/virtualization/docker/default.nix`](https://github.com/NixOS/nixpkgs/blob/master/pkgs/applications/virtualization/docker/default.nix)
- Red Hat — [Podman is gaining rootless overlay support (kernel 5.11)](https://www.redhat.com/en/blog/podman-rootless-overlay)
