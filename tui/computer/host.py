"""Start and own a private Linux display for one interactive browser handoff."""
import argparse
from contextlib import nullcontext
try:
    import fcntl
except ImportError:
    fcntl = None
import hashlib
import json
import os
import re
try:
    import pwd
except ImportError:
    pwd = None
import secrets
import socket
import shutil
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

os.umask(0o077)
if sys.platform.startswith('linux'):
    strict_runtime = os.environ.get('TEHARNESS_STRICT_RUNTIME_DIR') == '1'
    if not strict_runtime:
        if not os.environ.get('XDG_RUNTIME_DIR') or not (Path(os.environ['XDG_RUNTIME_DIR']) / 'bus').is_socket():
            os.environ['XDG_RUNTIME_DIR'] = '/run/user/' + str(os.getuid())
    elif not os.environ.get('XDG_RUNTIME_DIR'):
        raise RuntimeError('XDG_RUNTIME_DIR is required when TEHARNESS_STRICT_RUNTIME_DIR=1')
    if not os.environ.get('DBUS_SESSION_BUS_ADDRESS'):
        os.environ['DBUS_SESSION_BUS_ADDRESS'] = 'unix:path=' + os.environ['XDG_RUNTIME_DIR'] + '/bus'
else:
    if not os.environ.get('XDG_RUNTIME_DIR'):
        suffix = str(os.getuid()) if hasattr(os, 'getuid') else re.sub(
            r'[^A-Za-z0-9._-]', '_', os.environ.get('USERNAME') or os.environ.get('USER') or 'user'
        )
        os.environ['XDG_RUNTIME_DIR'] = str(Path(tempfile.gettempdir()) / f'teharness-runtime-{suffix}')
HERE = Path(__file__).resolve().parent
BASE = Path(os.environ['XDG_RUNTIME_DIR']) / 'teharness-computer'


def _lock_ex(lock_file):
    if fcntl is not None:
        fcntl.flock(lock_file, fcntl.LOCK_EX)
        return
    try:
        import msvcrt
        msvcrt.locking(lock_file.fileno(), msvcrt.LK_LOCK, 1)
    except Exception:
        pass


def card_browser_env(env):
    """Environment for the card's Chromium: no desktop portals, no inherited host or accessibility bus.

    Computer Cards run only isolated Chromium inside the private display (global D152); the browser
    stays on dbus-run-session's private bus so dialogs and notifications never reach the host desktop.
    """
    browser_env = dict(env)
    browser_env['GTK_USE_PORTAL'] = '0'
    browser_env['GIO_USE_PORTALS'] = '0'
    browser_env['GDK_DEBUG'] = 'no-portals'
    for key in ('DBUS_STARTER_ADDRESS', 'DBUS_STARTER_BUS_TYPE', 'AT_SPI_BUS_ADDRESS'):
        browser_env.pop(key, None)
    return browser_env


def xauth_path(session):
    # Snap/AppArmor X11 profiles (<abstractions/X> and snapd's x11 interface) allow
    # `owner /run/user/[0-9]*/xauth_* r`, whereas nested subdirs under /run/user/<uid>/
    # trigger AppArmor DENIED for confined (snap) browsers.
    return BASE.parent / ('xauth_teharness_' + session)


def stable_host_script(script_path=None):
    resolved = Path(script_path or __file__).resolve()
    parts = resolved.parts
    try:
        rel_idx = len(parts) - 1 - parts[::-1].index('releases')
    except ValueError:
        return str(resolved)
    if rel_idx + 2 < len(parts):
        current = Path(*parts[:rel_idx]) / 'current' / Path(*parts[rel_idx + 2:])
        try:
            if current.exists() and current.resolve() == resolved:
                return str(current)
        except OSError:
            pass
    return str(resolved)


def wait_for(check, process, timeout=25):
    until = time.monotonic() + timeout
    while time.monotonic() < until:
        if process.poll() is not None:
            raise RuntimeError('Computer process exited before becoming ready')
        if check():
            return
        time.sleep(.15)
    raise RuntimeError('Timed out waiting for computer')


SHARED_PROFILE_KEY = '\0shared-browser-profile'
# Not copied when a profile is seeded: caches rebuild themselves, and lock files belong to a running browser.
PROFILE_COPY_SKIP = {'Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'DawnCache',
                     'DawnGraphiteCache', 'DawnWebGPUCache', 'GraphiteDawnCache', 'Crashpad', 'Crash Reports', 'lockfile'}
COOKIE_DBS = ('Default/Network/Cookies', 'Default/Cookies')
PROFILE_DBS = COOKIE_DBS + ('Default/Login Data', 'Default/Web Data', 'Default/History')


def sign_in_profile_root():
    return Path(os.environ.get('XDG_DATA_HOME') or Path.home()/'.local/share') / 'teharness/sign-in'


def chromium_profile_for(workspace, url=None):
    """The workspace's one saved browser profile, shared by every site (owner, 2026-12-16). A sign-in made in one card
    is present in every later card, and sessions and caches stay on disk across cards and restarts. url is accepted
    for existing callers and does not change the profile."""
    return sign_in_profile_root() / hashlib.sha256((workspace + SHARED_PROFILE_KEY).encode()).hexdigest()


def legacy_site_profile(workspace, site_host):
    """The per-site profile used before 2026-12-17 (workspace + host)."""
    return sign_in_profile_root() / hashlib.sha256((workspace + '\0' + site_host).encode()).hexdigest()


def profile_in_use(profile):
    """True when a running Chromium holds this profile (its SingletonLock names a live process)."""
    try:
        target = os.readlink(Path(profile) / 'SingletonLock')
    except OSError:
        return False
    return _pid_alive(target.rsplit('-', 1)[-1])


def _copy_profile(src, dest):
    """Copy a Chromium profile into a new folder dest, leaving out caches and lock files. Databases are copied with
    SQLite's online backup when possible, so a copy of a profile that is open is still consistent. src is only read."""
    import sqlite3
    src, dest = Path(src), Path(dest)
    tmp = dest.with_name(dest.name + '.seed-' + secrets.token_hex(4))

    def skip(_directory, names):
        return {n for n in names if n in PROFILE_COPY_SKIP or n.startswith('Singleton')
                or n.endswith(('-journal', '-wal', '-shm'))}

    shutil.copytree(src, tmp, ignore=skip, symlinks=True)
    for rel in PROFILE_DBS:
        source_db, copy_db = src / rel, tmp / rel
        if not source_db.is_file():
            continue
        backup = copy_db.with_name(copy_db.name + '.backup')
        try:
            with sqlite3.connect('file:' + str(source_db) + '?mode=ro', uri=True, timeout=2) as a, \
                    sqlite3.connect(str(backup)) as b:
                a.backup(b)
            os.replace(backup, copy_db)
        except sqlite3.Error:
            backup.unlink(missing_ok=True)  # the plain file copy made by copytree stays in place
    os.chmod(tmp, 0o700)
    os.replace(tmp, dest)


def ensure_browser_profile(profile, workspace):
    """Create a card's browser profile on first use and return it. The shared workspace profile starts as a copy of
    the workspace's Google profile from before 2026-12-17; a card that has to run beside a card holding the shared
    profile starts as a copy of the shared profile, so it is signed in too. Sources are only read; nothing is moved or
    removed."""
    profile = Path(profile)
    if profile.exists():
        return profile
    shared = chromium_profile_for(workspace)
    source = shared if profile != shared and shared.is_dir() else legacy_site_profile(workspace, 'accounts.google.com')
    profile.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if source.is_dir() and source != profile:
        try:
            _copy_profile(source, profile)
        except (OSError, shutil.Error):
            pass
    profile.mkdir(parents=True, exist_ok=True, mode=0o700)
    return profile


def merge_cookies_back(profile, workspace):
    """After a card ran on its own copy of the shared profile, carry its newer cookies into the shared profile, so a
    sign-in made there is kept. Skipped while either profile is open in a browser. Returns the rows written."""
    import sqlite3
    profile, shared = Path(profile), chromium_profile_for(workspace)
    if (profile == shared or not profile.name.startswith(shared.name + '-') or not shared.is_dir()
            or profile_in_use(shared) or profile_in_use(profile)):
        return 0
    written = 0
    for rel in COOKIE_DBS:
        card_db, shared_db = profile / rel, shared / rel
        if not (card_db.is_file() and shared_db.is_file()):
            continue
        with sqlite3.connect(str(shared_db), timeout=2) as db:
            db.execute('ATTACH DATABASE ? AS card', (str(card_db),))
            cols = [r[1] for r in db.execute('PRAGMA main.table_info(cookies)')]
            if not cols or cols != [r[1] for r in db.execute('PRAGMA card.table_info(cookies)')]:
                continue
            stamp = 'last_update_utc' if 'last_update_utc' in cols else 'creation_utc'
            keys = [c for c in ('host_key', 'top_frame_site_key', 'name', 'path') if c in cols]
            same = ' AND '.join(f'm."{k}" = c."{k}"' for k in keys)
            names = ', '.join(f'"{c}"' for c in cols)
            picked = ', '.join(f'c."{c}"' for c in cols)
            cur = db.execute(f'INSERT OR REPLACE INTO main.cookies ({names}) SELECT {picked} FROM card.cookies c '
                             f'WHERE NOT EXISTS (SELECT 1 FROM main.cookies m WHERE {same} AND m."{stamp}" >= c."{stamp}")')
            written += max(cur.rowcount, 0)
            db.commit()
    return written


def profile_held_by_live_card(workspace, profile, except_hosts=()):
    """True when an open managed card of this workspace runs on profile, other than cards for except_hosts."""
    want = Path(profile).resolve()
    for candidate in BASE.glob('[0-9a-f]' * 32):
        try:
            if (candidate / 'closed').exists() or (candidate / 'browser-exited').exists():
                continue
            old = json.loads((candidate / 'request.json').read_text())
            if old.get('workspace') != workspace or not (old.get('assisted') or old.get('form')):
                continue
            if old.get('backend') == 'microvm':  # MicroVM cards use the saved browser VM, not a host profile
                continue
            if urlsplit(old['url']).netloc in except_hosts:
                continue
            if Path(old.get('chromeProfileDir') or chromium_profile_for(workspace, old['url'])).resolve() == want:
                return True
        except (OSError, ValueError, KeyError):
            continue
    return False


def close_session(session):
    runtime = BASE / session
    if not runtime.is_dir():
        return
    with (runtime / 'launch.lock').open('a') as lock:
        _lock_ex(lock)
        (runtime / 'closed').touch(mode=0o600)
        for sock_name in ('sign-in.sock', 'form.sock'):
            if (runtime / sock_name).is_socket():
                # Let Chromium flush its private persistent profile before
                # systemd shuts down its X server and the rest of the unit.
                try:
                    with socket.socket(socket.AF_UNIX) as connection:
                        connection.settimeout(3)
                        connection.connect(str(runtime / sock_name))
                        connection.sendall(b'{"action":"close"}\n')
                        connection.recv(256)
                    deadline = time.monotonic() + 5
                    while not (runtime / 'browser-exited').exists() and time.monotonic() < deadline:
                        time.sleep(.05)
                except OSError:
                    pass
        pid_file = runtime / 'pid'
        req_backend = 'host-isolated'
        try:
            req_backend = json.loads((runtime / 'request.json').read_text()).get('backend') or 'host-isolated'
        except Exception:
            pass
        if pid_file.is_file():
            try:
                target_pid = int(pid_file.read_text().strip())
                for killer in (lambda s: os.killpg(target_pid, s), lambda s: os.kill(target_pid, s)):
                    try:
                        killer(signal.SIGTERM)
                    except (ProcessLookupError, PermissionError, OSError):
                        pass
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline:
                    try:
                        os.kill(target_pid, 0)
                        time.sleep(.05)
                    except ProcessLookupError:
                        break
                for killer in (lambda s: os.killpg(target_pid, s), lambda s: os.kill(target_pid, s)):
                    try:
                        killer(signal.SIGKILL)
                    except (ProcessLookupError, PermissionError, OSError):
                        pass
            except (OSError, ValueError):
                pass
            pid_file.unlink(missing_ok=True)
        if req_backend == 'microvm':
            if (BASE.parent / 'bus').is_socket() and shutil.which('systemctl'):
                unit = 'teharness-computer-' + session
                manager = dict(os.environ, DBUS_SESSION_BUS_ADDRESS='unix:path=' + str(BASE.parent/'bus'))
                subprocess.run(['systemctl', '--user', 'stop', unit], capture_output=True, env=manager)
            for stale_name in ('rfb', 'ready', 'form.sock', 'form.pid'):
                (runtime / stale_name).unlink(missing_ok=True)
        elif not pid_file.is_file() and (runtime / 'rfb').is_socket() and (BASE.parent / 'bus').is_socket():
            unit = 'teharness-computer-' + session
            manager = dict(os.environ, DBUS_SESSION_BUS_ADDRESS='unix:path=' + str(BASE.parent/'bus'))
            stopped = subprocess.run(['systemctl', '--user', 'stop', unit], capture_output=True, env=manager)
            if stopped.returncode:
                # A graceful browser exit can finish and collect its unit before this call.
                inactive = subprocess.run(['systemctl', '--user', 'is-active', unit], capture_output=True,
                                          text=True, env=manager).stdout.strip()
                if not (runtime / 'browser-exited').exists() or inactive not in ('inactive', 'failed', 'unknown'):
                    stopped.check_returncode()
        xauth_path(session).unlink(missing_ok=True)
        for base_dir in (Path.home()/'.local/share/teharness/browser-profile',):
            staged = base_dir / ('card-' + session)
            if staged.is_dir():
                shutil.rmtree(staged, ignore_errors=True)


def start(session, url, profile, assisted=False, profile_dir=None, form=False, chrome_profile_dir=None):
    runtime = BASE / session
    twin = os.environ.get('TEHARNESS_XVNC') or shutil.which('Xtigervnc')
    if not twin:
        installed = Path.home()/'.local/lib/teharness-computer/Xtigervnc'
        if os.access(installed, os.X_OK):
            twin = str(installed)
    if not twin:
        raise RuntimeError('Install tigervnc-standalone-server or set TEHARNESS_XVNC')
    for binary in ('xfwm4', 'xfce4-panel', 'xfsettingsd', 'xauth', 'xdpyinfo', 'xprop', 'wmctrl', 'xhost', 'xsetroot', 'socat'):
        if not shutil.which(binary):
            raise RuntimeError('Missing executable ' + binary)
    auth = xauth_path(session)
    auth_created = False
    try:
        auth.unlink(missing_ok=True)
        fd = os.open(auth, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, 'O_NOFOLLOW', 0), 0o600)
        os.close(fd)
        auth_created = True
    except OSError:
        auth = runtime / 'Xauthority'
        auth.touch(mode=0o600)
    try:
        _start_with_auth(session, runtime, twin, auth, url, profile, assisted, profile_dir, form, chrome_profile_dir)
    finally:
        if auth_created:
            auth.unlink(missing_ok=True)


def _start_with_auth(session, runtime, twin, auth, url, profile, assisted, profile_dir, form, chrome_profile_dir):
    with (BASE / 'display.lock').open('a') as lock:
        _lock_ex(lock)
        number = next(n for n in range(101, 251) if not Path('/tmp/.X11-unix/X'+str(n)).exists() and not Path('/tmp/.X'+str(n)+'-lock').exists())
        display = ':' + str(number)
        subprocess.run(['xauth','-q','-f',str(auth)],input=f'add {display} . {secrets.token_hex(16)}\n',text=True,check=True)
        env = dict(os.environ, DISPLAY=display, XAUTHORITY=str(auth), GDK_BACKEND='x11',
                   MOZ_ENABLE_WAYLAND='0', XDG_CONFIG_HOME=str(runtime/'config'),
                   XDG_CURRENT_DESKTOP='XFCE', XDG_SESSION_TYPE='x11')
        for key in ('WAYLAND_DISPLAY','SESSION_MANAGER','MOZ_MARIONETTE','MOZ_HEADLESS','MOZ_REMOTE_SETTINGS_DEVTOOLS'):
            env.pop(key,None)
        def launch(*args):
            return subprocess.Popen(args,env=env,stdin=subprocess.DEVNULL)
        def xread(*args):
            return subprocess.run(args,env=env,capture_output=True,timeout=3)
        xserver = launch(twin,display,'-auth',str(auth),'-nolisten','tcp','-rfbport','-1',
                         '-rfbunixpath',str(runtime/'rfb'),'-rfbunixmode','0600',
                         '-SecurityTypes','None','-geometry','1440x900','-depth','24','-desktop','TEHarness Computer')
        wait_for(lambda:xread('xdpyinfo').returncode == 0,xserver)
    helper_procs = [xserver]
    config = runtime/'config/xfce4/xfconf/xfce-perchannel-xml'
    shutil.copytree(HERE/'theme', config, dirs_exist_ok=True)
    helper_procs.append(launch('xfsettingsd','--no-daemon'))
    wm = launch('xfwm4','--compositor=off')
    helper_procs.append(wm)
    wait_for(lambda:b'window id #' in xread('xprop','-root','_NET_SUPPORTING_WM_CHECK').stdout,wm)
    helper_procs.append(launch('xfce4-panel'))
    xread('xsetroot','-solid','#142230')

    # All Computer Card sessions use isolated Chromium inside the private Xvfb display.
    is_chrome = True
    staged_profile = None
    workspace = os.environ.get('TEHARNESS_WORKSPACE_ID', 'local')
    if chrome_profile_dir:
        browser_profile = Path(chrome_profile_dir)
    elif profile_dir:
        src = Path(profile_dir)
        if not src.is_dir():
            raise RuntimeError('Exported browser profile is unavailable')
        browser_profile = chromium_profile_for(workspace, url)
    else:
        browser_profile = chromium_profile_for(workspace, url)
    ensure_browser_profile(browser_profile, workspace)
    local_user = pwd.getpwuid(os.getuid()).pw_name if (pwd is not None and hasattr(os, 'getuid')) else (os.environ.get('USER') or os.environ.get('USERNAME') or 'user')
    subprocess.run(['xhost','+SI:localuser:'+local_user],env=env,check=True,stdout=subprocess.DEVNULL)
    browser_env = card_browser_env(env)
    sock_name = 'form.sock' if form else 'sign-in.sock'
    pid_name = 'form.pid' if form else 'sign-in.pid'
    node = os.environ.get('TEHARNESS_COMPUTER_NODE') or shutil.which('node')
    if not node:
        raise RuntimeError('Node is required for the managed browser')
    script_name = 'form-card.mjs' if form else 'sign-in-card.mjs'
    command = [node, str(HERE/script_name), str(runtime), str(browser_profile)]
    try:
        browser = subprocess.Popen(command, env=browser_env, stdin=subprocess.DEVNULL)
        # A profile-in-use dialog is not a prepared browser page.
        win_id = None
        def mapped():
            nonlocal win_id
            for row in xread('wmctrl','-lp').stdout.decode(errors='replace').splitlines():
                col=row.split(None,4)
                if len(col) != 5:
                    continue
                is_page = (runtime/sock_name).is_socket()
                if is_page and ((runtime/pid_name).is_file() and col[2] == (runtime/pid_name).read_text().strip()):
                    win_id = col[0]
                    return True
            return False
        wait_for(mapped,browser,45)
        if win_id:
            xread('wmctrl','-i','-r',win_id,'-b','add,maximized_vert,maximized_horz')
        (runtime/'ready').write_text(display+'\n')
        try:
            max_life = int(os.environ.get('TEHARNESS_COMPUTER_MAX_LIFETIME_SEC', '21600'))
        except ValueError:
            max_life = 21600
        if max_life > 0:
            try:
                browser.wait(timeout=max_life)
            except subprocess.TimeoutExpired:
                for sname in ('form.sock', 'sign-in.sock'):
                    if (runtime / sname).is_socket():
                        try:
                            with socket.socket(socket.AF_UNIX) as conn:
                                conn.settimeout(3)
                                conn.connect(str(runtime / sname))
                                conn.sendall(b'{"action":"close"}\n')
                                conn.recv(256)
                        except OSError:
                            pass
                _terminate_proc(browser, grace=3.0)
        else:
            browser.wait()
        if is_chrome:
            (runtime/'closed').touch(mode=0o600)
    finally:
        _terminate_proc(browser, grace=2.0)
        for proc in reversed(helper_procs):
            _terminate_proc(proc, grace=1.5)
        if is_chrome:
            try:
                merge_cookies_back(browser_profile, workspace)
            except Exception:
                pass
        for stale_sock in ('rfb', 'sign-in.sock', 'form.sock'):
            (runtime / stale_sock).unlink(missing_ok=True)
        if staged_profile:
            shutil.rmtree(staged_profile, ignore_errors=True)


def prepare(url, profile, profile_dir=None, form=False, from_card=None, backend='host-isolated', state_dir=None):
    try:
        prune_stale_sessions()
    except Exception:
        pass
    parsed = urlsplit(url)
    if (parsed.scheme != 'https' or not parsed.hostname or parsed.username is not None
            or parsed.password is not None or any(ord(char) < 32 for char in url)):
        raise ValueError('Provide an HTTPS page URL without credentials')
    workspace = os.environ.get('TEHARNESS_WORKSPACE_ID', 'local')
    if form:
        chrome_profile_dir = None
        if from_card:
            if not re.fullmatch('[a-f0-9]{32}', from_card):
                raise ValueError('Invalid source computer card ID')
            src_dir = BASE / from_card
            src_req_path = src_dir / 'request.json'
            if not src_req_path.is_file():
                raise ValueError('Source computer card is unavailable')
            src_req = json.loads(src_req_path.read_text())
            if src_req.get('workspace') != workspace:
                raise ValueError('Source computer card belongs to another workspace')
            if not (src_req.get('assisted') or src_req.get('form')):
                raise ValueError('Source computer card does not have a managed browser profile')
            # When inheriting a live host-isolated sign-in card, promote its running
            # Chromium session one-way from sign-in.sock to form.sock in place so
            # session-only cookies (e.g. CAS/SAML SSO tickets) survive without restart
            # or exporting cookies outside Chromium.
            if (backend == 'host-isolated' and src_req.get('assisted') is True
                    and (src_req.get('backend') or 'host-isolated') == 'host-isolated'
                    and not (src_dir / 'closed').exists()
                    and not (src_dir / 'browser-exited').exists()
                    and (src_dir / 'ready').exists()
                    and (src_dir / 'rfb').is_socket()
                    and (src_dir / 'sign-in.sock').is_socket()):
                with (BASE / 'assisted-cards.lock').open('a') as lock:
                    _lock_ex(lock)
                    promote_file = src_dir / 'promote-form.json'
                    promoted_ok = False
                    try:
                        fd = os.open(promote_file, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600)
                        with os.fdopen(fd, 'w', encoding='utf-8') as pf:
                            json.dump({'url': url}, pf)
                        with socket.socket(socket.AF_UNIX) as sock:
                            sock.settimeout(25)
                            sock.connect(str(src_dir / 'sign-in.sock'))
                            sock.sendall(b'{"action":"promote_form"}\n')
                            chunks = []
                            while True:
                                chunk = sock.recv(4096)
                                if not chunk:
                                    break
                                chunks.append(chunk)
                                if b'\n' in chunk:
                                    break
                        reply = json.loads(b''.join(chunks).decode('utf-8', errors='replace').strip() or '{}')
                        if reply.get('state') == 'promoted':
                            until = time.monotonic() + 5
                            while time.monotonic() < until and not (src_dir / 'form.sock').is_socket():
                                time.sleep(0.05)
                            if (src_dir / 'form.sock').is_socket():
                                updated = dict(src_req)
                                updated['url'] = url
                                updated['form'] = True
                                updated['assisted'] = False
                                updated['promotedFromSignIn'] = True
                                tmp_req = src_dir / 'request.json.tmp'
                                fd_req = os.open(tmp_req, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o600)
                                with os.fdopen(fd_req, 'w', encoding='utf-8') as rf:
                                    json.dump(updated, rf)
                                os.replace(tmp_req, src_req_path)
                                promoted_ok = True
                    except (OSError, ValueError, KeyError):
                        promoted_ok = False
                    finally:
                        promote_file.unlink(missing_ok=True)
                    if promoted_ok:
                        print('[TEHarness computer: ' + from_card + ']')
                        return
            chrome_profile_dir = src_req.get('chromeProfileDir') or str(chromium_profile_for(workspace, src_req['url']))
            if not (src_dir / 'closed').exists():
                close_session(from_card)
        elif profile_dir:
            resolved = Path(profile_dir).resolve(strict=True)
            if not resolved.is_dir():
                raise ValueError('Provide a valid browser profile directory')
            chrome_profile_dir = str(resolved)
        else:
            chrome_profile_dir = str(chromium_profile_for(workspace, url))
        # Release any active managed Chromium card for the same site sharing this persistent profile so
        # cookies flush cleanly and Chromium does not collide on its profile lock.
        close_hosts = {parsed.netloc}
        if from_card:
            close_hosts.add(urlsplit(src_req['url']).netloc)
        with (BASE / 'assisted-cards.lock').open('a') as lock:
            _lock_ex(lock)
            for candidate in BASE.glob('[0-9a-f]' * 32):
                try:
                    if (candidate / 'closed').exists():
                        continue
                    old = json.loads((candidate / 'request.json').read_text())
                    if old.get('workspace') != workspace or not (old.get('assisted') or old.get('form')):
                        continue
                    old_prof = old.get('chromeProfileDir') or str(chromium_profile_for(workspace, old['url']))
                    if old_prof == chrome_profile_dir and urlsplit(old['url']).netloc in close_hosts:
                        close_session(candidate.name)
                except (OSError, ValueError, KeyError):
                    continue
            session = secrets.token_hex(16)
            if backend != 'microvm' and chrome_profile_dir == str(chromium_profile_for(workspace)) and (
                    profile_held_by_live_card(workspace, chrome_profile_dir) or profile_in_use(chrome_profile_dir)):
                chrome_profile_dir = chrome_profile_dir + '-' + session
            runtime = BASE / session
            runtime.mkdir(mode=0o700)
            request = {
                'url': url,
                'profile': None,
                'workspace': workspace,
                'form': True,
                'backend': backend or 'host-isolated',
                'chromeProfileDir': chrome_profile_dir,
            }
            if state_dir:
                request['stateDir'] = state_dir
            if from_card:
                request['fromCardId'] = from_card
            with (runtime / 'request.json').open('x') as out:
                json.dump(request, out)
            print('[TEHarness computer: ' + session + ']')
        return
    if profile_dir:
        resolved = Path(profile_dir).resolve(strict=True)
        if not resolved.is_dir() or not (resolved / 'cookies.sqlite').is_file():
            raise ValueError('Provide an exported browser profile directory containing cookies.sqlite')
        profile_dir = str(resolved)
        profile = None
    config = Path(os.environ.get('XDG_CONFIG_HOME') or Path.home()/'.config') / 'teharness'
    profile_file = config / 'computer-firefox-profile'
    if not profile and not profile_dir and profile_file.is_file():
        profile = profile_file.read_text().strip()
    assisted = os.environ.get('TEHARNESS_COMPUTER_SIGN_IN') == '1'
    if assisted and (parsed.port not in (None, 443) or parsed.query or parsed.fragment):
        raise ValueError('Sign-in requires an HTTPS destination without URL parameters')
    with ((BASE/'assisted-cards.lock').open('a') if assisted else nullcontext()) as lock:
        if assisted:
            _lock_ex(lock)
            # A form can inherit a site's profile and later navigate elsewhere.
            # Keep that live form open. A second Chromium on the same profile
            # would exit before the sign-in control socket can start.
            form_profiles = set()
            for candidate in BASE.glob('[0-9a-f]' * 32):
                try:
                    old = json.loads((candidate/'request.json').read_text())
                    if old.get('form') and old.get('workspace') == workspace and not (candidate/'closed').exists():
                        form_profiles.add(Path(old.get('chromeProfileDir') or chromium_profile_for(workspace, old['url'])).resolve())
                except (OSError, ValueError, KeyError):
                    continue
            # Share one persistent profile/display per workspace and origin. A
            # pending challenge stays in that tab even when a new path is requested.
            for candidate in BASE.glob('[0-9a-f]' * 32):
                try:
                    old = json.loads((candidate/'request.json').read_text())
                    if (not old.get('assisted') or old['workspace'] != workspace or
                            urlsplit(old['url']).netloc != parsed.netloc or (candidate/'closed').exists()):
                        continue
                    old_profile = Path(old.get('chromeProfileDir') or chromium_profile_for(workspace, old['url'])).resolve()
                    if old_profile in form_profiles or (candidate/'browser-exited').exists():
                        continue
                    if (candidate/'ready').exists():
                        with socket.socket(socket.AF_UNIX) as probe:
                            probe.settimeout(.3)
                            probe.connect(str(candidate/'sign-in.sock'))
                    (candidate/('destination-' + hashlib.sha256(url.encode()).hexdigest())).touch(mode=0o600)
                    print('[TEHarness computer: ' + candidate.name + ']')
                    return
                except (OSError, ValueError, KeyError):
                    continue
        session = secrets.token_hex(16)
        runtime = BASE / session
        runtime.mkdir(mode=0o700)
        request = {'url': url, 'profile': profile, 'workspace': workspace, 'backend': backend or 'host-isolated'}
        if state_dir:
            request['stateDir'] = state_dir
        if profile_dir:
            request['profileDir'] = profile_dir
        if assisted:
            request['assisted'] = True
            profile = chromium_profile_for(workspace, url)
            if backend != 'microvm' and (profile.resolve() in form_profiles or profile_held_by_live_card(workspace, profile)
                    or profile_in_use(profile)):
                request['chromeProfileDir'] = str(profile.with_name(profile.name + '-' + session))
        with (runtime / 'request.json').open('x') as out:
            json.dump(request, out)
        print('[TEHarness computer: ' + session + ']')



def _pid_alive(pid_val):
    try:
        p = int(pid_val)
        if p <= 1:
            return False
        os.kill(p, 0)
        return True
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    except Exception:
        return False


def _terminate_proc(proc, grace=2.0):
    if proc is None:
        return
    try:
        if proc.poll() is not None:
            return
        proc.terminate()
    except OSError:
        return
    deadline = time.monotonic() + grace
    while time.monotonic() < deadline:
        if proc.poll() is not None:
            return
        time.sleep(0.05)
    try:
        if proc.poll() is None:
            proc.kill()
    except OSError:
        pass


def _socket_connectable(sock_path, timeout=0.2):
    if not sock_path.is_socket():
        return False
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
            probe.settimeout(timeout)
            probe.connect(str(sock_path))
        return True
    except OSError:
        return False


def prune_stale_sessions(max_age_sec=86400, now=None):
    """Remove dead/closed card runtime directories older than max_age_sec.
    Active sessions (live socket or live pid) and recent directories are never touched.
    """
    if not BASE.is_dir():
        return 0
    ts_now = time.time() if now is None else float(now)
    removed = 0
    for candidate in BASE.glob('[0-9a-f]' * 32):
        try:
            if not candidate.is_dir():
                continue
            age = ts_now - candidate.stat().st_mtime
            if age < max_age_sec:
                continue
            alive = False
            for sname in ('rfb', 'form.sock', 'sign-in.sock'):
                if _socket_connectable(candidate / sname, timeout=0.15):
                    alive = True
                    break
            if not alive and (candidate / 'pid').is_file():
                try:
                    if _pid_alive(int((candidate / 'pid').read_text().strip())):
                        alive = True
                except (OSError, ValueError):
                    pass
            if alive:
                continue
            shutil.rmtree(candidate, ignore_errors=True)
            xauth_path(candidate.name).unlink(missing_ok=True)
            removed += 1
        except OSError:
            continue
    return removed


def _is_microvm_alive(runtime):
    if (runtime / 'closed').exists() or not (runtime / 'ready').exists() or not (runtime / 'rfb').is_socket():
        return False
    runner_pid = 0
    qemu_pid = 0
    try:
        if (runtime / 'pid').is_file():
            runner_pid = int((runtime / 'pid').read_text().strip())
    except Exception:
        runner_pid = 0
    try:
        req = json.loads((runtime / 'request.json').read_text())
        qemu_pid = int((req.get('microvm') or {}).get('qemuPid') or 0)
    except Exception:
        qemu_pid = 0
    if runner_pid > 1 and qemu_pid > 1 and _pid_alive(runner_pid) and _pid_alive(qemu_pid):
        return True
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
            probe.settimeout(0.6)
            probe.connect(str(runtime / 'rfb'))
            banner = probe.recv(12)
            return banner.startswith(b'RFB ')
    except OSError:
        return False


def ensure_open(session, assisted_only=False, form_only=False):
    runtime = BASE / session
    if not runtime.is_dir():
        raise ValueError('This computer card has expired')
    request = json.loads((runtime / 'request.json').read_text())
    if assisted_only and not request.get('assisted'):
        raise ValueError('This computer was prepared for manual use')
    if form_only and not request.get('form'):
        raise ValueError('This computer was not prepared for form completion')
    with (runtime / 'launch.lock').open('a') as lock:
        _lock_ex(lock)
        if (runtime / 'closed').exists():
            raise ValueError('This computer has closed')
        request = json.loads((runtime / 'request.json').read_text())
        if request.get('backend') == 'microvm':
            if _is_microvm_alive(runtime):
                return runtime
            node = os.environ.get('TEHARNESS_COMPUTER_NODE') or shutil.which('node')
            if not node:
                for cand in ('/usr/local/bin/node', '/usr/bin/node'):
                    if os.access(cand, os.X_OK):
                        node = cand
                        break
            if not node:
                raise RuntimeError('Node.js is required to launch a MicroVM Computer card.')
            microvm_script = HERE.parent.parent / 'server' / 'lib' / 'computer-card-microvm.mjs'
            st_dir = request.get('stateDir') or os.environ.get('TEHARNESS_STATE_DIR') or ''
            child_env = dict(os.environ, TEHARNESS_WORKSPACE_ID=request['workspace'], XDG_RUNTIME_DIR=str(BASE.parent))
            if st_dir:
                child_env['TEHARNESS_STATE_DIR'] = st_dir
            res = subprocess.run(
                [node, str(microvm_script), 'ensure-open', session, str(BASE), st_dir],
                capture_output=True, text=True, env=child_env, timeout=65
            )
            if res.returncode != 0 or not (runtime / 'ready').exists():
                detail = (res.stderr or res.stdout or '').strip()
                raise RuntimeError(detail or 'MicroVM Computer card could not open.')
            if (runtime / 'closed').exists():
                raise ValueError('This computer has closed')
            return runtime
        if not (runtime / 'rfb').is_socket() or not (runtime / 'ready').exists():
            if (runtime / 'closed').exists() or (runtime / 'ready').exists():
                raise ValueError('This computer has closed')
            has_user_bus = (BASE.parent / 'bus').is_socket() and bool(shutil.which('systemd-run'))
            if has_user_bus:
                unit = 'teharness-computer-' + session
                cmd = ['systemd-run', '--user', '--quiet', '--collect', '--service-type=exec', '--unit='+unit,
                       '--setenv=TEHARNESS_WORKSPACE_ID='+request['workspace']]
                if request.get('assisted') or request.get('form'):
                    node = shutil.which('node')
                    if node:
                        cmd.append('--setenv=TEHARNESS_COMPUTER_NODE=' + node)
                if os.environ.get('XDG_DATA_HOME'):
                    cmd.append('--setenv=XDG_DATA_HOME=' + os.environ['XDG_DATA_HOME'])
                if os.environ.get('TEHARNESS_XVNC'):
                    cmd.append('--setenv=TEHARNESS_XVNC=' + os.environ['TEHARNESS_XVNC'])
                cmd += ['dbus-run-session', '--', sys.executable, stable_host_script(), 'run', session]
                manager = dict(os.environ, DBUS_SESSION_BUS_ADDRESS='unix:path=' + str(BASE.parent/'bus'))
                subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, env=manager)
                until = time.monotonic() + 65
                while not (runtime / 'ready').exists():
                    state = subprocess.run(['systemctl', '--user', 'is-active', unit], capture_output=True, text=True, env=manager)
                    if time.monotonic() >= until or state.stdout.strip() not in ('active', 'activating'):
                        subprocess.run(['systemctl', '--user', 'stop', unit], capture_output=True, env=manager)
                        browser_label = 'Chromium'
                        raise RuntimeError(browser_label + ' could not open. Check the host display tools and browser profile.')
                    time.sleep(.2)
            else:
                child_env = dict(os.environ, TEHARNESS_WORKSPACE_ID=request['workspace'], XDG_RUNTIME_DIR=str(BASE.parent))
                if request.get('assisted') or request.get('form'):
                    node = shutil.which('node')
                    if node:
                        child_env['TEHARNESS_COMPUTER_NODE'] = node
                dbus_bin = shutil.which('dbus-run-session')
                direct_cmd = ([dbus_bin, '--'] if dbus_bin else []) + [sys.executable, stable_host_script(), 'run', session]
                proc = subprocess.Popen(
                    direct_cmd,
                    stdin=subprocess.DEVNULL,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    env=child_env,
                    start_new_session=True,
                )
                (runtime / 'pid').write_text(str(proc.pid))
                until = time.monotonic() + 65
                while not (runtime / 'ready').exists():
                    if time.monotonic() >= until or proc.poll() is not None:
                        try:
                            os.killpg(proc.pid, signal.SIGTERM)
                        except ProcessLookupError:
                            pass
                        browser_label = 'Chromium'
                        raise RuntimeError(browser_label + ' could not open. Check the host display tools and browser profile.')
                    time.sleep(.2)
        if (runtime / 'closed').exists():
            raise ValueError('This computer has closed')
    return runtime


def stream(session):
    runtime = ensure_open(session)
    os.execlp('socat', 'socat', 'STDIO', 'UNIX-CONNECT:' + str(runtime / 'rfb'))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('action', choices=('prepare', 'run', 'stream', 'open-sign-in', 'open-form', 'close'))
    parser.add_argument('target')
    parser.add_argument('--profile-name')
    parser.add_argument('--profile-dir')
    parser.add_argument('--form', action='store_true')
    parser.add_argument('--from-card')
    parser.add_argument('--backend', choices=('host-isolated', 'microvm', 'auto'), default='host-isolated')
    parser.add_argument('--state-dir')
    args = parser.parse_args()
    BASE.mkdir(parents=True, exist_ok=True, mode=0o700)
    if args.action == 'prepare':
        prepare(args.target, args.profile_name, args.profile_dir, form=args.form, from_card=args.from_card, backend=args.backend, state_dir=args.state_dir)
        return
    if not re.fullmatch('[a-f0-9]{32}', args.target):
        parser.error('Invalid handoff ID')
    runtime = BASE / args.target
    if args.action == 'run':
        request = json.loads((runtime / 'request.json').read_text())
        start(
            args.target,
            request['url'],
            request['profile'],
            bool(request.get('assisted')),
            request.get('profileDir'),
            form=bool(request.get('form')),
            chrome_profile_dir=request.get('chromeProfileDir'),
        )
    elif args.action == 'open-sign-in':
        ensure_open(args.target, assisted_only=True)
    elif args.action == 'open-form':
        ensure_open(args.target, form_only=True)
    elif args.action == 'stream':
        stream(args.target)
    else:
        close_session(args.target)


if __name__ == '__main__':
    main()
