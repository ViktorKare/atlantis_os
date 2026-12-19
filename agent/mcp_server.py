#!/usr/bin/env python3
"""Atlantis's agent tools as an MCP server (stdio, standard library only).

Any MCP client (Claude Code, Claude Desktop, other agents) can use the same
file, web, shell and browser tools Atlantis agents use, with the same
argument checks and the same limits (agents can't reach the Atlantis API or
the local Ollama, results are capped).

Run it locally or over ssh, for example in an MCP client config:
    {"command": "ssh", "args": ["viktor@server", "python3",
     "/home/viktor/library/projects/atlantis_os/agent/mcp_server.py",
     "--groups", "files,web", "--root", "/home/viktor/projects/demo"]}

Options:
    --groups files,web,shell,browser   permission groups to expose (default files,web)
    --root DIR                         workspace the file and shell tools are confined to
                                       (default: Atlantis's code-session root, else home)
    --read-only                        leave out write_file and edit_file
"""
import argparse
import json
import sys

# Importing the worker sets up logging to stdout, and stdout is the protocol
# channel here: keep the real one for messages and send everything else to stderr.
PROTOCOL = sys.stdout
sys.stdout = sys.stderr

import tool_registry   # noqa: E402
import worker          # noqa: E402

SERVER_INFO = {'name': 'atlantis', 'version': '1.0.0'}
PROTOCOL_VERSIONS = ('2025-06-18', '2025-03-26', '2024-11-05')
WRITE_TOOLS = {'write_file', 'edit_file'}


def exposed_tools(groups, read_only):
    names = tool_registry.tool_names('pipeline', {g: True for g in groups})
    return [n for n in names if not (read_only and n in WRITE_TOOLS)]


def tool_listing(names):
    out = []
    for n in names:
        t = tool_registry.TOOLS[n]
        out.append({'name': n, 'description': t['description'],
                    'inputSchema': {'type': 'object', 'properties': t['properties'],
                                    'required': t['required']}})
    return out


def call_tool(names, root, name, arguments):
    name = tool_registry.canonical(name)
    if name not in names:
        return {'content': [{'type': 'text', 'text': f'Unknown or disabled tool: {name}'}], 'isError': True}
    args, bad = tool_registry.validate_args(name, arguments or {})
    result = bad if bad is not None else worker.exec_tool(name, args, work_root=root)
    text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
    is_error = isinstance(result, dict) and 'error' in result
    return {'content': [{'type': 'text', 'text': worker.tool_result_text(text, 50000)}], 'isError': is_error}


def handle(msg, state):
    """Response dict for one JSON-RPC message, or None for notifications."""
    method, mid = msg.get('method'), msg.get('id')
    params = msg.get('params') or {}
    if mid is None:
        return None   # notifications (initialized, cancelled): nothing to answer

    def ok(result):
        return {'jsonrpc': '2.0', 'id': mid, 'result': result}

    if method == 'initialize':
        asked = params.get('protocolVersion')
        return ok({'protocolVersion': asked if asked in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
                   'capabilities': {'tools': {'listChanged': False}},
                   'serverInfo': SERVER_INFO,
                   'instructions': f"Atlantis agent tools. Files and shell work inside {state['root']}."})
    if method == 'ping':
        return ok({})
    if method == 'tools/list':
        return ok({'tools': tool_listing(state['names'])})
    if method == 'tools/call':
        try:
            return ok(call_tool(state['names'], state['root'], params.get('name', ''), params.get('arguments')))
        except Exception as e:
            return ok({'content': [{'type': 'text', 'text': f'{type(e).__name__}: {e}'}], 'isError': True})
    return {'jsonrpc': '2.0', 'id': mid, 'error': {'code': -32601, 'message': f'Method not found: {method}'}}


def main(argv=None):
    ap = argparse.ArgumentParser(description='Atlantis agent tools over MCP (stdio)')
    ap.add_argument('--groups', default='files,web')
    ap.add_argument('--root', default=None)
    ap.add_argument('--read-only', action='store_true')
    a = ap.parse_args(argv)
    groups = [g.strip() for g in a.groups.split(',') if g.strip()]
    unknown = set(groups) - set(tool_registry.SURFACES['pipeline'])
    if unknown:
        ap.error(f'unknown groups: {", ".join(sorted(unknown))}')
    root = a.root or str(worker.get_fs_root())
    state = {'names': exposed_tools(groups, a.read_only), 'root': root}
    print(f'atlantis mcp: {len(state["names"])} tools, root {root}', file=sys.stderr)

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            reply = {'jsonrpc': '2.0', 'id': None, 'error': {'code': -32700, 'message': 'Parse error'}}
        else:
            batch = msg if isinstance(msg, list) else [msg]
            replies = [r for r in (handle(m, state) for m in batch if isinstance(m, dict)) if r]
            reply = replies if isinstance(msg, list) else (replies[0] if replies else None)
        if reply:
            PROTOCOL.write(json.dumps(reply) + '\n')
            PROTOCOL.flush()


if __name__ == '__main__':
    main()
