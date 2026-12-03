// PROTOTYPE: End-to-end verification harness for issue #62 (embedded rootless DinD).
// Throwaway script — run via `bun tests/prototype-verify.ts`.

import { $ } from 'bun'

import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const composeFile = 'tests/docker-compose.prototype.yml'
const projectMain = 'rtx-proto-dind-e2e'
const projectSkip = 'rtx-proto-dind-skip'

const defaultGateway = () => {
  const routes = readFileSync('/proc/net/route', 'utf8')
  for (const line of routes.split('\n').slice(1)) {
    const [, destination, gateway] = line.trim().split(/\s+/)
    if (destination === '00000000' && gateway) {
      const bytes = gateway.match(/../g) ?? []
      if (bytes.length === 4) {
        const [b0 = '', b1 = '', b2 = '', b3 = ''] = bytes
        return [b3, b2, b1, b0].map((byte) => Number.parseInt(byte, 16)).join('.')
      }
    }
  }
  throw new Error('no default route in /proc/net/route')
}

const sshHost = existsSync('/.dockerenv') ? defaultGateway() : '127.0.0.1'

const assert = (condition: unknown, message: string) => {
  if (!condition) {
    throw new Error(`ASSERTION FAILED: ${message}`)
  }
  console.log(`  [PASS] ${message}`)
}

const composeCmd = (project: string) => ['docker', 'compose', '--file', composeFile, '--project-name', project]

const keyDir = mkdtempSync(join(tmpdir(), 'rtx-proto-ssh-'))
const keyPath = join(keyDir, 'id_ed25519')
await $`ssh-keygen -q -t ed25519 -N '' -C rtx-proto-dind -f ${keyPath}`.quiet()
const publicKey = readFileSync(`${keyPath}.pub`, 'utf8').trim()

const sshOpts = (port: string) => [
  '-i',
  keyPath,
  '-p',
  port,
  '-o',
  'BatchMode=yes',
  '-o',
  'IdentitiesOnly=yes',
  '-o',
  'StrictHostKeyChecking=no',
  '-o',
  'UserKnownHostsFile=/dev/null',
  '-o',
  'LogLevel=ERROR',
  '-o',
  'ConnectTimeout=15',
]

const sshRun = async (port: string, cmd: string) =>
  (await $`ssh ${sshOpts(port)} ubuntu@${sshHost} ${cmd}`.text()).trim()

const sshLogin = async (port: string, script: string) =>
  (await $`printf '%s\n' ${script} | ssh ${sshOpts(port)} ubuntu@${sshHost}`.text()).trim()

const cleanup = async () => {
  console.log('\n=== Cleanup ===')
  await $`${composeCmd(projectMain)} down --volumes --remove-orphans`.nothrow().quiet()
  await $`${composeCmd(projectSkip)} down --volumes --remove-orphans`.nothrow().quiet()
  rmSync(keyDir, { recursive: true, force: true })
}

try {
  await $`${composeCmd(projectMain)} down --volumes --remove-orphans`.nothrow().quiet()
  await $`${composeCmd(projectSkip)} down --volumes --remove-orphans`.nothrow().quiet()

  const mainEnv = { ...process.env, SSH_AUTHORIZED_KEY: publicKey }

  console.log('=== 1. Build and boot throwaway rootless DinD stack ===')
  await $`${composeCmd(projectMain)} build`.env(mainEnv).quiet()
  const bootStart = performance.now()
  await $`${composeCmd(projectMain)} up --detach --wait --wait-timeout 600`.env(mainEnv)
  const bootMs = Math.round(performance.now() - bootStart)
  console.log(`  Boot + provisioning (linux+docker) completed in ${bootMs} ms`)

  const containerId = (await $`${composeCmd(projectMain)} ps --quiet workspace`.env(mainEnv).text()).trim()
  const published = (await $`${composeCmd(projectMain)} port workspace 22`.env(mainEnv).text()).trim()
  const sshPort = published.split(':').at(-1) ?? ''
  console.log(`  Container ID: ${containerId.slice(0, 12)}, SSH: ${sshHost}:${sshPort}`)

  console.log('\n=== 2. Verify outer container flags, no host socket, no sudo, prerequisites ===')
  const inspectJson = JSON.parse(await $`docker inspect ${containerId}`.text())[0]
  assert(inspectJson.HostConfig.Privileged === false, 'Outer container is NOT privileged')
  assert(
    inspectJson.HostConfig.SecurityOpt.includes('apparmor=unconfined') &&
      inspectJson.HostConfig.SecurityOpt.includes('seccomp=unconfined'),
    `SecurityOpt has apparmor=unconfined and seccomp=unconfined: ${JSON.stringify(inspectJson.HostConfig.SecurityOpt)}`,
  )
  assert(
    Array.isArray(inspectJson.HostConfig.MaskedPaths) &&
      inspectJson.HostConfig.MaskedPaths.length === 0 &&
      Array.isArray(inspectJson.HostConfig.ReadonlyPaths) &&
      inspectJson.HostConfig.ReadonlyPaths.length === 0,
    `systempaths=unconfined cleared MaskedPaths (${JSON.stringify(inspectJson.HostConfig.MaskedPaths)}) and ReadonlyPaths (${JSON.stringify(inspectJson.HostConfig.ReadonlyPaths)})`,
  )
  assert(
    inspectJson.HostConfig.Devices.some((d: { PathOnHost: string }) => d.PathOnHost === '/dev/net/tun'),
    `Devices includes /dev/net/tun: ${JSON.stringify(inspectJson.HostConfig.Devices)}`,
  )
  assert(
    !inspectJson.Mounts.some((m: { Destination: string }) => m.Destination === '/var/run/docker.sock'),
    'No /var/run/docker.sock mounted in outer container',
  )

  const noSudo = (
    await $`docker exec --user ubuntu ${containerId} bash -c 'command -v sudo || echo NO_SUDO'`.text()
  ).trim()
  assert(noSudo === 'NO_SUDO', 'No sudo binary anywhere in the image')

  const subuid = (await $`docker exec ${containerId} cat /etc/subuid`.text()).trim()
  const subgid = (await $`docker exec ${containerId} cat /etc/subgid`.text()).trim()
  assert(subuid === 'ubuntu:100000:65536', `/etc/subuid is exact without duplicates: ${subuid}`)
  assert(subgid === 'ubuntu:100000:65536', `/etc/subgid is exact without duplicates: ${subgid}`)

  const uidmapInfo = (
    await $`docker exec ${containerId} ls --format=long /usr/bin/newuidmap /usr/bin/newgidmap`.text()
  ).trim()
  console.log(`  uidmap binaries:\n${uidmapInfo}`)

  const runtimeDirStat = (await $`docker exec ${containerId} stat --format=%U:%G:%a /run/user/1000`.text()).trim()
  assert(runtimeDirStat === 'ubuntu:ubuntu:700', `/run/user/1000 ownership/mode is ${runtimeDirStat}`)

  console.log('\n=== 3. Verify XDG_RUNTIME_DIR and DOCKER_HOST across all surfaces ===')
  const bareEnv = (await $`docker exec --user ubuntu ${containerId} env`.text()).trim()
  assert(bareEnv.includes('XDG_RUNTIME_DIR=/run/user/1000'), 'bare docker exec has XDG_RUNTIME_DIR')
  assert(bareEnv.includes('DOCKER_HOST=unix:///run/user/1000/docker.sock'), 'bare docker exec has DOCKER_HOST')

  const sshCmdEnv = await sshRun(sshPort, 'printf "%s|%s" "$XDG_RUNTIME_DIR" "$DOCKER_HOST"')
  assert(
    sshCmdEnv === '/run/user/1000|unix:///run/user/1000/docker.sock',
    `ssh host <cmd> sees XDG_RUNTIME_DIR & DOCKER_HOST (${sshCmdEnv})`,
  )

  const sshLoginEnv = await sshLogin(sshPort, 'printf "%s|%s" "$XDG_RUNTIME_DIR" "$DOCKER_HOST"')
  assert(
    sshLoginEnv === '/run/user/1000|unix:///run/user/1000/docker.sock',
    `ssh login shell sees XDG_RUNTIME_DIR & DOCKER_HOST (${sshLoginEnv})`,
  )

  const bashEnvCheck = await sshRun(sshPort, 'bash -c \'printf "%s|%s" "$XDG_RUNTIME_DIR" "$DOCKER_HOST"\'')
  assert(
    bashEnvCheck === '/run/user/1000|unix:///run/user/1000/docker.sock',
    `nested non-interactive bash (BASH_ENV) sees XDG_RUNTIME_DIR & DOCKER_HOST (${bashEnvCheck})`,
  )

  console.log('\n=== 4. Verify on-demand dockerd-ctl lifecycle ===')
  const initialStatus = await $`ssh ${sshOpts(sshPort)} ubuntu@${sshHost} dockerd-ctl status`.nothrow()
  assert(
    initialStatus.exitCode !== 0 && initialStatus.stdout.toString().trim() === 'stopped',
    'Daemon is stopped on boot (no auto-start)',
  )

  const rootCheck = await $`docker exec --user root ${containerId} dockerd-ctl status`.nothrow()
  assert(rootCheck.exitCode !== 0, `dockerd-ctl refuses root: ${rootCheck.stderr.toString().trim()}`)

  const startBegin = performance.now()
  const startOut = await sshRun(sshPort, 'dockerd-ctl start')
  const coldStartMs = Math.round(performance.now() - startBegin)
  console.log(`  Cold start (${coldStartMs} ms): ${startOut}`)

  const secondStartOut = await sshRun(sshPort, 'dockerd-ctl start')
  assert(secondStartOut.includes('already running'), `Idempotent second start: ${secondStartOut}`)

  const runningStatus = await sshRun(sshPort, 'dockerd-ctl status')
  assert(runningStatus.startsWith('running (pid='), `status reports running: ${runningStatus}`)

  const logSnippet = await sshRun(sshPort, 'dockerd-ctl logs --lines=5')
  assert(logSnippet.length > 0, 'dockerd-ctl logs --lines=5 returns daemon log output')

  console.log('\n=== 4b. dockerd-ctl restart ===')
  const restartOut = await sshRun(sshPort, 'dockerd-ctl restart')
  assert(
    restartOut.includes('stopped (pid=') && restartOut.includes('started (pid='),
    `restart stops then starts: ${restartOut.replace(/\n/g, ' | ')}`,
  )
  const restartedStatus = await sshRun(sshPort, 'dockerd-ctl status')
  assert(restartedStatus.startsWith('running (pid='), `status reports running after restart: ${restartedStatus}`)

  console.log('\n=== 5. Inspect rootless docker info & storage driver ===')
  const infoText = await sshRun(
    sshPort,
    `docker info --format 'Version={{.ServerVersion}} | Driver={{.Driver}} | Root={{.DockerRootDir}} | Cgroup={{.CgroupDriver}} | SecOpts={{.SecurityOptions}} | Firewall={{.FirewallBackend.Driver}}'`,
  )
  console.log(`  docker info: ${infoText}`)
  assert(
    infoText.includes('Driver=overlayfs') || infoText.includes('Driver=overlay2'),
    'Storage driver is native unprivileged kernel overlay (overlayfs/overlay2)',
  )
  assert(
    infoText.includes('Root=/nix/ubuntu/.local/share/docker'),
    'DockerRootDir is /nix/ubuntu/.local/share/docker (on /nix volume)',
  )
  assert(infoText.includes('rootless'), 'SecurityOptions confirms rootless mode')

  console.log('\n=== 6. Prove docker run + relative bind mounts from /nix/ubuntu ===')
  const helloOut = await sshRun(sshPort, 'docker run --rm alpine:3.21 echo hello-from-nested-dind')
  assert(helloOut === 'hello-from-nested-dind', `Nested docker run succeeded: ${helloOut}`)

  const bindOut = await sshRun(
    sshPort,
    `mkdir --parents ~/proto-bind && echo 'from-workspace-home' > ~/proto-bind/in.txt && docker run --rm --volume "$PWD/proto-bind:/work" alpine:3.21 sh -c 'cat /work/in.txt && echo from-nested-container > /work/out.txt' && cat ~/proto-bind/out.txt`,
  )
  assert(
    bindOut === 'from-workspace-home\nfrom-nested-container',
    `Relative bind mount from /nix/ubuntu resolved bidirectionally`,
  )

  console.log('\n=== 7. Prove docker build (Buildx) end-to-end ===')
  const buildxVer = await sshRun(sshPort, 'docker buildx version')
  console.log(`  ${buildxVer}`)
  const buildRunOut = await sshRun(
    sshPort,
    `mkdir --parents ~/proto-build && printf 'FROM alpine:3.21\nRUN echo built-via-buildx > /marker\n' > ~/proto-build/Dockerfile && docker build --quiet --tag proto-custom:1 ~/proto-build > /dev/null && docker run --rm proto-custom:1 cat /marker`,
  )
  assert(buildRunOut === 'built-via-buildx', `docker build (Buildx) built and ran custom image`)

  console.log('\n=== 8. Prove docker compose + published ports + SSH port forwarding ===')
  const composeVer = await sshRun(sshPort, 'docker compose version')
  console.log(`  ${composeVer}`)

  const composeSetup = `
mkdir --parents ~/proto-compose/www
echo 'hello-over-published-port' > ~/proto-compose/www/index.txt
cat > ~/proto-compose/compose.yml <<'EOF'
services:
  web:
    image: nginx:alpine
    volumes:
      - type: bind
        source: ./www
        target: /usr/share/nginx/html
        read_only: true
    ports:
      - target: 80
        published: 18080
        host_ip: 127.0.0.1
        protocol: tcp
EOF
cd ~/proto-compose && docker compose up --detach
`
  await sshRun(sshPort, composeSetup)

  let innerHttp = ''
  let lastCurlErr = ''
  for (let i = 0; i < 30; i++) {
    const res =
      await $`ssh ${sshOpts(sshPort)} ubuntu@${sshHost} curl --fail --silent --show-error http://127.0.0.1:18080/index.txt`.nothrow()
    if (res.exitCode === 0) {
      innerHttp = res.stdout.toString().trim()
      break
    }
    lastCurlErr = res.stderr.toString().trim()
    await Bun.sleep(250)
  }
  assert(
    innerHttp === 'hello-over-published-port',
    `Published port 18080 reachable inside workspace: ${innerHttp || `(err: ${lastCurlErr})`}`,
  )

  // Test SSH local port forwarding (-L 18081:127.0.0.1:18080) from outside the workspace!
  const tunnelProc = Bun.spawn(
    [
      'ssh',
      ...sshOpts(sshPort),
      '-N',
      '-o',
      'ExitOnForwardFailure=yes',
      '-L',
      '18081:127.0.0.1:18080',
      `ubuntu@${sshHost}`,
    ],
    { stdout: 'pipe', stderr: 'pipe' },
  )
  let forwardedHttp = ''
  try {
    for (let i = 0; i < 20; i++) {
      const res = await $`curl --fail --silent http://127.0.0.1:18081/index.txt`.nothrow()
      if (res.exitCode === 0) {
        forwardedHttp = res.stdout.toString().trim()
        break
      }
      await Bun.sleep(250)
    }
  } finally {
    tunnelProc.kill()
    await tunnelProc.exited
  }
  assert(
    forwardedHttp === 'hello-over-published-port',
    `Published port reachable over SSH port forwarding (-L 18081:127.0.0.1:18080): ${forwardedHttp}`,
  )

  await sshRun(sshPort, 'cd ~/proto-compose && docker compose down')

  console.log('\n=== 9. Prove persistence across workspace container recreation (single /nix volume) ===')
  await sshRun(
    sshPort,
    `docker volume create proto-persist-vol > /dev/null && docker run --rm --volume proto-persist-vol:/data alpine:3.21 sh -c 'echo survived-recreate > /data/sentinel'`,
  )

  // Recreate workspace container while daemon is running (tests clean ephemeral /run/user/1000 reset too!)
  await $`${composeCmd(projectMain)} up --detach --force-recreate --wait --wait-timeout 300`.env(mainEnv)
  const newPublished = (await $`${composeCmd(projectMain)} port workspace 22`.env(mainEnv).text()).trim()
  const newSshPort = newPublished.split(':').at(-1) ?? ''
  console.log(`  Recreated workspace SSH: ${sshHost}:${newSshPort}`)

  const runtimeAfterRecreate = await sshRun(newSshPort, 'ls --almost-all /run/user/1000 || true')
  assert(
    runtimeAfterRecreate === '',
    `Ephemeral /run/user/1000 is clean after container recreate ('${runtimeAfterRecreate}')`,
  )

  const statusAfterRecreate = await $`ssh ${sshOpts(newSshPort)} ubuntu@${sshHost} dockerd-ctl status`.nothrow()
  assert(statusAfterRecreate.exitCode !== 0, 'Daemon is stopped after container recreate (no auto-start)')

  const warmStartBegin = performance.now()
  const warmStartOut = await sshRun(newSshPort, 'dockerd-ctl start')
  const warmStartMs = Math.round(performance.now() - warmStartBegin)
  console.log(`  Warm start after recreate (${warmStartMs} ms): ${warmStartOut}`)

  const persistedImg = await sshRun(newSshPort, 'docker run --rm proto-custom:1 cat /marker')
  assert(persistedImg === 'built-via-buildx', 'Custom image survived container recreate on /nix volume')

  const persistedVol = await sshRun(
    newSshPort,
    'docker run --rm --volume proto-persist-vol:/data alpine:3.21 cat /data/sentinel',
  )
  assert(persistedVol === 'survived-recreate', 'Inner named Docker volume survived container recreate on /nix volume')

  console.log('\n=== 9b. Prove same-container docker restart cleans stale state ===')
  await $`${composeCmd(projectMain)} restart workspace`.env(mainEnv)
  // Wait for sshd to accept connections again after restart.
  const restartedPublished = (await $`${composeCmd(projectMain)} port workspace 22`.env(mainEnv).text()).trim()
  const restartedSshPort = restartedPublished.split(':').at(-1) ?? ''
  for (let i = 0; i < 30; i++) {
    const res = await $`ssh ${sshOpts(restartedSshPort)} ubuntu@${sshHost} true`.nothrow().quiet()
    if (res.exitCode === 0) break
    await Bun.sleep(250)
  }
  const statusAfterRestart = await $`ssh ${sshOpts(restartedSshPort)} ubuntu@${sshHost} dockerd-ctl status`.nothrow()
  assert(statusAfterRestart.exitCode !== 0, 'Daemon is stopped cleanly after same-container docker restart')
  const restartStartBegin = performance.now()
  const restartStartOut = await sshRun(restartedSshPort, 'dockerd-ctl start')
  const restartStartMs = Math.round(performance.now() - restartStartBegin)
  console.log(`  Warm start after docker restart (${restartStartMs} ms): ${restartStartOut}`)

  console.log('\n=== 10. Prove crash recovery (stale PID/state/socket) and clean stop ===')
  const pidBeforeCrash = await sshRun(restartedSshPort, 'cat /run/user/1000/dockerd.pid')
  await sshRun(restartedSshPort, `kill -s KILL ${pidBeforeCrash} && sleep 1`)
  const crashedStatus = await $`ssh ${sshOpts(restartedSshPort)} ubuntu@${sshHost} dockerd-ctl status`.nothrow()
  assert(crashedStatus.exitCode !== 0, 'dockerd-ctl status detects crashed daemon')

  const recoverBegin = performance.now()
  const recoverOut = await sshRun(restartedSshPort, 'dockerd-ctl start')
  const recoverMs = Math.round(performance.now() - recoverBegin)
  console.log(`  Recovery start after SIGKILL (${recoverMs} ms): ${recoverOut}`)

  const stopOut = await sshRun(restartedSshPort, 'dockerd-ctl stop')
  assert(stopOut.includes('stopped'), `Clean stop succeeded: ${stopOut}`)
  const stopAgainOut = await sshRun(restartedSshPort, 'dockerd-ctl stop')
  assert(stopAgainOut.includes('already stopped'), `Idempotent second stop: ${stopAgainOut}`)
  const residualFiles = await sshRun(restartedSshPort, 'ls --almost-all /run/user/1000')
  console.log(`  Files remaining in /run/user/1000 after stop: ${residualFiles.replace(/\n/g, ', ')}`)

  console.log('\n=== 10b. Custom XDG_RUNTIME_DIR override contract ===')
  // The default-socket daemon is stopped here (section 10), so the readiness
  // probe cannot be satisfied by another daemon.
  const customXdg = '/nix/ubuntu/.cache/proto-xdg'
  const customHost = `unix://${customXdg}/docker.sock`
  // XDG_RUNTIME_DIR overridden alone: dockerd-rootless listens on the custom
  // socket while the readiness probe inherits the baked DOCKER_HOST
  // (unix:///run/user/1000/docker.sock) and never sees it.
  const xdgOnlyStart =
    await $`ssh ${sshOpts(restartedSshPort)} ubuntu@${sshHost} XDG_RUNTIME_DIR=${customXdg} DOCKERD_START_TIMEOUT=5 dockerd-ctl start`.nothrow()
  const xdgOnlyStderr = xdgOnlyStart.stderr.toString().trim()
  assert(
    xdgOnlyStart.exitCode !== 0 && xdgOnlyStderr.includes('Timed out after 5s'),
    `XDG_RUNTIME_DIR overridden alone never becomes ready through the baked DOCKER_HOST: ${xdgOnlyStderr
      .split('\n')
      .filter((line) => line.includes('Timed out'))
      .join(' ')}`,
  )
  const xdgOnlyStop = await sshRun(restartedSshPort, `XDG_RUNTIME_DIR=${customXdg} dockerd-ctl stop`)
  assert(xdgOnlyStop.includes('stopped (pid='), `the timed-out daemon stops under the same override: ${xdgOnlyStop}`)

  const bothStart = await sshRun(
    restartedSshPort,
    `XDG_RUNTIME_DIR=${customXdg} DOCKER_HOST=${customHost} dockerd-ctl start`,
  )
  assert(
    bothStart.includes('started (pid='),
    `XDG_RUNTIME_DIR and DOCKER_HOST overridden together starts: ${bothStart}`,
  )
  const bothRun = await sshRun(
    restartedSshPort,
    `DOCKER_HOST=${customHost} docker run --rm alpine:3.21 echo custom-xdg-ok`,
  )
  assert(bothRun === 'custom-xdg-ok', `nested container runs against the custom socket: ${bothRun}`)
  const bothStop = await sshRun(restartedSshPort, `XDG_RUNTIME_DIR=${customXdg} dockerd-ctl stop`)
  assert(bothStop.includes('stopped (pid='), `stop under the custom override: ${bothStop}`)
  await sshRun(restartedSshPort, `rm --recursive --force ${customXdg}`)

  console.log('\n=== 11. Prove SKIP_USER_INSTALL_DOCKER=1 + manual Nix opt-in ===')
  const skipEnv = { ...process.env, SSH_AUTHORIZED_KEY: publicKey, SKIP_USER_INSTALL_DOCKER: '1' }
  await $`${composeCmd(projectSkip)} up --detach --wait --wait-timeout 600`.env(skipEnv)
  const skipPublished = (await $`${composeCmd(projectSkip)} port workspace 22`.env(skipEnv).text()).trim()
  const skipSshPort = skipPublished.split(':').at(-1) ?? ''

  const skipBinaries = await sshRun(
    skipSshPort,
    'for cmd in docker dockerd dockerd-rootless; do command -v "$cmd" && echo "FOUND:$cmd" || echo "MISSING:$cmd"; done',
  )
  assert(
    skipBinaries === 'MISSING:docker\nMISSING:dockerd\nMISSING:dockerd-rootless',
    'SKIP_USER_INSTALL_DOCKER=1 omits docker, dockerd, and dockerd-rootless',
  )

  const skipStart = await $`ssh ${sshOpts(skipSshPort)} ubuntu@${sshHost} dockerd-ctl start`.nothrow()
  assert(
    skipStart.exitCode !== 0 && skipStart.stderr.toString().includes('dockerd-rootless is not on PATH'),
    `dockerd-ctl start gives clear missing-binary error: ${skipStart.stderr.toString().trim()}`,
  )

  // Now manually install nixpkgs#docker via Nix while SKIP_USER_INSTALL_DOCKER=1 is still exported!
  await sshRun(skipSshPort, 'nix profile add nixpkgs#docker')
  const optInStart = await sshRun(skipSshPort, 'dockerd-ctl start')
  assert(
    optInStart.includes('started'),
    `Manual nix profile add nixpkgs#docker works with dockerd-ctl despite SKIP_USER_INSTALL_DOCKER=1: ${optInStart}`,
  )
  await sshRun(skipSshPort, 'dockerd-ctl stop')

  console.log('\n=== ALL PROTOTYPE CHECKS PASSED ===')
} finally {
  await cleanup()
}
