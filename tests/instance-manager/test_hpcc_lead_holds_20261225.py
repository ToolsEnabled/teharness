import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
"""An attached lead or new requests hold an HPCC GPU; an unused one still goes idle."""
import http.server, pathlib, sys, threading, types, unittest
sys.path.insert(0, str(_IM_ROOT / "cli"))
import tegpu_hpcc as H, tegpu_managed as M

COUNT = {"n": 47}
class Engine(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        b = f"# TYPE x_requests_total counter\nx_requests_total {COUNT['n']}\nx_active 0\n".encode()
        self.send_response(200); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self, *a): pass

def fake(windows=0, leads=(), down=False):
    def attached(row, timeout):
        if down: raise ValueError("no hub")
        return set(leads)
    return types.SimpleNamespace(with_holders=lambda row: {"solo_windows": windows}, attached_leads=attached, STATUS_TIMEOUT=5)

class T(unittest.TestCase):
    def setUp(self):
        self.s = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Engine); self.p = self.s.server_port
        threading.Thread(target=self.s.serve_forever, daemon=True).start()
    def tearDown(self): self.s.shutdown(); self.s.server_close()
    def test_real_module_has_what_is_used(self):
        self.assertTrue(callable(M.with_holders) and callable(M.attached_leads) and M.STATUS_TIMEOUT)
    def test_lead_window_and_requests_hold(self):
        seen = {}
        self.assertTrue(H.in_use(fake(), {}, self.p, seen))            # first count seen
        self.assertFalse(H.in_use(fake(), {}, self.p, seen))           # nobody, nothing new
        self.assertTrue(H.in_use(fake(leads=["lead-1"]), {}, self.p, seen))
        self.assertTrue(H.in_use(fake(windows=1), {}, self.p, seen))
        self.assertFalse(H.in_use(fake(down=True), {}, self.p, seen))  # a silent hub proves nothing
        COUNT["n"] += 1
        self.assertTrue(H.in_use(fake(down=True), {}, self.p, seen))
    def test_no_engine(self):
        self.assertFalse(H.in_use(fake(), {}, 1, {}))

if __name__ == "__main__": unittest.main()
