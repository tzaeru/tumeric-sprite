"""Smoke scenario: the editor page loads and logs no console errors.

Scenario modules export test_*(browser, server) functions; see run_browser_tests.py. Run with
    python3 tests/run_browser_tests.py --e2e -k smoke
"""
import time


def test_app_loads_without_console_errors(browser, server):
    browser.goto('index.html')
    browser.frames(2)
    time.sleep(0.5)  # let the bootstrap's fetches (palette, file list) settle
    errors = browser.errors()
    assert not errors, 'console errors on load:\n' + '\n'.join(errors)
