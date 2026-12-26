"""Synthetic paired-host and Computer Card protocol tests. No real CLI or display."""
from __future__ import annotations

import ast
import base64
import json
import os
from pathlib import Path
import struct
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch
import zlib

import tesolo_computer_tools as card


# Both executables run only this synthetic protocol peer. They never delegate.
_FAKE = r"""
import hashlib, json, os, pathlib, shlex, struct, sys, time

folder = pathlib.Path(__file__).parent
mode = (folder / 'mode').read_text().strip()
def log(*event):
    with (folder / 'events').open('a') as stream:
        stream.write(json.dumps(event) + '\n')

args = sys.argv[1:]
env = dict(os.environ)
assert 'UNRELATED_ENVIRONMENT' not in env
assert 'DISPLAY' not in env
assert not any(k.startswith('TEHARNESS_') and k not in (
    'TEHARNESS_COMPUTER_SIGN_IN', 'TEHARNESS_WORKSPACE_ID',
    'TEHARNESS_COMPUTER_MICROVM_WARM_POOL') for k in env)
if pathlib.Path(__file__).name == 'ssh':
    assert args[-3:-1] == ['--', 'card-host']
    assert all(opt in args for opt in ['-T', '-x', 'ControlPath=none', 'BatchMode=yes', 'StrictHostKeyChecking=yes',
                                       'ClearAllForwardings=yes', 'ForwardAgent=no'])
    args = shlex.split(args[-1])
    assert args.pop(0) == '/usr/bin/env'
    if args[0] == '-i':
        assert args == ['-i', 'OMP_THREAD_LIMIT=1', 'LANG=C.UTF-8', '/usr/bin/tesseract',
                        'stdin', 'stdout', '-l', 'eng', '--psm', '11', 'tsv']
        image = sys.stdin.buffer.read()
        assert image.startswith(b'\x89PNG\r\n\x1a\n')
        log('ocr', len(image))
        if mode == 'ocr-slow':
            time.sleep(10)
        if mode == 'ocr-error':
            print('fixture_private_stderr', file=sys.stderr)
            sys.exit(1)
        print('level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext')
        print('4\t1\t1\t1\t1\t0\t0\t0\t2\t2\t-1\tignored_header')
        print('5\t1\t1\t1\t1\t1\t0\t0\t2\t2\t97\tContinue')
        print('5\t1\t1\t1\t1\t2\t-1\t0\t2\t2\t97\tout_of_bounds')
        sys.exit(0)
    while args and args[0].startswith('TEHARNESS_'):
        key, value = args.pop(0).split('=', 1)
        env[key] = value
    assert args.pop(0) == '/opt/TE Harness/bin/teharness'
assert env['TEHARNESS_COMPUTER_SIGN_IN'] == '0'
scope = env['TEHARNESS_WORKSPACE_ID']
assert scope.startswith('tesolo-')
group, action, target, *options = args
assert group == 'computer' and action in ('prepare', 'stream', 'close')
if 'TEHARNESS_COMPUTER_MICROVM_WARM_POOL' in env:
    assert env['TEHARNESS_COMPUTER_MICROVM_WARM_POOL'] == '0'
    assert options == (['--backend', 'microvm'] if action == 'prepare' else [])
    log('microvm', action)
else:
    assert not options
log(action, target, scope)
if action == 'prepare':
    id_ = hashlib.sha256((scope + str(os.getpid())).encode()).hexdigest()[:32]
    if mode == 'bad-id':
        id_ = 'invalid'
    if mode == 'extra':
        print('fixture_unrelated_output')
    if mode == 'large':
        print('A' * 6000)
    if mode == 'prepare-error':
        print('fixture_private_stderr', file=sys.stderr)
        sys.exit(1)
    print('[TEHarness computer: ' + id_ + ']')
    sys.exit(0)
if action == 'close':
    if mode == 'close-error':
        sys.exit(1)
    if mode == 'close-slow':
        time.sleep(10)
    sys.exit(0)
if mode == 'hang':
    time.sleep(10)
read = sys.stdin.buffer.read
def send(data):
    sys.stdout.buffer.write(data)
    sys.stdout.buffer.flush()
def pack(fmt, *items):
    return struct.pack('>' + fmt, *items)
banner = b'RFB 003.008\n'
send(banner[:6])
send(banner[6:])
assert read(12) == banner
send(b'\x01\x02' if mode == 'auth' else b'\x02\x02\x01')
if mode == 'auth':
    sys.exit(0)
assert read(1) == b'\x01'
send(pack('I', 0))
assert read(1) == b'\x01'
width, height = (6000, 6000) if mode == 'huge' else (3, 2)
send(pack('HH16xI', width, height, 7) + b'private')
if mode == 'huge':
    sys.exit(0)
assert read(20) == pack('B3xBBBBHHHBBB3x', 0, 32, 24, 0, 1, 255, 255, 255, 16, 8, 0)
assert read(8) == pack('BBHi', 2, 0, 1, 0)
while True:
    message = read(1)
    if not message:
        break
    if message == b'\x03':
        assert read(9) == pack('BHHHH', 0, 0, 0, width, height)
        log('screen', target)
        if mode == 'stall':
            time.sleep(10)
        if mode == 'broken':
            break
        send(b'\x02\x03' + pack('3xI', 7) + b'private')
        send(pack('BBH', 0, 0, 2))
        # A red/white left column followed by green/blue, black/yellow.
        send(pack('HHHHi', 0, 0, 1, 2, 0) + bytes.fromhex('0000ff00 ffffff00'))
        x = {'overlap': 0, 'bounds': 2}.get(mode, 1)
        send(pack('HHHHi', x, 0, 2, 2, 1 if mode == 'encoding' else 0) +
             bytes.fromhex('00ff0000 ff000000 00000000 00ffff00'))
    elif message == b'\x04':
        log('key', *struct.unpack('>B2xI', read(7)))
    elif message == b'\x05':
        log('pointer', *struct.unpack('>BHH', read(5)))
    else:
        raise AssertionError(message)
"""


@unittest.skipUnless(os.name == 'posix', 'Computer Card transport uses POSIX pipes')
class ComputerTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.workspace = self.home / 'workspace'
        self.workspace.mkdir()
        self.config = self.home / '.config' / 'tesolo' / 'computer.json'
        self.config.parent.mkdir(parents=True, mode=0o700)
        self.ctl = self.home / 'teharness'
        self.ssh = self.home / 'ssh'
        for exe in (self.ctl, self.ssh):
            exe.write_text('#!' + sys.executable + ' -I\n' + _FAKE)
            exe.chmod(0o700)
        self.mode('normal')
        for ctx in (
            patch.dict(os.environ, {'HOME': str(self.home), 'DISPLAY': 'not-a-display',
                                    'TEHARNESS_COMPUTER_SIGN_IN': '1', 'TEHARNESS_WORKSPACE_ID': 'unrelated',
                                    'TEHARNESS_PROFILE': 'unrelated', 'UNRELATED_ENVIRONMENT': 'fixture'}, clear=True),
            patch.object(card, '_SSH', str(self.ssh)),
            patch.object(card, '_TESSERACT', '/usr/bin/tesseract'),
        ):
            ctx.start()
            self.addCleanup(ctx.stop)

    def mode(self, value):
        (self.home / 'mode').write_text(value)

    def events(self, key=None):
        events = self.home / 'events'
        rows = [json.loads(x) for x in events.read_text().splitlines()] if events.exists() else []
        return rows if key is None else [r for r in rows if r[0] == key]

    def setup_cli(self, remote=False, **options):
        data = {'command': [str(self.ctl)], 'ocr': False}
        if remote:
            data = dict(ssh_host='card-host', command=['/opt/TE Harness/bin/teharness'])
        self.config.write_text(json.dumps({**data, **options}))
        self.config.chmod(0o600)

    def box(self, closed=None):
        box = card.ComputerTools(self.workspace, closed or threading.Event())
        self.addCleanup(box.close)
        return box

    def ok(self, box, name, **args):
        result = box.call('computer_' + name, args)
        self.assertFalse(result['isError'], result)
        return result['content']

    def bad(self, box, name, **args):
        result = box.call('computer_' + name, args)
        self.assertTrue(result['isError'], result)
        self.assertNotIn('fixture_private_stderr', str(result))
        return result

    def test_config_and_status_never_run_cli(self):
        box = self.box()
        self.assertEqual([t['name'] for t in box.tools], ['computer_status'])
        self.assertIn('computer.json', str(self.ok(box, 'status')))
        self.bad(box, 'open', url='https://example.org/')
        self.setup_cli()
        box = self.box()
        self.assertEqual(len(box.tools), 10)
        self.assertIn('configured', str(self.ok(box, 'status')))
        self.ok(box, 'close')
        self.bad(box, 'screenshot')
        self.bad(box, 'type', text='untouched')
        self.assertEqual(self.events(), [])

    def test_declines_untrusted_or_malformed_config(self):
        for options in (dict(backend='auto'), dict(backend='other'), dict(backend=None),
                        dict(backend=['microvm']), dict(command=['teharness']), dict(command=['/bin/sh', '-c']),
                        dict(command=[str(self.ctl), 'form']), dict(ssh_host='-oOther'),
                        dict(ssh_host='host extra'), dict(profile='owner'), dict(ocr='true')):
            self.setup_cli(**options)
            self.assertEqual(len(self.box().tools), 1)
        self.setup_cli()
        self.config.chmod(0o644)
        self.assertEqual(len(self.box().tools), 1)
        self.config.chmod(0o600)
        self.ctl.chmod(0o722)
        self.assertEqual(len(self.box().tools), 1)
        self.ctl.chmod(0o700)
        self.setup_cli(command=[str(self.workspace / 'teharness')])
        (self.workspace / 'teharness').symlink_to(self.ctl)
        self.assertEqual(len(self.box().tools), 1)
        self.setup_cli()
        with patch.dict(os.environ, {'XDG_CONFIG_HOME': '.config'}):
            self.assertEqual(len(self.box().tools), 1)
        with patch.dict(os.environ, {'XDG_CONFIG_HOME': str(self.workspace)}):
            (self.workspace / 'tesolo').symlink_to(self.config.parent)
            self.assertEqual(len(self.box().tools), 1)
        relocated = self.config.with_suffix('.moved')
        self.config.rename(relocated)
        self.config.symlink_to(relocated)
        self.assertEqual(len(self.box().tools), 1)
        self.assertEqual(self.events(), [])

    def test_chat_isolation_and_explicit_closure(self):
        self.setup_cli()
        a, b = self.box(), self.box()
        for box in (a, b):
            response = self.ok(box, 'open', url='https://example.org/')
            self.assertNotIn(box.viewer_directive, str(response))
            self.assertNotIn('example.org', str(response))
            self.assertIn('open', str(self.ok(box, 'status')))
        self.assertNotEqual(a.viewer_directive, b.viewer_directive)
        self.bad(a, 'open', url='https://example.org/')
        self.bad(a, 'close', card_id=b.viewer_directive)
        self.bad(b, 'screenshot', card_id=a.viewer_directive)
        streams = self.events('stream')
        self.assertEqual(len(streams), 2)
        self.assertNotEqual(streams[0][2], streams[1][2])
        self.assertEqual(self.events('screen'), [])
        self.ok(a, 'close')
        self.assertEqual(a.viewer_directive, '')
        self.assertTrue(a.close())
        self.bad(a, 'click', x=0, y=0)
        self.ok(b, 'screenshot')
        self.assertEqual(self.events('screen'), [['screen', streams[1][1]]])
        self.assertEqual(self.events('close'), [['close', *streams[0][1:]]])
        self.assertTrue(b.close())
        self.assertEqual(self.events('close')[-1], ['close', *streams[1][1:]])

    def test_multirectangle_png_and_paired_ocr(self):
        self.setup_cli(remote=True)
        box = self.box()
        self.assertEqual(len(box.tools), 11)
        url = "https://example.org/q?a=1&b='%22;$test"
        self.ok(box, 'open', url=url)
        self.assertEqual(self.events('prepare')[0][1], url)
        blocks = self.ok(box, 'screenshot')
        self.assertEqual([b['type'] for b in blocks], ['text', 'image'])
        self.assertIn('computer_snapshot', blocks[0]['text'])
        self.assertEqual(blocks[1]['mimeType'], 'image/png')
        png = base64.b64decode(blocks[1]['data'], validate=True)
        self.assertEqual(png[:8], b'\x89PNG\r\n\x1a\n')
        self.assertEqual(struct.unpack('>II', png[16:24]), (3, 2))
        raw = zlib.decompress(png[41:41 + int.from_bytes(png[33:37], 'big')])
        self.assertEqual(raw, bytes.fromhex('00 ff0000 00ff00 0000ff 00 ffffff 000000 ffff00'))
        self.assertEqual(self.events('ocr'), [])
        text = self.ok(box, 'snapshot')[0]['text']
        self.assertIn('[1,1] "Continue"', text)
        self.assertNotIn('private', text)
        self.assertNotIn('out_of_bounds', text)
        self.assertNotIn('ignored_header', text)
        self.assertEqual(self.events('ocr'), [['ocr', len(png)]])
        self.mode('ocr-error')
        self.bad(box, 'snapshot')
        self.ok(box, 'screenshot')
        self.assertEqual(len(self.events('stream')), 1)
        self.assertEqual(list(self.workspace.iterdir()), [])

    def test_native_chat_reads_pixels_as_words_and_mcp_keeps_the_png(self):
        import tesolo_tools
        self.setup_cli(remote=True)
        box=tesolo_tools.ToolBox(self.workspace,"on",connectors={})
        self.addCleanup(box.close)
        box.wait()
        self.assertIn("open",box.run("computer_open",dict(url="https://example.org/")))
        self.assertIn('[1,1] "Continue"',box.run("computer_screenshot",{}))
        self.assertIn('[1,1] "Continue"',box.run(tesolo_tools.CALL,dict(name="computer_screenshot",arguments={})))
        self.assertEqual(len(self.events("ocr")),2)
        self.assertEqual(box.call("computer_screenshot",{})["content"][-1]["type"],"image")
        self.assertEqual(len(self.events("ocr")),2)

    def test_pointer_keys_navigation_and_scroll(self):
        self.setup_cli()
        box = self.box()
        self.ok(box, 'open', url='https://example.org/')
        self.ok(box, 'click', x=2, y=1)
        self.ok(box, 'click', x=0, y=0, button='right')
        self.ok(box, 'scroll', x=2, y=0, steps=-2)
        self.ok(box, 'scroll', x=1, y=0, steps=1)
        self.ok(box, 'drag', x=2, y=1, to_x=0, to_y=0)
        self.ok(box, 'type', text='Aé雪')
        self.ok(box, 'key', key='Tab')
        self.ok(box, 'navigate', url='https://a.example/')
        self.ok(box, 'screenshot')
        pointers = [e[1:] for e in self.events('pointer')]
        self.assertEqual(pointers[:3], [[0, 2, 1], [1, 2, 1], [0, 2, 1]])
        self.assertIn([4, 0, 0], pointers)
        self.assertEqual(pointers.count([8, 2, 0]), 2)
        self.assertIn([16, 1, 0], pointers)
        self.assertEqual(pointers[-2:], [[1, 0, 0], [0, 0, 0]])
        keys = [e[1:] for e in self.events('key')]
        self.assertEqual(keys[:8], [[d, v] for v in (65, 233, 0x01000000 | ord('雪'), 0xff09)
                                    for d in (1, 0)])
        self.assertEqual(keys[8:12], [[1, 0xffe3], [1, 108], [0, 108], [0, 0xffe3]])
        self.assertEqual(keys[-2:], [[1, 0xff0d], [0, 0xff0d]])

    def test_rejects_invalid_actions_before_sending_input(self):
        self.setup_cli()
        box = self.box()
        for url in ('http://example.org/', 'https://name@example.org/', 'https://a:invalid/',
                    'https://a:90000/', 'https://a\\x/', 'https://a/\n', 'https:///missing',
                    'file:///tmp/fixture', 'javascript:console.log(1)', 'https://', 'a' * 5000, None):
            self.bad(box, 'open', url=url)
        self.assertEqual(self.events(), [])
        self.ok(box, 'open', url='https://example.org/')
        invalid = [
            ('click', dict(x=True, y=0)), ('scroll', dict(x=0, y=0, steps=0)),
            ('scroll', dict(x=0, y=0, steps=-33)), ('click', dict(x=3, y=0)),
            ('click', dict(x=1, y=0, button='wheel')), ('click', dict(y=1)),
            ('type', dict(text='page\nEnter')), ('type', dict(text='javascript:alert()')),
            ('type', dict(text='\u0000')), ('type', dict(text='x' * 4097)),
            ('key', dict(key='Control+L')), ('key', dict(key=['Tab'])),
            ('drag', dict(x=1, y=1, to_x=0, to_y=2)), ('snapshot', {}),
            ('sign_in', {}), ('form', {}), ('navigate', dict(url='file:///unused')),
            ('close', dict(card='0'*32)), ('screenshot', dict(path='save.png')),
        ]
        for name, args in invalid:
            self.bad(box, name, **args)
        self.assertEqual(self.events('screen'), [])
        self.ok(box, 'screenshot')
        self.assertEqual(self.events('pointer') + self.events('key') + self.events('ocr'), [])

    def test_invalid_prepare_never_streams_or_closes_an_unknown_id(self):
        self.setup_cli()
        box = self.box()
        for mode in ('bad-id', 'extra', 'large', 'prepare-error'):
            self.mode(mode)
            result = self.bad(box, 'open', url='https://example.org/')
            self.assertNotIn('fixture_unrelated_output', str(result))
            self.assertFalse(box.viewer_directive)
        self.assertTrue(box.close())
        self.assertEqual([e[0] for e in self.events()], ['prepare'] * 4)

    def test_startup_failure_releases_only_owned_card(self):
        self.setup_cli()
        box = self.box()
        for mode in ('huge', 'auth', 'hang'):
            self.mode(mode)
            with patch.object(card, '_OPEN_TIMEOUT', 1.0):
                self.bad(box, 'open', url='https://example.org/')
            self.assertFalse(box.viewer_directive)
            self.assertEqual(self.events('stream')[-1][1:], self.events('close')[-1][1:])
        self.assertEqual(len(self.events('close')), 3)

    def test_broken_screen_is_never_replayed_or_used_for_input(self):
        self.setup_cli()
        box = self.box()
        for mode in ('overlap', 'bounds', 'encoding', 'broken', 'stall'):
            self.mode(mode)
            self.ok(box, 'open', url='https://example.org/')
            with patch.object(card, '_IO_TIMEOUT', .2):
                self.bad(box, 'screenshot')
            self.bad(box, 'click', x=1, y=1)
            self.assertIn('disconnected', str(self.ok(box, 'status')))
            self.ok(box, 'close')
        self.assertEqual(len(self.events('stream')), 5)
        self.assertEqual(len(self.events('screen')), 5)
        self.assertEqual(len(self.events('close')), 5)
        self.assertFalse(self.events('pointer'))

    def test_cancellation_and_concurrent_input(self):
        self.setup_cli()
        closed = threading.Event()
        box = self.box(closed)
        self.mode('stall')
        self.ok(box, 'open', url='https://example.org/')
        responses = []
        reader = threading.Thread(target=lambda: responses.append(box.call('computer_screenshot', {})))
        reader.start()
        try:
            until = time.monotonic() + 2
            while not self.events('screen') and time.monotonic() < until:
                time.sleep(.01)
            self.assertEqual(len(self.events('screen')), 1)
            self.assertIn('in progress', str(self.bad(box, 'key', key='Enter')))
            start = time.monotonic()
            closed.set()
            self.assertTrue(box.close())
            reader.join(1)
            self.assertFalse(reader.is_alive())
            self.assertTrue(responses[0]['isError'])
            self.assertLess(time.monotonic() - start, 2)
            self.assertFalse(self.events('key'))
            self.assertEqual(len(self.events('close')), 1)
            self.assertTrue(box.close())
            self.assertEqual(len(self.events('close')), 1)
        finally:
            closed.set()
            reader.join(2)

    def test_close_failure_preserves_only_own_handle_and_bounds_exit(self):
        self.setup_cli()
        box = self.box()
        self.ok(box, 'open', url='https://example.org/')
        handle = box.viewer_directive
        self.mode('close-error')
        self.bad(box, 'close')
        self.assertEqual(box.viewer_directive, handle)
        self.bad(box, 'open', url='https://other.example.org/')
        self.assertEqual(len(self.events('prepare')), 1)
        self.mode('close-slow')
        start = time.monotonic()
        with patch.object(card, '_CLOSE_TIMEOUT', .6):
            self.assertFalse(box.close())
        self.assertLess(time.monotonic() - start, 2)
        self.mode('normal')
        self.assertTrue(box.close())
        self.assertFalse(box.viewer_directive)
        self.assertEqual(len(self.events('close')), 3)
        self.assertEqual(len({tuple(event) for event in self.events('close')}), 1)

    def test_ocr_never_runs_if_disabled(self):
        self.setup_cli(remote=True, ocr=False)
        box = self.box()
        self.assertNotIn('computer_snapshot', {t['name'] for t in box.tools})
        self.ok(box, 'open', url='https://example.org/')
        self.bad(box, 'snapshot')
        self.assertEqual(self.events('screen') + self.events('ocr'), [])
        self.assertNotIn('computer_snapshot', str(self.ok(box, 'screenshot')))

    def test_isolation_explicit_and_no_standby_or_fallback(self):
        self.setup_cli(backend='host-isolated')
        host = self.box()
        self.assertIn('host-isolated', str(self.ok(host, 'status')))
        self.ok(host, 'open', url='https://example.org/')
        self.ok(host, 'close')
        self.assertFalse(self.events('microvm'))
        for remote in (True, False):
            self.setup_cli(remote=remote, backend='microvm')
            box = self.box()
            self.assertIn('microvm', str(self.ok(box, 'status')))
            before = len(self.events('prepare'))
            self.mode('normal')
            self.ok(box, 'open', url='https://example.org/')
            self.assertIn('microvm', str(self.ok(box, 'status')))
            if remote:
                self.ok(box, 'snapshot')
            self.ok(box, 'close')
            self.mode('auth')
            self.bad(box, 'open', url='https://example.org/')
            self.assertEqual(len(self.events('prepare')), before + 2)
            self.assertEqual(self.events('microvm')[-6:], [
                ['microvm', action] for action in ('prepare', 'stream', 'close')] * 2)
            self.assertFalse(box.viewer_directive)

    def test_slow_ocr_times_out_without_releasing_the_card(self):
        self.setup_cli(remote=True)
        self.mode('ocr-slow')
        box = self.box()
        self.ok(box, 'open', url='https://example.org/')
        start = time.monotonic()
        with patch.object(card, '_OCR_TIMEOUT', .6):
            self.bad(box, 'snapshot')
        self.assertLess(time.monotonic() - start, 2)
        self.assertEqual(len(self.events('ocr')), 1)
        self.assertEqual(len(self.events('close')), 0)
        self.ok(box, 'screenshot')
        self.assertEqual(len(self.events('stream')), 1)

    def test_python_310_grammar_and_closed_scrubbed_object(self):
        for source in (__file__, card.__file__):
            ast.parse(Path(source).read_text(), feature_version=(3, 10))
        self.setup_cli()
        box = self.box()
        self.assertTrue(box.close())
        self.bad(box, 'open', url='https://example.org/')
        self.assertEqual(self.events(), [])

    def test_standalone_tesolo_computer_cli(self):
        solo_cli = self.home / 'tesolo-computer'
        solo_script = (
            '#!'+sys.executable+' -I\n'
            'import hashlib, os, sys\n'
            'assert "TEHARNESS_WORKSPACE_ID" not in os.environ\n'
            'assert os.environ.get("TESOLO_COMPUTER_SIGN_IN") == "0"\n'
            'scope = os.environ["TESOLO_WORKSPACE_ID"]\n'
            'assert scope.startswith("tesolo-")\n'
            'group, action, target = sys.argv[1:4]\n'
            'assert group == "computer"\n'
            'if action == "prepare":\n'
            '    print("[TESolo computer: " + hashlib.sha256(scope.encode()).hexdigest()[:32] + "]")\n'
            '    sys.exit(0)\n'
            'if action == "close":\n'
            '    sys.exit(0)\n'
            'sys.exit(1)\n'
        )
        solo_cli.write_text(solo_script)
        solo_cli.chmod(0o700)
        self.config.write_text(json.dumps({'command': [str(solo_cli)], 'ocr': False}))
        self.config.chmod(0o600)
        box = self.box()
        self.assertEqual(len(box.tools), 10)
        # Standalone CLI responds with [TESolo computer: ...] and receives TESOLO_* env vars.
        res = box.call('computer_status', {})
        self.assertFalse(res['isError'])

    def test_computer_form_tools_lifecycle_and_validation(self):
        form_cli = self.home / 'teharness'
        form_script = (
            '#!' + sys.executable + ' -I\n'
            'import hashlib, json, os, struct, sys, zlib\n'
            'assert os.environ.get("TEHARNESS_COMPUTER_SIGN_IN") == "0"\n'
            'assert os.environ.get("TEHARNESS_WORKSPACE_ID", "").startswith("tesolo-form-")\n'
            'group, sub, action, *rest = sys.argv[1:]\n'
            'assert group == "computer" and sub == "form"\n'
            'if action == "open":\n'
            '    cid = hashlib.sha256(rest[0].encode()).hexdigest()[:32]\n'
            '    print(json.dumps({"ok": True, "cardId": cid, "directive": f"[TEHarness computer: {cid}]"}))\n'
            'elif action == "inspect":\n'
            '    print(json.dumps({"ok": True, "fields": [{"id": "email", "type": "email"}]}))\n'
            'elif action == "fill":\n'
            '    steps = json.loads(rest[rest.index("--json") + 1])\n'
            '    print(json.dumps({"ok": True, "filled": len(steps)}))\n'
            'elif action == "navigate":\n'
            '    print(json.dumps({"ok": True, "url": rest[1]}))\n'
            'elif action == "screenshot":\n'
            '    out = rest[rest.index("--out") + 1]\n'
            '    def ch(t, b): return struct.pack(">I", len(b)) + t + b + struct.pack(">I", zlib.crc32(b, zlib.crc32(t)))\n'
            '    png = b"\\x89PNG\\r\\n\\x1a\\n" + ch(b"IHDR", struct.pack(">IIBBBBB", 2, 2, 8, 2, 0, 0, 0)) + ch(b"IDAT", zlib.compress(b"\\x00" + b"\\x00"*6 + b"\\x00" + b"\\x00"*6)) + ch(b"IEND", b"")\n'
            '    open(out, "wb").write(png)\n'
            '    print(json.dumps({"ok": True, "path": out}))\n'
            'elif action == "pdf":\n'
            '    out = rest[rest.index("--out") + 1]\n'
            '    open(out, "wb").write(b"%PDF-1.4\\n%stub\\n")\n'
            '    print(json.dumps({"ok": True, "path": out}))\n'
            'elif action == "close":\n'
            '    print(json.dumps({"ok": True, "closed": True}))\n'
            'else:\n'
            '    sys.exit(2)\n'
        )
        form_cli.write_text(form_script)
        form_cli.chmod(0o700)
        self.setup_cli()
        ft = card.ComputerFormTools(self.workspace, threading.Event())
        self.addCleanup(ft.close)
        self.assertEqual(len(ft.tools), 7)
        self.assertTrue(ft.call('computer_form_inspect', {})['isError'])
        opened = ft.call('computer_form_open', {'url': 'https://example.org/form'})
        self.assertFalse(opened['isError'], opened)
        self.assertNotIn('[TEHarness computer:', str(opened))
        insp = ft.call('computer_form_inspect', {})
        self.assertFalse(insp['isError'], insp)
        self.assertIn('email', str(insp))
        filled = ft.call('computer_form_fill', {'steps': [{'selector': '#email', 'value': 'a@example.org'}]})
        self.assertFalse(filled['isError'], filled)
        self.assertIn('"filled": 1', str(filled))
        bad_fill = ft.call('computer_form_fill', {'steps': [{'selector': '#x', 'value': 'javascript:alert(1)'}]})
        self.assertTrue(bad_fill['isError'])
        nav = ft.call('computer_form_navigate', {'url': 'https://example.org/next'})
        self.assertFalse(nav['isError'], nav)
        shot = ft.call('computer_form_screenshot', {})
        self.assertFalse(shot['isError'], shot)
        self.assertEqual(shot['content'][-1]['type'], 'image')
        pdf = ft.call('computer_form_pdf', {'filename': 'receipt'})
        self.assertFalse(pdf['isError'], pdf)
        meta = json.loads(pdf['content'][0]['text'])
        self.assertEqual(meta['path'], 'artifacts/computer-form/receipt.pdf')
        self.assertTrue((self.workspace / meta['path']).read_bytes().startswith(b'%PDF-'))
        closed = ft.call('computer_form_close', {})
        self.assertFalse(closed['isError'], closed)
        self.assertTrue(ft.call('computer_form_inspect', {})['isError'])


if __name__ == '__main__':
    unittest.main()
