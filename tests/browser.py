"""Headless Firefox driven over Marionette, for the editor's end-to-end tests.

Standard library only (Python 3.8+). Needs `firefox` on PATH (or TUMERIC_SPRITE_FIREFOX=/path/to/firefox).

    from browser import Firefox
    with Firefox() as b:                       # 1600x1000 viewport, fresh temp profile
        b.goto('http://127.0.0.1:8766/')
        b.wait_for('document.querySelector("canvas")')
        b.click(400, 300)                      # viewport CSS pixels, like clientX/clientY
        b.drag([(400, 300), (420, 310), (440, 320)], button=2)
        b.key('Control+z')
        b.wheel(400, 300, -120, modifiers='Control')
        assert not b.errors(), b.errors()
        b.screenshot('/tmp/shot.png')

Pointer, wheel and key helpers send W3C actions, so the page sees trusted events. Coordinates are
viewport CSS pixels (devicePixelRatio is forced to 1); points outside the viewport are rejected.
js() runs a function body in the page (use `return`; a returned promise is awaited). A one-line
expression without `return`, `;` or a leading statement keyword is returned automatically.
Scripts run in a sandbox over the page: `window.x = 1` reaches the page, a bare `x = 1` does not.
The app state is window.__editor. A dynamic import() written directly in js() gets separate module
instances; to reach the page's own modules, evaluate the import in the page:
    b.js('return window.__editor.frame')
    b.js('return window.eval(arguments[0])', 'import("./js/shortcuts.js").then((m) => m.run("view.fit"))')

Console errors: after every goto() a listener collects uncaught errors, unhandled rejections and
console.error calls into window.__errors. Firefox is also started with --remote-allow-system-access
so errors() can read the tab's own console log instead, which also holds what happened while the
page was still loading (module syntax errors, blocked or missing imports, early console.error)
before the listener existed; without system access, errors() falls back to the listener.
"""
import base64
import ctypes
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import time

ELEMENT_KEY = 'element-6066-11e4-a52e-4f735466cecf'
STARTUP_TIMEOUT = 30  # seconds for Marionette to answer

# WebDriver key codes. Enter is  ("Return"):  would report code "NumpadEnter".
MODIFIERS = {
    'control': '', 'ctrl': '', 'mod': '',
    'shift': '',
    'alt': '', 'option': '',
    'meta': '', 'cmd': '', 'command': '', 'super': '', 'os': '',
}
KEYS = {
    'enter': '', 'return': '', 'numpadenter': '',
    'escape': '', 'esc': '', 'tab': '', 'backspace': '',
    'delete': '', 'del': '', 'insert': '',
    'home': '', 'end': '', 'pageup': '', 'pagedown': '',
    'arrowleft': '', 'left': '', 'arrowup': '', 'up': '',
    'arrowright': '', 'right': '', 'arrowdown': '', 'down': '',
    'space': ' ', 'spacebar': ' ', 'plus': '+', 'minus': '-',
}
KEYS.update({'f%d' % i: chr(0xE031 + i - 1) for i in range(1, 13)})
KEYS.update(MODIFIERS)

PREFS = {
    'browser.shell.checkDefaultBrowser': False,
    'browser.startup.page': 0,
    'browser.startup.homepage': 'about:blank',
    'browser.startup.homepage_override.mstone': 'ignore',
    'startup.homepage_welcome_url': 'about:blank',
    'startup.homepage_welcome_url.additional': '',
    'browser.aboutwelcome.enabled': False,
    'browser.newtabpage.enabled': False,
    'browser.uitour.enabled': False,
    'trailhead.firstrun.didSeeAboutWelcome': True,
    'datareporting.policy.dataSubmissionEnabled': False,
    'datareporting.policy.dataSubmissionPolicyBypassNotification': True,
    'datareporting.healthreport.uploadEnabled': False,
    'toolkit.telemetry.enabled': False,
    'toolkit.telemetry.unified': False,
    'toolkit.telemetry.archive.enabled': False,
    'toolkit.telemetry.server': '',
    'app.normandy.enabled': False,
    'app.shield.optoutstudies.enabled': False,
    'app.update.disabledForTesting': True,
    'app.update.auto': False,
    'app.update.checkInstallTime': False,
    'extensions.update.enabled': False,
    'extensions.getAddons.cache.enabled': False,
    'browser.safebrowsing.malware.enabled': False,
    'browser.safebrowsing.phishing.enabled': False,
    'browser.safebrowsing.downloads.enabled': False,
    'browser.safebrowsing.blockedURIs.enabled': False,
    'network.captive-portal-service.enabled': False,
    'network.connectivity-service.enabled': False,
    'network.proxy.type': 0,
    'browser.sessionstore.resume_from_crash': False,
    'browser.sessionstore.max_resumed_crashes': 0,
    'toolkit.startup.max_resumed_crashes': -1,
    'browser.tabs.warnOnClose': False,
    'browser.warnOnQuit': False,
    'browser.translations.automaticallyPopup': False,
    'dom.disable_beforeunload': True,
    'dom.ipc.reportProcessHangs': False,
    'layout.css.devPixelsPerPx': '1.0',
    'ui.prefersReducedMotion': 1,
    'intl.accept_languages': 'en-US',
    'marionette.port': 0,  # Marionette picks a free port and writes MarionetteActivePort
}

# Collects page errors into window.__errors; runs in the page after each navigation.
INJECT_ERRORS = r"""
if (!window.__errors) {
  const errs = window.__errors = [];
  const text = (v) => {
    try {
      // Duck-typed: page errors are not instances of this sandbox's Error.
      if (v && typeof v === 'object' && typeof v.message === 'string' && 'stack' in v) return String(v);
      if (v && typeof v === 'object') return JSON.stringify(v);
    } catch (e) { /* fall through */ }
    return String(v);
  };
  window.addEventListener('error', (e) => {
    if (e.target && e.target !== window) {
      errs.push({kind: 'resource', message: 'failed to load ' + (e.target.src || e.target.href || e.target.tagName),
                 source: '', line: 0, column: 0, stack: '', time: Date.now()});
      return;
    }
    errs.push({kind: 'error', message: e.message, source: e.filename || '', line: e.lineno || 0,
               column: e.colno || 0, stack: (e.error && e.error.stack) || '', time: Date.now()});
  }, true);
  window.addEventListener('unhandledrejection', (e) => {
    errs.push({kind: 'unhandledrejection', message: 'Uncaught (in promise) ' + text(e.reason), source: '',
               line: 0, column: 0, stack: (e.reason && e.reason.stack) || '', time: Date.now()});
  });
  const orig = window.console.error;
  window.console.error = function (...args) {
    errs.push({kind: 'console.error', message: args.map(text).join(' '), source: '', line: 0, column: 0,
               stack: new Error().stack.split('\n').slice(1).join('\n'), time: Date.now()});
    return orig.apply(this, args);
  };
}
"""

# Reads the page's errors from the content process's console (system sandbox). arguments[0] = since (ms).
SYSTEM_ERRORS = r"""
const since = arguments[0];
const id = window.windowGlobalChild.innerWindowId;
const out = [];
const text = (v) => {
  try {
    v = Cu.waiveXrays(v);
    if (v && typeof v === 'object') {
      if (typeof v.message === 'string' && 'stack' in v) return String(v);
      return JSON.stringify(v);
    }
  } catch (e) { /* fall through */ }
  try { return String(v); } catch (e) { return '[unprintable]'; }
};
const console = Cc['@mozilla.org/consoleservice;1'].getService(Ci.nsIConsoleService);
const quiet = Ci.nsIScriptError.warningFlag | Ci.nsIScriptError.infoFlag;
for (const m of console.getMessageArray() || []) {
  if (!(m instanceof Ci.nsIScriptError) || m.innerWindowID !== id || m.timeStamp < since) continue;
  // "Loading failed for the module ..." is only a warning, but it means the app did not load.
  if ((m.flags & quiet) && m.category !== 'Script Loader') continue;
  let stack = '';
  try { stack = m.stack ? String(m.stack) : ''; } catch (e) { /* no stack */ }
  out.push({kind: m.isPromiseRejection ? 'unhandledrejection' : 'error', message: m.errorMessage,
            source: m.sourceName || '', line: m.lineNumber || 0, column: m.columnNumber || 0,
            stack, time: m.timeStamp, category: m.category || ''});
}
const storage = Cc['@mozilla.org/consoleAPI-storage;1'].getService(Ci.nsIConsoleAPIStorage);
for (const ev of storage.getEvents(String(id)) || []) {
  if (ev.level !== 'error' || ev.timeStamp < since) continue;
  out.push({kind: 'console.error', message: Array.from(ev.arguments || [], text).join(' '),
            source: ev.filename || '', line: ev.lineNumber || 0, column: ev.columnNumber || 0,
            stack: '', time: ev.timeStamp, category: 'console'});
}
out.sort((a, b) => a.time - b.time);
return out;
"""

STATEMENT_START = re.compile(
    r'^\s*(if|for|while|do|switch|try|throw|const|let|var|function|class|async\s+function|await)\b')


def _expression_body(script):
    """Turn a bare one-line expression into a function body that returns it."""
    if re.search(r'\breturn\b', script) or ';' in script or '\n' in script.strip():
        return script
    if STATEMENT_START.match(script):
        return script
    return 'return (%s\n);' % script


class MarionetteError(Exception):
    """A Marionette command failed. .error is the WebDriver error code."""

    def __init__(self, error, message, stacktrace=''):
        self.error = error
        self.message = message
        self.stacktrace = stacktrace or ''
        text = '%s: %s' % (error, message)
        if self.stacktrace.strip():
            text += '\n' + self.stacktrace.rstrip()
        super().__init__(text)


class JSError(MarionetteError):
    """The script threw (or its promise rejected). str() includes the JS message and stack."""


class WaitTimeout(AssertionError):
    """wait_for() gave up. Subclasses AssertionError so e2e reports read as failures."""


def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def _load_prctl():
    if not sys.platform.startswith('linux'):
        return None
    try:
        return ctypes.CDLL(None, use_errno=True).prctl
    except (OSError, AttributeError):
        return None


_PRCTL = _load_prctl()


def _die_with_parent():
    # PR_SET_PDEATHSIG: if this Python process is killed outright, the child gets SIGKILL too.
    # The signal fires when the *thread* that spawned the child exits, so create Firefox and
    # Server objects on a thread that outlives them (normally the main thread).
    if _PRCTL is not None:
        _PRCTL(1, signal.SIGKILL)


def child_process_kwargs():
    """Popen kwargs that keep helper processes from outliving the test run."""
    return {'start_new_session': True, 'preexec_fn': _die_with_parent}


def stop_process(proc, timeout=5):
    """SIGTERM the process group, then SIGKILL it if it lingers."""
    if proc is None:
        return
    for sig, wait in ((signal.SIGTERM, timeout), (signal.SIGKILL, 5)):
        if proc.poll() is not None:
            break
        try:
            os.killpg(proc.pid, sig)
        except (ProcessLookupError, PermissionError):
            try:
                proc.send_signal(sig)
            except ProcessLookupError:
                pass
        try:
            proc.wait(wait)
        except subprocess.TimeoutExpired:
            pass
    # Content processes share the group; make sure none survive their parent.
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        pass


def _modifier_values(modifiers):
    if not modifiers:
        return []
    if isinstance(modifiers, str):
        modifiers = [m for m in modifiers.split('+') if m]
    out = []
    for m in modifiers:
        v = MODIFIERS.get(m.lower())
        if v is None:
            raise ValueError('unknown modifier %r (use Control, Shift, Alt or Meta)' % m)
        out.append(v)
    return out


def key_value(name):
    """WebDriver key value for a key name ('Enter', 'ArrowLeft', 'F2') or a single character."""
    if len(name) == 1:
        return name
    v = KEYS.get(name.lower())
    if v is None:
        raise ValueError('unknown key %r' % name)
    return v


def parse_combo(combo):
    """'Control+Shift+z' -> (['\\ue009', '\\ue008'], 'z'). A trailing '+' is the plus key."""
    if combo == '+' or len(combo) == 1:
        return [], key_value(combo)
    if combo.endswith('++'):
        mods, key = combo[:-2], '+'
    else:
        mods, _, key = combo.rpartition('+')
    return _modifier_values(mods), key_value(key)


def _xy(v):
    return int(v) if float(v).is_integer() else float(v)


def _move(x, y):
    return {'type': 'pointerMove', 'x': _xy(x), 'y': _xy(y), 'origin': 'viewport', 'duration': 0}


def _pause(ms=0):
    return {'type': 'pause', 'duration': int(ms)}


def pointer_source(actions):
    return {'type': 'pointer', 'id': 'mouse', 'parameters': {'pointerType': 'mouse'}, 'actions': actions}


def key_source(actions):
    return {'type': 'key', 'id': 'keyboard', 'actions': actions}


def wheel_source(actions):
    return {'type': 'wheel', 'id': 'wheel', 'actions': actions}


def _with_modifiers(modifiers, source):
    """Hold modifier keys for the duration of another source's actions (tick-aligned)."""
    mods = _modifier_values(modifiers)
    if not mods:
        return [source]
    n = len(source['actions'])
    keys = ([{'type': 'keyDown', 'value': v} for v in mods] + [_pause()] * n
            + [{'type': 'keyUp', 'value': v} for v in reversed(mods)])
    main = dict(source, actions=[_pause()] * len(mods) + source['actions'])
    return [key_source(keys), main]


class Firefox:
    """Headless Firefox with a throwaway profile. Use as a context manager; close() always cleans up."""

    def __init__(self, width=1600, height=1000, headless=True):
        self.width, self.height = width, height
        self.headless = headless
        self.binary = os.environ.get('TUMERIC_SPRITE_FIREFOX') or shutil.which('firefox') or 'firefox'
        self.system_access = False
        self.base_url = None
        self.proc = None
        self._sock = None
        self._buf = b''
        self._msg_id = 0
        self._tmp = None
        self._log_text = ''
        self._errors_since = 0
        self._script_timeout = 30

    # -- lifecycle ---------------------------------------------------------------------------

    def __enter__(self):
        self.start()
        return self

    def __exit__(self, *exc):
        self.close()

    def start(self):
        if self._sock is not None:
            return self
        self._tmp = tempfile.mkdtemp(prefix='tumeric-sprite-firefox-')
        self._log_path = os.path.join(self._tmp, 'firefox.log')
        profile = os.path.join(self._tmp, 'profile')
        os.mkdir(profile)
        with open(os.path.join(profile, 'user.js'), 'w', encoding='utf-8') as f:
            for k, v in PREFS.items():
                f.write('user_pref(%s, %s);\n' % (json.dumps(k), json.dumps(v)))
        args = [self.binary, '--marionette', '--no-remote', '--profile', profile, '--remote-allow-system-access',
                'about:blank']
        if self.headless:
            args.insert(1, '--headless')
        env = dict(os.environ, MOZ_CRASHREPORTER_DISABLE='1', MOZ_CRASHREPORTER_SHUTDOWN='1')
        if self.headless:
            env['MOZ_HEADLESS'] = '1'
        try:
            with open(self._log_path, 'wb') as log:
                self.proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                             env=env, **child_process_kwargs())
            self._connect(os.path.join(profile, 'MarionetteActivePort'))
            caps = {'pageLoadStrategy': 'normal', 'unhandledPromptBehavior': 'dismiss and notify',
                    'timeouts': {'implicit': 0, 'pageLoad': 30000, 'script': 30000}}
            self.command('WebDriver:NewSession', {'capabilities': caps})
            self.set_viewport(self.width, self.height)
            self.system_access = self._probe_system_access()
        except BaseException:
            self.close()
            raise
        return self

    def _connect(self, port_file):
        deadline = time.monotonic() + STARTUP_TIMEOUT
        while True:
            if self.proc.poll() is not None:
                raise RuntimeError('Firefox exited with %s before Marionette started:\n%s'
                                   % (self.proc.returncode, self.log()))
            port = None
            try:
                with open(port_file, encoding='ascii') as f:
                    port = int(f.read().strip() or 0)
            except (OSError, ValueError):
                pass
            if port:
                try:
                    self._sock = socket.create_connection(('127.0.0.1', port), timeout=5)
                    hello = self._read_frame(5)
                    if hello.get('applicationType') != 'gecko':
                        raise RuntimeError('unexpected Marionette hello: %r' % hello)
                    return
                except (ConnectionError, socket.timeout, OSError):
                    if self._sock:
                        self._sock.close()
                    self._sock = None
            if time.monotonic() > deadline:
                raise RuntimeError('Marionette did not start within %ss:\n%s'
                                   % (STARTUP_TIMEOUT, self.log()))
            time.sleep(0.05)

    def _probe_system_access(self):
        try:
            probe = {'script': 'return typeof Ci.nsIConsoleAPIStorage', 'args': [], 'sandbox': 'system'}
            return self.command('WebDriver:ExecuteScript', probe)['value'] == 'object'
        except MarionetteError:
            return False

    def close(self):
        """Quit Firefox (killing it if it hangs) and delete the temp profile. Safe to call twice."""
        if self._sock is not None:
            try:
                self.command('Marionette:Quit', {'flags': ['eForceQuit']}, timeout=10)
            except (MarionetteError, OSError, RuntimeError):
                pass
            try:
                self._sock.close()
            except OSError:
                pass
            self._sock = None
        if self.proc is not None:
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                pass
            stop_process(self.proc)
            self.proc = None
        if self._tmp:
            self._log_text = self.log()
            shutil.rmtree(self._tmp, ignore_errors=True)
            self._tmp = None

    def log(self):
        """Firefox's stdout/stderr so far (kept after close())."""
        if self._tmp and os.path.exists(self._log_path):
            with open(self._log_path, encoding='utf-8', errors='replace') as f:
                return f.read()
        return self._log_text

    # -- protocol ----------------------------------------------------------------------------

    def _read_frame(self, timeout):
        self._sock.settimeout(timeout)
        while True:
            head, sep, rest = self._buf.partition(b':')
            if sep:
                n = int(head)
                if len(rest) >= n:
                    self._buf = rest[n:]
                    return json.loads(rest[:n].decode('utf-8'))
            chunk = self._sock.recv(1 << 16)
            if not chunk:
                raise ConnectionError('Marionette closed the connection (Firefox exited?)')
            self._buf += chunk

    def command(self, name, params=None, timeout=60):
        """Send one Marionette command and return its result (raises MarionetteError on error)."""
        if self._sock is None:
            raise RuntimeError('Firefox is not running')
        self._msg_id += 1
        msg_id = self._msg_id
        data = json.dumps([0, msg_id, name, params or {}]).encode('utf-8')
        self._sock.sendall(str(len(data)).encode('ascii') + b':' + data)
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise MarionetteError('timeout', '%s got no response within %ss' % (name, timeout))
            try:
                frame = self._read_frame(remaining)
            except socket.timeout:
                raise MarionetteError('timeout', '%s got no response within %ss' % (name, timeout))
            if frame[0] == 1 and frame[1] == msg_id:
                break
        _, _, error, result = frame
        if error:
            cls = JSError if error.get('error') == 'javascript error' else MarionetteError
            raise cls(error.get('error'), error.get('message', ''), error.get('stacktrace', ''))
        return result

    # -- navigation and scripts --------------------------------------------------------------

    def goto(self, url):
        """Navigate (waits for the load event) and install the console-error listener."""
        if self.base_url and not re.match(r'^[a-z][a-z0-9+.-]*:', url):
            url = self.base_url.rstrip('/') + '/' + url.lstrip('/')
        self.command('WebDriver:Navigate', {'url': url}, timeout=40)
        self._errors_since = 0
        self.inject_error_listener()

    def reload(self):
        self.command('WebDriver:Refresh', timeout=40)
        self.inject_error_listener()

    @property
    def url(self):
        return self.command('WebDriver:GetCurrentURL')['value']

    def inject_error_listener(self):
        self.command('WebDriver:ExecuteScript', {'script': INJECT_ERRORS, 'args': []})

    def js(self, script, *args):
        """Run a function body in the page (arguments[i] = args[i]); returns its value.
        A returned promise is awaited. Raises JSError with the JS message and stack."""
        params = {'script': _expression_body(script), 'args': list(args)}
        return self.command('WebDriver:ExecuteScript', params, timeout=self._script_timeout + 10)['value']

    def wait_for(self, condition, *args, timeout=10, interval=0.05, message=None):
        """Poll until a JS expression (or function body with `return`, or a Python callable)
        is truthy; returns that value. JS errors and AssertionErrors count as "not yet"."""
        deadline = time.monotonic() + timeout
        last = None
        body = None if callable(condition) else _expression_body_forced(condition)
        while True:
            try:
                value = condition(*args) if body is None else self.js(body, *args)
                if value:
                    return value
                last = 'last value: %r' % (value,)
            except (JSError, AssertionError) as e:
                last = 'last error: %s' % e
            if time.monotonic() >= deadline:
                what = message or (condition if body is not None else getattr(condition, '__name__', 'condition'))
                errs = self.errors()
                text = 'timed out after %ss waiting for %s (%s)' % (timeout, what, last)
                if errs:
                    text += '\nconsole errors:\n' + '\n'.join('  ' + e for e in errs)
                raise WaitTimeout(text)
            time.sleep(interval)

    def frames(self, n=2):
        """Wait for n animation frames so rAF-driven rendering has caught up."""
        self.js('return new Promise((r) => { let n = arguments[0]; '
                'const f = () => (--n <= 0 ? r() : requestAnimationFrame(f)); requestAnimationFrame(f); })', n)

    # -- console errors ----------------------------------------------------------------------

    def errors(self):
        """Errors seen by the current page (uncaught errors, unhandled rejections and console.error)
        as readable strings."""
        items = None
        if self.system_access:
            try:
                items = self.command('WebDriver:ExecuteScript', {
                    'script': SYSTEM_ERRORS, 'args': [self._errors_since], 'sandbox': 'system'})['value']
            except MarionetteError:
                items = None
        if items is None:
            try:
                items = self.js('return (window.__errors || []).filter((e) => e.time >= arguments[0])',
                                self._errors_since)
            except MarionetteError:
                items = []
        return [_format_error(e) for e in items]

    def clear_errors(self):
        """Forget errors so far; errors() only reports newer ones until the next goto()."""
        self._errors_since = self.js('return Date.now()')

    # -- elements, window, screenshots -------------------------------------------------------

    def find(self, selector):
        """WebDriver element reference for a CSS selector, or None."""
        found = self.command('WebDriver:FindElements', {'using': 'css selector', 'value': selector})
        found = found.get('value', found) if isinstance(found, dict) else found
        return found[0] if found else None

    def rect(self, selector, scroll=False):
        """getBoundingClientRect() of the first match as a dict (viewport CSS px), or None."""
        return self.js(
            'const el = document.querySelector(arguments[0]); if (!el) return null; '
            'if (arguments[1]) el.scrollIntoView({block: "nearest", inline: "nearest"}); '
            'const r = el.getBoundingClientRect(); '
            'return {x: r.x, y: r.y, width: r.width, height: r.height, left: r.left, top: r.top, '
            'right: r.right, bottom: r.bottom};', selector, bool(scroll))

    def set_viewport(self, width, height):
        """Resize the window so window.innerWidth/innerHeight are exactly width x height."""
        outer_w, outer_h = width, height
        for _ in range(3):
            self.command('WebDriver:SetWindowRect', {'x': 0, 'y': 0, 'width': outer_w, 'height': outer_h})
            iw, ih = self.js('return [window.innerWidth, window.innerHeight]')
            if (iw, ih) == (width, height):
                break
            outer_w += width - iw
            outer_h += height - ih
        self.width, self.height = width, height

    def screenshot(self, path=None, selector=None, full=False):
        """PNG of the viewport (or of one element, or the full page). Returns the PNG bytes."""
        params = {'full': bool(full), 'hash': False}
        if selector:
            el = self.find(selector)
            if el is None:
                raise ValueError('no element matches %r' % selector)
            params = {'id': el[ELEMENT_KEY], 'full': False, 'hash': False}
        png = base64.b64decode(self.command('WebDriver:TakeScreenshot', params)['value'])
        if path:
            os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
            with open(path, 'wb') as f:
                f.write(png)
        return png

    # -- input actions -----------------------------------------------------------------------

    def perform(self, *sources):
        """Raw W3C actions. Input state (held keys/buttons) persists until release()."""
        try:
            self.command('WebDriver:PerformActions', {'actions': list(sources)})
        except BaseException:
            self.release()
            raise

    def release(self):
        """Release every held key and button (WebDriver:ReleaseActions)."""
        try:
            self.command('WebDriver:ReleaseActions')
        except (MarionetteError, OSError, RuntimeError):
            pass

    def move(self, x, y, modifiers=None):
        self.perform(*_with_modifiers(modifiers, pointer_source([_move(x, y)])))

    def click(self, x, y, button=0, modifiers=None, hold_ms=0):
        """Click at viewport (x, y). button: 0 left, 1 middle, 2 right. modifiers: 'Shift', 'Control+Alt', ..."""
        actions = [_move(x, y), {'type': 'pointerDown', 'button': button}]
        if hold_ms:
            actions.append(_pause(hold_ms))
        actions.append({'type': 'pointerUp', 'button': button})
        self.perform(*_with_modifiers(modifiers, pointer_source(actions)))

    def double_click(self, x, y, button=0, modifiers=None):
        actions = [_move(x, y)]
        for _ in range(2):
            actions += [{'type': 'pointerDown', 'button': button}, {'type': 'pointerUp', 'button': button}]
        self.perform(*_with_modifiers(modifiers, pointer_source(actions)))

    def click_on(self, selector, button=0, modifiers=None, offset=None):
        """Click an element's centre, or (dx, dy) from its top-left corner if offset is given."""
        r = self.rect(selector, scroll=True)
        if r is None:
            raise ValueError('no element matches %r' % selector)
        x, y = (r['x'] + r['width'] / 2, r['y'] + r['height'] / 2) if offset is None else \
            (r['x'] + offset[0], r['y'] + offset[1])
        self.click(int(x), int(y), button=button, modifiers=modifiers)

    def drag(self, points, button=0, modifiers=None, step_ms=16):
        """Press at points[0], move through the rest (one pointermove each, step_ms apart), release."""
        points = list(points)
        if not points:
            raise ValueError('drag needs at least one point')
        actions = [_move(*points[0]), {'type': 'pointerDown', 'button': button}]
        for p in points[1:]:
            actions += [_pause(step_ms), _move(*p)]
        actions += [_pause(step_ms), {'type': 'pointerUp', 'button': button}]
        self.perform(*_with_modifiers(modifiers, pointer_source(actions)))

    def wheel(self, x, y, dy, dx=0, modifiers=None):
        """Scroll over viewport (x, y). Positive dy scrolls down; deltas arrive as CSS pixels."""
        scroll = {'type': 'scroll', 'x': int(x), 'y': int(y), 'deltaX': int(dx), 'deltaY': int(dy),
                  'origin': 'viewport', 'duration': 0}
        self.perform(*_with_modifiers(modifiers, wheel_source([scroll])))

    def key(self, *combos):
        """Press key combos in order: key('Control+z'), key('Shift+U'), key('Enter', 'ArrowLeft').
        Single characters are sent as-is: '?' or 'U' do not add Shift by themselves."""
        actions = []
        for combo in combos:
            mods, k = parse_combo(combo)
            actions += [{'type': 'keyDown', 'value': v} for v in mods]
            actions += [{'type': 'keyDown', 'value': k}, {'type': 'keyUp', 'value': k}]
            actions += [{'type': 'keyUp', 'value': v} for v in reversed(mods)]
        self.perform(key_source(actions))

    def key_down(self, name):
        """Hold a key (e.g. key_down('Alt') then key('n')) until key_up() or release()."""
        self.perform(key_source([{'type': 'keyDown', 'value': key_value(name)}]))

    def key_up(self, name):
        self.perform(key_source([{'type': 'keyUp', 'value': key_value(name)}]))

    def type_text(self, text):
        """Type characters one by one ('\\n' presses Enter, '\\t' Tab) into the focused element."""
        actions = []
        for ch in text:
            v = {'\n': KEYS['enter'], '\t': KEYS['tab']}.get(ch, ch)
            actions += [{'type': 'keyDown', 'value': v}, {'type': 'keyUp', 'value': v}]
        if actions:
            self.perform(key_source(actions))


def _expression_body_forced(expr):
    return expr if re.search(r'\breturn\b', expr) else 'return (%s\n);' % expr


def _format_error(e):
    where = ''
    if e.get('source'):
        where = '  (%s:%s:%s)' % (e['source'], e.get('line', 0), e.get('column', 0))
    return '%s: %s%s' % (e.get('kind', 'error'), e.get('message', ''), where)
