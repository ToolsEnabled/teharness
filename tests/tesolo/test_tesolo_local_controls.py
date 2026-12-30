"""Local UI and isolated service parity. No actual jobs, network calls or GPU sessions."""
import unittest
from unittest.mock import patch

import tesolo_native as native
from tesolo_commands import available_commands, service_menu
import test_tesolo_command_services as fixture


class LocalControls(unittest.TestCase):
    def setUp(self):
        self.f=fixture.Service()
        self.addCleanup(self.f.doCleanups)
        self.f.setUp()

    def launch(self):
        f=self.f
        for ctx in (patch.object(native,"HOME",f.root/"state"),
                    patch.object(native.LiveSession,"start"),
                    patch.object(native,"later",side_effect=AssertionError("unexpected dispatch"))):
            ctx.start()
            self.addCleanup(ctx.stop)
        app=native.App(native.parser().parse_args(["--workspace",str(f.root),"--tools","off"]))
        app.controls.options.update(services=f.svc)
        self.addCleanup(app.controls.close)
        self.addCleanup(app.close_tools,True)
        self.addCleanup(lambda:app.lens and app.lens.close())
        return app

    def test_private_aliases_resolve_in_chat_but_do_not_bloat_the_menu(self):
        f=self.f
        hidden,shown,options=service_menu(True,True)
        self.assertIn("/pricing",shown)
        self.assertIn("preset",options["/size"])
        for name in ("/parallel","/parallelism","/attach-instance","/colab-accounts"):
            self.assertIn(name,hidden)
            self.assertIn(name,available_commands(True,True))
        self.assertEqual(service_menu(False,True),(set(),{},{}))
        self.assertFalse(set(shown)&set(available_commands(False,True)))
        self.assertNotIn("/size",available_commands(True,False))
        self.assertNotIn("/parallel",available_commands(True,False))
        f.submit("/attach-instance status")
        self.assertEqual(f.option("--action"),"join-status")
        f.submit("/colab-accounts status")
        self.assertEqual(f.option("--action"),"account-status")
        app=self.launch()
        app.text="/"
        choices=app.menu_items()
        self.assertFalse(set(choices)&hidden)
        for command in shown:
            self.assertEqual(choices.count(command),1)
        for command in ("goal","scheduler","loop","hillclimb"):
            app.text="/"+command+" "
            self.assertIn(app.text+"wake",app.menu_items())
        self.assertNotIn("/size",native.Controls(f.root,private=False).choices)
        for width in (24,80):
            self.assertTrue(app.menu_rows(width,12,["/pricing"]))

    def test_no_service_calls_on_invalid_values_or_while_editing(self):
        f=self.f
        for command in ("/size 0f","/size 1.2f","/parallel -5f","/parallel 4f bad",
                        "/size 9007199254740992f","/fleet default --all","/pricing launch",
                        "/attach-instance --bind","/colab-accounts --unknown"):
            with self.subTest(command=command),self.assertRaises(ValueError):
                f.submit(command)
        for command in ("/size 4f","/fleet preset","/parallelism off"):
            with self.subTest(command=command),self.assertRaises(ValueError):
                f.submit(command,busy=True)
        for command in ("/pricing","/size 4f","/attach-instance 1"):
            self.assertIn("Simulation",f.build(simulation=True).command(command).message)
        self.assertFalse(f.calls)

    def test_instance_shortcuts_list_only_unless_join_requested_explicitly(self):
        f=self.f
        f.response.update(desktop=dict(active=True,healthy=True,model_family="Demo"))
        for alias in ("gpu","run-instance","instance","instances","instance-manager","im"):
            message=f.submit("/"+alias)
            self.assertIn("/join-instance desktop",message)
            self.assertIn("run instance-manager",message)
            self.assertEqual(f.option("--action"),"join-status")
            self.assertNotIn("interactive",f.calls[-1][1])
        f.submit("/gpu pricing")
        self.assertEqual(f.option("--action"),"pricing")
        f.submit("/run-instance join desktop")
        self.assertEqual(f.args,[str(f.manager),"join","desktop"])
        self.assertTrue(f.calls[-1][1]["interactive"])
        before=len(f.calls)
        for cmd in ("/instance --launch","/run-instance join","/run-instance 2",
                    "/im stop","/gpu join --new","/run-instance pricing --other"):
            with self.assertRaises(ValueError):
                f.submit(cmd)
        self.assertEqual(len(f.calls),before)

    def test_new_clear_and_rewind_retire_service_bindings_and_worker_callbacks(self):
        f=self.f
        app=self.launch()
        app.tool_mode="on"
        app.command("/depth 6")
        for command in ("/new","/clear","/rewind 1","/rewind undo"):
            if command=="/rewind 1":
                app.book.append("completed prompt","answer")
            f.response.update(max_concurrent=3)
            app.command("/size 3f")
            prior=app.controls.extra_tools(app)[0][1]
            app.controls.state.update(sandbox="previous",vm_id="previous",vm_slot=1,vm_staged=True)
            before=len(f.calls)
            app.command(command)
            self.assertEqual(before,len(f.calls))
            expected={"depth":6}
            if command=="/rewind undo":
                expected.update({k:v for k,v in app.controls.state.items() if k.startswith("fleet")})
                self.assertTrue(expected.get("fleet"))
            else:
                self.assertFalse(any(k.startswith("fleet") for k in app.controls.state))
            self.assertEqual(app.controls.state,expected)
            if command=="/rewind undo":
                self.assertTrue(app.controls.extra_tools(app))
            else:
                self.assertFalse(app.controls.extra_tools(app))
                with self.assertRaises(ValueError):
                    prior("qwen_fleet_status",{})
            self.assertEqual(before,len(f.calls))
            app.command("/open-shell status")
            self.assertEqual(f.option("--current-sandbox"),"")
            self.assertFalse(app.turn)

    def test_worker_callbacks_recheck_depth_and_do_not_reactivate_after_reconnect(self):
        f=self.f
        app=self.launch()
        app.tool_mode="on"
        app.command("/fleet on")
        perform=app.controls.extra_tools(app)[0][1]
        app.command("/depth 9")
        perform("qwen_fleet_status",{})
        self.assertEqual(f.env["TESOLO_TE_DEPTH"],"9")
        app.command("/tools off")
        before=len(f.calls)
        for mode in ("off","on"):
            app.tool_mode=mode
            with self.assertRaises(ValueError):
                perform("qwen_fleet_status",{})
        self.assertEqual(before,len(f.calls))
        app.controls.extra_tools(app)[0][1]("qwen_fleet_status",{})
        self.assertEqual(len(f.calls),before+1)

    def test_close_commands_protect_saved_history_and_handle_multiline_content(self):
        app=self.launch()
        app.command("/TaskThread\nreview this\nand this")
        app.command("/tasks")
        self.assertIn("review this",app.transcript[-1][1])
        self.assertIn("and this",app.transcript[-1][1])
        app.command("/depth\t2")
        self.assertEqual(app.controls.commands(app).depth(),2)
        for command in ("/end --delete","/quit -d","/close all","/exit --unknown"):
            with self.assertRaises(ValueError):
                app.command(command)
            self.assertFalse(app.closed)
        app.command("/close")
        self.assertTrue(app.closed)
        self.assertFalse(self.f.calls)

    def test_worker_limit_survives_followups_but_not_chat_or_slot_changes(self):
        f=self.f
        cap="TESOLO_MAX_CONCURRENT_CHILDREN"
        for name,count in (("fleet",12),("size",7),("parallel",6),("parallelism",3)):
            f.response.update(max_concurrent=count)
            self.assertIn(f"{count} concurrent",f.submit(f"/{name} {count}F"))
            self.assertEqual(f.args[1],"status")
            self.assertEqual(f.env[cap],str(count))
            self.assertEqual(f.state["fleet_size"],count)
            f.submit("/fleet status")
            self.assertEqual(f.env[cap],str(count))
        for action,args in (("status",{}),("spawn",dict(task="fixture")),
                            ("send",dict(id="example",message="fixture"))):
            f.svc.fleet_call(f.build(),"qwen_fleet_"+action,args)
            self.assertEqual(f.env[cap],"3")
        self.assertEqual(f.svc.fleet_tools(f.build(tools_enabled=False)),[])
        f.submit("/join-instance status")
        self.assertEqual(f.env[cap],"4")
        f.window.allocation="other"
        self.assertEqual(f.svc.fleet_tools(f.build()),[])
        self.assertIn("off",f.submit("/size"))
        self.assertEqual(f.env[cap],"4")
        f.window.allocation="fixture"
        f.response["max_concurrent"]=4
        self.assertIn("4 concurrent",f.submit("/fleet default"))
        self.assertIsNone(f.state["fleet_size"])
        self.assertEqual(f.env[cap],"4")
        f.submit("/fleet off")
        self.assertFalse(f.state["fleet"])

    def test_worker_service_cannot_silently_choose_a_different_count(self):
        f=self.f
        f.response.update(max_concurrent=3)
        f.submit("/size 3f")
        before=f.state.copy()
        for reply in (None,4,True,"70",0):
            f.response["max_concurrent"]=reply
            self.assertIn("unchanged",f.submit("/size 70f"))
            self.assertEqual(f.env["TESOLO_MAX_CONCURRENT_CHILDREN"],"70")
            self.assertEqual(before,f.state)
        f.response["max_concurrent"]=70
        self.assertIn("70 concurrent",f.submit("/size 70f"))
        self.assertEqual(f.state["fleet_size"],70)

    @patch("time.time",return_value=1790000010)
    def test_pricing_reports_only_current_verified_account_usage(self,clock):
        f=self.f
        account=dict(sampled_epoch=1790000000,rate_cu_hr=3.25,balance_cu=2.5,assignments_count=2,
                     email="private",targets={"example":{"rate_cu_hr":999}})
        f.response.update(active_profile="private-profile",source="colab_ccu",
                          fetched_epoch=1790000000,accounts={"private-profile":account})
        line=f.submit("/pricing -r")
        self.assertEqual(f.option("--action"),"pricing")
        self.assertIn("--refresh",f.args)
        self.assertIn("3.25 CU/h across 2 runtimes",line)
        self.assertIn("2.5 CU",line)
        self.assertIn("UTC",line)
        self.assertNotIn("999",line)
        self.assertNotIn("private",line)
        account.update(assignments_count=0,rate_cu_hr=0)
        self.assertIn("0 CU/h",f.submit("/pricing refresh"))
        account.update(sampled_epoch=1789999900)
        self.assertIn("expired",f.submit("/pricing"))
        self.assertNotIn("CU/h",f.submit("/pricing"))
        account.update(sampled_epoch=1790000000)
        f.response.update(simulated=True)
        self.assertNotIn("CU/h",f.submit("/pricing"))
        self.assertFalse(f.state)

    @patch("time.time",return_value=1790000010)
    def test_nebius_reports_only_fresh_live_offers_and_rejects_stale_or_simulated(self,clock):
        import time as _t
        fresh=_t.strftime("%Y-%m-%dT%H:%M:%SZ",_t.gmtime(1790000000))
        stale=_t.strftime("%Y-%m-%dT%H:%M:%SZ",_t.gmtime(1789999900))
        future=_t.strftime("%Y-%m-%dT%H:%M:%SZ",_t.gmtime(1790000030))
        f=self.f
        f.response.update(
            source="live",
            fetched_at=fresh,
            refresh_seconds=30,
            partial=False,
            gpus=[
                dict(name="H200",platform="gpu-h200-sxm",preset="1gpu-16vcpu-200gb",vram=141,region="eu-north1",available=6,tier="on_demand",compute_usd_hr=5.40,disk_usd_hr=0.01,total_usd_hr=5.41),
                dict(name="H100",platform="gpu-h100-sxm",preset="1gpu-16vcpu-200gb",vram=80,region="eu-north1",available=8,tier="preemptible",compute_usd_hr=2.33,disk_usd_hr=0.01,total_usd_hr=2.34,on_demand_usd_hr=4.51,savings_pct=48,avg_30d_usd_hr=1.46,evict_30d_pct=0.0),
                dict(name="RTX PRO 6000",platform="gpu-rtx6000-a",preset="1gpu-24vcpu-218gb",vram=96,region="eu-south1",available=3,tier="on_demand",compute_usd_hr=1.80,disk_usd_hr=0.01,total_usd_hr=1.81),
            ],
        )
        for cmd in ("/nebius","/pricing nebius","/run-instance nebius eu-north1"):
            out=f.submit(cmd)
            self.assertIn("ToolsEnabled GPU Rentals",out)
            self.assertIn("Nebius",out)
            self.assertIn("H200",out)
            self.assertIn("141 GB",out)
            self.assertIn("$5.41/h",out)
            self.assertIn("H100 [Spot]",out)
            self.assertIn("30d avg $1.46/h",out)
            self.assertIn("30d evict 0.0%",out)
            self.assertEqual(f.args[0],str(f.manager))
            self.assertIn("nebius",f.args)
            self.assertIn("--live",f.args)
            self.assertIn("--json",f.args)
        self.assertIn("eu-north1",f.args)
        spot_only=f.submit("/nebius spot")
        self.assertIn("H100 [Spot]",spot_only)
        self.assertNotIn("H200",spot_only)
        self.assertIn("preemptible",f.args)
        od_only=f.submit("/nebius on-demand")
        self.assertIn("H200",od_only)
        self.assertNotIn("H100 [Spot]",od_only)
        self.assertIn("on-demand",f.args)
        f.response.update(fetched_at=stale)
        self.assertIn("expired",f.submit("/nebius"))
        self.assertNotIn("$5.41/h",f.submit("/nebius"))
        f.response.update(fetched_at=future)
        self.assertIn("expired",f.submit("/nebius"))
        f.response.update(fetched_at=fresh,simulated=True)
        self.assertNotIn("$5.41/h",f.submit("/pricing nebius"))
        for bad in ("/nebius --launch","/pricing nebius --bad","/run-instance nebius BAD_REGION"):
            with self.assertRaises(ValueError):
                f.submit(bad)
        self.assertIn("Simulation",f.build(simulation=True).command("/nebius").message)


if __name__=="__main__":
    unittest.main()
