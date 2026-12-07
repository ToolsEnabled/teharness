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


FIREFOX_USER_JS_PREFS = (
    ('datareporting.policy.firstRunURL', '""'),
    ('browser.aboutwelcome.enabled', 'false'),
    ('trailhead.firstrun.didSeeAboutWelcome', 'true'),
    ('browser.startup.homepage_override.mstone', '"ignore"'),
    ('browser.shell.checkDefaultBrowser', 'false'),
    ('browser.tabs.warnOnClose', 'false'),
    # Keep file choosers, URI handoffs, print dialogs, and notifications inside the
    # private display instead of escaping through host xdg-desktop-portal on Wayland.
    ('widget.use-xdg-desktop-portal.file-picker', '0'),
    ('widget.use-xdg-desktop-portal.mime-handler', '0'),
    ('widget.use-xdg-desktop-portal.open-uri', '0'),
    ('widget.use-xdg-desktop-portal.settings', '0'),
    ('widget.use-xdg-desktop-portal.location', '0'),
    ('widget.use-xdg-desktop-portal.native-messaging', '0'),
    ('alerts.useSystemBackend', 'false'),
    ('print.prefer_system_dialog', 'false'),
)


def write_firefox_user_js(profile_path):
    profile_path = Path(profile_path)
    user_js = profile_path / 'user.js'
    current = user_js.read_text(encoding='utf-8', errors='replace') if user_js.exists() else ''
    missing = [
        f'user_pref("{name}", {value});\n'
        for name, value in FIREFOX_USER_JS_PREFS
        if f'"{name}"' not in current
    ]
    if missing or not user_js.exists():
        prefix = current if (not current or current.endswith('\n')) else current + '\n'
        user_js.write_text(prefix + ''.join(missing), encoding='utf-8')
        try:
            os.chmod(user_js, 0o600)
        except OSError:
            pass


def is_snap_firefox(firefox_bin=None, snap_bin='/snap/bin/firefox'):
    snap_path = Path(snap_bin)
    if not snap_path.exists():
        return False
    resolved_bin = firefox_bin or shutil.which('firefox')
    if not resolved_bin:
        return True
    try:
        real = str(Path(resolved_bin).resolve())
        if real.startswith('/snap/') or Path(resolved_bin) == snap_path:
            return True
    except OSError:
        pass
    try:
        head = Path(resolved_bin).read_bytes()[:4096]
        if b'/snap/bin/firefox' in head or b'snap run firefox' in head:
            return True
    except OSError:
        pass
    return False


def firefox_browser_env(env, is_chrome, is_snap=None, host_bus_path=None):
    browser_env = dict(env)
    browser_env['GTK_USE_PORTAL'] = '0'
    browser_env['GIO_USE_PORTALS'] = '0'
    browser_env['GDK_DEBUG'] = 'no-portals'
    for key in ('DBUS_STARTER_ADDRESS', 'DBUS_STARTER_BUS_TYPE', 'AT_SPI_BUS_ADDRESS'):
        browser_env.pop(key, None)
    if is_chrome:
        return browser_env
    use_snap = is_snap_firefox() if is_snap is None else bool(is_snap)
    # Native Firefox stays on dbus-run-session's isolated private bus (never the host bus).
    # Confined Snap Firefox needs the user systemd bus to spawn its snap cgroup scope,
    # while portal env vars + user.js prefs prevent dialogs/notifications escaping to host.
    if use_snap:
        bus_path = host_bus_path if host_bus_path is not None else (BASE.parent / 'bus')
        browser_env['DBUS_SESSION_BUS_ADDRESS'] = 'unix:path=' + str(bus_path)
    return browser_env


def xauth_path(session):
    # Snap/AppArmor X11 profiles (<abstractions/X> and snapd's x11 interface) allow
    # `owner /run/user/[0-9]*/xauth_* r`, whereas nested subdirs under /run/user/<uid>/
    # trigger AppArmor DENIED for confined browsers such as Ubuntu snap Firefox.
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


def chromium_profile_for(workspace, url):
    profile_root = Path(os.environ.get('XDG_DATA_HOME') or Path.home()/'.local/share') / 'teharness/sign-in'
    key = workspace + '\0' + urlsplit(url).netloc
    return profile_root / hashlib.sha256(key.encode()).hexdigest()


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
        if pid_file.is_file():
            try:
                pgid = int(pid_file.read_text().strip())
                try:
                    os.killpg(pgid, signal.SIGTERM)
                except ProcessLookupError:
                    pass
                deadline = time.monotonic() + 3
                while time.monotonic() < deadline:
                    try:
                        os.killpg(pgid, 0)
                        time.sleep(.05)
                    except ProcessLookupError:
                        break
                try:
                    os.killpg(pgid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            except (OSError, ValueError):
                pass
            pid_file.unlink(missing_ok=True)
        elif (runtime / 'rfb').is_socket() and (BASE.parent / 'bus').is_socket():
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
        for base_dir in (Path.home()/'snap/firefox/common/teharness-browser', Path.home()/'.local/share/teharness/browser-profile'):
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
    for binary in ('xfwm4', 'xfce4-panel', 'xfsettingsd', 'xauth', 'firefox', 'xdpyinfo', 'xprop', 'wmctrl', 'xhost', 'xsetroot', 'socat'):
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
    config = runtime/'config/xfce4/xfconf/xfce-perchannel-xml'
    shutil.copytree(HERE/'theme', config, dirs_exist_ok=True)
    launch('xfsettingsd','--no-daemon')
    wm = launch('xfwm4','--compositor=off')
    wait_for(lambda:b'window id #' in xread('xprop','-root','_NET_SUPPORTING_WM_CHECK').stdout,wm)
    launch('xfce4-panel')
    xread('xsetroot','-solid','#142230')

    is_chrome = assisted or form
    staged_profile = None
    if is_chrome:
        workspace = os.environ.get('TEHARNESS_WORKSPACE_ID', 'local')
        browser_profile = Path(chrome_profile_dir) if chrome_profile_dir else chromium_profile_for(workspace, url)
        browser_profile.mkdir(parents=True, exist_ok=True, mode=0o700)
    elif profile_dir:
        src = Path(profile_dir)
        cookies = src / 'cookies.sqlite'
        if not src.is_dir() or not cookies.is_file():
            raise RuntimeError('Exported browser profile is unavailable')
        base_dir = Path.home()/'snap/firefox/common/teharness-browser' if Path('/snap/bin/firefox').exists() else Path.home()/'.local/share/teharness/browser-profile'
        stage = base_dir / ('card-' + session)
        stage.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(stage, 0o700)
        shutil.copy2(cookies, stage / 'cookies.sqlite')
        os.chmod(stage / 'cookies.sqlite', 0o600)
        write_firefox_user_js(stage)
        staged_profile = stage
        selection = ['-profile', str(stage)]
    elif profile:
        selection = ['-P',profile]
    else:
        # A persistent normal browser profile survives the lifetime of the display.
        path = Path.home()/'snap/firefox/common/teharness-browser' if Path('/snap/bin/firefox').exists() else Path.home()/'.local/share/teharness/browser-profile'
        path = path / hashlib.sha256(os.environ.get('TEHARNESS_WORKSPACE_ID', 'local').encode()).hexdigest()[:20]
        path.mkdir(parents=True,exist_ok=True,mode=0o700)
        write_firefox_user_js(path)
        selection = ['-profile',str(path)]
    # Confined Firefox can connect as its own Unix peer without exporting the X cookie.
    local_user = pwd.getpwuid(os.getuid()).pw_name if (pwd is not None and hasattr(os, 'getuid')) else (os.environ.get('USER') or os.environ.get('USERNAME') or 'user')
    subprocess.run(['xhost','+SI:localuser:'+local_user],env=env,check=True,stdout=subprocess.DEVNULL)
    browser_env = firefox_browser_env(env, is_chrome=is_chrome)
    sock_name = 'form.sock' if form else 'sign-in.sock'
    pid_name = 'form.pid' if form else 'sign-in.pid'
    if is_chrome:
        node = os.environ.get('TEHARNESS_COMPUTER_NODE') or shutil.which('node')
        if not node:
            raise RuntimeError('Node is required for the managed browser')
        script_name = 'form-card.mjs' if form else 'sign-in-card.mjs'
        command = [node, str(HERE/script_name), str(runtime), str(browser_profile)]
    else:
        command = ['firefox','--no-remote',*selection,'-url',url]
    try:
        browser = subprocess.Popen(command, env=browser_env, stdin=subprocess.DEVNULL)
        # A profile-in-use dialog is not a prepared Firefox page.
        win_id = None
        def mapped():
            nonlocal win_id
            for row in xread('wmctrl','-lp').stdout.decode(errors='replace').splitlines():
                col=row.split(None,4)
                if len(col) != 5:
                    continue
                is_page = ((runtime/sock_name).is_socket() if is_chrome
                           else 'Mozilla Firefox' in col[4] and 'Close Firefox' not in col[4])
                if is_page and (not is_chrome or ((runtime/pid_name).is_file() and col[2] == (runtime/pid_name).read_text().strip())):
                    win_id = col[0]
                    return True
            return False
        wait_for(mapped,browser,45)
        if win_id:
            xread('wmctrl','-i','-r',win_id,'-b','add,maximized_vert,maximized_horz')
        (runtime/'ready').write_text(display+'\n')
        browser.wait()
        if is_chrome:
            (runtime/'closed').touch(mode=0o600)
    finally:
        if staged_profile:
            shutil.rmtree(staged_profile, ignore_errors=True)


def prepare(url, profile, profile_dir=None, form=False, from_card=None, backend='host-isolated', state_dir=None):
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
        # Release any active managed Chromium card sharing this persistent profile so
        # cookies flush cleanly and Chromium does not collide on its profile lock.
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
                    if old_prof == chrome_profile_dir:
                        close_session(candidate.name)
                except (OSError, ValueError, KeyError):
                    continue
            session = secrets.token_hex(16)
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
            raise ValueError('Provide an exported Firefox profile directory containing cookies.sqlite')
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
            if profile.resolve() in form_profiles:
                request['chromeProfileDir'] = str(profile.with_name(profile.name + '-' + session))
        with (runtime / 'request.json').open('x') as out:
            json.dump(request, out)
        print('[TEHarness computer: ' + session + ']')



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
        if not (runtime / 'rfb').is_socket() or not (runtime / 'ready').exists():
            if (runtime / 'closed').exists() or (runtime / 'ready').exists():
                raise ValueError('This computer has closed')
            request = json.loads((runtime / 'request.json').read_text())
            if request.get('backend') == 'microvm':
                node = os.environ.get('TEHARNESS_COMPUTER_NODE') or shutil.which('node')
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
                        browser_label = 'Chromium' if (request.get('assisted') or request.get('form')) else 'Firefox'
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
                        browser_label = 'Chromium' if (request.get('assisted') or request.get('form')) else 'Firefox'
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
