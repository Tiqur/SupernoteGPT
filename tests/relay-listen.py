"""Consume relay captures and print timings and sizes, never note contents."""

import argparse
import json
import os
import sys
import termios
import threading
import time
import tty
import urllib.error
import urllib.parse
import urllib.request


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def image_bytes(encoded):
    if not isinstance(encoded, str) or not encoded:
        return 0
    if encoded.startswith('data:'):
        encoded = encoded.partition(',')[2]
    return len(encoded.rstrip('=')) * 3 // 4


class SpaceTimer:
    def __init__(self):
        self.started = None
        self.lock = threading.Lock()

    def listen(self):
        while key := sys.stdin.read(1):
            if key == ' ':
                with self.lock:
                    if self.started is None:
                        self.started = time.monotonic()
                        print('Timer started. Waiting for a capture…', flush=True)

    def finish(self, kind, received):
        with self.lock:
            if kind not in ('ask', 'attach') or self.started is None or received < self.started:
                return ''
            elapsed = received - self.started
            self.started = None
            return f' | Space → capture {elapsed:.3f} s'


def main(timer):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--room', default=os.environ.get('RELAY_ROOM', 'manta-main'))
    args = parser.parse_args()
    base = os.environ.get('RELAY_URL', '').rstrip('/')
    token = os.environ.get('RELAY_TOKEN', '')
    if not base.startswith('https://') or not token:
        raise SystemExit('Export an HTTPS RELAY_URL and RELAY_TOKEN first.')

    url = f'{base}/poll?{urllib.parse.urlencode({"room": args.room})}'
    opener = urllib.request.build_opener(NoRedirect())
    print(f'Listening in {args.room} after the first successful poll. Keep ChatGPT relay tabs disconnected.', flush=True)
    ready = False
    while True:
        req = urllib.request.Request(url, data=b'', headers={
            'Authorization': f'Bearer {token}',
            'User-Agent': 'SupernoteGPT-Relay-Timing/1.0',
        })
        start = time.monotonic()
        try:
            with opener.open(req, timeout=10) as response:
                headers_at = time.monotonic()
                status = response.status
                raw = response.read()
            done = time.monotonic()
            received_ms = time.time() * 1000
        except urllib.error.HTTPError as exc:
            raise SystemExit(f'Poll returned HTTP {exc.code}.') from None
        except OSError:
            print(f'Poll failed after {time.monotonic() - start:.1f}s; retrying in 5s.', flush=True)
            time.sleep(5)
            continue
        if status not in (200, 204):
            raise SystemExit(f'Unexpected poll status: {status}.')
        if not ready:
            if timer:
                threading.Thread(target=timer.listen, daemon=True).start()
            print('Ready: press Space as you send from Supernote. Ctrl+C to stop.' if timer else
                  'Ready: send from Supernote now. Space timing requires a terminal.', flush=True)
            ready = True
        if status == 204:
            time.sleep(2.5)
            continue
        try:
            msg = json.loads(raw)
            if not isinstance(msg, dict):
                raise ValueError
        except ValueError:
            print(f'Invalid relay payload ({len(raw):,} bytes).', flush=True)
            continue
        kind = msg.get('type')
        kind = kind if kind in ('ask', 'attach', 'page') else 'other'
        stamp = msg.get('ts')
        age = f'{received_ms - stamp:.0f} ms' if isinstance(stamp, (int, float)) else 'unknown'
        elapsed = timer.finish(kind, done) if timer else ''
        print(f'{time.strftime("%H:%M:%S")} {kind}: JSON {len(raw):,} B, '
              f'PNG {image_bytes(msg.get("pagePngBase64")):,} B, '
              f'pre-erase PNG {image_bytes(msg.get("preErasePngBase64")):,} B | '
              f'poll {(done-start)*1000:.0f} ms (headers {(headers_at-start)*1000:.0f}, '
              f'body {(done-headers_at)*1000:.0f}) | relay → listener ~{age}{elapsed}', flush=True)


if __name__ == '__main__':
    try:
        if sys.stdin.isatty():
            fd = sys.stdin.fileno()
            settings = termios.tcgetattr(fd)
            try:
                tty.setcbreak(fd)
                main(SpaceTimer())
            finally:
                termios.tcsetattr(fd, termios.TCSADRAIN, settings)
        else:
            main(None)
    except KeyboardInterrupt:
        print('\nStopped.')
