"""Silent auto-retry for transient transport failures. No sockets or tools run."""
import unittest
from unittest.mock import Mock, patch

import tesolo_chat as chat


class AutoRetryTests(unittest.TestCase):
    def make_turn(self):
        with patch.object(chat.runtime, "allocation_key", return_value=None):
            turn = chat.Turn(0, "sid", "demo", "low", 512, None, [], "prompt", lambda k, v: None)
        turn._wait_retry = Mock(return_value=False)
        return turn

    def test_transient_classification(self):
        t = self.make_turn()
        self.assertTrue(t._transient_error(ConnectionError("drop")))
        self.assertTrue(t._transient_error(TimeoutError("slow")))
        self.assertFalse(t._transient_error(ValueError("bad request")))
        # A request whose body already reached the server is never replayed.
        t.stream_started = True
        self.assertFalse(t._transient_error(ConnectionError("drop")))
        t.stream_started = False
        # Once a tool ran, an automatic replay could repeat an action.
        t.progress = chat.CompletedTools(t)
        self.assertFalse(t._transient_error(ConnectionError("drop")))
        t.progress = None
        t.cancelled.set()
        self.assertFalse(t._transient_error(ConnectionError("drop")))

    def test_run_retries_transient_stream_failures_then_succeeds(self):
        t = self.make_turn()
        calls = []
        d = chat.Delta(expect_reason=False)
        d.answer = "ok"
        d.finish = "stop"

        def stream(hop=0, *, allow_tools=True):
            calls.append(hop)
            if len(calls) < 3:
                raise ConnectionError("endpoint blip")
            return d

        t.stream = stream
        events = []
        t.emit = lambda k, v: events.append(k)
        with patch.object(chat.runtime, "outcome"):
            t.run()
        self.assertEqual(len(calls), 3)
        self.assertIn("reconnect", events)
        self.assertEqual(events[-1], "done")

    def test_run_gives_up_after_three_silent_retries(self):
        t = self.make_turn()
        calls = []

        def stream(hop=0, *, allow_tools=True):
            calls.append(hop)
            raise ConnectionError("still down")

        t.stream = stream
        finals = []
        t.emit = lambda k, v: finals.append(k)
        with patch.object(chat.runtime, "outcome"):
            t.run()
        # One original attempt plus three backoff retries; the user then sees
        # one normal error message, never a /retry prompt chain.
        self.assertEqual(len(calls), 4)
        self.assertEqual(finals[-1], "error")

    def test_backoff_waits_with_exponential_delays(self):
        t = self.make_turn()
        delays = []

        def stream(hop=0, *, allow_tools=True):
            raise TimeoutError("slow")

        def wait(delay):
            delays.append(delay)
            return False

        t.stream = stream
        t._wait_retry = wait
        with patch.object(chat.runtime, "outcome"):
            t.run()
        self.assertEqual(delays, [.5, 1., 2.])


if __name__ == "__main__":
    unittest.main()