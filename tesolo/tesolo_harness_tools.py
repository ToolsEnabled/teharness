"""Workspace-local TESolo Knowledge & Fleet connectors — 100% standalone-first.

Discovers standalone Knowledge and Fleet runtimes under $TESOLO_KNOWLEDGE_ROOT,
$TESOLO_FLEET_ROOT, or ~/.local/share/tesolo/toolkits/current/ with pure-Python
isolated workspace Knowledge initialization (zero TEHarness or Node required for
Knowledge). Falls back cleanly to a legacy TEHarness install only if present and
no standalone runtime is installed.
"""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys

# The bundled coordination-only interface can operate without agents. Its
# advertised tools and its dispatch permissions both use this exact set.
FLEET_TOOLS = (
    'task.submit', 'task.claim', 'task.start', 'task.heartbeat',
    'task.checkpoint', 'task.complete', 'task.fail', 'task.cancel',
    'task.get', 'task.list', 'memory.get', 'memory.set', 'memory.search',
    'ledger.read', 't_ledger.file', 't_ledger.progress', 't_ledger.complete',
    'capability.find',
)

_FLEET = r"""
const [lib,stateRoot,workspace,phase,tools] = process.argv.slice(1);
const fs = require('node:fs');
const fleetHost = require(lib + '/host-runtime.js');
const setup = require(lib + '/fleet-v2-setup.js');
const actor = 'local';
function checked(rebind=false) {
  const config = fleetHost.readHostConfig(stateRoot,{allowStandaloneRebind:rebind});
  const scope = config.fleetV2Scope;
  if (config.generation !== 4 || config.workers !== false || config.workspace !== workspace ||
      config.leadActor !== actor || !scope || scope.readAll || scope.writeRoots.length ||
      scope.readRoots.length !== 1 || scope.readRoots[0] !== workspace) throw Error('Unexpected workspace capability');
  return config;
}
if (phase === 'prepare') {
  if (!fs.existsSync(stateRoot)) {
    setup.setup({stateRoot,workspace,workers:false,actor,generation:4,readRoots:[workspace]});
  } else {
    const config=checked(true);
    if (config.installRoot !== fleetHost.INSTALL_ROOT || config.nodePath !== process.execPath)
      setup.rebind({stateRoot});
  }
  checked();
} else {
  fleetHost.serveHost(checked(),{actor,allowedToolNames:JSON.parse(tools)}).catch(() => { process.exitCode = 1; });
}
"""

_DOCUMENT_MAGIC = '# Knowledge living document v1\n\n'
_ENTRY_END = '\n<!-- /knowledge-entry -->\n\n'
_INITIAL_STAMP = '2026-01-01T00:00:00+00:00'


def _render_entry(entry: dict) -> str:
    meta = {'bytes': len(entry['text'].encode('utf-8'))}
    for k, v in entry.items():
        if k != 'text' and v is not None:
            meta[k] = v
    canonical = json.dumps(meta, sort_keys=True, separators=(',', ':'))
    ident = entry.get('id') or 'checkpoint'
    header = f"### {ident} — {entry['date']}"
    if entry.get('status'):
        header += f" — {entry['status']}"
    header += '\n'
    if entry.get('id'):
        header += f'<a id="{entry["id"].lower()}"></a>\n'
    return f'{header}<!-- knowledge-entry {canonical} -->\n{entry["text"]}{_ENTRY_END}'


def _render_document(entries: list[dict]) -> str:
    body = ''.join(_render_entry(e) for e in entries)
    return f'{_DOCUMENT_MAGIC}## CURRENT\n\n{body}## HISTORY\n\n'


def _init_standalone_knowledge(state: Path, env: dict[str, str], label: str = 'TESolo workspace') -> Path:
    """Initialize an isolated workspace Knowledge git repo & config in pure Python (zero TEHarness)."""
    cfg = state / 'config.json'
    repo = state / 'repo'
    origin = state / 'origin.git'
    if cfg.is_file() and (repo / '.git').exists():
        return cfg
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    git = shutil.which('git', path=env.get('PATH')) or shutil.which('git')
    if not git:
        raise RuntimeError('git is required for isolated Knowledge storage')

    def run_git(cwd: Path, *args: str):
        subprocess.run(
            [git, *args], cwd=str(cwd), env=env,
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE, check=True, timeout=15,
        )

    if not (repo / '.git').exists():
        run_git(state, 'init', '-b', 'main', str(repo))
    has_head = subprocess.run(
        [git, 'rev-parse', '--verify', '--quiet', 'HEAD'],
        cwd=str(repo), env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
    ).returncode == 0
    if not has_head:
        seed = {
            'INDEX.md': f'# {label} Knowledge\n\n- `getting-started` (active): Workspace orientation and isolated durable briefs\n',
            'MANIFEST.json': '{}\n',
            'rules/global.md': _render_document([]),
            'projects/getting-started/brief.md': _render_document([
                {
                    'id': 'D1', 'date': _INITIAL_STAMP, 'status': 'reviewed',
                    'kind': 'state', 'version': '1.0.0',
                    'text': f'Current state for {label} (projects/getting-started/brief.md): Isolated Knowledge repository initialized with durable project briefs and zero cross-workspace bleed.',
                },
                {
                    'id': 'D2', 'date': _INITIAL_STAMP, 'status': 'reviewed',
                    'text': '\n'.join([
                        f'# Getting Started — {label}',
                        '',
                        '## How to Use Knowledge Here',
                        '',
                        '- Orient with `project_list` and `project_brief` (`view: "orient"` or `section: "CURRENT"`).',
                        '- Record durable preferences, decisions, and milestones with `project_update`.',
                        '- Keep briefs concise with `set_state`, `supersede`, `retire`, and `project_reorganize`.',
                        '- Nothing in this Knowledge repository is shared outside this workspace.',
                    ]),
                },
            ]),
        }
        for rel, text in seed.items():
            target = repo / rel
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            if not target.exists():
                fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, 'w', encoding='utf-8') as f:
                    f.write(text)
        run_git(repo, 'add', '--', *seed.keys())
        run_git(
            repo, '-c', 'user.name=TESolo Workspace', '-c', 'user.email=workspace@localhost',
            'commit', '--only', '-m', 'Initial isolated workspace knowledge', '--', *seed.keys(),
        )
    has_origin = subprocess.run(
        [git, 'config', '--get', 'remote.origin.url'],
        cwd=str(repo), env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
    ).returncode == 0
    if not has_origin:
        if not origin.exists():
            run_git(state, 'init', '--bare', '-b', 'main', str(origin))
        run_git(repo, 'remote', 'add', 'origin', str(origin))
    has_ref = subprocess.run(
        [git, 'show-ref', '--verify', '--quiet', 'refs/heads/main'],
        cwd=str(origin), env=env, stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10,
    ).returncode == 0
    if not has_ref:
        run_git(repo, 'push', '-u', 'origin', 'main')
    payload = json.dumps({
        'repo': str(repo),
        'origin': str(origin),
        'sync': 'off',
        'interior': 'allow',
        'author_name': 'TESolo Workspace',
        'author_email': 'workspace@localhost',
    }, indent=2) + '\n'
    tmp = state / f'.config.{os.getpid()}.tmp'
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as f:
        f.write(payload)
    os.replace(tmp, cfg)
    return cfg


def _bundled_root() -> Path | None:
    return Path(__file__).resolve().parent.parent


def installation():
    """Bundled or installed TEHarness root (fallback when standalone toolkits are absent)."""
    if 'TESOLO_TEHARNESS_ROOT' in os.environ:
        custom = os.environ['TESOLO_TEHARNESS_ROOT'].strip()
        if not custom or custom.lower() in ('off', 'none', '0'):
            return None
        folders = [Path(custom)]
    else:
        share = Path.home() / '.local' / 'share'
        te_root = os.environ.get('TEHARNESS_ROOT', '').strip()
        bundled = _bundled_root()
        folders = [
            *([] if not te_root else [Path(te_root)]),
            *([] if bundled is None else [bundled]),
            *(share / app / 'current' for app in ('teharness', 'teharness-client')),
        ]
    for folder in folders:
        if folder.is_absolute() and (folder / 'server' / 'lib' / 'workspace-knowledge.mjs').is_file():
            return folder.resolve()
    return None


def knowledge_runtime(data_dir: Path | None = None) -> Path | None:
    """Resolve standalone Knowledge runtime (knowledge.py) before any legacy TEHarness fallback."""
    candidates: list[Path] = []
    custom = os.environ.get('TESOLO_KNOWLEDGE_ROOT', '').strip()
    if custom:
        candidates.append(Path(custom))
    if data_dir is not None:
        candidates.append(Path(data_dir) / 'toolkits' / 'current' / 'knowledge')
    xdg = Path(os.environ.get('XDG_DATA_HOME') or '')
    share = xdg if xdg.is_absolute() else Path.home() / '.local' / 'share'
    candidates.append(share / 'tesolo' / 'toolkits' / 'current' / 'knowledge')
    candidates.append(share / 'knowledge-mcp' / 'current')
    km_root = share / 'knowledge-mcp'
    if km_root.is_dir():
        for child in sorted(km_root.iterdir(), reverse=True):
            if child.is_dir() and (child / 'knowledge.py').is_file():
                candidates.append(child)
                break
    legacy = installation()
    if legacy is not None:
        candidates.append(legacy / 'server' / 'vendor' / 'knowledge')
    for folder in candidates:
        try:
            if folder.is_absolute() and (folder / 'knowledge.py').is_file():
                return folder.resolve()
        except OSError:
            continue
    return None


def fleet_runtime(data_dir: Path | None = None) -> Path | None:
    """Resolve standalone Fleet runtime before any legacy TEHarness fallback."""
    candidates: list[Path] = []
    custom = os.environ.get('TESOLO_FLEET_ROOT', '').strip()
    if custom:
        candidates.append(Path(custom))
    if data_dir is not None:
        candidates.append(Path(data_dir) / 'toolkits' / 'current' / 'fleet' / 'runtime')
        candidates.append(Path(data_dir) / 'toolkits' / 'current' / 'fleet')
    xdg = Path(os.environ.get('XDG_DATA_HOME') or '')
    share = xdg if xdg.is_absolute() else Path.home() / '.local' / 'share'
    candidates.append(share / 'tesolo' / 'toolkits' / 'current' / 'fleet' / 'runtime')
    candidates.append(share / 'tesolo' / 'fleet' / 'runtime')
    legacy = installation()
    if legacy is not None:
        candidates.append(legacy / 'server' / 'vendor' / 'fleet' / 'runtime')
    for folder in candidates:
        try:
            if folder.is_absolute() and (folder / 'src' / 'lib' / 'host-runtime.js').is_file():
                return folder.resolve()
        except OSError:
            continue
    return None


def node_path():
    custom = os.environ.get('TESOLO_NODE')
    names = [custom] if custom else [str(Path.home() / '.local' / 'bin' / 'node'), shutil.which('node')]
    for name in names:
        if name and Path(name).is_absolute() and Path(name).is_file() and os.access(name, os.X_OK):
            return Path(name).resolve()
    return None


def _overlap(a: Path, b: Path) -> bool:
    return a == b or a in b.parents or b in a.parents


def _child_argv() -> list[str]:
    archive = getattr(globals().get('__loader__'), 'archive', None)
    if archive:
        # __file__ inside a zipapp is a virtual member. Load this module
        # from the running archive without entering the interactive CLI.
        module = getattr(globals().get('__spec__'), 'name', None) or 'tesolo_harness_tools'
        launch = (
            "import runpy, sys\n"
            "sys.path.insert(0, sys.argv.pop(1))\n"
            "runpy.run_module(sys.argv.pop(1), run_name='__main__')\n"
        )
        return ['-I', '-B', '-c', launch, str(Path(archive).resolve()), module]
    return ['-I', '-B', str(Path(__file__).resolve())]


def specs(
    workspace: Path,
    data_dir: Path,
    *,
    knowledge_state_dir: Path | str | None = None,
    knowledge_config: Path | str | None = None,
) -> dict[str, dict]:
    """Return MCP stdio specifications for available standalone (or legacy) isolated connectors."""
    workspace, data_dir = Path(workspace).resolve(), Path(data_dir).resolve()
    if not workspace.is_dir() or workspace == workspace.parent:
        return {}
    excluded = {name.strip().casefold() for key in ('TESOLO_EXCLUDED_MCPS', 'TEHARNESS_EXCLUDED_MCPS')
                for name in os.environ.get(key, '').split(',')}
    out: dict[str, dict] = {}
    km = knowledge_runtime(data_dir)
    km_data_dir = Path(knowledge_state_dir).expanduser().resolve() if knowledge_state_dir else data_dir
    km_cfg = Path(knowledge_config).expanduser().resolve() if knowledge_config else None
    if km and shutil.which('git') and not _overlap(workspace, km) and 'knowledge' not in excluded:
        if km_cfg is not None and km_cfg.is_file() and not Path(knowledge_config).expanduser().is_symlink():
            out['knowledge'] = {
                'command': str(Path(sys.executable).absolute()),
                'args': [*_child_argv(), '--serve-config', str(workspace),
                         str(data_dir), str(km), str(km_cfg)],
                'env': {},
            }
        elif not _overlap(workspace, km_data_dir / 'harness-tools'):
            out['knowledge'] = {
                'command': str(Path(sys.executable).absolute()),
                'args': [*_child_argv(), '--serve', 'knowledge', str(workspace),
                         str(km_data_dir), str(km), ''],
                'env': {},
            }
    node = node_path()
    fleet = fleet_runtime(data_dir)
    if (fleet and node and not _overlap(workspace, fleet)
            and not _overlap(workspace, data_dir / 'harness-tools') and 'fleet' not in excluded):
        out['fleet'] = {
            'command': str(Path(sys.executable).absolute()),
            'args': [*_child_argv(), '--serve', 'fleet', str(workspace),
                     str(data_dir), str(fleet), str(node)],
            'env': {},
        }
    return out


def _private(path: Path) -> Path:
    path.mkdir(mode=0o700, exist_ok=True)
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or (hasattr(os, 'geteuid') and
            (info.st_uid != os.geteuid() or info.st_mode & 0o077))):
        raise RuntimeError('Private connector storage is required')
    return path


def _init_lock(path: Path):
    if path.is_symlink():
        raise ValueError('Invalid connector initialization lock')
    fd = os.open(path, os.O_RDWR | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0), 0o600)
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        os.close(fd)
        raise ValueError('Invalid connector initialization lock')
    return os.fdopen(fd, 'r+b')


def _lock(file):
    if os.name == 'nt':
        import msvcrt
        msvcrt.locking(file.fileno(), msvcrt.LK_LOCK, 1)
    else:
        import fcntl
        fcntl.flock(file, fcntl.LOCK_EX)


def _environment(root: Path, node: Path | None) -> dict[str, str]:
    home = _private(root / 'home')
    tmp = _private(root / 'tmp')
    env = {key: os.environ[key] for key in ('SystemRoot', 'WINDIR', 'COMSPEC') if key in os.environ}
    git = shutil.which('git')
    paths = [str(Path(sys.executable).parent)]
    if node is not None:
        paths.insert(0, str(node.parent))
    if git:
        paths.append(str(Path(git).resolve().parent))
    env.update({
        'HOME': str(home), 'USERPROFILE': str(home),
        'TMPDIR': str(tmp), 'TEMP': str(tmp), 'TMP': str(tmp),
        'XDG_CONFIG_HOME': str(home / '.config'), 'XDG_STATE_HOME': str(home / '.local' / 'state'),
        'XDG_DATA_HOME': str(home / '.local' / 'share'), 'XDG_CACHE_HOME': str(home / '.cache'),
        'PATH': os.pathsep.join(paths + [os.defpath]), 'LANG': 'C.UTF-8',
        'GIT_CONFIG_NOSYSTEM': '1', 'GIT_CONFIG_GLOBAL': os.devnull,
        'GIT_TERMINAL_PROMPT': '0', 'GIT_ALLOW_PROTOCOL': 'file',
        'GIT_CONFIG_COUNT': '1', 'GIT_CONFIG_KEY_0': 'core.hooksPath', 'GIT_CONFIG_VALUE_0': os.devnull,
        'PYTHONDONTWRITEBYTECODE': '1',
    })
    return env


def _serve(name: str, workspace: Path, data_dir: Path, runtime_dir: Path, node_arg: str):
    os.umask(0o077)
    if name not in ('fleet', 'knowledge') or not workspace.is_dir():
        raise ValueError('Unknown connector or unavailable workspace')
    node = Path(node_arg) if node_arg else None
    paths_to_check = [workspace, data_dir, runtime_dir] + ([node] if node is not None else [])
    if any(not p.is_absolute() or p.resolve() != p for p in paths_to_check):
        raise ValueError('Connector directories have changed')
    data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    base = _private(data_dir / 'harness-tools')
    key = hashlib.sha256(os.fsencode(os.path.normcase(str(workspace)))).hexdigest()
    root = _private(base / key)
    state = root / name
    os.chdir(root)
    env = _environment(root, node)
    with _init_lock(root / (name + '.init.lock')) as lock:
        _lock(lock)
        if state.is_symlink() or (state.exists() and state.resolve() != state):
            raise ValueError('Invalid connector storage')
        if name == 'fleet':
            if node is None:
                raise ValueError('Node runtime is required for Fleet connector')
            if _overlap(workspace, runtime_dir) or _overlap(workspace, state):
                raise ValueError('Fleet needs a distinct workspace and state folder')
            args = [str(node), '-e', _FLEET, str(runtime_dir / 'src' / 'lib'), str(state), str(workspace)]
            subprocess.run([*args, 'prepare'], env=env, stdin=subprocess.DEVNULL,
                           stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, check=True, timeout=15)
            serve = [*args, 'serve', json.dumps(FLEET_TOOLS)]
        else:
            cfg = state / 'config.json'
            for p in (cfg, state / 'repo', state / 'repo' / '.git', state / 'origin.git'):
                if p.is_symlink() or p.resolve() != p:
                    raise ValueError('Invalid Knowledge storage')
            _init_standalone_knowledge(state, env)
            config = json.loads(cfg.read_text(encoding='utf-8'))
            if (config.get('sync') != 'off' or config.get('repo') != str(state / 'repo') or
                    config.get('origin') != str(state / 'origin.git')):
                raise ValueError('Knowledge must be local to this workspace')
            env.update(
                TESOLO_KNOWLEDGE_CONFIG=str(cfg), TESOLO_KNOWLEDGE_ISOLATED='1',
                TEHARNESS_KNOWLEDGE_CONFIG=str(cfg), TEHARNESS_KNOWLEDGE_ISOLATED='1',
            )
            serve = [sys.executable, '-I', '-B', str(runtime_dir / 'knowledge.py'),
                     '--config', str(cfg), '--owner-launch', '--actor', 'tesolo']
    if sys.platform != "win32":
        os.execve(serve[0], serve, env)
    raise SystemExit(subprocess.call(serve, env=env))


def _serve_shared_knowledge(workspace: Path, data_dir: Path, runtime_dir: Path, cfg_path: Path):
    os.umask(0o077)
    if not workspace.is_dir():
        raise ValueError('Unavailable workspace')
    if any(not p.is_absolute() or p.resolve() != p for p in (workspace, data_dir, runtime_dir, cfg_path)):
        raise ValueError('Connector directories have changed')
    if not cfg_path.is_file() or cfg_path.is_symlink():
        raise ValueError('Shared Knowledge configuration is unavailable')
    data_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    base = _private(data_dir / 'harness-tools')
    key = hashlib.sha256(os.fsencode(os.path.normcase(str(workspace)))).hexdigest()
    root = _private(base / key)
    os.chdir(root)
    env = _environment(root, None)
    env.update(
        TESOLO_KNOWLEDGE_CONFIG=str(cfg_path),
        TEHARNESS_KNOWLEDGE_CONFIG=str(cfg_path),
    )
    serve = [sys.executable, '-I', '-B', str(runtime_dir / 'knowledge.py'),
             '--config', str(cfg_path), '--owner-launch', '--actor', 'tesolo']
    if sys.platform != "win32":
        os.execve(serve[0], serve, env)
    raise SystemExit(subprocess.call(serve, env=env))


if __name__ == '__main__':
    if len(sys.argv) == 6 and sys.argv[1] == '--serve-config':
        _serve_shared_knowledge(Path(sys.argv[2]), Path(sys.argv[3]), Path(sys.argv[4]), Path(sys.argv[5]))
    elif len(sys.argv) == 7 and sys.argv[1] == '--serve':
        _serve(sys.argv[2], Path(sys.argv[3]), Path(sys.argv[4]), Path(sys.argv[5]), sys.argv[6])
    else:
        raise SystemExit('Use this module through TESolo.')
