# Changelog

All notable changes to `@acurast/vps` are documented here. This project follows
[Semantic Versioning](https://semver.org/).

## [0.3.0]

### Added

- `VpsRequest.label`: serve the VPS at a name claimed on chain,
  `<label>.<suffix>`, instead of `<clientId>.<suffix>`. Checked against the
  registry's label rules and lowercased (`normalizeLabel()`, exported), then
  passed to the bundle as `TUNNEL_LABEL`. Canary only for now: on
  mainnet `buildVpsJob` throws, since `acu.run` is not a zone of the name
  registry. Mainnet defaults (`acu.run`, one relay) are unchanged. A label sets
  `minProcessorVersions.android` to build 146 (1.30.0-rc2), the first version
  that serves labels, and cannot be combined with a `domainSuffix` that is not
  a known label zone.
- `VPS_LABEL_ZONES`: the zones a label can be used in, per network. Canary has
  `canary.acu.run` (the default) and `acurast.test.acu.run`; mainnet has none.
- `VpsRequest.domainSuffix`: override the network's default suffix. Trimmed,
  lowercased and stripped of a trailing dot, and rejected if it is not a valid
  hostname (`normalizeDomainSuffix()`, exported) or if it is the default suffix
  or a label zone of the other network.
- `VpsDeploymentPlan.domain`: the full domain the VPS is served at, and
  `VpsDeploymentPlan.domainSuffix`: its suffix, to pass to `probeVpsReady`.
- `VPS_DOMAIN_SUFFIX`: default suffix per network.
- `checkSuffixDns()` and `suffixTxtValue()`: check the DNS records a suffix of
  your own needs (wildcard + `_acu` TXT for the deploying account) before
  deploying. Both normalize the suffix first, so `Example.COM.` and
  `example.com` expect the same TXT value. A suffix that is open to every
  account passes too.
- `validateVpsRequest(request)` runs the same checks without building a job.

### Changed

- `buildVpsJob` always passes the suffix to the bundle
  (`DOMAIN_SUFFIX_<NETWORK>`), so `plan.domain` matches what the bundle serves.
- The bundle sends the `started` event only once a relay has accepted the
  tunnel. If that takes longer than 5 minutes, or if the processor serves
  another domain than requested, it sends an `error` event.
- Re-pinned the tunnel bundle: `TUNNEL_SCRIPT_IPFS` is now
  `ipfs://QmaNcRwX2EuE78jsbirmavERvNB6YWd386RhkaHay6sQir` (sends `label` from `TUNNEL_LABEL`).
- **Behaviour change:** `probeVpsReady` only connects to
  `<16 hex>.acu.run` and `<16 hex>.canary.acu.run` on port 443. Any other
  domain, or a `port` option other than 443, returns `{ ready: false, error }`
  without opening a connection, so a service that forwards a client-supplied
  domain to it cannot be used as a port scanner. For a VPS on another suffix or
  with a picked name, pass the suffix it was deployed with as the new
  `domainSuffix` option. `ProbeOptions.port` is deprecated.
- **Behaviour change:** `buildVpsJob` validates its request at runtime and
  throws before generating a key: `sshKey` must be a single-line OpenSSH
  public key (`ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256/384/521` or the
  `sk-` variants, with a blob that encodes the same type; surrounding
  whitespace is trimmed, spaces and tabs between the parts become one space,
  `authorized_keys` options and extra lines are rejected), `httpPort` an integer in 1024-65535, `callbackUrl` an `https://`
  URL without credentials, `scriptCid` `ipfs://` plus a CIDv0, `network`
  `mainnet` or `canary`, `image` a known preset, and `label` / `domainSuffix`
  a name the relays of the network can serve. Error messages do not
  echo the rejected values.

## [0.2.1-beta.0]

### Fixed

- Tunnel establishment now retries on any `tunnel_start` RPC failure with
  exponential backoff (5 attempts, 3s → 6s → 12s → 24s), calling `tunnel_stop`
  between attempts to reset half-open state on the processor. Establishment can
  fail transiently (e.g. a `java.io.EOFException` when the relay dial or TLS
  handshake is dropped); retrying any error — rather than matching on the
  message — also covers new transient failure modes.

### Changed

- Re-pinned the tunnel bundle; `TUNNEL_SCRIPT_IPFS` now points at
  `ipfs://QmUL7cDUZ6Pk4GWGWuxrQs9vmA7g7bKnKQBVyNNmR6pUyS` (carries the retry
  logic above).

## [0.2.0]

### Changed

- `VpsRequest.reward` is now **required** — the `DEFAULT_REWARD` fallback was
  removed. The right price is deployment- and market-specific, so silently
  defaulting risked over- or under-paying.
- `VpsRequest.maxExecutionTimeInMs` is now **required**. It bounds total cost.
- Replaced `VpsRequest.startDelayMs?: number` with
  `VpsRequest.startAt?: { msFromNow: number } | { timestamp: number | string }`,
  mirroring `@acurast/sdk`'s own `startAt` union so an absolute planned start
  can be pinned as well as a relative lead time. Defaults to
  `{ msFromNow: 3 * 60_000 }`.

### Added

- `VpsRequest.minProcessorReputation?: number` — optional processor-reputation
  filter (unset = no filter), alongside the existing benchmark filters.
- `start.sh` installs `bash` + `bash-completion` and sets bash as root's login
  shell so interactive SSH sessions get tab completion.

## [0.1.0] — Initial release

First public release. Battle-tested via the
[acurast-deploy-agent](https://github.com/Acurast/acurast-deploy-agent) against
mainnet processors.

### Added

- `generateTunnelKeypair()` — P-256 (SECP256R1) PKCS#8 keypair for the
  Acurast primary tunnel.
- `computeClientId(publicKeyCompressed)` — `hex(sha256(pubkey)[0..8])`
  derivation, so `<clientId>.acu.run` is known off-chain before job match.
- `buildVpsJob(request)` — returns `{ config, job, tunnelKey, clientId, envVars }`.
  Config targets the pinned tunnel bundle CID and lists the env-var contract.
- `probeVpsReady(domain, options?)` — TLS + banner probe for tunnel
  readiness, returning `{ ready, banner, cert, error }`.
- Pinned tunnel bundle (`tunnel/`, published inside the package):
  - `start.sh` — installs dropbear + Python + optional sslh, wires
    dropbear key-only auth from `SSH_AUTHORIZED_KEY`, starts the reverse
    tunnel targeting either dropbear (`:2222`) directly or sslh (`:2000`)
    for HTTP multiplexing.
  - `tunnel.py` — opens the Acurast primary reverse tunnel via the local
    JSON-RPC bridge socket. Reads the tunnel identity from `TUNNEL_KEY`
    (never generates on-device) so domain precomputation stays truthful.
  - `callback.sh` — thin curl wrapper for lifecycle events.
  - `getifaddrs_override.c` — proot compatibility shim.
- Presets: `VPS_IMAGE_PRESETS.ubuntu` (Ubuntu 25.04 aarch64 proot-distro,
  pinned by sha256).
- Processor filters forwarded to `benchmarkFilters` on the on-chain job:
  `minMemory` (RAM bytes), `minCpuScore` (single-core benchmark),
  `minCpuMultiScore` (multi-core benchmark), `minStorage` (available
  storage bytes). All optional. Names mirror the `acurast-cli deploy`
  flags (`--min-cpu-score`, `--min-cpu-multi-score`) so JSON body and
  CLI stay in sync.
- Optional `httpPort` in `VpsRequest` — when set, the bundle installs
  sslh 2.x (libconfig-format `-F` invocation) and multiplexes shell + HTTP
  on the same Let's Encrypt subdomain. Falls back to shell-only if sslh
  can't install/start, with the failure surfaced via `CALLBACK_URL`.
- Release helper `scripts/pin-tunnel.mjs` — bundles `tunnel/` into a zip
  matching `@acurast/sdk`'s `createManifest` layout, uploads to Pinata,
  and patches `TUNNEL_SCRIPT_IPFS` in `src/job.ts`.

### Notes

- The Acurast primary tunnel points directly at dropbear (or at sslh when
  HTTP is enabled). The secondary tunnel is intentionally unused — its
  clientId is host-derived and can't be precomputed off-chain.
- `minProcessorVersions.android` is pinned to buildNumber `128` (Android
  release `1.26.0`) — the first firmware supporting the `secondaryLocalAddr`
  option we may need for future extensions.
