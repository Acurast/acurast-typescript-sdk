#!/usr/bin/env python3
"""Acurast reverse-tunnel client for the @acurast/vps deployment.

Reads the P-256 identity key from $TUNNEL_KEY (base64 PKCS#8 DER, injected by
the deploy agent) so the tunnel domain — hex(sha256(compressed_pubkey)[:8]) —
can be precomputed off-chain before the job matches. Then asks the Acurast
Processor (via the JSON-RPC bridge on the abstract Unix socket named in
$BRIDGE_SOCKET) to open the primary reverse tunnel pointing directly at
dropbear:

- PRIMARY (Let's Encrypt cert) -> 127.0.0.1:2222  (dropbear SSH)

The secondary connection isn't used — its clientId is host-derived and can't
be precomputed. Users reach SSH via the primary domain with an openssl
s_client ProxyCommand (SSH-over-TLS through the same tunnel that would
otherwise serve HTTPS).
"""

import base64
import json
import os
import signal
import socket
import sys
import time
import traceback
from urllib import request as urlrequest
from urllib.parse import urlparse

# Network-specific relay endpoints and default domain suffixes.
NETWORKS = {
    "mainnet": {
        "relays": [
            "relay-1.mainnet.acurast.com:4433",
        ],
        "domainSuffix": "acu.run",
    },
    "canary": {
        "relays": [
            "relay-2.canary.acurast.com:4433",
            "canary-relay.5elementsnodes.com:4433",
            "relay.el9-acurast.com:4433",
            "canary-relay.vincent-acurast.xyz:4433",
            "canary-relay.acurast.online:4433",
        ],
        "domainSuffix": "canary.acu.run",
    },
}
NETWORK = os.environ.get("NETWORK")
if NETWORK not in NETWORKS:
    print(f"NETWORK env var must be one of {list(NETWORKS)}; got {NETWORK!r}.", file=sys.stderr)
    sys.exit(1)
TUNNEL_RELAYS = NETWORKS[NETWORK]["relays"]
_DOMAIN_ENV = f"DOMAIN_SUFFIX_{NETWORK.upper()}"
DOMAIN_SUFFIX = os.environ.get(_DOMAIN_ENV) or NETWORKS[NETWORK]["domainSuffix"]
# Name claimed on chain in the zone DOMAIN_SUFFIX: the tunnel then announces
# <label>.<suffix> instead of <clientId>.<suffix>. Validated by the deploy agent.
TUNNEL_LABEL = os.environ.get("TUNNEL_LABEL") or None

SSH_PORT = 2222
SSLH_PORT = 2000
HTTP_PORT = os.environ.get("HTTP_PORT")
# When HTTP_PORT is set, start.sh has installed sslh on SSLH_PORT to demux
# SSH+HTTP behind the same subdomain. Otherwise, target dropbear directly.
LOCAL_ADDR = f"127.0.0.1:{SSLH_PORT if HTTP_PORT else SSH_PORT}"
STATUS_POLL_INTERVAL_SEC = 30
READY_POLL_INTERVAL_SEC = 2
READY_TIMEOUT_SEC = 300
STAGING_CERTIFICATE = False

CALLBACK_URL = os.environ.get("CALLBACK_URL")
BRIDGE_SOCKET = os.environ.get("BRIDGE_SOCKET")
if not BRIDGE_SOCKET:
    print("BRIDGE_SOCKET env var not set; cannot reach Acurast RPC bridge.", file=sys.stderr)
    sys.exit(1)

# The deploy agent generates the P-256 keypair off-chain and injects the
# private key here so the tunnel domain (derived from the public key) is known
# before the job matches. Falling back to on-processor generation would break
# that guarantee, so we require it.
TUNNEL_KEY_B64 = os.environ.get("TUNNEL_KEY")
if not TUNNEL_KEY_B64:
    print("TUNNEL_KEY env var not set; refusing to start (would break domain precomputation).", file=sys.stderr)
    sys.exit(1)
# Validate — the bridge would reject a malformed key later anyway, but failing
# early with a clear message is friendlier than a downstream RPC error.
try:
    base64.b64decode(TUNNEL_KEY_B64, validate=True)
except Exception as e:
    print(f"TUNNEL_KEY is not valid base64: {e}", file=sys.stderr)
    sys.exit(1)


def post_callback(payload):
    if not CALLBACK_URL:
        return
    try:
        req = urlrequest.Request(
            CALLBACK_URL,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json", "User-Agent": "acurast-vps-tunnel/0.2.0"},
            method="POST",
        )
        urlrequest.urlopen(req, timeout=10).close()
    except Exception as e:
        print(f"callback POST failed: {e}", file=sys.stderr)


def report_log(message):
    print(message)
    post_callback({"event": "log", "message": message})


def report_started(web_url, ssh_url, ssh_port, connect):
    post_callback({
        "event": "started",
        "webUrl": web_url,
        "sshUrl": ssh_url,
        "sshPort": ssh_port,
        "connect": connect,
    })


def report_error(message):
    print(f"ERROR: {message}", file=sys.stderr)
    post_callback({"event": "error", "message": message})


_rpc_id = 0


def _next_id():
    global _rpc_id
    _rpc_id += 1
    return _rpc_id


def rpc_call(method, params):
    """One-shot JSON-RPC 2.0 call — the host closes the socket per exchange."""
    req = {"jsonrpc": "2.0", "method": method, "params": params, "id": _next_id()}
    sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    try:
        # Abstract namespace: leading NUL byte, no filesystem entry.
        sock.connect("\0" + BRIDGE_SOCKET)
        sock.sendall((json.dumps(req) + "\n").encode("utf-8"))
        buf = bytearray()
        while b"\n" not in buf:
            chunk = sock.recv(65536)
            if not chunk:
                break
            buf.extend(chunk)
    finally:
        sock.close()
    line = bytes(buf).split(b"\n", 1)[0].decode("utf-8")
    resp = json.loads(line)
    if "error" in resp:
        e = resp["error"]
        raise RuntimeError(f"RPC error {e.get('code')}: {e.get('message')}")
    return resp.get("result")


TUNNEL_START_MAX_ATTEMPTS = 5
TUNNEL_START_BACKOFF_SEC = 3  # grows 3, 6, 12, 24…


def tunnel_start_with_retry(spec):
    """Establish the tunnel, retrying on any RPC failure with backoff.

    Establishment can fail transiently (e.g. a java.io.EOFException when the
    relay dial or TLS handshake is dropped). We retry any error rather than
    matching on the message, so new transient failure modes are covered too.
    """
    delay = TUNNEL_START_BACKOFF_SEC
    for attempt in range(1, TUNNEL_START_MAX_ATTEMPTS + 1):
        try:
            return rpc_call("tunnel_start", [spec])
        except Exception as e:
            if attempt == TUNNEL_START_MAX_ATTEMPTS:
                raise
            report_log(f"tunnel_start attempt {attempt} failed ({e}); retrying in {delay}s")
            # Reset any half-open state on the processor before re-dialing.
            try:
                rpc_call("tunnel_stop", [])
            except Exception:
                pass
            time.sleep(delay)
            delay *= 2


STATUS_RUNNING = 1
STATUS_STOPPED = 2
STATUS_FAILED = 3
STATUS_NAMES = {
    0: "Starting",
    STATUS_RUNNING: "Running",
    STATUS_STOPPED: "Stopped",
    STATUS_FAILED: "Failed",
    -1: "None",
}


def tunnel_status():
    res = rpc_call("tunnel_status", [])
    return res.get("status", -1) if isinstance(res, dict) else -1


def wait_until_running(domain):
    """Block until a relay has accepted the tunnel.

    tunnel_start returns before any relay has answered, and the processor keeps
    retrying when they refuse, so a refused tunnel only shows as a status that
    stays at Starting. Report that once and keep waiting: it can still recover,
    e.g. when the label is claimed after the deployment.
    """
    deadline = time.monotonic() + READY_TIMEOUT_SEC
    reported = False
    while True:
        try:
            status = tunnel_status()
        except Exception as e:
            print(f"status poll failed: {e}", file=sys.stderr)
            status = None
        if status == STATUS_RUNNING:
            return
        if status in (STATUS_STOPPED, STATUS_FAILED):
            raise RuntimeError(f"tunnel {STATUS_NAMES[status].lower()} before it was up")
        if not reported and time.monotonic() >= deadline:
            reported = True
            hint = (
                "check that the deploying account owns the label"
                if TUNNEL_LABEL
                else "the relays may be unreachable or refuse the domain suffix"
            )
            report_error(f"tunnel for {domain} is not up after {READY_TIMEOUT_SEC}s: {hint}; still trying")
        time.sleep(READY_POLL_INTERVAL_SEC)


def main():
    spec = {
        "serverAddrs": TUNNEL_RELAYS,
        "domainSuffix": DOMAIN_SUFFIX,
        "localAddr": LOCAL_ADDR,
        "primaryKey": {"algorithm": "Secp256r1", "bytes": TUNNEL_KEY_B64},
        "acmeStaging": STAGING_CERTIFICATE,
    }
    if TUNNEL_LABEL:
        spec["label"] = TUNNEL_LABEL

    mode = f"sslh (ssh+http:{HTTP_PORT})" if HTTP_PORT else "ssh-only"
    report_log(f"Requesting reverse tunnel ({mode} -> {LOCAL_ADDR})")
    info = tunnel_start_with_retry(spec)
    ssh_url = info.get("url")
    client_id = info.get("clientId")
    report_log(f"Tunnel opened: url={ssh_url} clientId={client_id}")

    stop_called = {"value": False}

    def shutdown(signum, _frame):
        if stop_called["value"]:
            sys.exit(0)
        stop_called["value"] = True
        report_log(f"Received signal {signum}, stopping tunnel")
        try:
            rpc_call("tunnel_stop", [])
        except Exception as e:
            print(f"tunnel_stop failed: {e}", file=sys.stderr)
        sys.exit(0)

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)

    # The processor's URL is what is really served: a version that does not know
    # labels ignores the label and serves <clientId>.<suffix>.
    expected = f"{TUNNEL_LABEL or client_id}.{DOMAIN_SUFFIX}".lower()
    domain = urlparse(ssh_url or "").hostname or expected
    if domain != expected:
        report_error(f"tunnel serves {domain} instead of {expected}: the processor ignored the label or suffix")

    wait_until_running(domain)

    connect_cmd = (
        f"ssh -o ProxyCommand='openssl s_client -quiet "
        f"-servername {domain} "
        f"-connect {domain}:443' root@{domain}"
    )
    report_started(ssh_url, ssh_url, SSH_PORT, connect_cmd)
    print(f"Connect via SSH-over-TLS:\n  {connect_cmd}")

    while True:
        time.sleep(STATUS_POLL_INTERVAL_SEC)
        try:
            status = tunnel_status()
            print(f"tunnel status: {STATUS_NAMES.get(status, status)}")
        except Exception as e:
            print(f"status poll failed: {e}", file=sys.stderr)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        traceback.print_exc()
        report_error(str(e))
        sys.exit(1)
