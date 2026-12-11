#!/usr/bin/env python3
"""Run the editor's browser tests in headless Firefox (standard library only).

    python3 tests/run_browser_tests.py               # in-page unit tests (web/tests.html)
    python3 tests/run_browser_tests.py --e2e         # scenarios in tests/e2e/
    python3 tests/run_browser_tests.py --all -k undo # both; e2e filtered by name

Every run builds a throwaway project (fixtures.make_project) and starts server.py on a free port
with that project as its own, so several runs can go in parallel. Unit mode opens the page
and waits for window.__testResults = {passed, failed, failures: [{name, message}]}.

An e2e scenario is any function test_*(browser, server) in tests/e2e/*.py (parameters are passed by
name; `project` and `artifacts` are also available). Each test gets a fresh project and server, and
so a fresh origin with empty localStorage; the browser is shared and reset to about:blank. The
project is the fixture's, with rooms and moods set up; a scenario for another kind of project sets
`test_x.project = f`, and f(project) changes the fresh project before its server starts. Raise
unittest.SkipTest to skip. Failures save <artifacts>/<module>.<test>.png and .txt.

Exit status: 0 all passed, 1 test failures, 2 timeout or harness error.
"""
import argparse
import importlib.util
import inspect
import os
import re
import signal
import sys
import tempfile
import time
import traceback
import unittest

TESTS_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, TESTS_DIR)

from browser import Firefox, MarionetteError, WaitTimeout  # noqa: E402
from fixtures import Server, temp_project  # noqa: E402

E2E_DIR = os.path.join(TESTS_DIR, 'e2e')


def _sigterm(signum, frame):
    raise SystemExit(128 + signum)  # unwinds the context managers, so Firefox and the server stop


def _indent(text, prefix='    '):
    return '\n'.join(prefix + line for line in str(text).rstrip().splitlines())


def _tail(text, lines=40):
    return '\n'.join(text.rstrip().splitlines()[-lines:])


def _new_browser(args):
    return Firefox(width=args.width, height=args.height, headless=not args.headed).start()


def run_unit(args):
    """Open the in-page test page and report window.__testResults."""
    with temp_project() as project:
        server = Server(project).start()
        try:
            status, _ = server.request('GET', args.page)
            if status != 200:
                print('%s%s answered HTTP %s; is the test page there?' % (server.url, args.page, status))
                return 2
            with _new_browser(args) as browser:
                browser.base_url = server.url
                print('Unit tests: %s%s (server.py)' % (server.url, args.page))
                started = time.monotonic()
                browser.goto(args.page)
                try:
                    results = browser.wait_for('window.__testResults', timeout=args.timeout,
                                               message='window.__testResults')
                except WaitTimeout as e:
                    print('TIMEOUT: %s' % e)
                    print('Server log (tail):\n' + _indent(_tail(server.log())))
                    _save_screenshot(browser, args.screenshot)
                    return 2
                elapsed = time.monotonic() - started
                status = _report_unit(results, browser.errors(), elapsed, args)
                _save_screenshot(browser, args.screenshot)
                return status
        finally:
            server.stop()


def _save_screenshot(browser, path):
    if not path:
        return
    try:
        browser.screenshot(path)
        print('Screenshot: %s' % os.path.abspath(path))
    except (MarionetteError, OSError) as e:
        print('Screenshot failed: %s' % e)


def _report_unit(results, errors, elapsed, args):
    if not isinstance(results, dict) or 'failed' not in results:
        print('window.__testResults has an unexpected shape: %r' % (results,))
        return 2
    failures = results.get('failures') or []
    for f in failures:
        print('FAIL %s' % f.get('name', '?'))
        print(_indent(f.get('message', '')))
        if f.get('stack'):
            print(_indent(f['stack'], '      '))
    extra = ''.join(', %s %s' % (results[k], k) for k in ('skipped', 'todo') if results.get(k))
    print('%s: %s passed, %s failed%s (%.1f s)'
          % (args.page, results.get('passed', 0), results.get('failed', 0), extra, elapsed))
    if errors:
        print('Console errors (%d):' % len(errors))
        print(_indent('\n'.join(errors)))
    failed = bool(results.get('failed')) or bool(failures)
    if errors and args.strict_console:
        failed = True
    return 1 if failed else 0


# -- e2e -----------------------------------------------------------------------------------------

def discover(e2e_dir, pattern=None):
    """[(id, function)] for every test_* function in e2e_dir/*.py, in file then source order."""
    tests = []
    for name in sorted(os.listdir(e2e_dir)):
        if not name.endswith('.py') or name.startswith('_'):
            continue
        mod_name = 'e2e_' + name[:-3]
        spec = importlib.util.spec_from_file_location(mod_name, os.path.join(e2e_dir, name))
        module = importlib.util.module_from_spec(spec)
        sys.modules[mod_name] = module
        spec.loader.exec_module(module)
        funcs = [f for n, f in vars(module).items()
                 if n.startswith('test_') and inspect.isfunction(f) and f.__module__ == mod_name]
        funcs.sort(key=lambda f: f.__code__.co_firstlineno)
        for f in funcs:
            test_id = '%s.%s' % (name[:-3], f.__name__)
            if pattern and not re.search(pattern, test_id):
                continue
            tests.append((test_id, f))
    return tests


def _call(func, available):
    params = inspect.signature(func).parameters
    unknown = [p for p in params if p not in available]
    if unknown:
        raise TypeError('%s takes unknown parameter(s) %s; available: %s'
                        % (func.__name__, ', '.join(unknown), ', '.join(available)))
    return func(**{p: available[p] for p in params})


def run_e2e(args):
    e2e_dir = os.path.abspath(args.e2e_dir)
    try:
        tests = discover(e2e_dir, args.k)
    except Exception:
        print('Could not import e2e scenarios from %s:\n%s' % (e2e_dir, _indent(traceback.format_exc())))
        return 2
    if not tests:
        print('No e2e tests found in %s%s' % (e2e_dir, ' matching %r' % args.k if args.k else ''))
        return 2
    artifacts = os.path.abspath(args.artifacts)
    counts = {'passed': 0, 'failed': 0, 'skipped': 0}
    started = time.monotonic()
    browser = None
    try:
        for test_id, func in tests:
            if browser is None:
                browser = _new_browser(args)
            outcome, browser = _run_one(test_id, func, browser, args, artifacts)
            counts[outcome] += 1
    finally:
        if browser is not None:
            browser.close()
    print('e2e: %(passed)d passed, %(failed)d failed, %(skipped)d skipped' % counts
          + ' (%.1f s)' % (time.monotonic() - started))
    if counts['failed']:
        print('Artifacts: %s' % artifacts)
    return 1 if counts['failed'] else 0


def _run_one(test_id, func, browser, args, artifacts):
    """Run one scenario -> ('passed'|'failed'|'skipped', browser to use next)."""
    t0 = time.monotonic()
    with temp_project() as project:
        server = None
        try:
            getattr(func, 'project', lambda path: None)(project)  # the scenario's own kind of project
            server = Server(project).start()
            browser.base_url = server.url
            browser.release()
            browser.goto('about:blank')
            if (browser.width, browser.height) != (args.width, args.height):
                browser.set_viewport(args.width, args.height)
            _call(func, {'browser': browser, 'server': server, 'project': project, 'artifacts': artifacts})
            errors = browser.errors() if args.strict_console else []
            if errors:
                raise AssertionError('console errors:\n' + '\n'.join(errors))
        except unittest.SkipTest as e:
            print('SKIP %s: %s' % (test_id, e))
            return 'skipped', browser
        except BaseException as e:
            if isinstance(e, (KeyboardInterrupt, SystemExit)):
                raise
            browser = _report_failure(test_id, browser, server, args, time.monotonic() - t0)
            return 'failed', browser
        finally:
            if server is not None:
                server.stop()
    print('PASS %s (%.1f s)' % (test_id, time.monotonic() - t0))
    return 'passed', browser


def _report_failure(test_id, browser, server, args, elapsed):
    """Print the traceback, save screenshot and details; restart Firefox if it died."""
    etype, exc, tb = sys.exc_info()
    while tb is not None and tb.tb_frame.f_code.co_filename == __file__:
        tb = tb.tb_next  # hide the runner's own frames
    tb = ''.join(traceback.format_exception(etype, exc, tb or exc.__traceback__))
    print('FAIL %s (%.1f s)' % (test_id, elapsed))
    print(_indent(tb))
    artifacts = os.path.abspath(args.artifacts)
    os.makedirs(artifacts, exist_ok=True)
    base = os.path.join(artifacts, test_id)
    alive = True
    errors = []
    try:
        browser.screenshot(base + '.png')
        errors = browser.errors()
        print('    screenshot: %s.png' % base)
    except (MarionetteError, OSError, RuntimeError) as e:
        alive = False
        print('    no screenshot: %s' % e)
    if errors and not all(e in tb for e in errors):
        print('    console errors:\n' + _indent('\n'.join(errors), '      '))
    server_log = server.log() if server is not None else ''
    with open(base + '.txt', 'w', encoding='utf-8') as f:
        f.write('%s\n\n%s\n' % (test_id, tb))
        f.write('Console errors:\n%s\n\n' % ('\n'.join(errors) or '(none)'))
        f.write('Server log:\n%s\n' % (server_log or '(empty)'))
        if not alive:
            f.write('\nFirefox log:\n%s\n' % browser.log())
    if not alive:
        browser.close()
        return _new_browser(args)
    return browser


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('--e2e', action='store_true', help='run e2e scenarios instead of the unit test page')
    ap.add_argument('--all', action='store_true', help='run the unit test page and the e2e scenarios')
    ap.add_argument('--page', default='tests.html', help='unit test page relative to the web root (default tests.html)')
    ap.add_argument('--timeout', type=float, default=60, help='seconds to wait for window.__testResults (default 60)')
    ap.add_argument('--screenshot', help='save a screenshot of the unit test page here')
    ap.add_argument('--e2e-dir', default=E2E_DIR, help='folder with e2e scenario modules (default tests/e2e)')
    ap.add_argument('-k', metavar='REGEX', help='only e2e tests whose "module.test_name" matches')
    ap.add_argument('--artifacts', default=os.path.join(tempfile.gettempdir(), 'tumeric-sprite-e2e'),
                    help='where failing e2e tests leave screenshots and logs')
    ap.add_argument('--strict-console', action='store_true', help='treat console errors as failures')
    ap.add_argument('--headed', action='store_true', help='show the Firefox window (debugging)')
    ap.add_argument('--width', type=int, default=1600, help=argparse.SUPPRESS)
    ap.add_argument('--height', type=int, default=1000, help=argparse.SUPPRESS)
    args = ap.parse_args()
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, _sigterm)

    status = 0
    try:
        if args.all or not args.e2e:
            status = max(status, run_unit(args))
        if args.all or args.e2e:
            status = max(status, run_e2e(args))
    except KeyboardInterrupt:
        print('Interrupted.')
        return 130
    except (RuntimeError, MarionetteError, OSError) as e:
        print('Harness error: %s' % e)
        return 2
    return status


if __name__ == '__main__':
    sys.exit(main())
