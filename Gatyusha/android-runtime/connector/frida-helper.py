"""Bounded JSON-lines Frida adapter. Selects an exact device ID; never the first USB device."""
import base64
import collections
import hashlib
import json
import sys
import threading
import time

try:
    import frida
except ImportError:
    print(json.dumps({"ready": False, "reason": "FRIDA_PYTHON_UNAVAILABLE"}), flush=True)
    sys.exit(1)

device = frida.get_device(sys.argv[1], timeout=5)
scripts = {}
sessions = {}
events = collections.deque(maxlen=200)
lock = threading.Lock()
seq = 0

def collect(script_id, message, data):
    global seq
    encoded = json.dumps(message, ensure_ascii=False)
    with lock:
        seq += 1
        events.append({"seq": seq, "script_id": script_id, "at": time.time(),
                       "message": message if len(encoded) <= 8192 else {"type": "truncated", "preview": encoded[:8192]},
                       "data_base64": base64.b64encode(data[:4096]).decode() if data else None,
                       "data_truncated": bool(data and len(data) > 4096)})

def dispatch(p):
    action = p["action"]
    if action == "probe":
        processes = device.enumerate_processes()
        return {"ok": True, "version": frida.__version__, "frida_device_id": device.id, "reachable": True, "process_count": len(processes)}
    if action == "load":
        source, script_id, pid = p["source"], p["script_id"], int(p["pid"])
        if len(source.encode()) > 65536 or len(scripts) >= 8:
            raise ValueError("SCRIPT_LIMIT")
        digest = hashlib.sha256(source.encode()).hexdigest()
        if script_id in scripts:
            if scripts[script_id][1] != digest:
                raise ValueError("SCRIPT_ID_CONFLICT")
            return {"ok": True, "script_id": script_id, "sha256": digest, "pid": pid}
        if pid not in sessions:
            sessions[pid] = device.attach(pid)
        script = sessions[pid].create_script(source)
        script.on("message", lambda message, data: collect(script_id, message, data))
        script.load()
        scripts[script_id] = (script, digest)
        return {"ok": True, "script_id": script_id, "sha256": digest, "pid": pid}
    if action == "unload":
        item = scripts.pop(p["script_id"], None)
        if item:
            item[0].unload()
        return {"ok": True, "unloaded": True, "script_id": p["script_id"]}
    if action == "events":
        cursor = int(p.get("cursor", 0))
        with lock:
            rows = [event for event in events if event["seq"] > cursor]
            return {"ok": True, "events": rows, "next_cursor": seq,
                    "truncated": bool(events and cursor < events[0]["seq"] - 1)}
    if action == "close":
        for script, _ in scripts.values():
            script.unload()
        for session in sessions.values():
            session.detach()
        scripts.clear()
        sessions.clear()
        return {"ok": True, "detached": True}
    raise ValueError("UNSUPPORTED_ACTION")

print(json.dumps({"ready": True, "version": frida.__version__, "device_id": device.id}), flush=True)
try:
    while True:
        line = sys.stdin.buffer.readline(131073)
        if not line:
            break
        if len(line) > 131072:
            raise ValueError("REQUEST_LIMIT")
        request = json.loads(line)
        try:
            result = dispatch(request["params"])
        except Exception as error:
            result = {"ok": False, "reason": type(error).__name__, "detail": str(error)[:1000]}
        print(json.dumps({"id": request["id"], "result": result}, ensure_ascii=False), flush=True)
finally:
    try:
        dispatch({"action": "close"})
    except Exception:
        pass
