"""Guard and job runner against a fake provider and a fake server (a local folder). Nothing is rented."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
import json, os, stat, sys, tempfile, threading, time, unittest
from pathlib import Path
HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / "cli")]
TMP = Path(tempfile.mkdtemp(prefix="im-job-")); CFG = TMP / "cloud.json"
os.environ.update(TEGPU_CLOUD_CONFIG=str(CFG), TEGPU_GUARD_STATE=str(TMP / "guard"), TEGPU_JOBS=str(TMP / "jobs"))
import tegpu_guard as g, tegpu_job as j, tegpu_vast as v
real_call = v.call

class Vast:
    """The provider: remembers servers, bills nothing."""
    def __init__(s, credit=10.0): s.credit, s.up, s.n, s.log, s.down, s.box = credit, {}, 100, [], False, None
    def balance(s): return {"credit": s.credit, "card_on_file": True}
    def instances(s):
        if s.down: raise v.VastError("Vast is unreachable.")
        return [dict(x) for x in s.up.values()]
    def instance(s, i): return dict(s.up[i]) if i in s.up else None
    def stop(s, i): s.log.append(("stop", i)); s.up[i].update(intended_status="stopped", cur_state="stopped", actual_status="exited")
    def destroy(s, i): s.log.append(("destroy", i)); s.up.pop(i, None)
    def add(s, label, rate=.5):
        s.n += 1; s.up[s.n] = dict(id=s.n, label=label, dph_total=rate, storage_total_cost=.03, intended_status="running", cur_state="running",
                                   actual_status="running", gpu_name="RTX 5090", hosting_type=1, public_ipaddr="127.0.0.1", ports={"22/tcp": [{"HostPort": "22"}]}); return s.n
    def attach_key(s, i, k): pass
    def search(s): return [dict(id=7, gpu_name="RTX 5090", dph_base=.45, storage_cost=.3)]

class Base(unittest.TestCase):
    def setUp(s):
        for d in ("guard", "jobs", "box", "out", "src"): __import__("shutil").rmtree(TMP / d, ignore_errors=True)
        s.w = Vast(); s.old = {k: getattr(v, k) for k in ("balance", "instances", "instance", "stop", "destroy", "attach_key", "search", "exact_offer", "call", "is_secure")}
        for k in ("balance", "instances", "instance", "stop", "destroy", "attach_key", "search"): setattr(v, k, getattr(s.w, k))
        v.exact_offer = lambda o, **k: s.w.search()[0]; v.is_secure = lambda o: True
        s.audit = []
        def call(m, path, body=None, **k):
            if path == "/audit_logs/":
                if s.audit is None: raise v.VastError("Vast returned 500.")
                return {"rows": s.audit}
            s.assertEqual(m, "PUT"); s.assertIn("/asks/", path); return {"success": True, "new_contract": s.w.add(body["label"])}
        v.call = call; s.ask = g.ask
        def ask(*a, **k):      # the same commands, in this process
            if a[0] == "lease": o = dict(zip(a[2::2], a[3::2])); return g.grant(a[1], float(o["--rate"]), int(o["--minutes"]), o["--purpose"], o["--owner"], o["--kind"])
            return {"list": g.overview, "saved": lambda: g.mark_saved(a[1])}[a[0]]()
        g.ask = ask; CFG.write_text(json.dumps({"ssh": None, "rentals": {"controller": ["x"], "max_usd": 5, "max_hours": 12}}))
    def tearDown(s):
        for k, f in s.old.items(): setattr(v, k, f)
        g.ask = s.ask
    def create(s, label="tegpu-a", **k): return v.create(7, image="i", start="x", disk_gib=40, label=label, price=9, **{"minutes": 60, "purpose": "p", **k})
    def sweep(s, after=0): return [(r["action"], r["id"]) for r in g.sweep(now=time.time() + after)]

class Guard(Base):
    def test_leased_server_is_left_alone(s): s.create(); s.assertEqual(s.sweep(), []); s.assertEqual(s.sweep(3000), [])
    def test_server_without_lease_is_stopped_once_and_keeps_its_disk(s):
        i = s.w.add("work5090"); s.assertEqual(s.sweep(), [("stopped", i)]); s.assertEqual(s.sweep(60), []); s.assertIn(i, s.w.up)
    def test_unlabelled_server_is_stopped(s): i = s.w.add(None); s.assertEqual(s.sweep(), [("stopped", i)])
    def test_second_server_under_a_used_name_is_stopped(s): s.create(); s.sweep(); i = s.w.add("tegpu-a"); s.assertEqual(s.sweep(), [("stopped", i)])
    def test_model_server_is_deleted_after_its_time_when_the_renter_died(s): i, _ = s.create(); s.sweep(); s.assertEqual(s.sweep(3600 + 301), [("deleted", i)])
    def test_job_with_unsaved_results_is_stopped_then_deleted_a_day_later(s):
        i, _ = s.create("job-a", kind="job"); s.assertEqual(s.sweep(3901), [("stopped", i)]); s.assertEqual(s.sweep(3960), []); s.assertEqual(s.sweep(3600 + 86401), [("deleted", i)])
    def test_no_credit_no_rental(s):
        s.w.credit = 0; self = s
        with s.assertRaisesRegex(ValueError, "Nothing was rented"): self.create()
        s.assertEqual(s.w.up, {})
    def test_two_rentals_cannot_spend_the_same_credit(s):
        s.w.credit = .9; s.create()
        with s.assertRaisesRegex(ValueError, "prepaid"): s.create("tegpu-b")
        s.assertEqual(len(s.w.up), 1)
    def test_no_time_limit_no_rental(s):
        with s.assertRaisesRegex(ValueError, "time limit"): s.create(minutes=None)
    def order(s, i, kind): s.audit.append(dict(api_route="api.ask_PUT", key_type=kind, args=json.dumps(dict(contract_id=i))))
    def test_server_ordered_on_the_website_is_left_alone_for_good(s):
        i = s.w.add(None); s.order(i, "session"); s.assertEqual(s.sweep(), []); s.audit.clear(); s.assertEqual(s.sweep(9e5), []); s.assertTrue(g.overview()["servers"][0]["website"])
    def test_server_ordered_with_a_key_is_stopped_at_once(s):
        i = s.w.add("x"); s.w.up[i]["start_date"] = time.time(); s.order(i, "api"); s.assertEqual(s.sweep(), [("stopped", i)])
    def test_new_server_not_in_the_log_yet_gets_three_minutes(s):
        i = s.w.add("x"); s.w.up[i]["start_date"] = time.time(); s.assertEqual(s.sweep(), []); s.assertEqual(s.sweep(200), [("stopped", i)])
    def test_unreadable_order_log_stops_nothing(s): s.w.add("x"); s.audit = None; s.assertEqual(s.sweep(), [])
    def cfg(s, **k): CFG.write_text(json.dumps({"rentals": {"controller": ["x"], "max_usd": 5, "max_hours": 12, **k}}))
    def test_top_up_allowed_means_no_credit_needed(s): s.w.credit = 0; s.cfg(prepaid_only=False); s.create(minutes=3000); s.assertEqual(len(s.w.up), 1); s.assertEqual(s.sweep(), [])
    def test_job_needs_its_whole_cost_even_when_top_up_is_allowed(s):
        s.w.credit = .5; s.cfg(prepaid_only=False)
        with s.assertRaisesRegex(ValueError, "middle of its work"): s.create("job-a", kind="job")
        s.create(); s.assertEqual(len(s.w.up), 1)
    def test_paused_jobs_are_refused_and_model_servers_are_not(s):
        s.cfg(jobs_paused="Use Colab."); s.create()
        with s.assertRaisesRegex(ValueError, "Use Colab"): s.create("job-a", kind="job")
        s.assertEqual(len(s.w.up), 1)
    def test_limits(s):
        with s.assertRaisesRegex(ValueError, "longest"): s.create(minutes=721, kind="job")
        with s.assertRaisesRegex(ValueError, "longest"): s.create(minutes=10081)
        CFG.write_text(json.dumps({"rentals": {"controller": ["x"], "max_usd": .1}}))
        with s.assertRaisesRegex(ValueError, "limit for one rental"): s.create(kind="job")
        s.assertEqual(s.w.up, {})
    def test_guard_unreachable_means_no_rental(s):
        g.ask = s.ask; CFG.write_text(json.dumps({"ssh": None, "rentals": {"controller": ["/nonexistent/guard"]}}))
        with s.assertRaisesRegex(ValueError, "Nothing was rented"): s.create()
        s.assertEqual(s.w.up, {})
    def test_computer_without_guard_rents_as_before(s): CFG.unlink(); s.create(minutes=None, purpose=None); s.assertEqual(len(s.w.up), 1)
    def test_unreadable_provider_changes_nothing(s):
        s.create(); s.w.down = True; self = s
        with s.assertRaises(ValueError): self.sweep()
        s.w.down = False; s.assertEqual(s.sweep(), [])
    def test_failed_stop_is_reported_and_tried_again(s):
        i = s.w.add("x"); ok = v.stop
        def no(_): raise v.VastError("500")
        v.stop = no; s.assertEqual(s.sweep(), [("stopped_failed", i)]); v.stop = ok; s.assertEqual(s.sweep(), [("stopped", i)])
    def test_lease_ends_when_the_server_is_gone_and_frees_the_credit(s):
        s.w.credit = .9; i, _ = s.create(); s.sweep(); v.destroy(i); s.sweep(); s.create("tegpu-b")
    def test_nebius_server_not_from_instance_manager_is_stopped(s):
        cli = TMP / "nb"; row = lambda n, a: dict(metadata=dict(id="i-" + n, name=n, created_at=time.strftime("%Y-%m-%dT%H:%M:%S.123456789Z", time.gmtime(time.time() - a))), status=dict(state="RUNNING"))
        cli.write_text("#!/bin/sh\ncat <<'E'\n" + json.dumps(dict(items=[row("raw", 60), row("tegpu-" + "a" * 24, 60), row("tegpu-" + "b" * 24, 700000)])) + "\nE\n"); cli.chmod(0o755)
        CFG.write_text(json.dumps({"rentals": {"controller": ["x"], "nebius_cli": str(cli)}}))
        s.assertEqual([r["id"] for r in g.sweep_nebius(["p"])], ["i-raw", "i-tegpu-" + "b" * 24])

class Jobs(Base):
    def setUp(s):
        super().setUp(); (TMP / "src/data").mkdir(parents=True); (TMP / "src/data/a b.txt").write_text("hello"); s.script("mkdir -p out/deep; cat 'in/data/a b.txt' > out/deep/r.txt")
        j.BUSY_NET = j.BUSY_CPU = 1e9; s.keep = (j.REMOTE, j.POLL, j.Job.ssh, j.SETUP); j.REMOTE, j.POLL, j.SETUP = str(TMP / "box"), .2, 3
        j.Job.ssh = lambda self: ["bash", "-c"]
        j.time = type("T", (), dict(vars(time), sleep=staticmethod(lambda x: time.sleep(min(x, .2)))))
    def tearDown(s): j.REMOTE, j.POLL, j.Job.ssh, j.SETUP = s.keep; j.time = time; super().tearDown()
    def script(s, text): (TMP / "src/run.sh").write_text(text)
    def plan(s, **k):
        p = dict(j.TEMPLATE, purpose="test", upload=[str(TMP / "src/run.sh"), str(TMP / "src/data")], save_to=str(TMP / "out"), max_usd=1, max_results_gb=.01, minutes=60, **k)
        (TMP / "plan.json").write_text(json.dumps(p)); return TMP / "plan.json"
    def go(s, tweak=None, **k):
        c = j.check(s.plan(**k)); d = TMP / "jobs/job-t"; d.mkdir(parents=True); (d / "job.json").write_text(json.dumps(dict(id="job-t", plan=c["plan"], state="submitted")))
        job = j.Job("job-t"); tweak and tweak(job); job.work(); s.rec = json.loads((d / "job.json").read_text()); return s.rec["state"]
    def test_job_runs_saves_and_deletes_the_server(s):
        s.assertEqual(s.go(), "finished", getattr(s, "rec", "")); s.assertEqual((TMP / "out/out/deep/r.txt").read_text(), "hello"); s.assertEqual(s.w.up, {}); s.assertTrue((TMP / "out/SHA256SUMS").exists())
    def test_failed_command_still_saves_and_deletes(s):
        s.script("mkdir out; echo part > out/p; exit 3"); s.assertEqual(s.go(), "failed_3"); s.assertEqual((TMP / "out/out/p").read_text(), "part\n"); s.assertEqual(s.w.up, {})
    def test_hung_job_ends_at_idle_limit_saves_and_deletes(s):
        s.script("mkdir out; echo part > out/p; sleep 303")
        def t(job): job.plan["idle_minutes"] = .02
        s.assertEqual(s.go(t), "idle"); s.assertEqual((TMP / "out/out/p").read_text(), "part\n"); s.assertEqual(s.w.up, {})
        time.sleep(.3); s.assertEqual(os.popen("pgrep -fc '^sleep 30[3]$'").read().strip(), "0")
    def test_job_out_of_time_saves_and_deletes(s):
        s.script("mkdir out; echo part > out/p; sleep 301"); keep = j.SAVE; j.SAVE = 3600 - 62
        try: s.assertIn(s.go(lambda job: setattr(job, "left", lambda k=0, b=[200, 200, 200, 200]: b.pop() if b else -1)), ("out_of_time",)); s.assertEqual(s.w.up, {})
        finally: j.SAVE = keep
    def test_missing_result_is_reported(s): s.script("true"); s.assertEqual(s.go(), "finished_without_results"); s.assertEqual(s.w.up, {})
    def test_results_that_cannot_be_fetched_stay_on_a_stopped_server(s):
        s.script("mkdir out; head -c 20000000 /dev/zero > out/big"); s.assertEqual(s.go(), "finished"); (i, x), = s.w.up.items()
        s.assertEqual(x["cur_state"], "stopped"); s.assertIn("results on its disk", s.rec["note"]); s.assertFalse((TMP / "out").exists())
    def test_unreachable_server_is_deleted(s):
        def t(job): job.ssh = lambda: ["false"]
        s.assertEqual(s.go(t), "error"); s.assertEqual(s.w.up, {}); s.assertIn("reached", s.rec["note"])
    def test_key_that_was_never_installed_is_added_again(s):
        done = []; old = v.reattach_key; v.reattach_key = lambda i, k: done.append(i)
        def t(job): job.ssh = lambda: ["bash", "-c"] if done else ["bash", "-c", "echo 'Permission denied (publickey).' >&2; exit 255"]
        try: s.assertEqual(s.go(t), "finished", getattr(s, "rec", "")); s.assertEqual(len(done), 1); s.assertEqual(s.w.up, {})
        finally: v.reattach_key = old
    def faulty(s, bad):
        """The first `bad` servers never start their container."""
        real = v.instance; keep = j.FAULT_WAIT; j.FAULT_WAIT = 0; s.addCleanup(setattr, j, "FAULT_WAIT", keep)
        a = v.search()[0]; v.search = lambda *x, **k: [dict(a, id=a["id"] + n, machine_id=70 + n) for n in range(5)]
        ids = []
        def inst(i):
            x = real(i)
            if x is None: return None
            if i not in ids: ids.append(i)
            return dict(x, actual_status="created", status_msg="Error response from daemon: failed to create task for container") if ids.index(i) < bad else x
        v.instance = inst; return ids
    def test_broken_server_is_replaced_by_another(s):
        ids = s.faulty(1); s.assertEqual(s.go(), "finished", getattr(s, "rec", "")); s.assertEqual(len(ids), 2); s.assertEqual(s.w.up, {})
        s.assertEqual(len(s.rec["bad_servers"]), 1); s.assertTrue(s.rec["label"].endswith("-2")); s.assertEqual((TMP / "out/out/deep/r.txt").read_text(), "hello")
    def test_three_broken_servers_end_the_job(s):
        ids = s.faulty(9); s.assertEqual(s.go(), "error"); s.assertEqual(len(ids), 3); s.assertEqual(s.w.up, {}); s.assertIn("container", s.rec["note"])
    def test_stop_works_while_the_server_starts(s):
        ids = s.faulty(9); j.FAULT_WAIT = 60
        s.assertEqual(s.go(lambda job: (job.dir / "stop").touch()), "error"); s.assertIn("Stopped", s.rec["note"]); s.assertEqual(s.w.up, {})
    def test_reattach_takes_the_old_entry_off_first(s):
        log = []
        def call(m, p, body=None, **k): log.append((m, p)); return {"ssh_keys": json.dumps([dict(id=1, public_key="ssh-ed25519 OTHER x"), dict(id=2, public_key="ssh-ed25519 MINE job")])} if m == "GET" else {"success": True}
        v.call = call; v.attach_key = s.old["attach_key"]; v.reattach_key(9, "ssh-ed25519 MINE job")
        s.assertEqual(log, [("GET", "/instances/9/ssh/"), ("DELETE", "/instances/9/ssh/2/"), ("POST", "/instances/9/ssh/")])
    def test_lost_order_answer_is_found_and_deleted(s):
        real = v.call
        def lost(*a, **k): real(*a, **k); raise v.VastError("Vast is unreachable.")
        v.call = lost; s.assertEqual(s.go(), "error"); s.assertEqual(s.w.up, {})
    def test_symlink_in_results_does_not_break_the_fetch(s): s.script("mkdir out; echo x > out/a; ln -s /etc/passwd out/l"); s.assertEqual(s.go(), "finished"); s.assertFalse((TMP / "out/out/l").exists())
    def test_unready_plans_are_refused_before_renting(s):
        for k, say in ((dict(run="bash in/missing.sh"), "not in the uploads"), (dict(run="if"), "valid shell"), (dict(results=[]), "results"), (dict(results=["../x"]), "results"), (dict(gpu="H900"), "No H900"), (dict(max_usd_per_hour=.1), "right now")):
            with s.subTest(say), s.assertRaisesRegex(ValueError, say): j.check(s.plan(**k))
        s.script("if then"); 
        with s.assertRaisesRegex(ValueError, "syntax"): j.check(s.plan())
        s.assertEqual(s.w.up, {})
    def test_used_results_folder_is_refused(s):
        (TMP / "out").mkdir(); (TMP / "out/x").touch()
        with s.assertRaisesRegex(ValueError, "already holds"): j.check(s.plan())
    def test_no_credit_blocks_submit(s):
        s.w.credit = 0; s.assertFalse(j.check(s.plan())["ready"])
        with s.assertRaisesRegex(ValueError, "Nothing was rented"): j.submit(s.plan())
    def test_paused_jobs_say_where_to_go(s):
        CFG.write_text(json.dumps({"rentals": {"controller": ["x"], "jobs_paused": "Use Colab."}}))
        with s.assertRaisesRegex(ValueError, "Use Colab"): j.check(s.plan())
    def test_no_guard_no_jobs(s):
        CFG.unlink()
        with s.assertRaisesRegex(ValueError, "Jobs need one"): j.check(s.plan())

if __name__ == "__main__": unittest.main()
