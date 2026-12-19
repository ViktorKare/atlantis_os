#!/usr/bin/env python3
"""Starts mcp_server.py as a subprocess and speaks MCP to it over stdio —
run: python3 agent/test_mcp.py
No framework (repo has no test runner); prints one line per case, exits non-zero on failure."""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).parent


class Client:
    def __init__(self, *args):
        self.p = subprocess.Popen([sys.executable, str(HERE / 'mcp_server.py'), *args],
                                  stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                  text=True, cwd=str(HERE))
        self.n = 0

    def send(self, method, params=None, notify=False):
        msg = {'jsonrpc': '2.0', 'method': method, **({'params': params} if params is not None else {})}
        if not notify:
            self.n += 1
            msg['id'] = self.n
        self.p.stdin.write(json.dumps(msg) + '\n')
        self.p.stdin.flush()
        if notify:
            return None
        return json.loads(self.p.stdout.readline())

    def close(self):
        self.p.stdin.close()
        self.p.wait(timeout=5)


CASES = []
def case(fn):
    CASES.append((fn.__name__, fn))
    return fn

ROOT = tempfile.mkdtemp(prefix='atlantis-mcp-')
Path(ROOT, 'hello.txt').write_text('hi there')


@case
def handshake_and_listing():
    c = Client('--root', ROOT)
    r = c.send('initialize', {'protocolVersion': '2025-06-18', 'capabilities': {},
                              'clientInfo': {'name': 'test', 'version': '0'}})
    assert r['result']['protocolVersion'] == '2025-06-18' and 'tools' in r['result']['capabilities']
    assert c.send('notifications/initialized', notify=True) is None
    names = [t['name'] for t in c.send('tools/list')['result']['tools']]
    assert 'read_file' in names and 'web_search' in names and 'run_command' not in names, names
    assert 'ask_user' not in names and 'propose_edit' not in names
    assert c.send('ping')['result'] == {}
    c.close()

@case
def unknown_protocol_version_gets_ours():
    c = Client('--root', ROOT)
    r = c.send('initialize', {'protocolVersion': '1999-01-01'})
    assert r['result']['protocolVersion'] == '2025-06-18'
    c.close()

@case
def call_read_file_inside_root():
    c = Client('--root', ROOT)
    r = c.send('tools/call', {'name': 'read_file', 'arguments': {'path': 'hello.txt'}})['result']
    assert not r['isError'] and 'hi there' in r['content'][0]['text']
    r = c.send('tools/call', {'name': 'list_dir', 'arguments': {'path': '.'}})['result']
    assert 'hello.txt' in r['content'][0]['text']
    c.close()

@case
def errors_are_marked():
    c = Client('--root', ROOT)
    r = c.send('tools/call', {'name': 'read_file', 'arguments': {}})['result']
    assert r['isError'] and 'missing required' in r['content'][0]['text']
    r = c.send('tools/call', {'name': 'run_command', 'arguments': {'command': 'id'}})['result']
    assert r['isError'] and 'disabled' in r['content'][0]['text']
    r = c.send('tools/call', {'name': 'read_file', 'arguments': {'path': '../../etc/passwd'}})['result']
    assert r['isError'], r
    assert c.send('no/such/method')['error']['code'] == -32601
    c.close()

@case
def read_only_and_shell_groups():
    c = Client('--root', ROOT, '--groups', 'files,shell', '--read-only')
    names = [t['name'] for t in c.send('tools/list')['result']['tools']]
    assert 'write_file' not in names and 'edit_file' not in names and 'run_command' in names, names
    r = c.send('tools/call', {'name': 'run_command', 'arguments': {'command': 'pwd'}})['result']
    assert not r['isError'] and os.path.realpath(ROOT) in r['content'][0]['text'], r
    c.close()

@case
def stdout_carries_only_protocol():
    c = Client('--root', ROOT)
    c.send('tools/call', {'name': 'web_fetch', 'arguments': {'url': 'http://127.0.0.1:1/'}})
    r = c.send('ping')   # a stray log line on stdout would break this parse
    assert r['result'] == {}
    c.close()


def main():
    failed = 0
    for name, fn in CASES:
        try:
            fn()
            print(f'  ok    {name}')
        except Exception as e:
            failed += 1
            print(f'  FAIL  {name}: {e!r}')
    print(f'{len(CASES) - failed}/{len(CASES)} passed')
    sys.exit(1 if failed else 0)

if __name__ == '__main__':
    main()
