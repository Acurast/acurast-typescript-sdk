"""Runs ../tunnel/tunnel.py against a fake processor and a fake clock.

argv[1] is a JSON object: `url` returned by tunnel_start, and `statuses`, one
tunnel_status result per poll (the last one repeats; null raises an RPC error).
Prints the callback events, each with the fake time it was sent at, the
tunnel_start params and the exit error as JSON.
"""

import contextlib
import importlib.util
import json
import os
import sys

scenario = json.loads(sys.argv[1])
path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tunnel", "tunnel.py")
module_spec = importlib.util.spec_from_file_location("tunnel", path)
tunnel = importlib.util.module_from_spec(module_spec)
module_spec.loader.exec_module(tunnel)

GIVE_UP_AT_SEC = 2000
clock = 0.0
events = []
start_params = []
statuses = list(scenario["statuses"])


class Done(BaseException):
    """Ends main(), which otherwise polls forever."""


class FakeTime:
    @staticmethod
    def monotonic():
        return clock

    @staticmethod
    def sleep(seconds):
        global clock
        clock += seconds
        if clock > GIVE_UP_AT_SEC or any(e["event"] == "started" for e in events):
            raise Done()


def rpc_call(method, params):
    if method == "tunnel_start":
        start_params.append(params[0])
        return {"url": scenario["url"], "clientId": "0123456789abcdef"}
    if method == "tunnel_status":
        status = statuses.pop(0) if len(statuses) > 1 else statuses[0]
        if status is None:
            raise RuntimeError("RPC error")
        return {"status": status}
    return {}


tunnel.time = FakeTime
tunnel.rpc_call = rpc_call
tunnel.post_callback = lambda payload: events.append({**payload, "at": clock})

error = None
with contextlib.redirect_stdout(sys.stderr):
    try:
        tunnel.main()
    except Done:
        pass
    except Exception as e:
        error = str(e)
print(json.dumps({"events": events, "spec": start_params[0], "error": error}))
