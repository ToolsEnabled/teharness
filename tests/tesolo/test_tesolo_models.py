"""Model selection and transient reasoning summaries with offline CLI peers."""
import json
import threading
import unittest
from unittest.mock import patch

import tesolo_models as models
from tesolo_providers import ProviderTurn
import test_tesolo_logins as logins

CATALOG = r'''#!/usr/bin/python3 -EsB
import json, os, sys
from pathlib import Path
def read():
    return json.loads(sys.stdin.readline())
def reply(req, **values):
    print(json.dumps(dict(id=req["id"],result=values)),flush=True)
cli=Path(sys.argv[0]).name
req=read()
if cli=="claude":
    assert req["request"]=={"subtype":"initialize"}
    rows=[dict(value=key,resolvedModel="resolved-model",supportedEffortLevels=["low","high"])
          for key in ("default","fast")]
    print(json.dumps(dict(type="control_response",response=dict(request_id=req["request_id"],
        response=dict(account="PRIVATE",models=rows)))),flush=True)
else:
    assert req["method"]=="initialize"
    reply(req)
    if cli=="codex":
        assert read()["method"]=="initialized"
        req=read()
        assert req["method"]=="model/list"
        account=Path(os.environ["CODEX_HOME"]).name
        reply(req,data=[dict(model="hidden",hidden=True),dict(model="bad\n/exit"),
              dict(model=account+"-one",isDefault=True,defaultReasoningEffort="high",
                   supportedReasoningEfforts=[dict(reasoningEffort=s) for s in ("low","high","persistent")])],
              nextCursor="page-two")
        req=read()
        assert req["method"]=="model/list" and req["params"]==dict(cursor="page-two")
        reply(req,data=[dict(model=account+"-two",supportedReasoningEfforts=[dict(reasoningEffort="low")])])
    else:
        req=read()
        assert req["method"]=="session/new" and req["params"]["mcpServers"]==[]
        split=cli=="agy"
        choices=["first","second","basic"]
        ids=["first-low","first-high","second-medium","basic"] if split else choices
        reply(req,sessionId="empty",models=dict(availableModels=[dict(modelId=i) for i in ids]),
              configOptions=[dict(id="model",currentValue="first",options=[dict(value=i) for i in choices]),
                             dict(id="reasoning_effort",category="thought_level",currentValue="high",
                                  options=[dict(value=i) for i in ("high","low")])])
assert not sys.stdin.read()
'''


class ModelTests(unittest.TestCase):
    setUp=logins.LoginTests.setUp
    write_catalog=logins.LoginTests.write_catalog
    app=logins.LoginTests.app
    logs=logins.LoginTests.logs
    wait=logins.LoginTests.wait
    check_sent=logins.LoginTests.check_sent

    def load_catalog(self,app):
        (self.root/app.agent.command).write_text(CATALOG)
        return models.ModelQuery(app.agent).read()

    def test_live_protocol_shapes_no_user_message_or_private_metadata(self):
        for provider in ("codex","claude","gemini","grok"):
            with self.subTest(provider=provider):
                app=self.app(provider,"alpha")
                rows=self.load_catalog(app)
                self.assertTrue(rows[0].default)
                self.assertNotIn("PRIVATE",repr(rows))
                self.assertIn("low",rows[0].efforts)
                if provider=="codex":
                    self.assertEqual([r.name for r in rows],["alpha-one","alpha-two"])
                    self.assertIn("persistent",rows[0].efforts)
                if provider=="claude":
                    self.assertEqual(len(rows),1)
                    self.assertEqual(models.selected(rows,"fast").name,"resolved-model")
                if provider=="gemini":
                    self.assertEqual(rows[1].efforts,("medium",))
                    self.assertFalse(rows[2].efforts)
                if provider=="grok":self.assertEqual(rows[1].efforts,("high","low"))
                self.assertFalse(app.book.messages)

    def test_slash_filter_arrows_enter_tab_escape_and_account_refresh(self):
        app=self.app("codex","alpha")
        (self.root/"codex").write_text(CATALOG)
        app.text="/model "
        app.cursor=len(app.text)
        self.assertFalse(app.menu_items())
        self.wait(app,lambda:app.model_rows is not None)
        self.assertEqual(app.menu_items(),["/model alpha-one","/model alpha-two","/model auto"])
        self.assertTrue(app.menu_rows(100,24,app.menu_items()))
        app.key("DOWN")
        app.key("ENTER")
        self.assertEqual(app.agent.model,"alpha-two")
        self.assertEqual(app.text,"")
        app.text="/effort "
        self.assertEqual(app.menu_items(),["/effort low","/effort auto"])
        app.key("TAB")
        self.assertEqual(app.text,"/effort low")
        app.key("ENTER")
        self.assertEqual(app.agent.effort,"low")
        with self.assertRaises(ValueError):app.command("/effort high")
        app.text="/model alpha-o"
        app.key("ENTER")
        self.assertEqual(app.agent.model,"alpha-one")
        app.text="/effort p"
        app.key("ENTER")
        self.assertEqual(app.agent.effort,"persistent")
        app.command("/model alpha-two")
        self.assertIsNone(app.agent.effort)
        app.text="/model "
        app.key("ESC")
        self.assertFalse(app.menu_items())
        app.command("/account alpha-team")
        self.assertIsNone(app.model_rows)
        self.assertIsNone(app.agent.model)
        app.text="/model "
        app.menu_items()
        self.wait(app,lambda:app.model_rows is not None)
        self.assertIn("/model alpha-team-one",app.menu_items())
        self.assertNotIn("/model alpha-one",app.menu_items())
        self.assertFalse(app.book.messages)

    def test_old_lookup_cannot_replace_new_account_catalog(self):
        app=self.app("codex","alpha")
        with patch("tesolo_native.later"):
            app.read_models()
            first=app.model_query
            app.command("/account alpha-team")
            self.assertTrue(first.cancelled.is_set())
            app.read_models()
            app.events.put((first,"catalog",((models.Model("stale"),),"")))
            app.drain()
            self.assertIsNone(app.model_rows)

    def test_closing_lookup_waits_for_the_cli_and_reaps_it(self):
        app=self.app("codex","alpha")
        (self.root/"codex").write_text("""#!/usr/bin/python3 -EsB
import sys,time
sys.stdin.readline()
time.sleep(15)
""")
        query=models.ModelQuery(app.agent)
        ready=threading.Event()
        processes=[]
        def stalled(process, start):
            processes.append(process)
            ready.set()
            models.ProviderTurn.pump(query,process,start)
        errors=[]
        def run():
            try:query.read()
            except ValueError as exc:errors.append(exc)
        with patch.object(query,"pump",stalled):
            worker=threading.Thread(target=run)
            worker.start()
            try:self.assertTrue(ready.wait(3))
            finally:query.stop()
            worker.join(2)
        self.assertFalse(worker.is_alive())
        self.assertEqual(len(errors),1)
        self.assertTrue(query.finished.is_set())
        self.assertIsNotNone(processes[0].poll())

    def test_restores_choices_unless_explicitly_overridden(self):
        app=self.app("codex","alpha","--model","chosen","--effort","persistent")
        self.assertFalse(getattr(app,"persistent_effort",False))
        app.command("example")
        self.check_sent(app,"example")
        again=self.app("codex","--resume",app.book.id)
        self.assertEqual((again.agent.model,again.agent.effort),("chosen","persistent"))
        again=self.app("codex","--resume",app.book.id,"--effort","low")
        self.assertEqual(again.agent.effort,"low")
        again=self.app("codex","--resume",app.book.id,"--model","auto")
        self.assertIsNone(again.agent.model)
        self.assertIsNone(again.agent.effort)

    def test_acp_validates_both_settings_before_prompt_on_load(self):
        for provider in ("grok","gemini"):
            app=self.app(provider,"alpha")
            app.command("/model second-low" if provider=="gemini" else "/model second")
            if provider=="grok":app.command("/effort low")
            turn=ProviderTurn(app.agent,app.agent.pointer("thread"),"SECRET",lambda *_:None)
            turn.bridge={"command":"unused","args":[]}
            def reply(number,model,level):
                result=dict(configOptions=[dict(id="model",currentValue=model),
                    dict(id="reasoning_effort",currentValue=level)])
                turn.receive(dict(id=number,result=result))
                data=json.loads(turn.pending)
                turn.pending.clear()
                return data
            turn.rpc_pending=2
            self.assertEqual(reply(2,"first","high")["params"]["value"],"second")
            self.assertEqual(reply(4,"second","high")["params"]["value"],"low")
            self.assertFalse(turn.sent)
            with self.assertRaisesRegex(ValueError,"/effort"):reply(5,"second","high")
            self.assertFalse(turn.sent)
            self.assertNotIn(b"SECRET",turn.pending)

    def test_public_summaries_only_and_no_replay_or_persistence(self):
        for provider in ("codex","grok","claude","gemini"):
            app=self.app(provider,"alpha")
            events=[]
            turn=ProviderTurn(app.agent,None,"test",lambda *item:events.append(item))
            turn.sent=True
            turn.thread="thread"
            if provider=="codex":
                turn.receive(dict(method="item/reasoning/textDelta",params=dict(delta="private")))
                turn.receive(dict(method="item/reasoning/summaryTextDelta",params=dict(itemId="a",delta="public")))
                turn.receive(dict(method="item/completed",params=dict(item=dict(id="a",type="reasoning",
                             summary=["public"],content=["private"]))))
                turn.receive(dict(method="item/completed",params=dict(item=dict(id="b",type="reasoning",
                             summary=["other"],content=["private"]))))
                self.assertIn(("thinking","other"),events)
            if provider=="grok":
                turn.receive(dict(method="session/update",params=dict(update=dict(sessionUpdate="agent_thought_chunk",
                             content=dict(text="private",summary="public")))))
            if provider=="claude":
                turn.receive(dict(type="stream_event",event=dict(
                    delta=dict(type="thinking_delta",thinking="private",summary="public"))))
            if provider=="gemini":
                turn.receive(dict(event="step_update",step_update=dict(step_type="thinking",
                             text_delta="private",summary_delta="public")))
            self.assertEqual(events.count(("thinking","public")),1)
            turn.show_cot=False
            turn.public_summary("private")
            self.assertNotIn("private",str(events))
            self.assertFalse(turn.answer)
            self.assertFalse(app.book.messages)

    def test_summary_toggle_and_history_isolation(self):
        app=self.app("codex","alpha")
        with patch("tesolo_native.later"):
            app.command("/thinking on")
            app.command("hello")
            app.turn.public_summary("visible")
            app.drain()
            self.assertIn("visible",str(app.cot))
            app.command("/thinking off")
            self.assertFalse(app.cot)
            app.turn.public_summary("hidden")
            app.drain()
            self.assertFalse(app.cot)
            self.assertNotIn("visible",str(app.book.messages))
            self.assertNotIn("visible",str(app.transcript))
