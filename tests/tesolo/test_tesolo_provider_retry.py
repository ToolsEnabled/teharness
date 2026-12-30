"""Synthetic CLI protocol events. No streams, services, executables or tools run."""
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import tesolo_native as native
import tesolo_providers as providers
import test_tesolo_controls as controls


class ProviderRetry(unittest.TestCase):
    setUp = controls.NativeCommandTests.setUp
    launch = controls.NativeCommandTests.launch

    def start(self, client, *, mode="off", saved=False):
        command = client.split("-")[0]
        name = "gemini" if command == "agy" else command
        provider = native.Provider(name, "Fixture client", command, "unused", self.projects)
        with patch.object(native.Provider, "from_args", return_value=provider):
            app = self.launch("--provider", name)
        if saved:
            app.book.append("previous", "answer", provider=dict(name=name, command=command, thread="fixture"))
        app.tool_mode = mode
        app.command("the original prompt")
        turn = app.turn
        if client == "agy-acp":
            turn.bridge = {"command": "unused", "args": []}
        turn.open()  # Only encodes a request into an in-memory bytearray.
        if command == "codex" or turn.uses_acp:
            turn.receive(dict(id=1, result={}))
            if command == "codex":
                turn.receive(dict(id=2, result=dict(thread=dict(id="fixture"))))
                turn.receive(dict(id=3, result=dict(turn=dict(id="this-turn"))))
            else:
                turn.receive(dict(id=2, result=dict(sessionId="fixture")))
        elif command == "agy":
            turn.receive(dict(event="init", conversation_id="fixture"))
        else:
            turn.receive(dict(type="system", subtype="init", session_id="fixture"))
        return app

    def guard(self, app):
        count = len(self.sends)
        with self.assertRaisesRegex(ValueError, "/retry fresh"):
            app.command("/retry")
        self.assertIsNone(app.turn)
        self.assertEqual(len(self.sends), count)
        self.assertIn("/retry fresh", app.commands)

    @staticmethod
    def interrupt(app):
        app.turn.text("partial reply")
        app.turn.emit("error", "Interrupted")
        app.drain()

    def test_explicit_activity_survives_later_text_without_saving_tool_payloads(self):
        tool = dict(type="tool_use", input="fixture-args")
        events = [
            ("codex", dict(method="item/started", params=dict(item=dict(type="mcpToolCall")))),
            ("codex", dict(method="item/completed", params=dict(item=dict(type="commandExecution")))),
            ("grok", dict(method="session/update", params=dict(update=dict(sessionUpdate="tool_call")))),
            ("gemini", dict(method="session/update", params=dict(update=dict(
                sessionUpdate="tool_call_update", status="completed")))),
            ("agy-acp", dict(method="session/update", params=dict(update=dict(sessionUpdate="tool_call")))),
            ("agy", dict(event="step_update", step_update=dict(step_type="tool"))),
            ("claude", dict(type="assistant", message=dict(content=[tool]))),
            ("claude", dict(type="stream_event", event=dict(type="content_block_start", content_block=tool))),
            ("claude", dict(type="user", session_id="fixture", message=dict(content=[
                dict(type="tool_result", content="fixture-result")]))),
        ]
        for client, event in events:
            with self.subTest(client=client, event=event):
                app = self.start(client, saved=True)
                before = app.book.path.read_bytes()
                app.turn.receive(event)
                self.interrupt(app)
                self.guard(app)
                self.assertNotIn("fixture-args", str(app.transcript))
                self.assertNotIn("fixture-result", str(app.transcript))
                self.assertEqual(app.book.path.read_bytes(), before)
                app.command("/retry fresh")
                self.assertEqual(app.turn.prompt, "the original prompt")
                self.assertEqual(app.turn.thread, "fixture")
                self.assertFalse(app.retry_needs_fresh)

    def test_codex_failed_terminal_packet_can_report_the_only_action(self):
        app = self.start("codex")
        with self.assertRaises(providers.ProviderError):
            app.turn.receive(dict(method="turn/completed", params=dict(
                turn=dict(id="this-turn", status="failed", items=[dict(type="fileChange")]))))
        self.interrupt(app)
        self.guard(app)

    def test_provider_trace_contains_only_public_action_metadata(self):
        events=[
            ("codex",dict(method="item/started",params=dict(item=dict(type="mcpToolCall",
                id="opaque",tool="workspace_read_file",arguments="keep-out"))),"workspace_read_file"),
            ("codex",dict(method="item/completed",params=dict(item=dict(type="commandExecution",
                id="opaque",command="keep-out",status="failed"))),"Command  ·  Failed"),
            ("claude",dict(type="assistant",message=dict(content=[dict(
                type="tool_use",id="opaque",name="Write",input="keep-out")])),"Write"),
            ("grok",dict(method="session/update",params=dict(update=dict(
                sessionUpdate="tool_call",toolCallId="opaque",kind="edit",title="keep-out"))),"Edit"),
            ("agy-acp",dict(method="session/update",params=dict(update=dict(
                sessionUpdate="tool_call_update",status="failed",toolCallId="opaque",
                kind="read",title="keep-out"))),"Read  ·  Failed"),
            ("agy",dict(event="step_update",step_update=dict(step_id="opaque",step_type="tool",
                tool_name="look_up",input="keep-out")),"look_up"),
            ("gemini",dict(method="session/update",params=dict(update=dict(sessionUpdate="tool_call",
                toolCallId="opaque",kind="keep-out",title="keep-out"))),"Tool"),
        ]
        for client,event,label in events:
            with self.subTest(client=client,label=label):
                app=self.start(client)
                app.command("/trace on")
                app.turn.receive(event)
                app.turn.receive(event)
                self.interrupt(app)
                details=[body for title,body in app.visible_history() if title=="Fixture client"]
                self.assertEqual(len(details),1,details)
                self.assertIn(label,details[0])
                self.assertNotIn("opaque",str(app.visible_history()))
                self.assertNotIn("keep-out",str(app.visible_history()))
                app.key("\x0f")
                self.assertNotIn("Fixture client",[title for title,_ in app.visible_history()])
                self.guard(app)

    def test_trace_never_displays_cli_reasoning_or_raw_tool_labels(self):
        app=self.start("claude")
        app.command("/trace on")
        app.turn.receive(dict(type="stream_event",event=dict(
            delta=dict(type="thinking_delta",thinking="private details"))))
        app.turn.receive(dict(type="assistant",message=dict(content=[dict(
            type="tool_use",name="private details\nrun command",input="private arguments")])) )
        self.interrupt(app)
        self.assertIn("Thinking",str(app.visible_history()))
        self.assertNotIn("private",str(app.visible_history()))
        self.assertNotIn("run command",str(app.visible_history()))

    def test_profile_toggle_after_error_keeps_guard_and_holds_followups(self):
        app = self.start("grok", mode="full")
        app.enter_busy_mode = "queue"
        app.command("held followup")
        app.turn.receive(dict(method="session/update", params=dict(update=dict(sessionUpdate="tool_call"))))
        self.interrupt(app)
        self.assertIn("follow-ups held", app.status)
        box = SimpleNamespace(ready=threading.Event(), closed=threading.Event(), loading=False,
                              prepare=lambda: None, close=lambda: None)
        with patch.object(native.toolsets, "ToolBox", return_value=box):
            for option in ("off", "on", "off", "full"):
                app.command("/tools " + option)
                self.guard(app)
                self.assertEqual(app.waiting, ["held followup"])
        app.command("/retry fresh")
        self.assertEqual(app.turn.tools_mode, "full")
        self.assertEqual(app.turn.prompt, "the original prompt")
        self.assertEqual(app.waiting, ["held followup"])

    def test_user_stop_before_ui_drains_and_late_events_do_not_drop_guard(self):
        for stop in ("/stop", "/tools off"):
            with self.subTest(stop=stop):
                app = self.start("codex", mode="full")
                previous = app.turn
                previous.receive(dict(method="item/started", params=dict(item=dict(type="fileChange"))))
                app.command(stop)
                previous.emit("error", "late event")
                app.drain()
                self.guard(app)
                app.command("ordinary question")
                self.interrupt(app)
                app.command("/retry")
                self.assertEqual(app.turn.prompt, "ordinary question")

    def test_ordinary_failures_permissions_and_unrelated_events_still_allow_retry(self):
        examples = [
            ("codex", dict(method="item/started", params=dict(item=dict(type="reasoning")))),
            ("codex", dict(method="item/started", params=dict(turnId="old-turn", item=dict(type="fileChange")))),
            ("codex", dict(method="item/started", params=dict(threadId="another", item=dict(type="fileChange")))),
            ("codex", dict(method="item/fileChange/requestApproval", id=11, params=dict(reason="permission"))),
            ("grok", dict(method="session/update", params=dict(sessionId="old", update=dict(sessionUpdate="tool_call")))),
            ("gemini", dict(method="session/update", params=dict(update=dict(sessionUpdate="agent_thought_chunk")))),
            ("agy", dict(event="step_update", step_update=dict(step_type="thinking"))),
            ("claude", dict(type="assistant", message=dict(content=[dict(type="text", text="Using tools")]))),
            ("claude", dict(type="user", session_id="fixture", isReplay=True,
                            message=dict(content=[dict(type="tool_result")]))),
        ]
        for client, event in examples:
            with self.subTest(client=client, event=event):
                app = self.start(client)
                app.turn.receive(event)
                self.interrupt(app)
                self.assertFalse(app.retry_needs_fresh)
                app.command("/retry")
                self.assertEqual(app.turn.prompt, "the original prompt")

    def test_replayed_activity_before_session_load_is_ignored(self):
        app = self.start("grok", saved=True)
        app.turn.sent = False
        app.turn.receive(dict(method="session/update", params=dict(
            sessionId="fixture", update=dict(sessionUpdate="tool_call"))))
        self.interrupt(app)
        app.command("/retry")
        self.assertEqual(app.turn.prompt, "the original prompt")

    def test_keyboard_requires_an_explicit_fresh_retry_after_interruption(self):
        app = self.start("claude")
        app.turn.receive(dict(type="assistant", message=dict(content=[dict(type="tool_use")])))
        self.interrupt(app)
        app.draw(80, 17)
        app.insert("/retry")
        app.key("ENTER")
        self.assertIsNone(app.turn)
        self.assertIn("/retry fresh", app.status)
        self.assertEqual(app.text, "/retry")
        app.insert(" fresh")
        app.key("ENTER")
        self.assertEqual(app.turn.prompt, "the original prompt")
        self.assertEqual(len(self.sends), 2)

    def test_draft_validation_failure_and_new_chat_reset(self):
        app = self.start("gemini")
        app.turn.receive(dict(method="session/update", params=dict(update=dict(sessionUpdate="tool_call"))))
        self.interrupt(app)
        with self.assertRaisesRegex(ValueError, "image"):
            app.command("expired [image-aaaaaaaaaa]")
        self.guard(app)
        app.command("/clear")
        self.assertFalse(app.retry_needs_fresh)
        with self.assertRaisesRegex(ValueError, "Send a message"):
            app.command("/retry fresh")
        self.assertEqual(len(self.sends), 1)


if __name__ == "__main__":
    unittest.main()
