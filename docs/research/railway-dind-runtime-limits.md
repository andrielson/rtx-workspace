# Railway Container Runtime Limits for Embedded DinD and Single-Volume Storage

Research report for issue `#57` (parent `#55`), investigating what Railway's container runtime actually permits as of late 2026 for running an embedded Docker daemon (`dockerd`, rootful or rootless) inside a deployed service, alongside Railway's persistent volume and SSH/TCP ingress constraints for `rtx-workspace`.

---

## Executive Summary

1. **Embedded DinD is blocked on standard Railway services (both rootful and rootless `dockerd`).** Railway enforces unprivileged OCI container execution with a fixed, non-customizable seccomp-BPF filter (`Seccomp: 2`), a read-only cgroup v2 mount, no host Docker socket, and zero customer controls for `--privileged`, `--cap-add`, `--device`, custom seccomp/AppArmor profiles, or user namespaces. Official Railway staff explicitly confirm that Docker-in-Docker is unsupported with no plans to grant the required privileges, and live 2026 reports show unprivileged user namespace creation (`CLONE_NEWUSER`) failing with `EACCES` on ordinary services (and explicitly blocked in Sandboxes/Cloud Agents).
2. **Railway Sandboxes (GA September 2026) are a separate VM product that *does* include Docker**, running isolated Linux VMs with a preinstalled `dockerd` and CLI. However, Sandboxes are ephemeral VM environments billed at higher VM rates ($50/GB-month + $50/vCPU-month), have no Railway Volumes (using disk checkpoints/forks instead), and enforce idle timeouts unless disabled on Hobby/Pro. They cannot be treated as drop-in replacements for a standard Railway service with a persistent volume.
3. **Single-volume constraint + critical `/nix` copy-up incompatibility.** Railway allows strictly **one persistent volume per service** (ext4 with `discard` over NVMe-backed 16 KB block storage, 3,000 read/write IOPS, live-resizable up to 5 GB Hobby / 1 TB Pro). Crucially, **Railway volumes are plain disk mounts, not overlays and not Docker copy-up named volumes**: mounting a fresh volume at `/nix` starts completely empty (root-owned `root:root`) and **shadows the entire `/nix` tree baked into the `rtx-workspace` image**, breaking the current `VOLUME /nix` Image contract unless the image stages the Nix seed outside `/nix` and copies/chowns it into the volume at first boot.
4. **SSH ingress requires TCP Proxy for full OpenSSH / VS Code Remote-SSH.** Railway's native `railway ssh` (`ssh.railway.com`) was upgraded in May 2026 to standard OpenSSH with SFTP, port forwarding, and persistent tmux sessions, **but explicitly does not support VS Code Remote-SSH**. Exposing `rtx-workspace`'s own `sshd` over Railway's **TCP Proxy** works, but consumes the service's sole TCP proxy slot (1 per service), uses a Railway-assigned high port, requires persisting SSH host keys on the single volume across redeploys, and requires Serverless (App Sleeping) to remain disabled.

---

## 1. Container Runtime and Isolation Model (2025–2026)

### Infrastructure: Railway Metal (Gen 1 and Gen 2)

- Railway completed its migration off GCP onto **Railway Metal** — bare-metal Supermicro servers owned and operated by Railway in US West (California), US East (Virginia), Europe West (Amsterdam), and Southeast Asia (Singapore) — by mid-2025 ([Railway Metal docs](https://docs.railway.com/platform/railway-metal); [Changelog 2025-06-27](https://railway.com/changelog/2025-06-27-metal-migration-complete)).
- In 2026, Railway began rolling out **Railway Metal Gen 2** (Supermicro H13 platforms with AMD EPYC Zen 5c 96-core/192-thread CPUs, DDR5, 12 NVMe drives per storage box, dual 100G ConnectX-6 NICs, Tomahawk 3 12.8 Tbps fabric), while retaining ~40% multi-cloud burst capacity across GCP/AWS/Metal ([Railway Metal Gen 2 blog](https://blog.railway.com/p/railway-metal-gen-2)).
- Railway operates its own custom orchestration layer rather than Kubernetes: *"Railway runs on Railway Metal, its own custom orchestration layer, so there are no Kubernetes concepts anywhere in the product"* ([Railway vs Northflank](https://docs.railway.com/platform/compare-to-northflank)).

### Undisclosed Runtime Internals vs. Confirmed Evidence

Railway explicitly withholds low-level runtime/hypervisor product names in public documentation (*"We don't usually publish specs"*, [Railway Metal Gen 2 blog](https://blog.railway.com/p/railway-metal-gen-2)). Neither `Firecracker`, `gVisor`, `Kata Containers`, `Cloud Hypervisor`, `containerd`, nor `runc` is publicly declared as the production runtime for standard Railway services.

Primary engineering sources and live container observations establish the following concrete facts:

| Workload Type | Confirmed Execution / Isolation Model | Primary Source |
|---|---|---|
| **Standard Railway Services** | Custom-orchestrated OCI/Docker containers running across *"a combination of containers and VMs"* on Metal hosts (internally called "stackers"). Network telemetry hooks directly into Linux kernel eBPF egress/ingress points and maps packets to services via **cgroup lookup**. | [eBPF Network Flows blog](https://blog.railway.com/p/network-flows-in-railway), [Deployments Reference](https://docs.railway.com/deployments/reference) |
| **Standard Railway Services (observed kernel controls)** | Live inspections of deployed services (late 2026) report: **cgroup v2 mounted read-only**, **`Seccomp: 2`** (seccomp-BPF filter mode), **`NoNewPrivs: 0`** (unless set by the workload itself), and **empty effective capabilities** (`CapPrm: 0`, `CapEff: 0`) for non-root UIDs. Even UID 0 lacks privileged capabilities such as `CAP_LINUX_IMMUTABLE` (`EPERM` on `FS_IOC_SETFLAGS`). | [cgroup delegation thread](https://station.railway.com/questions/supported-non-privileged-cgroup-delegati-daf2381f), [runtime security thread](https://station.railway.com/questions/railway-container-runtime-security-contr-4b9220b5), [FS_APPEND_FL thread](https://station.railway.com/questions/host-side-provisioning-of-linux-fs-appen-76ab9b1a) |
| **Railway Build Cells (V3 Builder)** | 256-vCPU / 512-GB bare-metal hosts partitioned into 8 **microVMs** (32 vCPU / 64 GB RAM each) running a Linux 6.x guest kernel with cgroup v2, `buildkitd`, and per-build `runc` workers (VMM product unnamed; originally communicated over a `vsock` gRPC bridge). | [New Builder Scale blog](https://blog.railway.com/p/new-builder-scale-big) |
| **Railway Sandboxes (GA Sept 2026)** | Separate product: on-demand *"isolated Linux VMs"* (VMM product unnamed) with checkpoints, forks, and a preinstalled Docker daemon (`dockerd`). Billed at VM rates ($50/GB-month + $50/vCPU-month) rather than container rates. | [Sandboxes docs](https://docs.railway.com/sandboxes), [Sandboxes GA changelog](https://railway.com/changelog/2026-09-18-railway-sandboxes), [Docker in Sandboxes changelog](https://railway.com/changelog/2026-06-12-docker-in-sandboxes) |

---

## 2. DinD Prerequisites on Standard Railway Services

### Verdict

**Neither rootful `dockerd` nor rootless `dockerd` (nor Podman / nested OCI runtimes) can be reliably or officially run inside a standard Railway service.** Railway's container runtime is intentionally locked down to prevent nested containerization and exposes zero configuration knobs to relax the sandbox.

### Prerequisite-by-Prerequisite Matrix

| Prerequisite | Status on Standard Railway Services | Primary Evidence |
|---|---|---|
| **`--privileged` mode / custom `docker run` flags** | **Blocked / Not configurable.** No service setting, `railway.toml`/`railway.json` option, or API field exists. | Official Railway staff (`brody`, Employee) on [Docker in Docker feedback](https://station.railway.com/feedback/docker-in-docker-d07c4730): *"Still not possible and it does not seem like there are currently any plans or interest in enabling the privileges needed."* / *"You simply can't do such things on Railway."* Official Railway staff on [non-root Chromium policy](https://station.railway.com/questions/non-root-chromium-sandbox-policy-for-exi-dbfb8072): *"There is no service setting or API option for a custom seccomp profile, capability adds/drops, no-new-privileges, privileged mode, or a read-only root filesystem."* |
| **Host Docker socket (`/var/run/docker.sock`)** | **Not exposed.** | Official moderator (`medim`) on [docker issue](https://station.railway.com/questions/docker-issue-f8cdf7ae): containers *"do not have the needed permissions to run docker in docker"* and Railway does not *"expose the docker socket for you."* Official template docs ([Arcane template](https://railway.com/deploy/arcane)): *"The Docker socket (`/var/run/docker.sock`) is not exposed inside Railway containers."* |
| **Linux capabilities (`CAP_SYS_ADMIN`, `CAP_NET_ADMIN`, `CAP_LINUX_IMMUTABLE`, etc.)** | **Blocked / Cannot be added.** Containers receive a restricted default capability set; `cap_add` is unavailable. | Official moderator (`milo`) on [FS_APPEND_FL thread](https://station.railway.com/questions/host-side-provisioning-of-linux-fs-appen-76ab9b1a): *"railway doesn't let you add capabilities."* Official employee (`brody`) on [docker run arguments thread](https://station.railway.com/questions/possible-to-add-arguments-to-railway-s-bfd55bda) regarding `--cap-add NET_ADMIN --device=/dev/kvm`: *"This would not be possible on Railway."* |
| **Device passthrough (`/dev/fuse`, `/dev/net/tun`, `/dev/kvm`)** | **Blocked / Not configurable.** `--device` flags cannot be passed. | [docker run arguments thread](https://station.railway.com/questions/possible-to-add-arguments-to-railway-s-bfd55bda). Notably, Tailscale deployments on Railway rely on [userspace networking mode](https://tailscale.com/docs/concepts/userspace-networking) specifically because `/dev/net/tun` and `CAP_NET_ADMIN` are unavailable. |
| **Unprivileged user namespaces (`clone(CLONE_NEWUSER)` / `unshare -U`) & `newuidmap`/`newgidmap`** | **Failing in practice (`EACCES` / `EPERM`) and explicitly uncertified/unsupported.** | Multiple late-2026 production reports show Chromium's `CLONE_NEWUSER` check (`credentials.cc:131`) failing with `Permission denied (13)` on Railway services ([Playwright sandbox thread](https://station.railway.com/questions/playwright-chromium-sandbox-fails-with-c-389a89df), [Amsterdam V2 thread](https://station.railway.com/questions/sandboxed-chromium-fails-with-eacces-on-70223766), [ordinary service Chrome thread](https://station.railway.com/questions/does-an-ordinary-railway-service-support-bbd4008a)). Official Railway staff replied (Nov 2026): *"We can't confirm that an ordinary service supports a non-root Chrome launch with its Linux OS sandbox enabled under your constraints, and we have no supported image, runtime configuration, or service setting to give you that enables it."* On [Codex Linux sandbox thread](https://station.railway.com/questions/running-codex-with-its-native-linux-sand-07633735), official staff confirmed: *"We don't have a known working configuration that runs Codex with its native bubblewrap sandbox enabled on Railway"* and *"In Sandboxes and Cloud Agents, workloads can't create unprivileged user namespaces"* (`bwrap: setting up uid map: Operation not permitted`). Even on [non-root Chromium policy](https://station.railway.com/questions/non-root-chromium-sandbox-policy-for-exi-dbfb8072), while staff noted their seccomp filter did not explicitly block `clone`/`unshare`/`setns`/`chroot`, they stated they *"can't certify from the policy alone"* whether unprivileged userns works in the guest kernel. |
| **Nested cgroups (cgroup v2 delegation)** | **Not supported.** Cgroup v2 is mounted **read-only**. | Live observation and official staff reply on [cgroup delegation thread](https://station.railway.com/questions/supported-non-privileged-cgroup-delegati-daf2381f) (Nov 2026): *"We can't confirm support for a delegated writable cgroup-v2 subtree, helper-level namespaces, or the other process isolation controls you listed, on ordinary services or on any other plan or placement."* |
| **Custom seccomp / AppArmor profiles** | **Not supported.** Fixed `Seccomp: 2` filter; `--security-opt seccomp=unconfined` unavailable (blocks e.g. `io_uring` for TigerBeetle). | [non-root Chromium policy](https://station.railway.com/questions/non-root-chromium-sandbox-policy-for-exi-dbfb8072); [TigerBeetle seccomp thread](https://station.railway.com/questions/how-to-add-security-opt-seccomp-unconf-ca54cd6c). |

### Why Both Rootful and Rootless `dockerd` Fail on Standard Services

- **Rootful `dockerd`** requires `--privileged` or `CAP_SYS_ADMIN` (plus `CAP_NET_ADMIN`, `CAP_MKNOD`, etc.) to create mount/PID/network namespaces, mount `overlayfs`/`proc`/`sysfs`, and manage virtual bridges/iptables. All of these are blocked on Railway services.
- **Rootless `dockerd` (`dockerd-rootless.sh` / RootlessKit)** still requires:
  1. Working unprivileged user namespaces (`CLONE_NEWUSER`) plus `CLONE_NEWNS`/`CLONE_NEWNET`/`CLONE_NEWPID` and `newuidmap`/`newgidmap` UID/GID mapping;
  2. Either `/dev/fuse` (`fuse-overlayfs`) or unprivileged kernel `overlayfs` inside the user namespace (or `vfs` storage driver with massive disk amplification);
  3. `/dev/net/tun` inside the child network namespace for `slirp4netns` or `pasta` networking.
  Because Railway denies or refuses to certify unprivileged `CLONE_NEWUSER` across services, exposes no `/dev/fuse` or `/dev/net/tun` device controls, enforces a fixed `Seccomp: 2` filter, and leaves cgroup v2 read-only, rootless `dockerd` cannot be supported as a reliable runtime contract on standard Railway services.

### Nuance: Railway Sandboxes (Separate Product)

In June 2026 (GA September 2026), Railway shipped **Docker preinstalled inside Railway Sandboxes** ([Changelog 2026-06-12](https://railway.com/changelog/2026-06-12-docker-in-sandboxes); [Sandboxes docs](https://docs.railway.com/sandboxes)):

- Every Sandbox is an isolated Linux VM shipping its own `dockerd` and Docker CLI, allowing `docker run` and `docker build` out of the box.
- **Architectural mismatches with `rtx-workspace` on a Railway Service**:
  - Sandboxes do **not** attach Railway Volumes (persistence relies on explicit server-side disk checkpoints and forks, which overwrite by name and are not live block mounts).
  - Sandboxes enforce idle timeouts (Trial/Free 1–5 min, cannot disable; Hobby/Pro default 30 min, max 120 min, disableable via `idleTimeoutMinutes: 0`).
  - Sandboxes are billed at VM rates (**$50/GB-month RAM + $50/vCPU-month**, plus $0.05/GB egress), with max 8 vCPU / 8 GB RAM on Hobby and 24 vCPU / 24 GB RAM on Pro.
  - Even inside Sandboxes, Railway staff confirmed workloads still cannot create unprivileged user namespaces (`bwrap` fails) ([Codex thread](https://station.railway.com/questions/running-codex-with-its-native-linux-sand-07633735)).
  - Note on Sandbox networking: the June 2026 changelog initially described Docker-enabled Sandboxes as having internet-only access without private networking, while GA Sandboxes docs (`docs.railway.com/sandboxes`) document `ISOLATED` (default) vs `PRIVATE` (`networkIsolation: "PRIVATE"`) networking modes.

---

## 3. Persistent Volume Constraints and `/nix` Mount Impact

### Verified Railway Volume Specifications

| Property | Railway Specification | Primary Source |
|---|---|---|
| **Volumes per service** | **Strictly 1 volume per service.** Cannot mount one volume to two paths; cannot share one volume across two services. | [Volumes Reference](https://docs.railway.com/volumes/reference): *"Each service can only have a single volume."* Official employee (`brody`) on [2 mount points thread](https://station.railway.com/questions/how-to-use-only-one-volume-for-2-mount-p-6b1d83ef): *"There is unfortunately no way to mount a volume to two different mount points."* |
| **Volumes per project** | Free: 1; Trial: 3; Hobby: 10; Pro: 20 (increasable); Enterprise: Unlimited. | [Volumes Reference](https://docs.railway.com/volumes/reference) |
| **Max size per volume** | Free/Trial: **0.5 GB**; Hobby: **5 GB**; Pro: **50 GB default, self-serve live resize up to 1 TB**; Enterprise: **5 TB+** (no downsizing). | [Volumes Reference](https://docs.railway.com/volumes/reference), [Pricing Plans](https://docs.railway.com/pricing/plans) |
| **Ephemeral disk (non-volume)** | Free/Trial: **1 GB**; Hobby/Pro/Enterprise: **100 GB**. Wiped on every redeploy; exceeding it can trigger forced stop/redeploy. | [Deployments Reference](https://docs.railway.com/deployments/reference), [Pricing Plans](https://docs.railway.com/pricing/plans) |
| **Mount path rules** | Any absolute path configured on the service (injected at runtime as `RAILWAY_VOLUME_MOUNT_PATH`, with name `RAILWAY_VOLUME_NAME`). Mounted **only at container start** — never during build time or pre-deploy hooks. | [Using Volumes](https://docs.railway.com/volumes), [Variables Reference](https://docs.railway.com/variables/reference) |
| **Copy-up / overlay behavior** | **None.** Volumes are plain disk mounts, not overlays and not Docker copy-up volumes. Mounting a new volume over a populated image directory **shadows/hides** all image files at that path. | [Using Volumes](https://docs.railway.com/volumes): *"Volumes are not mounted as overlays."* Official employee (`brody`) on [Node.js volume mount thread](https://station.railway.com/questions/node-js-app-crush-after-mounting-a-volume-107449fd): *"a new volume is empty so when you mount a volume to `/app` the `/app` folder is now empty... volumes are regular disk mounts, not overlay mounts."* |
| **Filesystem & backing storage** | **ext4** mounted with `discard` on **NVMe SSDs**, backed by a **16 KB block storage layer** (~2–3% ext4 metadata overhead). `fstrim` from inside the container fails with `Operation not permitted` (expected). Small-block write churn (4 KB ext4 frees inside 16 KB backing blocks) can inflate reported/billed allocated usage until discarded. | [Railway Metal docs](https://docs.railway.com/platform/railway-metal), [Volumes Reference](https://docs.railway.com/volumes/reference), official staff on [volume usage 94% thread](https://station.railway.com/questions/volume-usage-at-94-despite-only-15-mb-o-be4304b8) |
| **IOPS** | Fixed **3,000 read IOPS and 3,000 write IOPS** across all volume sizes and plans. | [Volumes Reference](https://docs.railway.com/volumes/reference) |
| **Pricing & retention** | **$0.15/GB-month** on Railway Metal (billed per GB-minute on allocated storage blocks). Manual and automated backups supported. Deletions (dashboard & API) soft-delete with a **48-hour recovery window**. | [Railway Metal docs](https://docs.railway.com/platform/railway-metal), [Volumes Reference](https://docs.railway.com/volumes/reference), [Changelog 2026-05-01](https://railway.com/changelog/2026-05-01-undoable-deletes) |
| **Redeploy & replica behavior** | **Replicas cannot be used with volumes** (max 1 replica). No overlapping deploys — Railway stops the old deployment before attaching the volume to the new one, causing **brief downtime on every redeploy** even with healthchecks. Default drain grace (`RAILWAY_DEPLOYMENT_DRAINING_SECONDS`) is **0 seconds** (SIGTERM immediately followed by SIGKILL unless configured). Live resize has zero downtime unless the volume hits 100% capacity, which forces an offline integrity-check resize with restart. | [Volumes Reference](https://docs.railway.com/volumes/reference), [Deployments Reference](https://docs.railway.com/deployments/reference), [Variables Reference](https://docs.railway.com/variables/reference) |
| **UID & permissions** | Volumes mount owned by **`root` (UID 0)**. Images running as a non-root `USER` hit write-permission failures unless `RAILWAY_RUN_UID=0` is set to run the main process as root. | [Using Volumes](https://docs.railway.com/volumes), [Volumes Reference](https://docs.railway.com/volumes/reference), [Variables Reference](https://docs.railway.com/variables/reference) |

### Critical Impact on Mounting a Single Volume at `/nix` for `rtx-workspace`

Today, `src/Dockerfile` installs single-user Nix and `/nix/ubuntu` into `/nix` during the image build and declares `VOLUME /nix` so that Docker Engine automatically copies the image's `/nix` seed into a fresh named volume on first start (the Image contract's copy-up assumption).

**Mounting a Railway Volume directly at `/nix` will NOT work out of the box with the current image**, for three concrete reasons:

1. **Empty mount shadows the image's `/nix` seed:** Because Railway mounts volumes as plain ext4 block devices without Docker's named-volume copy-up, attaching a brand-new Railway volume at `/nix` immediately hides `/nix/store`, `/nix/var`, and `/nix/ubuntu` from the image. The mounted `/nix` directory contains only `lost+found`. Immediately on boot, `mirror_user_environment` (`gosu ubuntu home-env-mirror`), `nix`, and the Bootstrap script will fail because `/nix/ubuntu` and `/nix/store` no longer exist.
2. **Root ownership on the fresh mountpoint:** Even though `rtx-workspace`'s final Dockerfile stage runs `docker-entrypoint` as `root` (matching Railway's `RAILWAY_RUN_UID=0` expectation without needing a non-root override), the fresh `/nix` mountpoint is owned by `root:root`, so `gosu ubuntu` cannot write to `/nix` until the entrypoint explicitly fixes ownership (`chown ubuntu:ubuntu /nix`).
3. **Hobby plan volume ceiling (5 GB):** A full Nix store + Default profile + Carve-outs (uv/Python, Rust, Bun, Node, Ruby, coding agents) plus user repos easily exceeds Hobby's 5 GB volume cap; realistic Railway deployments of `rtx-workspace` require the **Pro plan** (self-serve resize up to 1 TB).

**Workaround if targeting Railway (without requiring multiple volumes):**
Keep the single-volume design (which matches Railway's 1-volume-per-service hard cap!), but either:
- Bake the minimal Nix seed in a non-mounted staging directory inside the image (e.g., `/opt/nix-seed`) and have `docker-entrypoint.sh` copy it into `/nix` (and `chown ubuntu:ubuntu`) on first boot when `/nix/var/nix` is absent — which also works identically on Docker named volumes, Kubernetes PVCs, and Railway Volumes; or
- Mount the Railway volume at a single parent path (e.g., `/data` or `/nix`) with the same entrypoint-managed first-boot seeding, and store persisted `sshd` host keys under that same volume (e.g., `/nix/.ssh-host-keys`).

---

## 4. SSH and TCP Proxy Ingress Caveats on Railway

### Two Distinct SSH Mechanisms

1. **Railway Native SSH (`railway ssh` / `<service-domain>@ssh.railway.com`)**
   - Upgraded in May 2026 from a custom WebSocket relay to standard OpenSSH (`ssh.railway.com`) supporting SSH keys, `scp`/`sftp`, `ProxyJump`, `-L` local port forwarding (loopback and project private network only; public destinations refused), and `--session` persistent tmux sessions ([Changelog 2026-05-01](https://railway.com/changelog/2026-05-01-undoable-deletes); [railway ssh CLI docs](https://docs.railway.com/cli/ssh)).
   - **Disqualifier for IDE workflows:** Official documentation explicitly states: **"VS Code Remote-SSH isn't supported. Use `railway ssh` directly for shell access."** ([railway ssh CLI docs](https://docs.railway.com/cli/ssh)). It enters the container via Railway's platform SSH gateway rather than the container's `sshd`.

2. **In-Container `sshd` Exposed via Railway TCP Proxy**
   - Railway's [TCP Proxy](https://docs.railway.com/networking/tcp-proxy) forwards raw TCP traffic from a Railway-assigned public domain and random high port (e.g., `shuttle.proxy.rlwy.net:15140`, injected as `RAILWAY_TCP_PROXY_DOMAIN` and `RAILWAY_TCP_PROXY_PORT`) to the container's internal port (e.g., `22`, `RAILWAY_TCP_APPLICATION_PORT`).
   - **Key operational caveats:**
     - **One TCP proxy per service instance:** *"Only one TCP proxy is allowed per service instance"* ([railway tcp-proxy CLI docs](https://docs.railway.com/cli/tcp-proxy)). Exposing `sshd` uses the service's sole TCP proxy slot (though HTTPS/WebSocket public domains can coexist on the same service).
     - **Non-standard external port:** Even with a custom DNS CNAME pointing to the proxy domain, clients must connect on the Railway-assigned external port, and Cloudflare proxying must be disabled (DNS-only) ([TCP Proxy docs](https://docs.railway.com/networking/tcp-proxy)).
     - **Ephemeral SSH host keys across redeploys:** Everything outside the single mounted volume (including `/etc/ssh/ssh_host_*`) is wiped on every redeploy ([Deployments Reference](https://docs.railway.com/deployments/reference)). Without moving `HostKey` files onto the mounted volume, every redeploy triggers SSH `REMOTE HOST IDENTIFICATION HAS CHANGED` errors.
     - **Graceful shutdown drain:** Set `RAILWAY_DEPLOYMENT_DRAINING_SECONDS` (default is `0`, immediately sending `SIGKILL` after `SIGTERM`) so active SSH sessions and background tools get a chance to flush state on redeploy ([Variables Reference](https://docs.railway.com/variables/reference)).
     - **Serverless / App Sleeping incompatibility:** Free-tier services enforce Serverless sleeping after 5–10 minutes without outbound packets, which drops idle connections and introduces cold-start delays/failures ([Serverless docs](https://docs.railway.com/deployments/serverless); [Free Plan docs](https://docs.railway.com/pricing/free-plan)). Paid plans (Hobby/Pro) run 24/7 by default and must keep Serverless disabled for an SSH workspace with a volume.
     - **Outbound TCP port 22 caution on Trial accounts:** Official [Outbound Networking docs](https://docs.railway.com/networking/outbound-networking) only document SMTP port blocking (25, 465, 587, 2525 on Free/Trial/Hobby). However, unresolved late-2026 reports on Help Station document outbound TCP/22 timeouts (`dropCause="ICMP_CSUM"`) from verified Trial services ([outbound TCP 22 thread](https://station.railway.com/questions/outbound-tcp-22-times-out-from-verified-4345cd6a)), so Git-over-HTTPS or `ssh.github.com:443` is a safer fallback if Trial egress filters port 22.
     - **Acceptable Use Policy & hardware scope:** Railway's [Acceptable Use Policy](https://railway.com/legal/acceptable-use) does not forbid SSH dev workspaces, though it bans proxies/VPNs/anonymization services, mining, torrenting, and reselling compute, and Railway staff have previously warned against web-based "virtual desktops" ([staging volume thread](https://station.railway.com/questions/staging-a-volume-with-some-existing-data-242a27b5)). Additionally, Railway's standard Metal plans do **not** offer GPUs ([Pricing Plans](https://docs.railway.com/pricing/plans)), so GPU features of `rtx-workspace` do not apply on Railway.

---

## Sources

### Official Railway Documentation
- [Railway Metal](https://docs.railway.com/platform/railway-metal)
- [Railway vs Northflank: Technical Comparison](https://docs.railway.com/platform/compare-to-northflank)
- [Deployments Reference](https://docs.railway.com/deployments/reference)
- [Using Volumes](https://docs.railway.com/volumes)
- [Volumes Reference](https://docs.railway.com/volumes/reference)
- [Variables Reference](https://docs.railway.com/variables/reference)
- [TCP Proxy](https://docs.railway.com/networking/tcp-proxy)
- [railway tcp-proxy (CLI)](https://docs.railway.com/cli/tcp-proxy)
- [railway ssh (CLI)](https://docs.railway.com/cli/ssh)
- [Public Networking Specs & Limits](https://docs.railway.com/networking/public-networking/specs-and-limits)
- [Outbound Networking](https://docs.railway.com/networking/outbound-networking)
- [Serverless (App Sleeping)](https://docs.railway.com/deployments/serverless)
- [Pricing Plans](https://docs.railway.com/pricing/plans)
- [Railway Sandboxes](https://docs.railway.com/sandboxes)
- [Acceptable Use Policy](https://railway.com/legal/acceptable-use)
- [Arcane Template (Docker Socket Note)](https://railway.com/deploy/arcane)

### Official Railway Engineering Blog and Changelog
- [The next generation of Metal; Railway Metal Gen 2](https://blog.railway.com/p/railway-metal-gen-2)
- [Zero-Touch Bare Metal at Scale (Part Two)](https://blog.railway.com/p/data-center-build-part-two)
- [Counting to 3 with a new builder processing 50M+ monthly builds](https://blog.railway.com/p/new-builder-scale-big)
- [Networking is a black box, we used eBPF to open it](https://blog.railway.com/p/network-flows-in-railway)
- [Agents in the Sandbox](https://blog.railway.com/p/agents-in-the-sandbox)
- [Changelog: Metal Migration Complete (2025-06-27)](https://railway.com/changelog/2025-06-27-metal-migration-complete)
- [Changelog: Undoable volume deletes, standard SSH (2026-05-01)](https://railway.com/changelog/2026-05-01-undoable-deletes)
- [Changelog: Docker in Sandboxes (2026-06-12)](https://railway.com/changelog/2026-06-12-docker-in-sandboxes)
- [Changelog: Railway Sandboxes GA (2026-09-18)](https://railway.com/changelog/2026-09-18-railway-sandboxes)

### Railway Help Station (Official Staff Replies and Observed Diagnostics)
- [Docker in Docker (Feedback — official employee `brody`)](https://station.railway.com/feedback/docker-in-docker-d07c4730)
- [docker issue (official moderator `medim`)](https://station.railway.com/questions/docker-issue-f8cdf7ae)
- [Possible to add arguments to Railway's 'docker run' command? (official employee `brody`)](https://station.railway.com/questions/possible-to-add-arguments-to-railway-s-bfd55bda)
- [Host-side provisioning of Linux FS_APPEND_FL (official moderator `milo`)](https://station.railway.com/questions/host-side-provisioning-of-linux-fs-appen-76ab9b1a)
- [Non-root Chromium sandbox policy for existing service (official Railway staff)](https://station.railway.com/questions/non-root-chromium-sandbox-policy-for-exi-dbfb8072)
- [Does an ordinary Railway service support non-root Chrome with its OS sandbox? (official Railway staff)](https://station.railway.com/questions/does-an-ordinary-railway-service-support-bbd4008a)
- [Running Codex with its native Linux sandbox enabled on Railway (official Railway staff)](https://station.railway.com/questions/running-codex-with-its-native-linux-sand-07633735)
- [Supported non-privileged cgroup delegation and isolated helper (official Railway staff)](https://station.railway.com/questions/supported-non-privileged-cgroup-delegati-daf2381f)
- [Playwright Chromium sandbox fails with credentials.cc:131](https://station.railway.com/questions/playwright-chromium-sandbox-fails-with-c-389a89df)
- [Sandboxed Chromium fails with EACCES on Amsterdam V2](https://station.railway.com/questions/sandboxed-chromium-fails-with-eacces-on-70223766)
- [How to add --security-opt seccomp=unconfined (TigerBeetle)](https://station.railway.com/questions/how-to-add-security-opt-seccomp-unconf-ca54cd6c)
- [Railway Container Runtime Security Controls Verification](https://station.railway.com/questions/railway-container-runtime-security-contr-4b9220b5)
- [Volume usage at 94% despite only 15 MB of actual files (official Railway staff)](https://station.railway.com/questions/volume-usage-at-94-despite-only-15-mb-o-be4304b8)
- [nodeJS app crash after mounting a volume (official employee `brody`)](https://station.railway.com/questions/node-js-app-crush-after-mounting-a-volume-107449fd)
- [How to use only ONE volume for 2 mount points? (official employee `brody`)](https://station.railway.com/questions/how-to-use-only-one-volume-for-2-mount-p-6b1d83ef)
- [Staging a volume with some existing data (official employee `brody`)](https://station.railway.com/questions/staging-a-volume-with-some-existing-data-242a27b5)
- [Outbound TCP 22 times out from verified trial service](https://station.railway.com/questions/outbound-tcp-22-times-out-from-verified-4345cd6a)
