# Browser runtime (Step 81, in progress)

`veltravia_engine/browser.py` is the Playwright-based browser runtime: one isolated Chromium
context per owner session, a policy that judges every request (not only the one the agent asked
for), risk classification, and approvals that name a single action and expire.

Run its tests with a real browser:

```
pip install playwright
VELTRAVIA_CHROME_PATH=/usr/bin/google-chrome python3 -m pytest tests/test_browser.py
```

`VELTRAVIA_CHROME_PATH` is only needed when the bundled Playwright shell is not downloaded; the
tests skip rather than pass when no browser can be launched.
