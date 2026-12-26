import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import io
import os
from pathlib import Path
import sys
import time
import unittest
from unittest.mock import patch
from types import SimpleNamespace
sys.path.insert(0,str((Path(__file__).resolve().parents[2] / "instance-manager")/"cli"))
import tegpu_nebius as cloud


class Navigation(unittest.TestCase):
    def test_arrows_filter_vendor_and_keep_tier(self):
        neb=cloud.Offer("H100","gpu-h100-sxm","1gpu-16vcpu-200gb",80,2.95,"eu-north1",8,"p-1",0.01)
        offers=[neb,neb._replace(platform="vast",project="vast:42"),neb._replace(tier="preemptible")]
        frames=[]
        keys=iter(["RIGHT","RIGHT","RIGHT","LEFT","LEFT","s","RIGHT","s","vendor:all","v","ESC"])
        def draw(d,rows,*args,**kw):
            if rows or frames:
                frames.append((kw["vendor"],kw.get("tier","on_demand"),len(rows)))
            return ""
        def read(*args):
            if frames:return next(keys)
            time.sleep(.01)
        d=SimpleNamespace(MOUSE_ON="",MOUSE_OFF="",display_changed=lambda *a:False,
                          read_key=read,pointer=lambda k,nav:k,MOVES=())
        with patch.dict(os.environ,TEGPU_VAST="1"),patch("sys.stdin") as inp,patch("sys.stdout",io.StringIO()),patch("termios.tcgetattr"),patch("termios.tcsetattr"),patch("tty.setraw"),patch.object(cloud,"gpu_frame",draw):
            inp.fileno.return_value=0
            with self.assertRaises(SystemExit):
                cloud.gpu_picker(d,lambda read:offers)
        od="on_demand"
        self.assertEqual(frames,[("all",od,2),("nebius",od,1),("vast",od,1),("all",od,2),
            ("vast",od,1),("nebius",od,1),("nebius","preemptible",1),("vast","preemptible",0),
            ("vast",od,1),("all",od,2),("nebius",od,1)])
