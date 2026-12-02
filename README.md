# rtx-workspace

A GPU-capable remote development workspace delivered as a Docker image: one
Linux container you SSH into for day-to-day work (the **workspace**). The
image bakes Nix — the package manager — and nothing else tool-wise: every
toolchain and everyday utility arrives on first boot when the Bootstrap
script installs the default Nix profile, so a fresh `/nix` volume becomes a
fully equipped environment on its own. At first boot the entrypoint waits
for an nginx sibling serving that Bootstrap script; running a deployment is
outside this repository's scope — the Tests stack below builds and proves
the image.

## Prerequisites

- **Docker** with the **Compose** (`docker compose`, 2.24+ for the optional
  env files) and **Buildx** plugins — the Tests stack, the test harness and
  the image builds all go through them, and the Dockerfile's
  `syntax=docker/dockerfile:1` directive requires BuildKit.
- **Bun** — runs the test suite, the git hooks, and every
  lint/format/type-check script; `bun install` also activates the hooks.
- **ShellCheck** (0.10+) — shell linting. Shell _formatting_ needs no host
  binary: it goes through Prettier and `prettier-plugin-sh`.
- **openssh-client** — the test suite's real-SSH assertions (`ssh` and
  `ssh-keygen`) log into the Tests stack through a throwaway generated key
  and a random published port (on every interface, so the suite also runs
  from inside a workspace).
- **openssl** (1.1.1+) and **curl** — the Bootstrap script's unit tests
  stand up a loopback HTTPS stand-in for a vendor endpoint (throwaway
  self-signed certificate) and drive the real curl wrapper against it.

## Architecture

The repository's product is the workspace image; nothing is layered through
`extends:` anymore. `tests/docker-compose.yml` — the **Tests stack** —
declares every service in full with a throwaway per-worktree identity (a
randomly suffixed project name scoping its containers, volume and image
tags, plus dummy environment and a throwaway SSH port) so tests run beside
any live deployment — and suite runs from separate worktrees beside each
other on the same daemon — without interference. Both of its builds use the
`src/` context through the tracked `tests/src` symlink;
the nginx Dockerfile stays in `tests/`, outside its context (the reasoning
is recorded in
[ADR 0007](docs/adr/0007-standalone-tests-compose-symlink-context.md)).

## The workspace image

`src/Dockerfile` builds on `ubuntu:26.04` with a slim runtime baseline and
Nix itself as the only tool-side content (the reasoning is recorded in
[ADR 0003](docs/adr/0003-nix-as-toolchain-mechanism.md)):

- applies `apt-get dist-upgrade` and installs only what the container itself
  needs — `openssh-server`, `curl` (the entrypoint fetches the Bootstrap
  script from the Web root before any profile exists), `ca-certificates`,
  `systemd-standalone-sysusers`, `xz-utils` (the Nix tarball is xz-compressed
  and extracted during the build), and `build-essential` — compilation-based
  installs such as `go install` need gcc, and `libatomic1` rides along
  transitively through it (vendor binaries still link it; Nix binaries are
  self-contained via store RPATHs);
- installs Nix from the pinned official release tarball (2.35.2),
  single-user as `ubuntu` — no channel, no daemon, flakes enabled,
  `sandbox = false` — with the home moved to `/nix/ubuntu` so a single
  `/nix` volume persists store, profiles and user state across container
  recreation;
- makes the container environment the single source of truth and projects it
  onto every shell surface through one Env loader,
  `/etc/profile.d/01-home-bash-env.sh` (the reasoning is recorded in
  [ADR 0006](docs/adr/0006-container-env-single-source-of-truth.md)): login
  shells reach it via `/etc/profile.d`, interactive non-login shells and
  `ssh host <cmd>` via the top of `/etc/bash.bashrc` (Debian's bash patch
  routes sshd-spawned command shells there, around `BASH_ENV`), and the
  non-interactive bash a session's servers spawn locally — the coding
  agents' Bash tools — via the `BASH_ENV` that sshd's `SetEnv` injects;
  `~/.bashrc` stays stock, and a bare `docker exec` needs no wiring (it
  carries the container environment natively). The loader also exports two
  defaults of its own, git's external runtime environment: `MANPATH`, the
  profile's man directory with a trailing colon keeping the system search
  path behind it, so bare `man`/`apropos` find the pages the Default
  profile already ships, and `EDITOR=nano`, what git's editor chain falls
  back to — a value the User environment file projects from the container
  environment overrides either one;
- copies `gosu` (from `tianon/gosu`) into `/usr/local/bin` and drops
  configuration into place: `docker-entrypoint`, `home-env-mirror` (the
  Environment mirror), the `01-home-bash-env.sh` Env loader and
  `sshd_config_ubuntu`. The `ubuntu` user's password is locked — access is
  SSH-key only — and there is no sudo anywhere in the image;
- declares `VOLUME /nix` and runs as `ENTRYPOINT ["docker-entrypoint"]` with
  no `CMD`: invoked without arguments the entrypoint boots the workspace and
  ends in the foreground sshd; invoked with arguments it `exec`s them
  directly, so a one-off `docker run rtx-workspace <cmd>` skips the boot
  flow (socket-group setup, nginx wait, provisioning) entirely.

On every boot `src/docker-entrypoint.sh` also enrolls `ubuntu` in a group
matching the mounted Docker socket's GID, creating the group when the image
carries none: SSH sessions rebuild their groups from `/etc/group`, which
compose's `group_add` grant never reaches, so without this the socket would
deny every docker call made from a login shell.

At every boot it first runs `home-env-mirror` — the **Environment mirror** —
regenerating `~/.bash_env` (the **User environment file**) as a one-way
projection of the container environment, so a container recreated with new
or removed variables stays projected onto every shell surface; personal
variables belong in the Compose env file of whatever stack runs the image.
On first boot the entrypoint then waits until nginx
is reachable and pipes `src/user-install.sh` — the **Bootstrap script** —
through `gosu` as `ubuntu`. The bootstrap runs only while the volume is
fresh: once bun is present, subsequent boots skip straight to sshd. Bun is
the default bootstrap sentinel because it is the last bundle the bootstrap
runs (see the bundle table below), so a bundle that failed earlier leaves
the sentinel missing and the next boot re-provisions; the
`ENTRYPOINT_USER_INSTALL_CHECK` variable overrides the sentinel command for
deployments whose essential command differs, and a value containing
whitespace aborts the boot with an error rather than silently
re-provisioning on every boot. `SKIP_USER_INSTALL=1` skips provisioning on
any boot — the escape hatch for bringing a container up without waiting on
the bootstrap or its nginx dependency. The bootstrap configures git against
GitHub through `GH_TOKEN`, giving profiles without a public name or email
the login and the ID-based noreply address as fallbacks, and issues the git
signing key: with the token present and `SKIP_GIT_USER_SIGNING_KEY` not
`1`, one ed25519 pair per volume under `~/.ssh/git_user_signing_key(.pub)`
is generated, registered with the authenticated account as a GitHub signing
key (`rtx-workspace: <hostname>`) so pushed commits can show the Verified
badge, and wired into the local commit/tag signing and verification
config — a token that cannot manage signing keys answers 403 and the
setup skips with a log line, and every fresh volume registers one more
key on the account (GitHub caps none; removing stale ones is manual — the
reasoning is recorded in
[ADR 0009](docs/adr/0009-bootstrap-issued-git-signing-keys.md)). It
installs the public key from `SSH_AUTHORIZED_KEY`.

Its install half is organized as **bundles** — named groups of packages and
setup steps, each toggled off by its `SKIP_USER_INSTALL_<NAME>=1` variable
(exactly `1`; `0`, empty and unset all run the bundle). The Nix-carrying
bundles contribute to one unattended `nix profile add` of the union of the
enabled bundles' `nixpkgs#` packages (the flake-registry shorthand resolves
to nixpkgs-unstable; all free-licensed, so the evaluation stays pure) — one
evaluation, one atomic **default profile** generation, and a
partial-failure re-run that finds a package already installed just warns
and moves on. Exactly one package lands outside that union: the Atlassian
CLI (`acli`) is unfree in nixpkgs, and an unfree add needs
`NIXPKGS_ALLOW_UNFREE=1` plus `--impure` — flags that would taint the whole
union command — so it gets its own dedicated
`NIXPKGS_ALLOW_UNFREE=1 nix profile add --impure nixpkgs#acli.unwrapped`
right after the pure union — the unfree escape hatch
[ADR 0003](docs/adr/0003-nix-as-toolchain-mechanism.md) records, structural
for this one package (the `.unwrapped` derivation because the default
attr's bubblewrap wrapper needs user namespaces a default Docker container
denies, while the vendor binary is static). The bundles (the Nix-carrying
rows join that one profile
union; each bundle's own steps run in the order listed, ending with bun —
the default sentinel's own bundle):

| Bundle     | Skip variable                  | Delivers                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ---------- | ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `linux`    | — (always on)                  | the everyday utilities (ripgrep, jq, yq under the attr `yq-go`, shellcheck, tmux, ffmpeg, glab — the GitLab CLI, grpcurl, …) plus the Atlassian CLI (`acli`, the one unfree profile add), git's external runtime dependencies (`less` as the default pager, `man-db` as the man reader, and the already-listed nano wired as git's editor through the Env loader's `EDITOR` export), the Atlassian TWG CLI (`twg`), and the git/gh configuration, SSH-key setup and bash-completion wiring every other bundle leans on |
| `docker`   | `SKIP_USER_INSTALL_DOCKER=1`   | the docker CLI (compose plugin included)                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `golang`   | `SKIP_USER_INSTALL_GOLANG=1`   | Go                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `java`     | `SKIP_USER_INSTALL_JAVA=1`     | GraalVM CE, Gradle 9 (the `gradle_9` attr), Kotlin, Maven, Quarkus, Scala                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `node`     | `SKIP_USER_INSTALL_NODE=1`     | fnm, the Node.js LTS it manages, and corepack's pnpm and yarn (shims enabled, both pre-installed as the global defaults)                                                                                                                                                                                                                                                                                                                                                                                               |
| `php`      | `SKIP_USER_INSTALL_PHP=1`      | PHP + Composer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `python`   | `SKIP_USER_INSTALL_PYTHON=1`   | uv, the Python it manages, ruff, ty                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `ruby`     | `SKIP_USER_INSTALL_RUBY=1`     | mise and the Ruby 3.4 it manages                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `rust`     | `SKIP_USER_INSTALL_RUST=1`     | rustup and the Rust toolchains it manages                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `claude`   | `SKIP_USER_INSTALL_CLAUDE=1`   | Claude Code                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `opencode` | `SKIP_USER_INSTALL_OPENCODE=1` | OpenCode                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `bun`      | `SKIP_USER_INSTALL_BUN=1`      | Bun                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Bundle variables shape only the provisioning run: on an
already-bootstrapped volume they neither install what an earlier
bootstrapped volume skipped nor remove what it installed — provisioning
runs only while the sentinel command is missing, so a fresh `/nix` volume
is what a changed bundle configuration needs.

Seven **carve-outs** stay outside the read-only Nix store, each through its
bundle's install step: uv (the `python` bundle — the `UV_*` knobs are baked into
the image, with `UV_TORCH_BACKEND=cpu` as the default — CPU torch wheels
suit the common GPU-less case; override the env for CUDA), the
self-updating agent CLIs Claude Code and OpenCode (`claude`, `opencode` —
they rewrite their own binary), Node via fnm (`node`: `fnm install --lts`
with `lts-latest` as the default, wired interactive-only into `~/.bashrc`
as nvm was — corepack lives inside that Node: Node bundles it up to 24
and stopped distributing it at 25, so on every Node from 25 on — whichever
line `lts-latest` resolves to — the same bundle installs it into the Node
it just activated (`npm install --global corepack`; npm's global prefix is
that Node's own installation) whenever the distribution ships none. Either
way the bundle enables corepack's pnpm
and yarn shims and pre-installs both as the global defaults used outside
projects with a `packageManager` field, with
`COREPACK_ENABLE_DOWNLOAD_PROMPT=0` baked into the image so a first
download never blocks a non-TTY shell on corepack's Y/n confirmation; the
shims live inside one Node version's installation, so a Node version
installed later needs `corepack enable` again — preceded, on a Node from
25 on, by `npm install --global corepack`), Ruby via mise (`ruby`:
mise itself rides the profile store-safe — the nixpkgs package ships the
marker that disables its self-update — and installs precompiled glibc
Rubies into `~/.local/share/mise`, honoring `.ruby-version` through the
idiomatic-version-file setting and wired interactive-only into
`~/.bashrc` like fnm), Bun and Rust (`bun`, `rust`: bun.sh and rustup
both release
faster than a pinned profile tracks, and both self-update — `bun upgrade`,
`rustup update`), and the Atlassian TWG CLI (`linux`: Atlassian's installer
is the only documented channel, and its built-in upgrader rewrites the
installed binary, which a store path forbids — it rides the always-on
bundle, so it takes no skip variable; stable channel, unpinned).

The TWG CLI stays unauthenticated after the boot — the installer runs with
login skipped because first boot has no terminal for its OAuth flow. To
authenticate, either run `twg login` interactively over SSH (it reads
`/dev/tty`), or set `TWG_TOKEN` and `TWG_USER` in the environment for the
headless path every command reads directly — personal variables belong in
the Compose env file of whatever stack runs the image, like any other
runtime variable. The installer's anonymous telemetry is accepted; no
opt-out is documented.

## Getting started

Build the image:

```bash
docker build --tag rtx-workspace:latest src
```

Running a deployment is out of the repository's scope. One runtime fact
matters when wiring your own: on first boot the entrypoint waits for an
nginx sibling serving the Bootstrap script before provisioning starts
(`SKIP_USER_INSTALL=1` skips that wait).

## Testing

The suite is four Bun test files driven through Bun Shell:

```bash
bun test
```

Bun's test runner is built in — no `test` script needed.

The Docker file (`tests/docker.test.ts`) needs a running Docker daemon,
`/var/run/docker.sock` (its GID is injected into the Tests stack so the
container can reach the host daemon) and `openssh-client` on the test host
(see [Prerequisites](#prerequisites)). Global hooks build the image through
the Tests stack (`build --pull`, so expect a slow first run) and tear the
whole project down afterwards. Both builds go through the tracked
`tests/src` symlink: nginx builds from `tests/Dockerfile.nginx` with the
`src/` context (the Dockerfile outside it), baking the Bootstrap script
into the image rather than bind-mounting it — bind sources resolve on the
host, where the paths inside a workspace's `/nix` volume do not exist — so
the suite also runs from inside a workspace (see
[ADR 0004](docs/adr/0004-baked-nginx-bootstrap-script-for-tests-stack.md)
and [ADR 0007](docs/adr/0007-standalone-tests-compose-symlink-context.md)).

The Tests stack's identity is per worktree: the suite resolves (or, on
first run, generates and records) a project name
`rtx-workspace-tests-<8 hex>` in `tests/.env` as `COMPOSE_PROJECT_NAME` —
git-ignored, and loaded by compose itself from the compose file's
directory — and every Docker-global name a run touches derives from it:
the project, the built image tags (project-scoped, so a hand-built local
`rtx-workspace:latest` is never overwritten), and the suite's one-off
containers (the reasoning is recorded in
[ADR 0010](docs/adr/0010-per-worktree-tests-stack-identity.md)). That is
what lets `bun test` run in several worktrees against
one Docker daemon in parallel; two runs in the _same_ worktree still
collide — the record is an identity, not a lock. It is never deleted by
the suite, so the next run's defensive teardown cleans up a crashed one;
delete the file to force a fresh identity. Manual commands need no flags
to aim at the live stack (`docker compose --file tests/docker-compose.yml
logs workspace`) because compose loads the same `.env`. Parallel runs
multiply disk, network and CPU cost — budget accordingly.

- `describe("Dockerfile")` verifies the **Image contract**: what the image
  alone delivers before the Bootstrap script ever runs. A one-off workspace
  container (entrypoint replaced by `sleep infinity`, dependencies skipped)
  is probed with `docker compose exec` as the `ubuntu` user (plus one bare
  `docker exec` for the image-ENV PATH hook) across nine groups — nix,
  retired toolchains and managers, environment, env loading, files and
  permissions, privileges, image config, entrypoint, and system packages.
- `describe("user-install")` (in `tests/docker.test.ts`) exercises the full
  first-boot flow through nginx: the Tests stack's `up --wait` gates on the
  sshd healthcheck (which by construction only turns healthy after
  provisioning finishes), then bare-exec assertions run every
  default-profile tool, the carve-outs coexist (uv, Claude Code, OpenCode,
  the Atlassian TWG CLI, Bun and Rust via their vendor installers;
  fnm/Node — with corepack's pnpm and yarn pre-installed as its global
  defaults — and mise/Ruby in an interactive shell), the retired managers
  leave no remnants, the git-signing setup's token-less path leaves signing
  unconfigured (the configured path needs a real scoped token writing to a
  real account and stays a manual check — see
  [ADR 0009](docs/adr/0009-bootstrap-issued-git-signing-keys.md)), and a
  container restart proves the already-bootstrapped
  detection skips provisioning on a second boot. Its last block proves the
  bundle gates end to end: one-off containers bootstrap fresh volumes with
  `SKIP_USER_INSTALL_JAVA=1` and `SKIP_USER_INSTALL_RUBY=1` and must land
  every other bundle (golang through the same profile union, bun as the
  sentinel's own command) while the skipped bundle's tools stay absent.
- `describe("SSH surfaces")` (inside `user-install`) proves the remaining
  shell surfaces on the real sshd: the suite generates a throwaway keypair,
  injects the public half through the same `SSH_AUTHORIZED_KEY` env var
  production uses, and publishes a random port on every interface (a
  loopback-bound one would be unreachable from inside a workspace —
  [ADR 0005](docs/adr/0005-tests-stack-ssh-on-all-interfaces.md)) — then
  asserts that an SSH login shell (`/etc/profile.d`), a bare
  `ssh host <cmd>` (the loader at the top of `/etc/bash.bashrc`, through
  Debian's ssh patch) and a non-interactive `bash -c` under SSH (the
  coding-agent pattern) resolve default-profile tools and carry the mirrored
  environment, and that a forced-pty session (`ssh -tt` — the interactive
  login shell a human gets) activates fnm and mise and resolves Node —
  with corepack's pnpm and yarn beside it — and Ruby, the interactive-only
  carve-outs no other SSH surface reaches. The key and the
  port are throwaway and leave no residue: the key directory is deleted in
  teardown, the port dies with the container.
- `describe("recreate")` (inside `user-install`) protects the `/nix`
  volume's persistence promise: the stack comes down keeping volumes and
  back up, the recreated container gates on the sshd healthcheck again,
  every default-profile tool and carve-out resolves from the kept volume
  (the profile bin, `~/.cargo/bin` or `~/.local/bin`, never the apt
  baseline), and the
  Bootstrap script never re-runs — the stack also comes back with a new
  `MIRROR_PROBE` variable, proving the Environment mirror projects
  container-environment changes onto the SSH surfaces.
- `describe("git runtime dependencies")` (inside `user-install`) proves
  git's external runtime dependencies on a provisioned volume: `git
branch` paging through less under a real pty (`script`), `git help git`
  rendering a man page, a bare `man` resolving a profile page through the
  Env loader's `MANPATH` export, and — since sshd builds every session's
  environment from scratch — git landing on nano through the `EDITOR`
  chain, down to a commit message opened in nano and coming back under a
  pty.
- `tests/user-install.test.ts` unit-tests the Bootstrap script itself,
  Docker-free: the shared curl wrapper every vendor-installer fetch goes
  through is lifted out of the script by name and run against a loopback
  HTTPS stand-in for a vendor endpoint (self-signed throwaway certificate,
  passed through the wrapper's own `"$@"`). It pins the retry contract — a
  transient 503 is retried and the fetch still succeeds, a permanent 404
  fails on the first attempt, and the wrapper stays the only curl
  invocation in the script — so first boot keeps riding out vendor-endpoint
  flakiness instead of dying to it. The bundle gate (`bundle_enabled`) is
  lifted the same way and pinned to its exactly-`1` skip contract: unset,
  `0`, empty and any other value run the bundle, only `1` skips it, and
  another bundle's skip variable never leaks in. The same file pins the
  always-on `linux` union to the git runtime dependencies themselves —
  `nixpkgs#less` and `nixpkgs#man-db` — so neither can silently slip behind
  a skip variable. The node bundle's `setup_node` runs there as well,
  lifted by name under the bootstrap's own error semantics against stub
  `fnm`, `node`, `npm` and `corepack` on `PATH` that record their calls: a
  Node that ships no corepack — every distribution from 25 on — gets
  `npm install --global corepack` ahead of `corepack enable` and the global
  defaults, and one that still bundles it gets nothing installed over it.
- `tests/env-loader.test.ts` sources the Env loader in a sandbox home,
  Docker-free, and pins what it exports onto every shell surface:
  `MANPATH` (the profile's man directory) and `EDITOR=nano` — git's man
  reader and editor — with a value the User environment file carries
  overriding both.
- `tests/compose-project.test.ts` unit-tests the per-worktree identity
  resolution itself, Docker-free.

## Continuous integration and releases

GitHub Actions (`.github/workflows/ci.yml`) gates pull requests and
publishes Releases (the reasoning is recorded in
[ADR 0008](docs/adr/0008-ci-gates-and-ghcr-releases.md)). Each job runs
only when the changed paths concern it: a leading `changes` job diffs the
event's range and gates the rest. The filtering is deliberately per job —
the `main` ruleset requires the Hygiene and Test suite checks on every
pull request, and a workflow-level path filter would leave a skipped
workflow's checks pending and the PR unmergeable, while a skipped job
reports success:

- **Pull requests** that touch `src/`, `tests/`, the workflow itself,
  `package.json` or `bun.lock` run the hygiene battery — the same gates as
  `pre-commit` (Biome, Prettier, `tsc`, ShellCheck, Compose validation) —
  on every event, draft PRs included. Once the PR is ready for review, the
  full Bun suite runs too (the suite's own hooks build the image through
  the Tests stack); a failure triggers exactly one full-suite retry, so a
  vendor-endpoint hiccup doesn't paint the run red while a real regression
  still fails twice. A pull request that changes none of those paths —
  documentation, hooks, repository machinery — skips both jobs; the same
  gates already run locally through `pre-commit`.
- **Merge to `main`** (squash-only; direct pushes are blocked by a ruleset
  that requires the pull request and both checks, administrators included)
  re-runs hygiene and cuts a Release when the merge touched the image
  inputs (`src/`, the workflow, `package.json`) and `version` in
  `package.json` moved: the workflow pushes `vX.Y.Z` and `latest` to
  `ghcr.io/andrielson/rtx-workspace` and creates the matching git tag and
  GitHub Release. A merge without a version bump publishes nothing, and a
  failed publish self-heals on the next qualifying merge or a
  `workflow_dispatch` — the git tag is the publication record. Build cost
  between runs is amortized through registry cache (a `buildcache` tag
  plus inline cache in the pushed image; PR runs warm the daemon cache
  from `latest` before the suite builds).
- `workflow_dispatch` runs everything — hygiene, the suite and, on `main`,
  the release job — regardless of paths.

The GHCR package is created **private** by GitHub on the first push; it is
flipped to public once, manually, in the package settings.

## Lint, formatting and type checking

Formatting is split between two tools with strict ownership — they never
touch the same file, and Biome has precedence: Prettier is only used for
what Biome cannot handle (the decision is recorded in
[ADR 0002](docs/adr/0002-husky-lint-staged-prettier-quality-gate.md)):

- **Biome** owns the TS family (`ts`, `tsx`, `js`, `jsx`, `json`, `jsonc`),
  Markdown (`md`, `markdown`) and YAML (`yaml`, `yml`, `cff`): lint,
  formatting and import organization, configured in `biome.json`.
- **Prettier** owns shell and Dockerfile, configured in `.prettierrc` with
  `prettier-plugin-sh` (which embeds shfmt's engine for shell).
  `.prettierignore` excludes the Biome-owned extensions so a repo-wide
  Prettier run never crosses the boundary.

`biome.json` enables `markdown.parser.frontmatter`, which is off by default
in Biome. Without it, Biome does not recognise frontmatter — the block every
agent skill file (`SKILL.md`) opens with — and rewrites it as Markdown: it
inserts a blank line after the opening delimiter, and a one-line block
becomes a heading under the closing one. With the option on, frontmatter is
kept verbatim and only the body is formatted. `biome migrate` does not turn
it on either, so an upgrade that reports an up-to-date configuration can
still rewrite frontmatter.

```bash
bun run lint         # Biome check (TS family, Markdown, YAML)
bun run lint:fix     # Biome check --write
bun run format       # Prettier --write (shell/Dockerfile)
bun run format:check # Prettier --check, no changes applied
bun run lint:sh      # ShellCheck over the first-party scripts
bun run lint:compose # docker compose config over the Tests compose file
bun run typecheck    # tsc --noEmit
```

`.shellcheckrc` holds the ShellCheck policy (bash dialect, optional rules
enabled, known-noise codes disabled). The Compose validation checks the
compose-spec schema; the gitignored env file is declared `required: false`,
so it also works on fresh clones.

Agent tooling and worktrees sit outside these gates from both directions.
`.agents/` and `.zcode/` hold the vendored skills and are excluded from both
formatters. `biome.json` excludes all of `.claude/` as well: Biome follows
symlinks, and `.claude/skills/*` are symlinks into `.agents/skills/`, so
excluding only the real directories would let a repo-wide run reach the
vendored skills through the links. Claude Code checks its worktrees out
inside the repository, under `.claude/worktrees/` (git-ignored there, and
excluded by name in `.prettierignore`, since Prettier does not read
`.gitignore`; `biome.json` already covers it through `.claude/`). ZCode
checks its out under `~/.zcode/worktrees/`, outside the repository, where no
repo-relative run reaches them. The exclusions in `biome.json` are written
relative to the project root — `!.zcode`, never `!**/.zcode` — because
Biome also tests a `**/` negation against the project directory's own
location: a checkout under a directory with such a name (every agent
worktree is one) would otherwise get `No files were processed` from
`bun run lint`.

## Git hooks (Husky)

Hooks run through [Husky](https://typicode.github.io/husky/) and activate
themselves: the `prepare` lifecycle script runs on every `bun install` and
points `core.hooksPath` at `.husky/_`, so a fresh clone needs zero manual
setup. Hook logic is TypeScript executed by Bun; since Husky runs hook
files through `sh`, each extensionless hook under `.husky/` is a minimal
shell shim delegating to its sibling `.ts` implementation — the same files
`lint` and `typecheck` cover.

- `pre-commit` — lint-staged runs the fixers on staged files and re-stages
  what changed (Biome and Prettier, each on the files it owns, configured
  in `.lintstagedrc.json`); then the blocking gates: ShellCheck
  on staged shell files, Compose validation when YAML is staged, and the
  full type check. The gates look at first-party staged files only: agent
  tooling under `.agents/` and `.zcode/` sits outside every quality gate,
  as it does for the formatters — the skills CLI rewrites the vendored
  skills stored there on update.
- `pre-push` — the `Dockerfile` block of the Docker suite only
  (`bun test --only-failures --test-name-pattern Dockerfile`), so the slow
  tests run once per push instead of per commit. The `user-install` half
  hits real vendor endpoints and fails intermittently on network hiccups,
  which made a full-suite push gate unreliable; run the full suite
  manually with `bun test`.
- `post-checkout` / `post-merge` — rerun `bun install` so `node_modules`
  never goes stale after a checkout, merge or pull.

Escape hatches for emergencies: `git commit --no-verify` (or
`git push --no-verify`) skips the hook once, and `HUSKY=0` disables Husky
entirely (e.g. `HUSKY=0 bun install` skips hook activation).

VS Code is preconfigured (`.vscode/`) to format on save with the same tools
as the hooks: the Biome extension for the TS family, Markdown and YAML, and
the Prettier extension for shell and Dockerfile.

## Agent tooling

The repository versions ZCode agent tooling alongside the stack itself:

- **DeepWiki MCP** — `.zcode/config.json` declares the `deepwiki` MCP server
  (`https://mcp.deepwiki.com/mcp`), a free, no-authentication service that
  answers questions about public GitHub repositories from AI-generated
  documentation. ZCode auto-connects workspace-scoped servers at session
  start. Precedence caveat: for a same-named server, user scope
  (`~/.zcode/cli/config.json`) overrides the workspace, so a personal
  `deepwiki` entry shadows the project's one and edits to this file stop
  having effect until the personal entry is removed.
- **Project skills** — skill content lives in `.agents/skills/`, with
  `.zcode/skills/` holding one symlink per skill (both versioned). The
  `deepwiki` skill describes when and how to use the MCP tools. Skills
  installed from `mattpocock/skills` are tracked in `skills-lock.json`;
  first-party skills are not.

## Repository map

- `src/` — the main source: Dockerfile, entrypoint, the Environment mirror and Env loader, sshd config, and the Bootstrap script (`user-install.sh`) nginx serves
- `tests/` — the Tests stack and the Bun test suite, plus the tracked `tests/src` symlink both builds use as their context
- `CONTEXT.md` — the project glossary (canonical vocabulary, e.g. _Tests stack_, _Bootstrap script_, _Image contract_)
- `docs/adr/` — architecture decision records
- `docs/agents/` — workflows for coding agents (issue tracker, triage labels, domain docs); start at [AGENTS.md](AGENTS.md)
- `docs/research/` — tool and package research write-ups behind the workspace decisions (Ruby version managers, git's external dependencies, the Atlassian CLIs, pinned-registry package facts)
- `.github/` — the CI workflow: pull-request gates (hygiene, full suite) and the Release publisher
- `.zcode/` — ZCode agent tooling: the DeepWiki MCP server config and the project skills (content in `.agents/skills/`, symlinks in `.zcode/skills/`)

## Conventions

- All repository content is written in English.
- Commands use long options wherever the tool provides them (e.g.
  `docker compose --file ... --project-name ...`).
- Compose files use the long syntax for volumes and ports.
- The Tests compose file is standalone (no `extends:`), building both
  images from the `src/` context through the tracked `tests/src` symlink
  ([ADR 0007](docs/adr/0007-standalone-tests-compose-symlink-context.md)).
- Formatting is split with strict ownership: Biome enforces lint,
  formatting and import ordering for the TS family, Markdown and YAML;
  Prettier formats shell and Dockerfile. `tsc --noEmit` checks types. Git
  hooks (Husky + lint-staged) run the fixers and gates on every commit —
  see [Git hooks](#git-hooks-husky).
- Shell strings prefer single quotes for literals without expansions;
  double quotes once a string contains a variable or command substitution.
  prettier-plugin-sh preserves quote style, so this is an authoring
  convention, not a tool-enforced one.
