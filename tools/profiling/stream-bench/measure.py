import json
import sys

tag, before, after, t0, t1, deltas, hz = sys.argv[1:8]
msgs = json.load(sys.stdin)
texts = [
    p["text"]
    for m in msgs
    if m["info"]["role"] == "assistant"
    for p in m["parts"]
    if p["type"] == "text" and not p.get("synthetic")
]
print(
    json.dumps(
        {
            "tag": tag,
            "cpu_ms": round((int(after) - int(before)) * 1000 / int(hz), 1),
            "wall_ms": round((int(t1) - int(t0)) / 1e6, 1),
            "delta_events": int(deltas),
            "text_len": sum(len(t) for t in texts),
            "text_ok": all(t == "word " * 600 for t in texts),
        }
    )
)
