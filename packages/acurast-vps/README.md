# @acurast/vps

VPS deployment helpers for the Acurast decentralized cloud. Precompute the
tunnel subdomain off-chain, build the on-chain job registration, and ship a
matching tunnel bundle that boots dropbear (+ optional [sslh](https://github.com/yrutschle/sslh)
for HTTP multiplexing) on the assigned processor.

Consumed by the [acurast-deploy-agent](https://github.com/Acurast/acurast-deploy-agent).

## Install

```
npm install @acurast/vps
```

## What it does

1. **`generateTunnelKeypair()`** — P-256 (SECP256R1) key pair; the private
   half is base64-PKCS8 injected into the Acurast job as the `TUNNEL_KEY`
   env var.
2. **`computeClientId(publicKeyCompressed)`** — the 16-hex prefix of
   `sha256(compressed_pubkey)`. The processor's tunnel client uses the same
   derivation, so `<clientId>.acu.run` is knowable *before* the job matches.
3. **`buildVpsJob(request)`** — produces an
   `AcurastProjectConfig` + on-chain `JobRegistration` targeting the pinned
   tunnel bundle CID (`TUNNEL_SCRIPT_IPFS`), plus the encrypted env vars the
   agent must inject via `setEnvironment` once a processor acknowledges.
4. **`probeVpsReady(domain)`** — TLS handshake + banner check on
   `<domain>:443` so callers can poll for tunnel readiness without hardcoding
   a retry loop. Only `<clientId>.acu.run` and `<clientId>.canary.acu.run` on
   port 443 are probed; any other domain or port returns `{ ready: false }`
   without connecting. For a custom suffix or a picked name, pass the suffix
   you deployed with: `probeVpsReady(domain, { domainSuffix })`. Never take it
   from the client that asks for the probe.
5. **Pinned tunnel bundle** (`tunnel/`) — `start.sh`, `tunnel.py`,
   `callback.sh`, `getifaddrs_override.c`. Installed on the processor from
   IPFS. This directory is included in the npm package so the CID and the
   TypeScript interface ship together per release.

## Quick start

```ts
import { buildVpsJob, computeClientId, probeVpsReady } from '@acurast/vps'
import { deployProject } from '@acurast/sdk/deploy'
import { walletFromMnemonic } from '@acurast/sdk/chain'

const plan = buildVpsJob({
  sshKey: '<OpenSSH public key line>',
  httpPort: 8080,           // optional — enables sslh mux on the same subdomain
  callbackUrl: '…',         // optional — bundle POSTs boot events here
})

// plan.config, plan.job, plan.envVars, plan.clientId, plan.domain,
// plan.domainSuffix, plan.tunnelKey
console.log(`domain: https://${plan.domain}`)  // https://<clientId>.acu.run

const wallet = await walletFromMnemonic(process.env.ACURAST_MNEMONIC!)

await deployProject(plan.config, plan.job, {
  wallet,
  rpcEndpoint: 'wss://archive.mainnet.acurast.com',
  ipfs: { endpoint: '', apiKey: '' },   // unused when fileUrl is already ipfs://
  envVars: plan.envVars,
  statusCallback: (status, data) => console.log(status, data),
})

// Poll for the tunnel to come up (~2-4 min after processor ack).
while (true) {
  const { ready, banner } = await probeVpsReady(plan.domain, {
    domainSuffix: plan.domainSuffix,
  })
  if (ready) { console.log('up:', banner); break }
  await new Promise((r) => setTimeout(r, 30_000))
}
```

## Picked names

By default the VPS is served at `<clientId>.<suffix>`, a random-looking name.
On canary, the VPS can be served at a readable name such as
`myapp.canary.acu.run`:

1. Claim the label `myapp` on chain in the zone `canary.acu.run` with the
   deploying account.
2. Pass `network: 'canary'` and `label: 'myapp'`. For a label claimed in another
   zone, also pass that zone as `domainSuffix`. `buildVpsJob` checks the label rules (3–63 chars of
   `a-z`, `0-9` and `-`, no leading or trailing `-`, no `xn--` prefix, not
   exactly 16 hex chars) with `normalizeLabel()` and returns `plan.domain`.

The relay refuses the tunnel if the deploying account does not own the label.
The bundle then sends an `error` event to `callbackUrl` after 5 minutes.

A label needs a processor on Android build 146 (1.30.0-rc2) or newer;
`buildVpsJob` sets that minimum when `label` is set.

Every deployment orders a new Let's Encrypt certificate for its name. Let's
Encrypt normally issues at most 5 certificates for the same name in 7 days, so
redeploying one label more often than that can leave the VPS unreachable. Names
based on the clientId are new each time and not affected.

`VPS_LABEL_ZONES` lists the zones a label can be used in, per network. Canary
has `canary.acu.run` (the default) and `acurast.test.acu.run`. Mainnet has none
yet. `buildVpsJob` throws if `label` is set on mainnet, or together with a
`domainSuffix` that is not in the list.

`domainSuffix` overrides the default suffix (`VPS_DOMAIN_SUFFIX`: mainnet
`acu.run`, canary `canary.acu.run`). A suffix of your own needs the DNS
records described in the Acurast tunnel docs. `checkSuffixDns(suffix, accountId)`
checks them before you deploy (wildcard resolves, `_acu.<suffix>` TXT matches
the deploying account or opens the suffix to every account) and `suffixTxtValue(accountId, suffix)` gives the TXT
value to publish.

## Tunnel bundle contract

The pinned bundle expects these env vars, delivered by the deploy agent via
Acurast's encrypted `setEnvironment` extrinsic:

| Var | Purpose |
| --- | --- |
| `TUNNEL_KEY` | Base64 PKCS#8 DER of the P-256 private key. Required. |
| `SSH_AUTHORIZED_KEY` | OpenSSH public key line for dropbear. Required. |
| `NETWORK` | `mainnet` \| `canary`. Required. |
| `HTTP_PORT` | If set, install sslh and multiplex HTTP + shell on the same subdomain. |
| `CALLBACK_URL` | Optional webhook for `log` / `started` / `error` JSON events. |

See [`tunnel/README.md`](./tunnel/README.md) for the bundle-side details.

## Release flow

1. Edit the bundle in `tunnel/`.
2. Bump `package.json` version.
3. Run `npm run pin-tunnel` — tars `tunnel/` with a synthesized `manifest.json`
   (matching `@acurast/sdk`'s `createManifest` shape), uploads it through the
   Acurast IPFS proxy (or the service set by `ACURAST_IPFS_URL` +
   `ACURAST_IPFS_API_KEY` in the repo root `.env`), and patches
   `TUNNEL_SCRIPT_IPFS` in `src/job.ts`.
4. Commit + `npm publish` (or `lerna publish` at the monorepo root).

The interface (`buildVpsJob`, `VpsRequest`, …) and the tunnel bundle are
locked together per release.

## License

MIT
