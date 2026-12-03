# Prototype Report: Embedded Rootless DinD (`#62`)

Throwaway prototype validating the embedded **rootless `dockerd`** architecture decided in [#60](https://github.com/Andrielson/rtx-workspace/issues/60) and [#61](https://github.com/Andrielson/rtx-workspace/issues/61) on branch `prototype/embedded-dind`.

**Verdict: VIABLE WITHOUT `privileged: true` OR `cap_add` — WITH ONE ESSENTIAL `src/Dockerfile` ADDITION (`setcap` ON `newuidmap`/`newgidmap`).**

## How to run the prototype

```bash
bun tests/prototype-verify.ts
```

The harness builds `tests/docker-compose.prototype.yml` (no `/var/run/docker.sock`, no `group_add`, no `privileged: true`, no `cap_add`) and exercises every requirement in `#62` end-to-end, cleaning up its throwaway Compose stacks afterwards.

## Environment tested

- Host kernel: Linux `7.1.13+deb13-amd64` (Debian 13)
- Outer Docker Engine: `29.10.1` (`linux/x86_64`)
- Base image: `ubuntu:26.04`
- Inner Docker (from `nixpkgs#docker` on `nixpkgs-unstable`): `docker 29.9.3`, `docker-buildx 0.38.1`, `docker-compose 5.8.0`

## Empirical findings & spec adjustments surfaced by prototyping

1. **Critical catch — Ubuntu `uidmap` ships setuid-root, which fails `EPERM` without `CAP_SYS_ADMIN` unless converted to file capabilities (`libcap2-bin` + `setcap`):**
   - Ubuntu 26.04's `uidmap` (`1:4.17.4-2ubuntu3`) installs `/usr/bin/newuidmap` and `/usr/bin/newgidmap` with mode `4755` (setuid-root).
   - Inside a non-privileged container (`CapBnd = 00000000a80425fb`, no `CAP_SYS_ADMIN`), when `ubuntu` (UID 1000) spawns a child user namespace (`ns->owner = 1000`), setuid-root `newuidmap` runs with `euid = 0 != ns->owner`. Linux `map_write()`'s `ns_capable(ns, CAP_SYS_ADMIN)` check falls back to the parent namespace and rejects the write with `Operation not permitted`.
   - **Fix validated in this prototype:** Install `libcap2-bin` alongside `uidmap` in `src/Dockerfile` and switch both binaries from setuid-root to Linux file capabilities:

     ```dockerfile
     chmod 0755 /usr/bin/newuidmap /usr/bin/newgidmap \
       && setcap cap_setuid+ep /usr/bin/newuidmap \
       && setcap cap_setgid+ep /usr/bin/newgidmap
     ```

     With file capabilities, `newuidmap`/`newgidmap` run with `euid = 1000 == ns->owner` (satisfying `ns_capable(ns, CAP_SYS_ADMIN)` natively) while gaining only `CAP_SETUID`/`CAP_SETGID` (already in Docker's default `CapBnd`). File-capability xattrs (`security.capability`) survive BuildKit image build and export cleanly (`getcap` confirmed). No `privileged: true` and no `cap_add` are required.
2. **Ubuntu 26.04 already ships `ubuntu:100000:65536` in `/etc/subuid` and `/etc/subgid`:**
   - Guard the provisioning in `src/Dockerfile` (`grep --quiet '^ubuntu:' /etc/subuid || printf '%s\n' 'ubuntu:100000:65536' >> /etc/subuid`, and likewise for `/etc/subgid`) so image builds do not create duplicate entries.
3. **`src/.dockerignore` is an allowlist:**
   - Adding `src/dockerd-ctl.sh` requires adding `!dockerd-ctl.sh` to `src/.dockerignore`.
4. **Docker 29 reports `Driver=overlayfs` (containerd image store) and falls back cleanly from `nft` to `iptables`:**
   - Observed `docker info`: `Version=29.9.3 | Driver=overlayfs | Root=/nix/ubuntu/.local/share/docker | Cgroup=none | SecOpts=[name=seccomp,profile=builtin name=rootless name=cgroupns] | Firewall=iptables`.
   - `dockerd.log` logs `Failed to find nft tool: exec: "nft": executable file not found in $PATH` and automatically uses `iptables` (bundled in `nixpkgs#docker`), which works cleanly for bridge networks, Compose networks, and published ports.
   - Acceptance tests in `#63` should match `overlayfs` or `overlay2` (native kernel overlay), never `vfs`.
5. **Docker Engine translates `systempaths=unconfined` into empty `MaskedPaths`/`ReadonlyPaths`:**
   - `docker inspect` does not echo `"systempaths=unconfined"` in `HostConfig.SecurityOpt`; instead it sets `HostConfig.MaskedPaths: []` and `HostConfig.ReadonlyPaths: []`. Acceptance assertions in `#63` should inspect those fields.
6. **Same-container `docker restart` vs. container recreation + PID-reuse safety:**
   - On container `--force-recreate`, `/run/user/1000` is empty on boot.
   - On same-container `docker restart`, `/run` sits on the container's writable layer rather than a tmpfs, so stale `dockerd.pid`/`docker.sock`/`dockerd-rootless` would survive unless cleaned. Clearing them in `src/docker-entrypoint.sh`'s `ensure_runtime_dir()` at every boot plus checking `/proc/<pid>/comm == rootlesskit` in `dockerd-ctl` (after startup) prevents stale state or recycled PIDs from confusing `dockerd-ctl`.
   - During the brief startup window inside `dockerd-ctl start`, Nix's `dockerd-rootless` wrapper runs through `sh` before `exec rootlesskit`, so the startup poll loop must check raw `kill -0 "${pid}"` rather than `comm == rootlesskit`.
7. **Custom `XDG_RUNTIME_DIR` override requires matching `DOCKER_HOST` (or explicit probe socket in `dockerd-ctl`):**
   - Because the image bakes `DOCKER_HOST="unix:///run/user/1000/docker.sock"`, overriding `XDG_RUNTIME_DIR` _alone_ starts `dockerd-rootless` on `${XDG_RUNTIME_DIR}/docker.sock` while `dockerd-ctl`'s readiness probe (`docker info`) still queries the baked `/run/user/1000/docker.sock` and times out.
   - Overriding both `XDG_RUNTIME_DIR` and `DOCKER_HOST="unix://${XDG_RUNTIME_DIR}/docker.sock"` works end-to-end (`start`, `docker run`, `stop`). In the final spec (`#63`), `dockerd-ctl` should either explicitly pass `DOCKER_HOST="unix://${SOCKET_PATH}"` on its internal readiness/status probes or document the paired-override contract.
8. **ARM64 (`aarch64-linux`) evaluation verified; runtime untested on x86_64 host:**
   - `nix eval --raw nixpkgs#legacyPackages.aarch64-linux.docker.outPath` resolves cleanly to `docker-29.9.3` (`/nix/store/bsdvazs0w3h9w4s17yb52300far64524-docker-29.9.3`).
   - Full `arm64` container runtime execution was not tested on this `x86_64` host (no QEMU/binfmt emulation installed); end-to-end `arm64` runtime validation remains for CI/multi-arch verification.

## Concrete measurements

### Image size delta (`src/Dockerfile`)

| Artifact                                                               | Value                                                            | Notes                                                                                                    |
| ---------------------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| New apt packages (`uidmap` + `libsubid5` + `libcap2-bin` + `libcap2`)  | **435 KiB** installed (`138 + 71 + 133 + 93 KiB`)                | Measured via `dpkg-query` inside the built image                                                         |
| `src/dockerd-ctl.sh` (`/usr/local/bin/dockerd-ctl`)                    | **~4.5 KiB**                                                     | Shell script                                                                                             |
| Fresh apples-to-apples image size (`main` vs. prototype, `--no-cache`) | `838,689,360 B` (`799.84 MiB`) -> `839,315,958 B` (`800.43 MiB`) | **Exact true delta: `+626,598 B` (`+611.9 KiB` / `+0.60 MiB`)** against the same `ubuntu:26.04` snapshot |

### `/nix` volume size & first-boot provisioning delta (`nixpkgs#docker-client` vs. `nixpkgs#docker`)

| Metric                                             | Baseline (`nixpkgs#docker-client`) | Prototype (`nixpkgs#docker`)   | Delta                          |
| -------------------------------------------------- | ---------------------------------- | ------------------------------ | ------------------------------ |
| Standalone Nix paths fetched                       | 11                                 | 104                            | +93 paths                      |
| Standalone Nix download                            | 44.8 MiB                           | 223.9 MiB                      | +179.1 MiB                     |
| Standalone closure size                            | 175.7 MiB (`184,182,320 B`)        | 699.4 MiB (`733,418,216 B`)    | +523.8 MiB                     |
| Standalone `nix profile add` time                  | 7.56 s                             | 8.86 s                         | +1.30 s                        |
| Combined `linux` + `docker` paths fetched          | 380                                | 413                            | **+33 net new paths**          |
| Combined `linux` + `docker` Nix download           | 393.9 MiB                          | 476.3 MiB                      | **+82.4 MiB download**         |
| Combined `linux` + `docker` `/nix` volume size     | `2,119,791,095 B` (`1.97 GiB`)     | `2,476,995,372 B` (`2.31 GiB`) | **`+357.2 MB` (`+340.7 MiB`)** |
| Combined `linux` + `docker` `user-install.sh` time | 22.25 s                            | 21.05 s                        | ~0 s (within network variance) |

### Daemon startup & lifecycle timings

| Event                                                               | Measured time           |
| ------------------------------------------------------------------- | ----------------------- |
| Cold `dockerd-ctl start` (fresh `/nix` volume, over SSH)            | **774–900 ms** (~0.8 s) |
| Warm `dockerd-ctl start` after container `--force-recreate`         | **853–871 ms**          |
| Warm `dockerd-ctl start` after same-container `docker restart`      | **787 ms**              |
| Crash-recovery `dockerd-ctl start` after `SIGKILL` on `rootlesskit` | **816–833 ms**          |

## Verification checklist (all passed)

- [x] Non-privileged outer container (`Privileged: false`, no `cap_add`, no `/var/run/docker.sock`, no `sudo`), `security_opt: [apparmor=unconfined, seccomp=unconfined, systempaths=unconfined]`, long-syntax `/dev/net/tun`
- [x] `XDG_RUNTIME_DIR` and `DOCKER_HOST` present across bare `docker exec`, `ssh host <cmd>`, SSH login shell, and non-interactive `BASH_ENV` subshells
- [x] Strictly on-demand lifecycle (`stopped` on boot, `dockerd-ctl` refuses `root`, idempotent `start`/`stop`, `restart`, `status`, `logs`)
- [x] Custom `XDG_RUNTIME_DIR` override contract verified (paired with matching `DOCKER_HOST`; documented mismatched-`DOCKER_HOST` edge case when overriding `XDG_RUNTIME_DIR` alone)
- [x] `docker info` confirms `rootless` + native kernel `overlayfs` on `/nix/ubuntu/.local/share/docker` + `iptables` firewall backend
- [x] `docker run` and bidirectional relative bind mounts from `/nix/ubuntu`
- [x] `docker build` / Buildx (`v0.38.1`) building and running a custom image
- [x] `docker compose` (`v5.8.0`) with relative bind mount + published port `127.0.0.1:18080` reachable inside the workspace and externally over SSH local port forwarding (`ssh -L 18081:127.0.0.1:18080`)
- [x] Custom images and named inner volumes persist across `docker compose up --force-recreate` on the single `/nix` volume while `/run/user/1000` resets cleanly
- [x] Same-container `docker restart` and hard-crash (`SIGKILL`) recovery via `dockerd-ctl start`
- [x] `SKIP_USER_INSTALL_DOCKER=1` omits `docker`/`dockerd`/`dockerd-rootless`, leaves inert image prerequisites harmless, `dockerd-ctl start` prints a clear missing-binary error, and manual `nix profile add nixpkgs#docker` makes `dockerd-ctl start` succeed immediately even with `SKIP_USER_INSTALL_DOCKER=1` still exported
