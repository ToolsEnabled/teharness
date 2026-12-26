"""Offline integration coverage for the installed stock connectors."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

import tesolo_harness_tools as host


class Peer:
    def __init__(self, spec, cwd):
        self.number = 0
        self.process = subprocess.Popen(
            [spec['command'], *spec['args']], cwd=cwd, env={**os.environ, **spec['env']},
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )

    def __enter__(self):
        self.rpc('initialize', {'protocolVersion':'2025-03-26','capabilities':{},'clientInfo':{'name':'fixture','version':'1'}})
        self.send({'method':'notifications/initialized','params':{}})
        return self

    def send(self, body):
        self.process.stdin.write(json.dumps({'jsonrpc':'2.0', **body})+'\n')
        self.process.stdin.flush()

    def rpc(self, method, params):
        self.number += 1
        self.send({'id':self.number,'method':method,'params':params})
        for raw in self.process.stdout:
            row = json.loads(raw)
            if row.get('id') != self.number:
                continue
            if 'error' in row:
                raise AssertionError(str(row['error'])[:340])
            return row['result']
        raise AssertionError('Peer stopped: '+self.process.stderr.read()[-1100:])

    def tools(self):
        return [item['name'] for item in self.rpc('tools/list', {})['tools']]

    def call(self, method, **kwargs):
        result = self.rpc('tools/call', {'name':method, 'arguments':kwargs})
        if result.get('isError'):
            raise AssertionError(str(result.get('content'))[:320])
        return json.dumps(result)

    def __exit__(self, *args):
        self.process.stdin.close()
        self.process.wait(timeout=8)
        self.process.stdout.close()
        self.process.stderr.close()


class AdapterTests(unittest.TestCase):
    def test_workspace_stores(self):
        # The installed host intentionally refuses workspaces inside account dot folders.
        # Some profile launchers put TMPDIR in their own private cache.
        temp = tempfile.TemporaryDirectory(prefix='isolated-connectors-',dir='/tmp' if os.name=='posix' else None)
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        a, b, data = root / 'folder A', root / 'folder B', root / 'data'
        a.mkdir()
        b.mkdir()
        first = host.specs(a, data)
        other = host.specs(b, data)
        self.assertEqual(set(first), {'fleet','knowledge'})
        self.assertFalse(data.exists())
        with Peer(first['knowledge'], a) as client:
            tools = client.tools()
            self.assertIn('project_list', tools)
            self.assertIn('project_update', tools)
            self.assertIn('getting-started', client.call('project_list'))
            print('Stock Knowledge read passed.', len(tools), 'tools', flush=True)
        marker = 'example-entry'
        with Peer(first['fleet'], a) as client:
            tools = client.tools()
            print('Fleet advertised', tools, flush=True)
            self.assertEqual(set(tools), set(host.FLEET_TOOLS))
            self.assertIn('task', client.call('task.list').lower())
            client.call('memory.set',namespace='fixture',key='example',value=marker)
            self.assertIn(marker,client.call('memory.get',namespace='fixture',key='example'))
        with Peer(first['fleet'], a) as client:
            self.assertIn(marker,client.call('memory.get',namespace='fixture',key='example'))
        with Peer(other['fleet'], b) as client:
            self.assertNotIn(marker,client.call('memory.search',query=marker))
        with Peer(other['knowledge'], b) as client:
            self.assertIn('getting-started',client.call('project_list'))
        self.assertEqual(len(list(data.glob('harness-tools/*/knowledge/config.json'))),2)
        self.assertEqual(len(list(data.glob('harness-tools/*/fleet/host-mode.json'))),2)
        for cfg in data.glob('harness-tools/*/knowledge/config.json'):
            row=json.loads(cfg.read_text())
            self.assertEqual(row['sync'],'off')
            self.assertEqual(row['origin'],str(cfg.parent/'origin.git'))
        for cfg in data.glob('harness-tools/*/fleet/host-mode.json'):
            row=json.loads(cfg.read_text())
            self.assertFalse(row['workers'])
            self.assertEqual(row['fleetV2Scope']['writeRoots'],[])
            self.assertEqual(row['fleetV2Scope']['readRoots'],[row['workspace']])
        self.assertEqual(list(a.iterdir()),[])
        self.assertEqual(list(b.iterdir()),[])
        self.assertEqual(set(root.iterdir()),{a,b,data})
        print('Fleet local memory persisted, sibling workspace isolated, no project writes.',flush=True)


class StandaloneDiscoveryTests(unittest.TestCase):
    def test_zero_teharness_returns_empty_cleanly(self):
        from unittest.mock import patch
        temp = tempfile.TemporaryDirectory(prefix='solo-empty-', dir='/tmp' if os.name == 'posix' else None)
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        ws, data = root / 'ws', root / 'data'
        ws.mkdir()
        env = {'HOME': str(root), 'XDG_DATA_HOME': str(root / 'share'), 'PATH': os.environ.get('PATH', '/usr/bin:/bin')}
        with patch.dict(os.environ, env, clear=True), patch.object(host, '_bundled_root', return_value=None):
            self.assertIsNone(host.installation())
            self.assertIsNone(host.knowledge_runtime(data))
            self.assertIsNone(host.fleet_runtime(data))
            self.assertEqual(host.specs(ws, data), {})

    def test_standalone_toolkits_discovery_and_pure_python_knowledge_init(self):
        from unittest.mock import patch
        temp = tempfile.TemporaryDirectory(prefix='solo-tk-', dir='/tmp' if os.name == 'posix' else None)
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        ws, data = root / 'ws', root / 'data'
        ws.mkdir()
        km = data / 'toolkits' / 'current' / 'knowledge'
        km.mkdir(parents=True)
        (km / 'knowledge.py').write_text('# standalone stub\n')
        fl = data / 'toolkits' / 'current' / 'fleet' / 'runtime' / 'src' / 'lib'
        fl.mkdir(parents=True)
        (fl / 'host-runtime.js').write_text('// standalone stub\n')
        env = {'HOME': str(root), 'XDG_DATA_HOME': str(root / 'share'), 'PATH': os.environ.get('PATH', '/usr/bin:/bin')}
        with patch.dict(os.environ, env, clear=True), patch.object(host, '_bundled_root', return_value=None):
            self.assertIsNone(host.installation())
            self.assertEqual(host.knowledge_runtime(data), km.resolve())
            self.assertEqual(host.fleet_runtime(data), (data / 'toolkits' / 'current' / 'fleet' / 'runtime').resolve())
            found = host.specs(ws, data)
            self.assertIn('knowledge', found)
            if host.node_path():
                self.assertIn('fleet', found)
        # Pure-Python Knowledge repo bootstrap (zero TEHarness, zero Node.js!)
        state = root / 'kb-state'
        envroot = root / 'envroot'
        envroot.mkdir(mode=0o700)
        cfg = host._init_standalone_knowledge(state, host._environment(envroot, None))
        self.assertTrue(cfg.is_file())
        parsed = json.loads(cfg.read_text(encoding='utf-8'))
        self.assertEqual(parsed['sync'], 'off')
        self.assertEqual(parsed['repo'], str(state / 'repo'))
        self.assertEqual(parsed['origin'], str(state / 'origin.git'))
        self.assertTrue((state / 'repo' / 'projects' / 'getting-started' / 'brief.md').is_file())


if __name__ == '__main__':
    unittest.main()

