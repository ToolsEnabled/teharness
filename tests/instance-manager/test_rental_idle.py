"""Real loopback sockets, a manually advanced clock, no GPU or provider."""
import sys as _im_sys
from pathlib import Path as _im_Path
_IM_ROOT = _im_Path(__file__).resolve().parents[2] / 'instance-manager'
for _p in (str(_IM_ROOT), str(_IM_ROOT / 'cli'), str(_im_Path(__file__).resolve().parent)):
    if _p not in _im_sys.path:
        _im_sys.path.insert(0, _p)
from contextlib import redirect_stderr, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import io
import socket
import threading
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from cli import tegpu_rent as rental


class Clock:
    def __init__(self):
        self.now = 700
        self.read = threading.Event()

    def __call__(self):
        now = self.now
        self.read.set()
        return now

    def advance(self, seconds):
        self.now += seconds
        self.read.clear()


POST = b"POST /v1/chat/completions HTTP/1.1\r\nHost: local\r\nContent-Length: 2\r\n\r\n{}"
OK = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n{}"
HEALTH = b"GET /v1/models HTTP/1.1\r\nHost: local\r\n\r\n"
SSE = b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n"


class SetupResponse(unittest.TestCase):
    def test_readiness_retries_transport_and_warmup_but_not_a_size_limit(self):
        process = SimpleNamespace(poll=lambda: None)
        replies = [
            ConnectionError("Response interrupted"),
            rental.ModelServiceError(503, "/v1/models"),
            ValueError("4 MiB verification limit"),
            AssertionError("Retried an unrecoverable response"),
        ]
        with patch.object(rental, "still_running"), patch.object(rental, "close_tunnel") as close, \
                patch.object(rental, "time", SimpleNamespace(sleep=lambda _: None)), \
                patch.object(rental, "call", side_effect=replies):
            with self.assertRaisesRegex(ValueError, "4 MiB"):
                rental.connection(None, None, None, None, 1, lambda *args: process)
        close.assert_called_once_with(process)

    def test_incomplete_transport_and_oversized_json_are_distinct(self):
        class Fixture(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                body = b'{"state":"ready"}'
                if self.path == "/large":
                    body = b'{"metadata":"' + b"x" * (4 * 1024 * 1024) + b'"}'
                self.send_response(200)
                self.send_header("Content-Length", str(len(body) + (10 if self.path == "/short" else 0)))
                self.end_headers()
                self.wfile.write(body)

        with ThreadingHTTPServer(("127.0.0.1", 0), Fixture) as server:
            thread = threading.Thread(target=server.serve_forever, args=(.01,), daemon=True)
            thread.start()
            try:
                self.assertEqual(rental.call(server.server_port, "/normal"), {"state": "ready"})
                with self.assertRaises(ConnectionError):
                    rental.call(server.server_port, "/short")
                with self.assertRaisesRegex(ValueError, "4 MiB"):
                    rental.call(server.server_port, "/large")
            finally:
                server.shutdown()
                thread.join(2)


class RentalIdle(unittest.TestCase):
    def setUp(self):
        self.listener = self.listen(0)
        self.clock = Clock()
        self.target = self.listener.getsockname()[1]
        self.relay = self.start(1)

    def listen(self, port):
        listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.addCleanup(listener.close)
        listener.settimeout(3)
        listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        listener.bind(("127.0.0.1", port))
        listener.listen()
        return listener

    def start(self, minutes):
        relay = rental.IdleRelay(self.target, minutes, clock=self.clock)
        self.addCleanup(relay.close)
        return relay

    def connect(self):
        client = socket.create_connection(("127.0.0.1", self.relay.port), timeout=3)
        self.addCleanup(client.close)
        tunnel, address = self.listener.accept()
        self.addCleanup(tunnel.close)
        tunnel.settimeout(3)
        self.assertEqual(address[0], "127.0.0.1")
        self.assertEqual(client.getpeername(), ("127.0.0.1", self.relay.port))
        return client, tunnel

    def forward(self, sender, receiver, data):
        sender.sendall(data)
        received = bytearray()
        while len(received) < len(data):
            piece = receiver.recv(len(data) - len(received))
            self.assertTrue(piece)
            received.extend(piece)
        self.assertEqual(received, data)

    def deadline(self):
        self.assertTrue(self.clock.read.wait(3), "did not enter idle state")
        self.clock.advance(59)
        self.assertFalse(self.relay.expired())
        self.clock.advance(1)
        self.assertTrue(self.relay.expired())

    def test_only_loopback_target_and_exact_whole_minutes(self):
        for port in (None, "123", "localhost", ("127.0.0.1", 123), True, 0, -1, 65536):
            with self.assertRaises(ValueError):
                rental.IdleRelay(port, 1)
        for minutes in (None, True, False, 1.5, "4", -1, 2**53):
            with self.assertRaises(ValueError):
                self.start(minutes)
        disabled = self.start(0)
        longest = self.start(2**53 - 1)
        self.clock.advance((2**53 - 1) * 60 - 1)
        self.assertFalse(longest.expired())
        self.clock.advance(1)
        self.assertTrue(longest.expired())
        self.assertFalse(disabled.expired())

    def test_discovery_and_health_do_not_renew_keepalive(self):
        user, model = self.connect()
        for request, response in (
            (HEALTH, OK),
            (b"GET /health HTTP/1.1\r\n\r\n", OK),
            (b"HEAD /v1/models HTTP/1.1\r\n\r\n", OK[:-2]),
            (b"OPTIONS /v1/responses HTTP/1.1\r\n\r\n", b"HTTP/1.1 204 No Content\r\n\r\n"),
            (b"POST /api/show HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}", OK),
            (b"POST /healthz/?probe=1 HTTP/1.1\r\nContent-Length: 0\r\n\r\n", OK),
        ):
            self.clock.advance(9)
            self.forward(user, model, request)
            self.forward(model, user, response)
            self.assertFalse(self.relay.expired())
        self.clock.advance(6)
        self.assertTrue(self.relay.expired())

    def test_suspend_counts_as_idle_only_outside_a_request(self):
        # A laptop's monotonic clock stands still while it sleeps, even as the
        # provider keeps the GPU rented. The boot clock includes that time.
        timer = SimpleNamespace(monotonic=lambda: 0, CLOCK_BOOTTIME=7,
                                clock_gettime=lambda kind: self.clock())
        with patch.object(rental, "time", timer):
            self.relay = rental.IdleRelay(self.target, 1)
            self.addCleanup(self.relay.close)
            user, model = self.connect()
            self.forward(user, model, POST)
            self.forward(model, user, SSE)
            self.clock.advance(660)
            self.assertFalse(self.relay.expired())
            self.forward(model, user, b"0\r\n\r\n")
            self.deadline()

    def test_unsupported_boot_clock_uses_monotonic(self):
        def unsupported(kind):
            raise OSError("Clock unavailable")
        timer = SimpleNamespace(monotonic=self.clock, CLOCK_BOOTTIME=7, clock_gettime=unsupported)
        with patch.object(rental, "time", timer):
            relay = rental.IdleRelay(self.target, 1)
            self.addCleanup(relay.close)
            self.clock.advance(60)
            self.assertTrue(relay.expired())

    def test_slow_upload_expect_continue_and_ordinary_reply(self):
        user, model = self.connect()
        body = bytes(range(256)) * 1024
        headers = (b"POST /api/chat HTTP/1.1\r\nHost: service.example\r\n"
                   b"X-Client-Unit: exact\r\nExpect: 100-continue\r\n"
                   b"Content-Length: 262144\r\n\r\n")
        self.clock.advance(50)
        self.forward(user, model, headers)
        self.forward(model, user, b"HTTP/1.1 100 Continue\r\n\r\n")
        self.forward(user, model, body[:127])
        self.clock.advance(200)
        self.assertFalse(self.relay.expired())
        for index in range(127, len(body), 16384):
            self.forward(user, model, body[index:index + 16384])
        self.clock.advance(86400)
        self.assertFalse(self.relay.expired())
        self.forward(model, user, OK[:-1])
        self.clock.advance(500)
        self.assertFalse(self.relay.expired())
        self.forward(model, user, OK[-1:])
        self.deadline()

    def test_chunked_upload_and_streaming_sse_with_trailers(self):
        user, model = self.connect()
        self.forward(user, model, b"POST /v1/responses HTTP/1.1\r\n"
                                  b"Transfer-Encoding: Chunked\r\n\r\n"
                                  b"2;part=1\r\n{}\r\n0\r\nX-Request-End: yes\r\n\r\n")
        self.clock.advance(7200)
        self.assertFalse(self.relay.expired())
        self.forward(model, user, SSE + b"9;part=1\r\ndata: ")
        self.clock.advance(36000)
        self.assertFalse(self.relay.expired())
        self.forward(model, user, b"1\n\n\r\n0\r\nX-Reply-End: yes\r\n")
        self.clock.advance(36000)
        self.assertFalse(self.relay.expired())
        self.forward(model, user, b"\r\n")
        self.deadline()

    def test_concurrent_and_pipelined_requests_finish_independently(self):
        user, model = self.connect()
        other, parallel = self.connect()
        self.forward(user, model, POST + HEALTH + POST)
        self.forward(other, parallel, POST)
        self.clock.advance(120)
        self.forward(model, user, OK + OK)
        self.forward(parallel, other, OK)
        self.clock.advance(120)
        self.assertFalse(self.relay.expired())
        self.forward(model, user, b"HTTP/1.1 429 Busy\r\nContent-Length: 0\r\n\r\n")
        self.assertTrue(self.clock.read.wait(3))
        self.clock.advance(40)
        self.forward(other, parallel, POST)
        self.clock.advance(40)
        self.assertFalse(self.relay.expired())
        self.forward(parallel, other, OK)
        self.deadline()

    def test_resumed_response_keeps_lease_during_silence_and_large_events(self):
        user, model = self.connect()
        other, parallel = self.connect()
        self.forward(user, model, b"GET /v1/responses/demo?starting_after=8&stream=true HTTP/1.1\r\n"
                                  b"Host: local\r\nAccept: text/event-stream\r\n\r\n")
        self.forward(other, parallel, POST)
        self.forward(parallel, other, OK)
        self.clock.advance(3600)
        self.assertFalse(self.relay.expired())
        self.forward(model, user, SSE)
        event = b"data: " + b"x" * 70000 + b"\n\n"
        self.forward(model, user, b"%x\r\n" % len(event) + event[:40000])
        self.clock.advance(3600)
        self.assertFalse(self.relay.expired())
        self.forward(model, user, event[40000:] + b"\r\n0\r\n\r\n")
        self.deadline()

    def test_ordinary_get_polling_and_health_queries_do_not_hold_the_lease(self):
        user, model = self.connect()
        for path in (b"/v1/responses/demo", b"/v1/responses/demo?stream=false",
                     b"/v1/models?stream=true", b"/health?stream=true"):
            self.clock.advance(15)
            self.forward(user, model, b"GET " + path + b" HTTP/1.1\r\nHost: local\r\n\r\n")
            self.forward(model, user, OK)
        self.assertTrue(self.relay.expired())

    def test_disconnect_cancels_silent_generation_and_releases_count(self):
        user, model = self.connect()
        self.forward(user, model, POST)
        self.clock.advance(720)
        user.close()
        self.assertEqual(model.recv(1), b"")
        self.deadline()

    def test_write_shutdown_returns_each_queued_reply_then_eof(self):
        user, model = self.connect()
        self.forward(user, model, POST + HEALTH + POST)
        self.clock.advance(500)
        user.shutdown(socket.SHUT_WR)
        self.assertEqual(model.recv(1), b"")
        self.forward(model, user, OK + OK + SSE)
        self.forward(model, user, b"9\r\ndata: 1\n\n\r\n0\r\n\r\n")
        self.assertEqual(user.recv(1), b"")
        self.deadline()

    def test_write_shutdown_mid_stream_leaves_parallel_client_active(self):
        user, model = self.connect()
        other, parallel = self.connect()
        self.forward(user, model, POST)
        self.forward(other, parallel, POST)
        self.forward(model, user, SSE + b"9\r\ndata: ")
        user.shutdown(socket.SHUT_WR)
        self.assertEqual(model.recv(1), b"")
        self.forward(model, user, b"1\n\n\r\n0\r\n\r\n")
        self.assertEqual(user.recv(1), b"")
        self.clock.advance(120)
        self.assertFalse(self.relay.expired())
        self.forward(parallel, other, OK)
        self.deadline()

    def test_incomplete_upload_cannot_wait_for_reply(self):
        user, model = self.connect()
        self.forward(user, model, POST[:-1])
        self.clock.advance(500)
        user.shutdown(socket.SHUT_WR)
        self.assertEqual(model.recv(1), b"")
        self.assertEqual(user.recv(1), b"")
        self.deadline()

    def test_tunnel_reconnect_does_not_replay_or_lose_next_request(self):
        user, model = self.connect()
        self.forward(user, model, POST)
        self.forward(model, user, SSE + b"9\r\ndata: 1\n\n\r\n")
        self.clock.advance(70)
        self.listener.close()
        model.close()
        self.assertEqual(user.recv(1), b"")
        self.assertTrue(self.clock.read.wait(3))
        self.assertFalse(self.relay.expired())
        self.listener = self.listen(self.target)
        next_user, next_model = self.connect()
        self.forward(next_user, next_model, HEALTH)
        self.forward(next_model, next_user, OK)
        self.forward(next_user, next_model, POST)
        self.clock.advance(70)
        self.forward(next_model, next_user, OK)
        self.deadline()

    def test_close_delimited_reply_streams_until_eof(self):
        user, model = self.connect()
        self.forward(user, model, POST)
        self.forward(model, user, b"HTTP/1.0 200 OK\r\nConnection: close\r\n\r\ndata: one\n\n")
        self.clock.advance(700)
        self.assertFalse(self.relay.expired())
        self.forward(model, user, b"data: two\n\n")
        model.close()
        self.assertEqual(user.recv(1), b"")
        self.deadline()

    def test_close_releases_active_and_keepalive_sockets_without_logging(self):
        output = io.StringIO()
        with redirect_stdout(output), redirect_stderr(output):
            user, model = self.connect()
            self.forward(user, model, POST)
            self.forward(model, user, SSE)
            idle, extra = self.connect()
            self.forward(idle, extra, HEALTH)
            self.forward(extra, idle, OK)
            broken, _ = self.connect()
            broken.sendall(b"invalid-line-with-private-path\r\n")
            self.assertEqual(broken.recv(1), b"")
            self.relay.close()
            self.relay.close()
            self.assertFalse(self.relay._thread.is_alive())
            for sock in (user, model, idle, extra):
                self.assertEqual(sock.recv(1), b"")
            with self.assertRaises(OSError):
                socket.create_connection(("127.0.0.1", self.relay.port), timeout=2).close()
        self.assertEqual(output.getvalue(), "")

    def test_start_failure_is_reported(self):
        with patch.object(rental.IdleRelay, "_listen", side_effect=OSError):
            with self.assertRaisesRegex(OSError, "start"):
                self.start(1)

    def test_close_during_accept_releases_the_port(self):
        for _ in range(8):
            relay = self.start(1)
            with socket.create_connection(("127.0.0.1", relay.port), timeout=3) as user:
                user.sendall(POST)
                relay.close()
                self.assertFalse(relay._thread.is_alive())
                with self.assertRaises(OSError):
                    socket.create_connection(("127.0.0.1", relay.port), timeout=2).close()

    def test_close_while_stream_reader_is_stalled(self):
        user, model = self.connect()
        user.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        model.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 32768)
        self.forward(user, model, POST)
        writing = threading.Event()

        def stream():
            try:
                model.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 33554432\r\n\r\n")
                piece = b"x" * 32768
                for index in range(1024):
                    model.sendall(piece)
                    if index == 4:
                        writing.set()
            except OSError:
                pass  # Closing the relay interrupts the local mock model.

        writer = threading.Thread(target=stream, daemon=True)
        writer.start()
        self.assertTrue(writing.wait(3))
        self.clock.advance(3600)
        self.assertFalse(self.relay.expired())
        self.relay.close()
        writer.join(2)
        self.assertFalse(writer.is_alive())
        self.assertFalse(self.relay._thread.is_alive())


if __name__ == "__main__":
    unittest.main()
