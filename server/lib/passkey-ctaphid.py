#!/usr/bin/env python3
"""Zero-dependency FIDO2 CTAPHID & Linux UHID passkey sharing runtime for TEHarness.

Supports:
  --probe-source        JSON check of local hardware FIDO2 / PIN-cache authenticator on a view computer
  --exec-ctap           Execute one bounded CTAP2 request (stdin JSON -> NDJSON keepalive/reply)
  --stdio-server        Streaming binary wire endpoint (H/Q/K/D/E/C/N) on a view computer
  --uhid-stdio          Virtual /dev/uhid FIDO2 authenticator on a target computer over stdio wire
  --write-disabled      Atomically mark local teharness-passkey-relay.json disabled (enabled=false)
  --clear-disabled      Clear disabledByUser marker when adopting an active external relay
  --touch-overlay       Non-intrusive click-through GTK3 top-right touch cue banner on a view computer

Security invariants:
  - Strictly bounded CTAP2 command allowlist: 0x01 (MakeCredential), 0x02 (GetAssertion),
    0x04 (GetInfo), 0x08 (GetNextAssertion), 0x0B (Selection). Never forwards ClientPIN (0x06)
    or Reset (0x07). Max payload 1200 bytes.
  - Channel-isolated CTAPHID_INIT nonce filtering so concurrent local browsers and multiple
    target computers never collide on the same physical security key.
  - Zero secret, challenge, credential-ID, or RP-ID logging to stderr/stdout logs.
  - Never loops back onto TEHarness's own virtual UHID authenticator.
"""
import signal

_EARLY_STOP_REQUESTED = [False]
try:
    signal.signal(signal.SIGTERM, lambda *_: _EARLY_STOP_REQUESTED.__setitem__(0, True))
    signal.signal(signal.SIGINT, lambda *_: _EARLY_STOP_REQUESTED.__setitem__(0, True))
except Exception:
    pass

import argparse
import base64
import errno
try:
    import fcntl
except ImportError:
    fcntl = None
import glob
import json
import math
import os
from pathlib import Path
import re
import secrets
import select
import socket
import struct
import subprocess
import sys
import threading
import time

MAX_MESSAGE = 1200
MAX_RESPONSE = 7609
BROADCAST = 0xFFFFFFFF
CTAPHID_PING = 0x01
CTAPHID_INIT = 0x06
CTAPHID_CBOR = 0x10
CTAPHID_CANCEL = 0x11
CTAPHID_KEEPALIVE = 0x3B
CTAPHID_ERROR = 0x3F
ALLOWED_CTAP_COMMANDS = (0x01, 0x02, 0x04, 0x08, 0x0B)
FIDO_REPORT_PREFIX = bytes.fromhex('06d0f10901')
DESCRIPTOR = bytes.fromhex('06d0f10901a1010920150026ff007508954081020921150026ff00750895409102c0')

VIRTUAL_NAME = 'TEHarness Passkey Relay'
VIRTUAL_PHYS = 'teharness-passkey-relay'
STATUS_FILENAME = 'teharness-passkey-relay.json'
TOUCH_FILENAME = 'teharness-passkey-touch.json'
LEGACY_REQUEST_FILENAME = 'key-touch-cue-request.json'

UNKNOWN_LINE = 'Security key: unknown, requested by unknown on unknown'
_SSH_RP = re.compile(r'^ssh:[A-Za-z0-9._~@%+-]{0,200}$')
_DNS_RP = re.compile(
    r'^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?'
    r'(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$'
)
_PROGRAM_RE = re.compile(r'^[A-Za-z0-9._+-]{1,15}$')
_HOST_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$')
_LINE_RE = re.compile(
    r'^Security key: (?:register for [A-Za-z0-9][A-Za-z0-9.:_~@%+-]{0,252}'
    r'|sign in to [A-Za-z0-9][A-Za-z0-9.:_~@%+-]{0,252}|unknown), '
    r'requested by (?:[A-Za-z0-9._+-]{1,15}|unknown) '
    r'on (?:[A-Za-z0-9][A-Za-z0-9._-]{0,31}|unknown)$'
)


def runtime_dir():
    xdg = os.environ.get('XDG_RUNTIME_DIR')
    if xdg and os.path.isabs(xdg):
        return Path(xdg)
    if sys.platform.startswith('linux') and hasattr(os, 'getuid'):
        candidate = Path(f'/run/user/{os.getuid()}')
        if candidate.exists():
            return candidate
    import tempfile
    suffix = str(os.getuid()) if hasattr(os, 'getuid') else re.sub(r'[^A-Za-z0-9._-]', '_', os.environ.get('USERNAME') or os.environ.get('USER') or 'user')
    return Path(tempfile.gettempdir()) / f'teharness-runtime-{suffix}'


def atomic_private_json(path, payload):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f'.{path.name}.{os.getpid()}.{secrets.token_hex(4)}.tmp')
    try:
        tmp.write_text(json.dumps(payload, separators=(',', ':')), encoding='utf-8')
        try:
            tmp.chmod(0o600)
        except OSError:
            pass
        os.replace(tmp, path)
    except Exception:
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        raise


# ---------------------------------------------------------------------------
# Wire framing (4-byte big-endian length prefix, max 8192 bytes)
# ---------------------------------------------------------------------------

def wire_send(stream, lock, body):
    frame = struct.pack('>I', len(body)) + body
    with lock:
        stream.write(frame)
        stream.flush()


def _read_exact(stream, size):
    buf = bytearray()
    while len(buf) < size:
        chunk = stream.read(size - len(buf))
        if not chunk:
            raise EOFError()
        buf.extend(chunk)
    return bytes(buf)


def wire_receive(stream):
    size, = struct.unpack('>I', _read_exact(stream, 4))
    if not 1 <= size <= 8192:
        raise ValueError('Invalid wire frame length')
    return _read_exact(stream, size)


class _InterruptibleWireReader:
    # Read framed wire messages without holding Python BufferedReader locks across shutdown.
    # On POSIX, reads raw bytes directly from the underlying OS file descriptor using
    # select() on (fd, wake_r) so stop() wakes immediately and joins cleanly before
    # Py_FinalizeEx() tears down sys.stdin.buffer. Falls back to wire_receive() for
    # in-memory streams (e.g. io.BytesIO) or platforms where select() cannot wait on pipes.
    def __init__(self, stream, wake_r, stopped):
        self.stream = stream
        self.wake_r = wake_r
        self.stopped = stopped
        self._buf = bytearray()
        self._fd = None
        if sys.platform != 'win32' and wake_r is not None:
            try:
                fd = stream.fileno()
                if isinstance(fd, int) and fd >= 0:
                    self._fd = fd
            except Exception:
                self._fd = None

    def _read_exact_fd(self, size):
        while len(self._buf) < size:
            if self.stopped.is_set():
                return None
            try:
                ready, _, _ = select.select([self._fd, self.wake_r], [], [], 0.25)
            except (InterruptedError, OSError, ValueError):
                if self.stopped.is_set():
                    return None
                continue
            if self.stopped.is_set():
                return None
            if self.wake_r in ready:
                try:
                    os.read(self.wake_r, 64)
                except OSError:
                    pass
                if self.stopped.is_set():
                    return None
            if self._fd in ready:
                try:
                    chunk = os.read(self._fd, max(4096, size - len(self._buf)))
                except (InterruptedError, BlockingIOError):
                    continue
                if not chunk:
                    raise EOFError()
                self._buf.extend(chunk)
        out = bytes(self._buf[:size])
        del self._buf[:size]
        return out

    def receive(self):
        if self._fd is None:
            if self.stopped.is_set():
                return None
            return wire_receive(self.stream)
        hdr = self._read_exact_fd(4)
        if hdr is None:
            return None
        size, = struct.unpack('>I', hdr)
        if not 1 <= size <= 8192:
            raise ValueError('Invalid wire frame length')
        return self._read_exact_fd(size)


def _make_wake_pipe():
    if sys.platform == 'win32':
        return None, None
    try:
        r_fd, w_fd = os.pipe()
        os.set_blocking(r_fd, False)
        os.set_blocking(w_fd, False)
        return r_fd, w_fd
    except OSError:
        return None, None


# ---------------------------------------------------------------------------
# Privacy-safe CTAP2 CBOR RP-ID parser & touch cue line composer
# ---------------------------------------------------------------------------

class CborParseError(Exception):
    pass


def valid_rp(value):
    if not isinstance(value, str) or not 1 <= len(value) <= 253:
        return False
    if value.startswith('ssh:'):
        return _SSH_RP.fullmatch(value) is not None
    return _DNS_RP.fullmatch(value) is not None


def valid_program(value):
    return isinstance(value, str) and _PROGRAM_RE.fullmatch(value) is not None


def valid_host(value):
    return isinstance(value, str) and _HOST_RE.fullmatch(value) is not None


def sanitize_host_label(raw):
    if not isinstance(raw, str):
        return None
    cleaned = re.sub(r'[^A-Za-z0-9._-]+', '-', raw.strip()).strip('-')[:32]
    return cleaned if valid_host(cleaned) else None


def cue_line(action, rp_id, program, host):
    if action == 'register':
        what = 'register for ' + (rp_id if valid_rp(rp_id) else 'unknown')
    elif action == 'sign in':
        what = 'sign in to ' + (rp_id if valid_rp(rp_id) else 'unknown')
    else:
        what = 'unknown'
    prog = program if valid_program(program) else 'unknown'
    hst = host if valid_host(host) else 'unknown'
    return f'Security key: {what}, requested by {prog} on {hst}'


def acceptable_line(value):
    return isinstance(value, str) and _LINE_RE.fullmatch(value) is not None


def cbor_decode(data):
    if len(data) > MAX_MESSAGE:
        raise CborParseError('oversized')
    offset = 0

    def read_bytes(size):
        nonlocal offset
        if size < 0 or offset + size > len(data):
            raise CborParseError('short')
        chunk = data[offset:offset + size]
        offset += size
        return chunk

    def decode_item(depth):
        nonlocal offset
        if depth > 8 or offset >= len(data):
            raise CborParseError('bounds')
        head = data[offset]
        offset += 1
        major, extra = head >> 5, head & 31
        if major == 7:
            if head == 0xF4:
                return False
            if head == 0xF5:
                return True
            if head == 0xF6:
                return None
            raise CborParseError('simple')
        if major > 5 or extra > 27:
            raise CborParseError('unsupported')
        if extra < 24:
            length = extra
        else:
            width = 1 << (extra - 24)
            length = int.from_bytes(read_bytes(width), 'big')
            if length < (24, 256, 65536, 4294967296)[extra - 24]:
                raise CborParseError('nonminimal')
        if major == 0:
            return length
        if major == 1:
            return -1 - length
        if major in (2, 3):
            raw = read_bytes(length)
            if major == 2:
                return raw
            try:
                return raw.decode('utf-8')
            except UnicodeError as exc:
                raise CborParseError('utf8') from exc
        remaining = len(data) - offset
        if major == 4:
            if length > remaining or length > 4096:
                raise CborParseError('size')
            return [decode_item(depth + 1) for _ in range(length)]
        if length > remaining // 2 or length > 4096:
            raise CborParseError('size')
        out = {}
        for _ in range(length):
            key = decode_item(depth + 1)
            if type(key) not in (int, str, bytes) or key in out:
                raise CborParseError('key')
            out[key] = decode_item(depth + 1)
        return out

    val = decode_item(0)
    if offset != len(data):
        raise CborParseError('trailing')
    return val


def describe_ctap_request(payload):
    out = {'action': None, 'rpId': None, 'silent': False}
    if not isinstance(payload, (bytes, bytearray)) or not (1 <= len(payload) <= MAX_MESSAGE):
        return out
    cmd = payload[0]
    if cmd not in (0x01, 0x02):
        return out
    out['action'] = 'register' if cmd == 0x01 else 'sign in'
    try:
        decoded = cbor_decode(bytes(payload[1:]))
    except CborParseError:
        return out
    if not isinstance(decoded, dict):
        return out
    if cmd == 0x01:
        rp_map = decoded.get(2)
        if isinstance(rp_map, dict) and isinstance(rp_map.get('id'), str) and valid_rp(rp_map['id']):
            out['rpId'] = rp_map['id']
    elif cmd == 0x02:
        rp = decoded.get(1)
        if isinstance(rp, str) and valid_rp(rp):
            out['rpId'] = rp
        opts = decoded.get(5)
        if isinstance(opts, dict) and opts.get('up') is False:
            out['silent'] = True
    return out


# ---------------------------------------------------------------------------
# CTAPHID packetizer, Framer, and Target Virtual /dev/uhid Device
# ---------------------------------------------------------------------------

def packets(cid, cmd, data):
    if len(data) > MAX_RESPONSE:
        raise ValueError('CTAPHID response too long')
    yield (struct.pack('>IBH', cid, cmd | 0x80, len(data)) + data[:57]).ljust(64, b'\0')
    for seq, off in enumerate(range(57, len(data), 59)):
        yield (struct.pack('>IB', cid, seq & 0x7F) + data[off:off + 59]).ljust(64, b'\0')


class Framer:
    def __init__(self, send, command, cancel):
        self.send = send
        self.command = command
        self.cancel = cancel
        self.channels = {}
        self.partial = {}

    def error(self, cid, code):
        self.send(cid, CTAPHID_ERROR, bytes([code]))

    def receive(self, report):
        if len(report) == 65 and report[0] == 0:
            report = report[1:]
        if len(report) != 64:
            return
        now = time.monotonic()
        for cid, stamp in list(self.channels.items()):
            if now - stamp > 300:
                self.channels.pop(cid, None)
                self.partial.pop(cid, None)
        for cid, state in list(self.partial.items()):
            if now - state[4] > 3:
                del self.partial[cid]
                self.error(cid, 0x05)
        cid, tag = struct.unpack_from('>IB', report)
        if tag & 0x80:
            cmd = tag & 0x7F
            size = struct.unpack_from('>H', report, 5)[0]
            if cmd == CTAPHID_INIT:
                if size != 8 or cid == 0:
                    return self.error(cid, 0x03)
                if cid == BROADCAST:
                    if len(self.channels) >= 16:
                        return self.error(cid, 0x06)
                    allocated = secrets.randbelow(0xFFFFFFFE) + 1
                    while allocated in self.channels:
                        allocated = secrets.randbelow(0xFFFFFFFE) + 1
                elif cid in self.channels:
                    allocated = cid
                    self.cancel(cid)
                    self.partial.pop(cid, None)
                else:
                    return self.error(cid, 0x0B)
                self.channels[allocated] = now
                self.send(cid, CTAPHID_INIT, report[7:15] + struct.pack('>I', allocated) + bytes([2, 0, 1, 0, 0x0C]))
                return
            if cid not in self.channels:
                return self.error(cid, 0x0B)
            self.channels[cid] = now
            if cmd == CTAPHID_CANCEL:
                self.partial.pop(cid, None)
                if size:
                    return self.error(cid, 0x03)
                self.cancel(cid)
                return
            if size > MAX_MESSAGE:
                return self.error(cid, 0x03)
            if cmd not in (CTAPHID_PING, CTAPHID_CBOR):
                return self.error(cid, 0x01)
            if cid in self.partial:
                return self.error(cid, 0x06)
            data = bytearray(report[7:7 + min(size, 57)])
            if len(data) == size:
                self.finish(cid, cmd, bytes(data))
            else:
                self.partial[cid] = (cmd, size, 0, data, now)
        else:
            state = self.partial.get(cid)
            if state is None:
                return self.error(cid, 0x04)
            cmd, size, seq, data, stamp = state
            if tag != seq:
                del self.partial[cid]
                return self.error(cid, 0x04)
            data.extend(report[5:5 + min(size - len(data), 59)])
            if len(data) == size:
                del self.partial[cid]
                self.finish(cid, cmd, bytes(data))
            else:
                self.partial[cid] = (cmd, size, seq + 1, data, stamp)

    def finish(self, cid, cmd, data):
        if cmd == CTAPHID_PING:
            self.send(cid, cmd, data)
        else:
            self.command(cid, data)


class UhidDevice:
    def __init__(self, product_name=VIRTUAL_NAME, phys_name=VIRTUAL_PHYS):
        self.lock = threading.RLock()
        self.fd = os.open('/dev/uhid', os.O_RDWR | os.O_NONBLOCK | os.O_CLOEXEC)
        self.closed = False
        body = struct.pack(
            '<128s64s64sHHIIII',
            product_name.encode('utf-8')[:127],
            phys_name.encode('utf-8')[:63],
            phys_name.encode('utf-8')[:63],
            len(DESCRIPTOR), 6, 0xFFFF, 0x5CA2, 1, 0,
        ) + DESCRIPTOR
        try:
            self.write(struct.pack('<I', 11) + body)
        except Exception:
            self.close()
            raise

    def write(self, data):
        with self.lock:
            if self.closed:
                return
            if os.write(self.fd, data) != len(data):
                raise OSError('Incomplete UHID event')

    def send(self, cid, cmd, data):
        with self.lock:
            for report in packets(cid, cmd, data):
                self.write(struct.pack('<IH', 12, len(report)) + report)

    def receive(self):
        raw = os.read(self.fd, 4380)
        if len(raw) < 4:
            raise OSError('Closed UHID device')
        kind = struct.unpack_from('<I', raw)[0]
        if kind == 6 and len(raw) >= 4103:
            size = struct.unpack_from('<H', raw, 4100)[0]
            if size <= 4096:
                return raw[4:4 + size]
        elif kind == 9 and len(raw) >= 8:
            ident = struct.unpack_from('<I', raw, 4)[0]
            self.write(struct.pack('<IIHH', 10, ident, errno.EIO, 0))
        elif kind == 13 and len(raw) >= 8:
            ident = struct.unpack_from('<I', raw, 4)[0]
            self.write(struct.pack('<IIH', 14, ident, errno.EIO))
        return None

    def close(self):
        with self.lock:
            if not self.closed:
                self.closed = True
                try:
                    self.write(struct.pack('<I', 1))
                except OSError:
                    pass
                os.close(self.fd)


# ---------------------------------------------------------------------------
# View-Computer Hardware FIDO2 /dev/hidraw Discovery & Filtered CTAPHID Client
# ---------------------------------------------------------------------------

def query_pin_cache_status(timeout=0.8):
    explicit = os.environ.get('TEHARNESS_PIN_CACHE_SOCKET', '').strip()
    candidates = [Path(explicit)] if explicit else sorted(runtime_dir().glob('*pin-cache*.sock'))
    for sock_path in candidates:
        try:
            if not sock_path.is_socket():
                continue
            with socket.socket(socket.AF_UNIX) as sock:
                sock.settimeout(timeout)
                sock.connect(str(sock_path))
                sock.sendall(b'status\n')
                data = json.loads(sock.recv(4096))
            if isinstance(data, dict):
                return data
        except (OSError, ValueError):
            continue
    return None


def discover_fido_hidraw_devices(include_virtual=False):
    mock_device = os.environ.get('TEHARNESS_PASSKEY_MOCK_HIDRAW', '').strip()
    if mock_device:
        p = Path(mock_device)
        if p.exists():
            return [{
                'path': str(p),
                'name': 'Mock FIDO2 Key',
                'phys': 'mock-fido',
                'isPinCache': False,
                'writable': True,
            }]
    sys_root = Path('/sys/class/hidraw')
    if not sys_root.is_dir():
        return []
    devices = []
    for entry in sorted(sys_root.iterdir()):
        dev_path = Path('/dev') / entry.name
        desc_path = entry / 'device' / 'report_descriptor'
        uevent_path = entry / 'device' / 'uevent'
        try:
            desc = desc_path.read_bytes()
        except OSError:
            continue
        if not desc.startswith(FIDO_REPORT_PREFIX):
            continue
        name = entry.name
        phys = ''
        try:
            for line in uevent_path.read_text(encoding='utf-8', errors='replace').splitlines():
                if line.startswith('HID_NAME='):
                    name = line.split('=', 1)[1].strip()
                elif line.startswith('HID_PHYS='):
                    phys = line.split('=', 1)[1].strip()
        except OSError:
            pass
        if not include_virtual and (phys == VIRTUAL_PHYS or name == VIRTUAL_NAME):
            continue
        writable = os.access(dev_path, os.R_OK | os.W_OK)
        is_pin_cache = 'pin cache' in name.lower() or 'pin-cache' in phys.lower()
        devices.append({
            'path': str(dev_path),
            'name': name,
            'phys': phys,
            'isPinCache': is_pin_cache,
            'writable': writable,
        })
    return devices


def select_best_fido_source():
    pin_status = query_pin_cache_status()
    devices = [d for d in discover_fido_hidraw_devices(include_virtual=False) if d['writable']]
    if pin_status is not None:
        key_ok = pin_status.get('key_present') is True and pin_status.get('desktop_unlocked', True) is True
        pin_devs = [d for d in devices if d['isPinCache']]
        if pin_devs:
            if not key_ok:
                return {'available': False, 'device': pin_devs[0], 'pinStatus': pin_status}
            return {'available': True, 'device': pin_devs[0], 'pinStatus': pin_status}
    hw_devs = [d for d in devices if not d['isPinCache']]
    if hw_devs:
        return {'available': True, 'device': hw_devs[0], 'pinStatus': pin_status}
    if devices:
        return {'available': True, 'device': devices[0], 'pinStatus': pin_status}
    return {'available': False, 'device': None, 'pinStatus': pin_status}


class CtapHidTransportError(Exception):
    def __init__(self, code):
        super().__init__(f'CTAPHID error 0x{int(code):02x}')
        self.code = int(code) & 0xFF


class DirectHidrawChannel:
    """Zero-dependency channel-isolated CTAPHID client over /dev/hidrawN."""

    def __init__(self, dev_path):
        self.dev_path = str(dev_path)
        self.fd = os.open(self.dev_path, os.O_RDWR | os.O_CLOEXEC)
        self.channel = None
        self.last_use = 0.0

    def close(self):
        if self.fd is not None:
            try:
                os.close(self.fd)
            except OSError:
                pass
            self.fd = None
            self.channel = None

    def _write_packet(self, packet64):
        if len(packet64) != 64:
            raise ValueError('CTAPHID packet must be 64 bytes')
        raw = b'\x00' + packet64
        written = os.write(self.fd, raw)
        if written not in (64, 65):
            raise OSError('Incomplete hidraw write')

    def _read_packet(self, deadline, cancel_event=None, cancel_state=None):
        while time.monotonic() < deadline:
            if cancel_event is not None and cancel_event.is_set():
                if self.channel is not None and cancel_state is not None and not cancel_state.get('sent'):
                    pkt = struct.pack('>IB', self.channel, 0x80 | CTAPHID_CANCEL).ljust(64, b'\0')
                    try:
                        self._write_packet(pkt)
                    except OSError:
                        pass
                    cancel_state['sent'] = True
                    deadline = min(deadline, time.monotonic() + 1.0)
            wait_s = max(0.01, min(0.1, deadline - time.monotonic()))
            ready, _, _ = select.select([self.fd], [], [], wait_s)
            if not ready:
                continue
            raw = os.read(self.fd, 65)
            if len(raw) == 65 and raw[0] == 0:
                raw = raw[1:]
            if len(raw) != 64:
                continue
            return raw
        raise TimeoutError('CTAPHID read timed out')

    def ensure_channel(self, timeout=5.0):
        if self.channel is not None and (time.monotonic() - self.last_use) < 240.0:
            return self.channel
        nonce = secrets.token_bytes(8)
        init_pkt = (struct.pack('>IBH', BROADCAST, 0x80 | CTAPHID_INIT, 8) + nonce).ljust(64, b'\0')
        self._write_packet(init_pkt)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            pkt = self._read_packet(deadline)
            cid, cmd, rlen = struct.unpack_from('>IBH', pkt)
            if cid == BROADCAST and cmd == (0x80 | CTAPHID_INIT) and rlen >= 17 and pkt[7:15] == nonce:
                self.channel, = struct.unpack_from('>I', pkt, 15)
                self.last_use = time.monotonic()
                return self.channel
        raise TimeoutError('CTAPHID channel initialization timed out')

    def call_cbor(self, payload, cancel_event=None, on_keepalive=None, timeout=55.0):
        if not payload or len(payload) > MAX_MESSAGE or payload[0] not in ALLOWED_CTAP_COMMANDS:
            raise CtapHidTransportError(0x01)
        cancel_event = cancel_event or threading.Event()
        deadline = time.monotonic() + float(timeout)
        while True:
            cid = self.ensure_channel(timeout=min(5.0, max(1.0, deadline - time.monotonic())))
            for pkt in packets(cid, CTAPHID_CBOR, payload):
                self._write_packet(pkt)
            self.last_use = time.monotonic()
            cancel_state = {'sent': False}
            seq_expected = 0
            total_len = 0
            buf = bytearray()
            started_body = False
            last_ka = None
            busy_retry = False
            while True:
                pkt = self._read_packet(deadline, cancel_event=cancel_event, cancel_state=cancel_state)
                r_cid, = struct.unpack_from('>I', pkt)
                if r_cid != cid:
                    continue
                if not started_body:
                    r_cmd, r_len = struct.unpack_from('>BH', pkt, 4)
                    if r_cmd == (0x80 | CTAPHID_KEEPALIVE):
                        ka = pkt[7]
                        if on_keepalive and ka != last_ka and ka in (1, 2):
                            last_ka = ka
                            on_keepalive(ka)
                        continue
                    if r_cmd == (0x80 | CTAPHID_ERROR):
                        err_code = pkt[7]
                        if err_code == 0x06 and not cancel_event.is_set() and (deadline - time.monotonic()) > 0.3:
                            cancel_event.wait(0.1)
                            busy_retry = True
                            break
                        if err_code == 0x0B:
                            self.channel = None
                        raise CtapHidTransportError(err_code)
                    if r_cmd != (0x80 | CTAPHID_CBOR):
                        raise CtapHidTransportError(0x01)
                    if r_len > MAX_RESPONSE:
                        raise CtapHidTransportError(0x03)
                    total_len = r_len
                    started_body = True
                    buf.extend(pkt[7:7 + min(total_len, 57)])
                else:
                    r_seq = pkt[4]
                    if r_seq != (seq_expected & 0x7F):
                        self.channel = None
                        raise CtapHidTransportError(0x04)
                    seq_expected += 1
                    need = total_len - len(buf)
                    buf.extend(pkt[5:5 + min(need, 59)])
                if started_body and len(buf) >= total_len:
                    self.last_use = time.monotonic()
                    return bytes(buf[:total_len])
            if not busy_retry:
                raise CtapHidTransportError(0x7F)


# ---------------------------------------------------------------------------
# View-Computer Touch Cue State & Non-Intrusive Click-Through GTK3 Banner
# ---------------------------------------------------------------------------

def maybe_spawn_touch_overlay():
    if os.environ.get('TEHARNESS_NO_TOUCH_OVERLAY') == '1':
        return
    disp = os.environ.get('DISPLAY', '').strip()
    if not disp:
        return
    rdir = runtime_dir()
    safe_disp = disp.replace('/', '_')
    # If an existing touch-cue overlay already holds the lock on this display, let it render.
    for lock_name in (f'key-touch-cue-{safe_disp}.lock', f'teharness-touch-cue-{safe_disp}.lock'):
        lp = rdir / lock_name
        if lp.exists():
            try:
                if fcntl is not None:
                    with lp.open('r+') as f:
                        fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
                        fcntl.flock(f, fcntl.LOCK_UN)
            except BlockingIOError:
                return
            except OSError:
                pass
    try:
        subprocess.Popen(
            [sys.executable, '-I', '-B', os.path.abspath(__file__), '--touch-overlay'],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except OSError:
        pass


def publish_touch_cue(token_hex, stage, action, rp_id, program, host):
    rdir = runtime_dir()
    now = time.monotonic()
    line = cue_line(action, rp_id, program, host)
    record = {
        'touch': True,
        'stage': stage if stage in ('pin', 'touch') else 'touch',
        'line': line if acceptable_line(line) else UNKNOWN_LINE,
        'action': action if action in ('register', 'sign in') else None,
        'rpId': rp_id if valid_rp(rp_id) else None,
        'program': program if valid_program(program) else None,
        'host': host if valid_host(host) else None,
        'token': token_hex,
        'updated': now,
        'updatedEpochMs': int(time.time() * 1000),
    }
    try:
        atomic_private_json(rdir / TOUCH_FILENAME, record)
    except OSError:
        pass
    try:
        legacy = {
            'action': record['action'],
            'rpId': record['rpId'],
            'program': record['program'],
            'host': record['host'],
            'stage': record['stage'],
            'token': token_hex,
            'updated': now,
        }
        atomic_private_json(rdir / LEGACY_REQUEST_FILENAME, legacy)
    except OSError:
        pass
    maybe_spawn_touch_overlay()
    return record['line']


def clear_touch_cue(token_hex):
    rdir = runtime_dir()
    try:
        cur = json.loads((rdir / TOUCH_FILENAME).read_text(encoding='utf-8'))
        if isinstance(cur, dict) and cur.get('token') == token_hex:
            atomic_private_json(rdir / TOUCH_FILENAME, {
                'touch': False,
                'updated': time.monotonic(),
                'updatedEpochMs': int(time.time() * 1000),
            })
    except (OSError, ValueError):
        pass
    try:
        req = rdir / LEGACY_REQUEST_FILENAME
        cur_req = json.loads(req.read_text(encoding='utf-8'))
        if isinstance(cur_req, dict) and cur_req.get('token') == token_hex:
            req.unlink(missing_ok=True)
    except (OSError, ValueError):
        pass


# ---------------------------------------------------------------------------
# Mode 1 & 2: Probe & One-shot CTAP execution (for Connect & Loopback bridges)
# ---------------------------------------------------------------------------

def cmd_probe_source():
    if os.environ.get('TEHARNESS_PASSKEY_MOCK_SERVER') == '1':
        print(json.dumps({
            'ok': True,
            'supported': True,
            'keyPresent': True,
            'deviceName': 'Mock Hardware Passkey',
            'pinCache': False,
        }))
        return 0
    sel = select_best_fido_source()
    dev = sel.get('device')
    all_fido = discover_fido_hidraw_devices(include_virtual=False)
    print(json.dumps({
        'ok': True,
        'supported': sys.platform.startswith('linux') or bool(dev),
        'keyPresent': bool(sel['available'] and dev),
        'deviceName': dev['name'] if dev else (all_fido[0]['name'] if all_fido else None),
        'permissionDenied': bool(not dev and all_fido),
        'pinCache': bool(dev and dev.get('isPinCache')),
    }))
    return 0


def _mock_ctap_reply(payload):
    if not payload or payload[0] not in ALLOWED_CTAP_COMMANDS:
        raise CtapHidTransportError(0x01)
    if payload[0] == 0x04:
        # Minimal valid CTAP2 authenticatorGetInfo response: status 0x00 + CBOR map {1: ["FIDO_2_0"]}
        return b'\x00\xa1\x01\x81\x68FIDO_2_0'
    return b'\x00\xa0'


def cmd_exec_ctap():
    raw_in = sys.stdin.read()
    req = json.loads(raw_in or '{}')
    ident_raw = str(req.get('ident') or secrets.token_hex(4))[:8].ljust(8, '0')
    token_hex = re.sub(r'[^0-9a-f]', '0', ident_raw.lower())[:8]
    payload = base64.b64decode(req.get('cborBase64') or '')
    program = req.get('program') if valid_program(req.get('program')) else None
    host = sanitize_host_label(req.get('host') or '')
    timeout_s = min(55.0, max(2.0, float(req.get('timeoutSec') or 50.0)))

    if not payload or len(payload) > MAX_MESSAGE or payload[0] not in ALLOWED_CTAP_COMMANDS:
        print(json.dumps({'ok': False, 'kind': 'ctap_error', 'code': 0x01}), flush=True)
        return 0

    if os.environ.get('TEHARNESS_PASSKEY_MOCK_SERVER') == '1':
        desc = describe_ctap_request(payload)
        if os.environ.get('TEHARNESS_PASSKEY_MOCK_TOUCH') == '1' and payload[0] in (1, 2):
            line = publish_touch_cue(token_hex, 'touch', desc['action'], desc['rpId'], program, host)
            print(json.dumps({'ok': True, 'kind': 'keepalive', 'status': 2, 'touchLine': line}), flush=True)
            time.sleep(0.08)
            clear_touch_cue(token_hex)
        reply = _mock_ctap_reply(payload)
        print(json.dumps({
            'ok': True,
            'kind': 'reply',
            'dataBase64': base64.b64encode(reply).decode('ascii'),
        }), flush=True)
        return 0

    sel = select_best_fido_source()
    if not sel['available'] or not sel['device']:
        print(json.dumps({'ok': False, 'kind': 'unavailable', 'code': 0x7F}), flush=True)
        return 0

    desc = describe_ctap_request(payload)
    cancel_event = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: cancel_event.set())
    signal.signal(signal.SIGINT, lambda *_: cancel_event.set())

    touch_state = {'active': False}

    def refresh_loop():
        while not cancel_event.wait(0.5):
            if touch_state['active']:
                publish_touch_cue(token_hex, 'touch', desc['action'], desc['rpId'], program, host)

    refresher = threading.Thread(target=refresh_loop, daemon=True)
    refresher.start()

    chan = None
    try:
        chan = DirectHidrawChannel(sel['device']['path'])
        pin_st = sel.get('pinStatus')
        if not desc['silent'] and payload[0] in (1, 2) and isinstance(pin_st, dict) and pin_st.get('cached') is False:
            line = publish_touch_cue(token_hex, 'pin', desc['action'], desc['rpId'], program, host)
            print(json.dumps({'ok': True, 'kind': 'keepalive', 'status': 2, 'stage': 'pin', 'touchLine': line}), flush=True)

        def on_keepalive(status):
            line = None
            if int(status) == 2:
                touch_state['active'] = True
                line = publish_touch_cue(token_hex, 'touch', desc['action'], desc['rpId'], program, host)
            print(json.dumps({'ok': True, 'kind': 'keepalive', 'status': int(status), 'touchLine': line}), flush=True)

        reply = chan.call_cbor(payload, cancel_event=cancel_event, on_keepalive=on_keepalive, timeout=timeout_s)
        print(json.dumps({
            'ok': True,
            'kind': 'reply',
            'dataBase64': base64.b64encode(reply).decode('ascii'),
        }), flush=True)
    except CtapHidTransportError as exc:
        print(json.dumps({'ok': False, 'kind': 'ctap_error', 'code': exc.code}), flush=True)
    except Exception:
        print(json.dumps({'ok': False, 'kind': 'ctap_error', 'code': 0x7F}), flush=True)
    finally:
        cancel_event.set()
        touch_state['active'] = False
        clear_touch_cue(token_hex)
        if chan is not None:
            chan.close()
    return 0


# ---------------------------------------------------------------------------
# Mode 3: Streaming Binary Wire Server (--stdio-server) for SSH Source
# ---------------------------------------------------------------------------

VIEW_SHARE_FILENAME = 'passkey-share.json'


def _view_share_candidates():
    """Per-user TEHarness state folders that may hold this computer's passkey opt-in."""
    paths = []
    env_dir = os.environ.get('TEHARNESS_STATE_DIR')
    if env_dir and os.path.isabs(env_dir):
        paths.append(Path(env_dir) / VIEW_SHARE_FILENAME)
    if os.name == 'nt':
        base = os.environ.get('LOCALAPPDATA') or str(Path.home() / 'AppData' / 'Local')
    else:
        xdg = os.environ.get('XDG_STATE_HOME')
        base = xdg if xdg and os.path.isabs(xdg) else str(Path.home() / '.local' / 'state')
    paths.extend(Path(p) for p in sorted(glob.glob(os.path.join(glob.escape(base), 'teharness*', VIEW_SHARE_FILENAME))))
    return paths


def read_view_share_policy():
    """The view computer's own opt-in (`teharness passkey share on|off`). Refuses when absent or not enabled.

    The newest record (by its updatedAt) across this user's TEHarness state folders wins, so a later
    `share off` in any of them turns sharing off. Only private regular files owned by this user count.
    """
    best = None
    seen = set()
    for path in _view_share_candidates():
        try:
            st = os.lstat(path)
        except OSError:
            continue
        key = (st.st_dev, st.st_ino)
        if key in seen or not stat_is_regular(st.st_mode):
            continue
        seen.add(key)
        if os.name != 'nt' and (st.st_uid != os.getuid() or st.st_mode & 0o022):
            continue
        try:
            with open(path, 'rb') as handle:
                data = json.loads(handle.read(65536).decode('utf-8'))
        except (OSError, UnicodeError, ValueError):
            continue
        if not isinstance(data, dict):
            continue
        updated = data.get('updatedAt') if isinstance(data.get('updatedAt'), str) else ''
        targets = data.get('allowedTargets') if isinstance(data.get('allowedTargets'), list) else []
        record = {
            'enabled': data.get('enabled') is True,
            'allowedTargets': [str(t)[:120] for t in targets if isinstance(t, str) and t.strip()][:64],
        }
        if best is None or updated > best[0]:
            best = (updated, record)
    return best[1] if best else {'enabled': False, 'allowedTargets': []}


def stat_is_regular(mode):
    import stat as _stat
    return _stat.S_ISREG(mode)


class StdioPasskeyServer:
    def __init__(self, source, sink):
        self.source = source
        self.sink = sink
        self.out_lock = threading.Lock()
        self.state_lock = threading.Lock()
        self.stopped = threading.Event()
        self._wake_lock = threading.Lock()
        self._wake_r, self._wake_w = _make_wake_pipe()
        self.current = None
        self.requester = None
        self.touch_active = None
        self.channel = None
        self.channel_path = None
        self.policy = None

    def refresh_policy(self):
        """Re-read the opt-in; tell the hub (frame 'P') whenever it changes."""
        policy = read_view_share_policy()
        if policy != self.policy:
            self.policy = policy
            self.emit(b'P' + json.dumps(policy, separators=(',', ':')).encode('utf-8'))
        return policy

    def stop(self):
        self.stopped.set()
        with self._wake_lock:
            w_fd = self._wake_w
            if w_fd is not None:
                try:
                    os.write(w_fd, b'\x01')
                except OSError:
                    pass

    def _close_wake_pipe(self):
        with self._wake_lock:
            for attr in ('_wake_r', '_wake_w'):
                fd = getattr(self, attr)
                setattr(self, attr, None)
                if fd is not None:
                    try:
                        os.close(fd)
                    except OSError:
                        pass

    def emit(self, body):
        if self.stopped.is_set():
            return
        wire_send(self.sink, self.out_lock, body)

    def poll_present(self):
        if os.environ.get('TEHARNESS_PASSKEY_MOCK_SERVER') == '1':
            return True
        sel = select_best_fido_source()
        return bool(sel['available'] and sel['device'])

    def heartbeat_loop(self):
        while not self.stopped.is_set():
            try:
                policy = self.refresh_policy()
                present = bool(policy['enabled']) and self.poll_present()
                self.emit(b'H' + bytes([1 if present else 0]))
                if not present:
                    with self.state_lock:
                        if self.current:
                            self.current[1].set()
                with self.state_lock:
                    ta = self.touch_active
                if ta is not None:
                    publish_touch_cue(*ta)
            except Exception:
                self.stopped.set()
                break
            self.stopped.wait(0.5)

    def accept_note(self, msg):
        if not (6 <= len(msg) <= 205):
            return
        ident = msg[1:5]
        try:
            fields = json.loads(msg[5:].decode('utf-8'))
        except (UnicodeError, ValueError):
            return
        if not isinstance(fields, dict):
            return
        prog = fields.get('program') if valid_program(fields.get('program')) else None
        hst = sanitize_host_label(fields.get('host') or '')
        with self.state_lock:
            if not self.current or self.current[0] != ident:
                return
            self.requester = (ident, prog, hst)
            if self.touch_active and self.touch_active[0] == ident.hex():
                _, stage, action, rp_id, old_prog, old_hst = self.touch_active
                self.touch_active = (ident.hex(), stage, action, rp_id, prog or old_prog, hst or old_hst)
                publish_touch_cue(*self.touch_active)

    def execute(self, ident, payload, cancelled):
        token_hex = ident.hex()
        desc = describe_ctap_request(payload)
        try:
            if os.environ.get('TEHARNESS_PASSKEY_MOCK_SERVER') == '1':
                if os.environ.get('TEHARNESS_PASSKEY_MOCK_TOUCH') == '1' and payload[0] in (1, 2):
                    with self.state_lock:
                        prog = self.requester[1] if self.requester and self.requester[0] == ident else None
                        hst = self.requester[2] if self.requester and self.requester[0] == ident else None
                        self.touch_active = (token_hex, 'touch', desc['action'], desc['rpId'], prog, hst)
                    publish_touch_cue(*self.touch_active)
                    self.emit(b'K' + ident + b'\x02')
                    cancelled.wait(0.08)
                self.emit(b'D' + ident + _mock_ctap_reply(payload))
                return

            sel = select_best_fido_source()
            if not sel['available'] or not sel['device']:
                self.emit(b'E' + ident + b'\x7f')
                return
            dev_path = sel['device']['path']
            if self.channel is None or self.channel_path != dev_path:
                if self.channel is not None:
                    self.channel.close()
                self.channel = DirectHidrawChannel(dev_path)
                self.channel_path = dev_path

            def on_keepalive(status):
                self.emit(b'K' + ident + bytes([int(status)]))
                if int(status) == 2:
                    with self.state_lock:
                        prog = self.requester[1] if self.requester and self.requester[0] == ident else None
                        hst = self.requester[2] if self.requester and self.requester[0] == ident else None
                        self.touch_active = (token_hex, 'touch', desc['action'], desc['rpId'], prog, hst)
                    publish_touch_cue(*self.touch_active)

            reply = self.channel.call_cbor(payload, cancel_event=cancelled, on_keepalive=on_keepalive, timeout=300.0)
            self.emit(b'D' + ident + reply)
        except CtapHidTransportError as exc:
            self.emit(b'E' + ident + bytes([exc.code]))
        except Exception:
            if self.channel is not None:
                self.channel.close()
                self.channel = None
            self.emit(b'E' + ident + b'\x7f')
        finally:
            with self.state_lock:
                if self.current and self.current[0] == ident:
                    self.current = None
                if self.touch_active and self.touch_active[0] == token_hex:
                    self.touch_active = None
                if self.requester and self.requester[0] == ident:
                    self.requester = None
            clear_touch_cue(token_hex)

    def run(self):
        hb_thread = threading.Thread(target=self.heartbeat_loop, daemon=True)
        hb_thread.start()
        reader = _InterruptibleWireReader(self.source, self._wake_r, self.stopped)
        try:
            while not self.stopped.is_set():
                msg = reader.receive()
                if msg is None:
                    break
                if msg[:1] == b'N':
                    self.accept_note(msg)
                elif msg[:1] == b'C' and len(msg) == 5:
                    with self.state_lock:
                        if self.current and self.current[0] == msg[1:]:
                            self.current[1].set()
                elif msg[:1] == b'Q' and 6 <= len(msg) <= (5 + MAX_MESSAGE) and msg[5] in ALLOWED_CTAP_COMMANDS:
                    ident, payload = msg[1:5], msg[5:]
                    if not (self.policy or self.refresh_policy())['enabled']:
                        # Not opted in on this computer: CTAP2_ERR_OPERATION_DENIED.
                        self.emit(b'E' + ident + b'\x27')
                        continue
                    with self.state_lock:
                        if self.current:
                            self.emit(b'E' + ident + b'\x06')
                            continue
                        cancelled = threading.Event()
                        self.current = (ident, cancelled)
                    threading.Thread(target=self.execute, args=(ident, payload, cancelled), daemon=True).start()
                else:
                    raise ValueError('Invalid passkey wire command')
        except EOFError:
            pass
        finally:
            self.stop()
            with self.state_lock:
                if self.current:
                    self.current[1].set()
            hb_thread.join(timeout=2.0)
            self._close_wake_pipe()
            if self.channel is not None:
                self.channel.close()


# ---------------------------------------------------------------------------
# Mode 4: Target Virtual /dev/uhid Client (--uhid-stdio)
# ---------------------------------------------------------------------------

def detect_external_fido_relay():
    if os.environ.get('TEHARNESS_IGNORE_EXTERNAL_RELAY') == '1':
        return None
    rdir = runtime_dir()
    if not rdir.is_dir():
        return None
    now = time.time()
    for path in sorted(rdir.glob('*-key-relay.json')):
        if path.name == STATUS_FILENAME:
            continue
        try:
            st = path.lstat()
            if st.st_size > 4096 or (now - st.st_mtime) > 30.0:
                continue
            data = json.loads(path.read_text(encoding='utf-8'))
            if isinstance(data, dict) and data.get('connected') is True:
                return {'file': str(path), 'name': path.stem}
        except (OSError, ValueError):
            continue
    return None


def find_virtual_hidraw_opener():
    sys_root = Path('/sys/class/hidraw')
    if not sys_root.is_dir():
        return None
    targets = []
    for node in sorted(sys_root.iterdir()):
        try:
            uev = (node / 'device' / 'uevent').read_text(encoding='utf-8', errors='replace')
        except OSError:
            continue
        if any(line == f'HID_NAME={VIRTUAL_NAME}' for line in uev.splitlines()):
            targets.append('/dev/' + node.name)
    if len(targets) != 1:
        return None
    target = targets[0]
    my_pid = os.getpid()
    comms = set()
    try:
        proc_entries = list(Path('/proc').iterdir())
    except OSError:
        return None
    for pid_dir in proc_entries:
        if not pid_dir.name.isdigit() or int(pid_dir.name) == my_pid:
            continue
        try:
            fds = list((pid_dir / 'fd').iterdir())
        except OSError:
            continue
        if not any(_safe_readlink(fd) == target for fd in fds):
            continue
        try:
            comm = (pid_dir / 'comm').read_text(encoding='utf-8').strip()
            if valid_program(comm):
                comms.add(comm)
        except OSError:
            continue
    return next(iter(comms)) if len(comms) == 1 else None


def _safe_readlink(path):
    try:
        return os.readlink(path)
    except OSError:
        return None


class UhidStdioTarget:
    def __init__(self, source, sink, host_label=None, source_label=None, status_path=None, avoid_duplicate=True):
        self.source = source
        self.sink = sink
        self.host_label = sanitize_host_label(host_label or os.uname().nodename)
        self.source_label = sanitize_host_label(source_label or 'view-computer') or 'view-computer'
        self.status_path = Path(status_path) if status_path else (runtime_dir() / STATUS_FILENAME)
        self.avoid_duplicate = bool(avoid_duplicate)
        self.lock = threading.RLock()
        self.out_lock = threading.Lock()
        self.stopped = threading.Event()
        self._wake_lock = threading.Lock()
        self._wake_r, self._wake_w = _make_wake_pipe()
        self._reader_thread = None
        self._note_thread = None
        self.bridge = None
        self.framer = None
        self.pending = None
        self.sequence = 0
        self.heartbeat = time.monotonic()
        self.present = False
        self.external_active = False
        self.completed = 0
        self._note_in_flight = False

    def stop(self):
        self.stopped.set()
        with self._wake_lock:
            w_fd = self._wake_w
            if w_fd is not None:
                try:
                    os.write(w_fd, b'\x01')
                except OSError:
                    pass

    def _close_wake_pipe(self):
        with self._wake_lock:
            for attr in ('_wake_r', '_wake_w'):
                fd = getattr(self, attr)
                setattr(self, attr, None)
                if fd is not None:
                    try:
                        os.close(fd)
                    except OSError:
                        pass

    def write_status(self, enabled=True, disabled_by_user=False):
        connected = bool(enabled and ((self.present and self.bridge is not None) or self.external_active))
        payload = {
            'enabled': bool(enabled),
            'disabledByUser': bool(disabled_by_user),
            'connected': connected,
            'mode': 'external' if self.external_active else ('uhid' if self.bridge is not None else 'idle'),
            'device': VIRTUAL_PHYS,
            'source': self.source_label,
            'host': self.host_label,
            'operation_pending': self.pending is not None,
            'completed_operations': self.completed,
            'updated': time.monotonic(),
            'updatedEpochMs': int(time.time() * 1000),
        }
        try:
            atomic_private_json(self.status_path, payload)
        except OSError:
            pass

    def emit(self, body):
        if self.stopped.is_set():
            return
        wire_send(self.sink, self.out_lock, body)

    def submit(self, channel, payload):
        note_ident = None
        with self.lock:
            if self.pending:
                self.bridge.send(channel, CTAPHID_ERROR, b'\x06')
                return
            if not payload or len(payload) > MAX_MESSAGE or payload[0] not in ALLOWED_CTAP_COMMANDS:
                self.bridge.send(channel, CTAPHID_CBOR, b'\x01')
                return
            self.sequence = (self.sequence + 1) & 0xFFFFFFFF
            ident = struct.pack('>I', self.sequence)
            self.pending = (ident, channel, time.monotonic())
            self.emit(b'Q' + ident + payload)
            self.write_status(enabled=True)
            if payload[0] in (1, 2):
                note_ident = ident
        if note_ident is not None:
            self._schedule_note(note_ident)

    def _schedule_note(self, ident):
        with self.lock:
            if self._note_in_flight or not self.pending or self.pending[0] != ident:
                return
            self._note_in_flight = True

        def worker():
            try:
                prog = find_virtual_hidraw_opener()
                body = {}
                if valid_program(prog):
                    body['program'] = prog
                if valid_host(self.host_label):
                    body['host'] = self.host_label
                if body:
                    raw = json.dumps(body, separators=(',', ':'), ensure_ascii=True).encode('ascii')
                    if len(raw) <= 200:
                        with self.lock:
                            if self.pending and self.pending[0] == ident:
                                self.emit(b'N' + ident + raw)
            except Exception:
                pass
            finally:
                with self.lock:
                    self._note_in_flight = False

        t = threading.Thread(target=worker, daemon=True)
        self._note_thread = t
        t.start()

    def cancel(self, channel):
        with self.lock:
            if self.pending and self.pending[1] == channel:
                try:
                    self.emit(b'C' + self.pending[0])
                except OSError:
                    pass

    def set_present(self, present):
        with self.lock:
            ext = detect_external_fido_relay() if self.avoid_duplicate else None
            self.external_active = bool(ext)
            self.present = bool(present)
            if self.external_active:
                if self.bridge is not None:
                    self.bridge.close()
                    self.bridge = self.framer = None
                    self.pending = None
                self.write_status(enabled=True)
                return
            if present and self.bridge is None:
                self.bridge = UhidDevice()
                self.framer = Framer(self.bridge.send, self.submit, self.cancel)
            elif not present and self.bridge is not None:
                if self.pending:
                    try:
                        self.emit(b'C' + self.pending[0])
                    except OSError:
                        pass
                self.bridge.close()
                self.bridge = self.framer = None
                self.pending = None
            self.write_status(enabled=True)

    def handle_frame(self, msg):
        if msg[:1] == b'P':
            return  # the source's opt-in report is for the hub, not for a target
        if msg[:1] == b'H' and len(msg) == 2 and msg[1] in (0, 1):
            with self.lock:
                self.heartbeat = time.monotonic()
            self.set_present(msg[1] == 1)
            return
        note_ident = None
        with self.lock:
            if msg[:1] not in (b'K', b'D', b'E') or len(msg) < 6:
                raise ValueError('Invalid target response frame')
            if not self.pending or msg[1:5] != self.pending[0]:
                return
            channel = self.pending[1]
            if msg[:1] == b'K' and len(msg) == 6 and msg[5] in (1, 2):
                if self.bridge:
                    self.bridge.send(channel, CTAPHID_KEEPALIVE, msg[5:])
                if msg[5] == 2:
                    note_ident = self.pending[0]
            elif msg[:1] == b'E' and len(msg) == 6:
                if self.bridge:
                    self.bridge.send(channel, CTAPHID_ERROR, msg[5:])
                self.pending = None
                self.write_status(enabled=True)
            elif msg[:1] == b'D':
                if self.bridge:
                    self.bridge.send(channel, CTAPHID_CBOR, msg[5:])
                if msg[5:6] == b'\x00':
                    self.completed += 1
                self.pending = None
                self.write_status(enabled=True)
        if note_ident is not None:
            self._schedule_note(note_ident)

    def reader_loop(self):
        reader = _InterruptibleWireReader(self.source, self._wake_r, self.stopped)
        try:
            while not self.stopped.is_set():
                msg = reader.receive()
                if msg is None:
                    break
                self.handle_frame(msg)
        except Exception:
            self.stop()

    def run(self):
        self.write_status(enabled=True)
        self._reader_thread = threading.Thread(target=self.reader_loop, daemon=True)
        self._reader_thread.start()
        try:
            while not self.stopped.wait(0.02):
                if time.monotonic() - self.heartbeat > 18.0:
                    self.stopped.set()
                    break
                with self.lock:
                    bridge = self.bridge
                    if self.pending and (time.monotonic() - self.pending[2]) > 310.0:
                        ident, channel, _ = self.pending
                        self.pending = None
                        try:
                            self.emit(b'C' + ident)
                        except OSError:
                            pass
                        if bridge:
                            try:
                                bridge.send(channel, CTAPHID_CBOR, b'\x2d')
                            except OSError:
                                pass
                        self.write_status(enabled=True)
                if bridge and select.select([bridge.fd], [], [], 0.05)[0]:
                    with self.lock:
                        if bridge is self.bridge:
                            report = bridge.receive()
                            if report is not None:
                                self.framer.receive(report)
        finally:
            self.stop()
            if self._reader_thread is not None and self._reader_thread is not threading.current_thread():
                self._reader_thread.join(timeout=2.0)
            note_thread = self._note_thread
            if note_thread is not None and note_thread is not threading.current_thread():
                note_thread.join(timeout=0.5)
            self._close_wake_pipe()
            with self.lock:
                if self.bridge is not None:
                    self.bridge.close()
                self.bridge = self.framer = None
                self.present = False
                self.external_active = False
                self.pending = None
                self.write_status(enabled=True, disabled_by_user=False)


# ---------------------------------------------------------------------------
# Mode 5: Non-intrusive Click-Through GTK3 Touch Cue Overlay (--touch-overlay)
# ---------------------------------------------------------------------------

def run_touch_overlay():
    os.environ['GDK_BACKEND'] = 'x11'
    try:
        import gi
        gi.require_version('Gtk', '3.0')
        gi.require_version('Gdk', '3.0')
        from gi.repository import Gtk, Gdk, GLib
        import cairo
    except Exception:
        return 0

    disp_name = os.environ.get('DISPLAY', '').replace('/', '_')
    lock_file = runtime_dir() / f'teharness-touch-cue-{disp_name}.lock'
    try:
        lf = lock_file.open('w')
        if fcntl is not None:
            fcntl.flock(lf, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except OSError:
        return 0

    display = Gdk.Display.get_default()
    if display is None:
        return 0

    touch_path = runtime_dir() / TOUCH_FILENAME
    state = {
        'windows': [],
        'geometry': None,
        'line': UNKNOWN_LINE,
        'active': False,
        'phase_start': time.monotonic(),
        'idle_since': time.monotonic(),
    }

    def opacity(phase):
        phase %= 1.6
        return 1.0 if phase < 0.18 or 0.34 <= phase < 0.52 else 0.38

    def text_px(txt):
        surf = cairo.ImageSurface(cairo.FORMAT_ARGB32, 8, 8)
        ctx = cairo.Context(surf)
        ctx.select_font_face('Sans', cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_NORMAL)
        ctx.set_font_size(14)
        return ctx.text_extents(txt).width

    def monitors():
        out = []
        for i in range(display.get_n_monitors()):
            rect = display.get_monitor(i).get_geometry()
            out.append((rect.x, rect.y, rect.width, rect.height))
        return out

    def win_width(mw):
        return max(180, min(34 + int(text_px(state['line'])) + 16, max(180, mw - 32)))

    def draw(window, ctx):
        w = window.get_allocated_width()
        h = window.get_allocated_height()
        ctx.set_operator(cairo.OPERATOR_SOURCE)
        ctx.set_source_rgba(0, 0, 0, 0)
        ctx.paint()
        ctx.set_operator(cairo.OPERATOR_OVER)
        r = h / 2
        ctx.new_sub_path()
        ctx.arc(w - r, r, r, -math.pi / 2, math.pi / 2)
        ctx.arc(r, r, r, math.pi / 2, 3 * math.pi / 2)
        ctx.close_path()
        ctx.set_source_rgba(0.025, 0.018, 0.055, 0.90)
        ctx.fill()
        a = opacity(time.monotonic() - state['phase_start'])
        cx, cy = 18, h / 2
        ctx.move_to(cx, cy - 11)
        ctx.line_to(cx + 11, cy)
        ctx.line_to(cx, cy + 11)
        ctx.line_to(cx - 11, cy)
        ctx.close_path()
        ctx.set_source_rgba(0.43, 0.91, 0.72, a)
        ctx.set_line_width(3)
        ctx.stroke()
        ctx.set_source_rgba(0.95, 0.98, 0.96, a)
        ctx.arc(cx, cy, 2.2, 0, math.tau)
        ctx.fill()
        ctx.set_source_rgba(0.96, 0.97, 0.98, 0.96)
        ctx.select_font_face('Sans', cairo.FONT_SLANT_NORMAL, cairo.FONT_WEIGHT_NORMAL)
        ctx.set_font_size(14)
        txt = state['line'] if acceptable_line(state['line']) else UNKNOWN_LINE
        ext = ctx.text_extents(txt)
        ctx.move_to(34, (h - ext.height) / 2 - ext.y_bearing)
        ctx.show_text(txt)
        return False

    def rebuild():
        for w in state['windows']:
            w.destroy()
        state['windows'] = []
        state['geometry'] = monitors()
        for x, y, mw, _mh in state['geometry']:
            w = Gtk.Window(type=Gtk.WindowType.POPUP)
            w.set_title('Security key touch cue')
            w.set_accept_focus(False)
            w.set_focus_on_map(False)
            w.set_decorated(False)
            w.set_skip_taskbar_hint(True)
            w.set_skip_pager_hint(True)
            w.set_type_hint(Gdk.WindowTypeHint.NOTIFICATION)
            w.set_keep_above(True)
            w.stick()
            w.set_app_paintable(True)
            vis = w.get_screen().get_rgba_visual()
            if vis:
                w.set_visual(vis)
            bw = win_width(mw)
            w.set_default_size(bw, 36)
            w.move(x + mw - bw - 16, y + 28)
            w.connect('draw', draw)
            w.realize()
            w.get_window().input_shape_combine_region(cairo.Region(), 0, 0)
            state['windows'].append(w)

    def tick():
        now = time.monotonic()
        wanted = False
        line = UNKNOWN_LINE
        try:
            val = json.loads(touch_path.read_text(encoding='utf-8'))
            if (isinstance(val, dict) and val.get('touch') is True
                    and isinstance(val.get('updated'), (int, float))
                    and 0 <= (now - val['updated']) < 2.5):
                wanted = True
                cand = val.get('line')
                line = cand if acceptable_line(cand) else UNKNOWN_LINE
        except (OSError, ValueError):
            wanted = False

        if wanted:
            state['idle_since'] = now
        elif (now - state['idle_since']) > 15.0:
            Gtk.main_quit()
            return False

        if state['geometry'] != monitors():
            rebuild()
        if state['line'] != line:
            state['line'] = line
            for w, (x, y, mw, _mh) in zip(state['windows'], state['geometry']):
                bw = win_width(mw)
                w.resize(bw, 36)
                w.move(x + mw - bw - 16, y + 28)
        if wanted and not state['active']:
            state['phase_start'] = now
        state['active'] = wanted
        for w in state['windows']:
            if wanted:
                w.show_all()
                gdk = w.get_window()
                if gdk is not None:
                    gdk.raise_()
                    gdk.input_shape_combine_region(cairo.Region(), 0, 0)
                w.queue_draw()
            else:
                w.hide()
        return True

    rebuild()
    GLib.timeout_add(80, tick)
    Gtk.main()
    return 0


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(add_help=False)
    parser.add_argument('--probe-source', action='store_true')
    parser.add_argument('--exec-ctap', action='store_true')
    parser.add_argument('--stdio-server', action='store_true')
    parser.add_argument('--uhid-stdio', action='store_true')
    parser.add_argument('--write-disabled', action='store_true')
    parser.add_argument('--clear-disabled', action='store_true')
    parser.add_argument('--touch-overlay', action='store_true')
    parser.add_argument('--host-label', default='')
    parser.add_argument('--source-label', default='')
    parser.add_argument('--status-path', default='')
    parser.add_argument('--no-avoid-duplicate', action='store_true')
    args = parser.parse_args()

    status_path = Path(args.status_path) if args.status_path else (runtime_dir() / STATUS_FILENAME)

    if args.probe_source:
        return cmd_probe_source()
    if args.exec_ctap:
        return cmd_exec_ctap()
    if args.stdio_server:
        server = StdioPasskeyServer(sys.stdin.buffer, sys.stdout.buffer)
        signal.signal(signal.SIGTERM, lambda *_: server.stop())
        signal.signal(signal.SIGINT, lambda *_: server.stop())
        if _EARLY_STOP_REQUESTED[0]:
            server.stop()
        server.run()
        return 0
    if args.uhid_stdio:
        target = UhidStdioTarget(
            sys.stdin.buffer,
            sys.stdout.buffer,
            host_label=args.host_label or None,
            source_label=args.source_label or None,
            status_path=status_path,
            avoid_duplicate=not args.no_avoid_duplicate,
        )
        signal.signal(signal.SIGTERM, lambda *_: target.stop())
        signal.signal(signal.SIGINT, lambda *_: target.stop())
        if _EARLY_STOP_REQUESTED[0]:
            target.stop()
        target.run()
        return 0
    if args.write_disabled:
        atomic_private_json(status_path, {
            'enabled': False,
            'disabledByUser': True,
            'connected': False,
            'mode': 'disabled',
            'device': None,
            'updated': time.monotonic(),
            'updatedEpochMs': int(time.time() * 1000),
        })
        return 0
    if args.clear_disabled:
        ext = detect_external_fido_relay()
        atomic_private_json(status_path, {
            'enabled': True,
            'disabledByUser': False,
            'connected': bool(ext),
            'mode': 'external' if ext else 'idle',
            'device': ext['name'] if ext else VIRTUAL_PHYS,
            'updated': time.monotonic(),
            'updatedEpochMs': int(time.time() * 1000),
        })
        return 0
    if args.touch_overlay:
        return run_touch_overlay()
    return 2


if __name__ == '__main__':
    raise SystemExit(main())
