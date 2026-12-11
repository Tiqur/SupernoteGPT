"""Time mock relay round-trips using exported RELAY_URL and RELAY_TOKEN."""

import json
import os
import statistics
import time
import urllib.error
import urllib.request
import uuid


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def main():
    base = os.environ.get('RELAY_URL', '').rstrip('/')
    token = os.environ.get('RELAY_TOKEN', '')
    if not base.startswith('https://') or not token:
        raise SystemExit('Export an HTTPS RELAY_URL and RELAY_TOKEN first.')
    opener = urllib.request.build_opener(NoRedirect())
    room = f'timing-{uuid.uuid4().hex}'

    def post(route, expected, body=b''):
        req = urllib.request.Request(
            f'{base}/{route}?room={room}', data=body,
            headers={
                'Authorization': f'Bearer {token}',
                'Content-Type': 'application/json',
                'User-Agent': 'SupernoteGPT-Relay-Timing/1.0',
            },
        )
        with opener.open(req, timeout=10) as res:
            if res.status != expected:
                raise SystemExit(f'/{route}: expected HTTP {expected}, got {res.status}.')
            return res.read()

    for mode, phases in [('direct', [None] * 10), ('2.5s cadence', [0.1, 0.6, 1.1, 1.6, 2.1])]:
        totals = []
        for phase in phases:
            if phase is not None:
                post('poll', 204)
                deadline = time.monotonic() + 2.5
                time.sleep(phase)
            nonce = uuid.uuid4().hex
            started = time.monotonic()
            post('send', 202, json.dumps({'type': 'ask', 'prompt': nonce}).encode())
            sent = time.monotonic()
            if phase is not None:
                time.sleep(max(0, deadline - sent))
            polling = time.monotonic()
            received = post('poll', 200)
            finished = time.monotonic()
            if json.loads(received).get('prompt') != nonce:
                raise SystemExit('Relay returned the wrong payload.')
            post('poll', 204)
            totals.append((finished - started) * 1000)
            print(f'{mode}: send {(sent-started)*1000:.0f} ms, poll {(finished-polling)*1000:.0f} ms, total {totals[-1]:.0f} ms', flush=True)
        print(f'{mode}: {len(totals)} verified, min/median/max {min(totals):.0f}/{statistics.median(totals):.0f}/{max(totals):.0f} ms', flush=True)


if __name__ == '__main__':
    try:
        main()
    except urllib.error.HTTPError as exc:
        raise SystemExit(f'Relay returned HTTP {exc.code}.') from None
    except (OSError, ValueError):
        raise SystemExit('Relay request timed out, failed, or returned invalid data.') from None
