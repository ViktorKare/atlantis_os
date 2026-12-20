#!/usr/bin/env python3
"""Standalone tests for tool_registry.py and the agent loop's argument and
result handling — run: python3 agent/test_tools.py
No framework (repo has no test runner); prints one line per case, exits non-zero on failure."""
import sys
import tool_registry as reg

CASES = []
def case(fn):
    CASES.append((fn.__name__, fn))
    return fn

def names(surface, perms):
    return reg.tool_names(surface, perms)

# ── toolsets ─────────────────────────────────────────────────────────────────
@case
def pipeline_has_no_ask_user():
    assert 'ask_user' not in names('pipeline', {'files': True, 'web': True})

@case
def chat_adds_ask_user_only_with_tools():
    assert names('chat', {'files': True})[0] == 'ask_user'
    assert names('chat', {}) == []
    assert names('chat', None) == []

@case
def brain_cannot_write():
    n = names('brain', {})          # fixed permissions, agent ignored
    assert 'read_file' in n and 'web_fetch' in n
    assert not {'write_file', 'edit_file', 'run_command'} & set(n)

@case
def editor_proposes_instead_of_writing():
    n = names('editor', {'files': True, 'shell': True, 'web': True})
    assert 'propose_edit' in n and 'run_command' in n
    assert not {'write_file', 'edit_file', 'web_fetch'} & set(n)
    assert reg.client_tool_names(n) == {'ask_user', 'propose_edit', 'propose_new_file', 'propose_rewrite'}

@case
def unknown_surface_is_refused():
    try:
        names('nope', {})
    except ValueError:
        return
    raise AssertionError('expected ValueError')

@case
def every_listed_tool_exists():
    for surface, groups in reg.SURFACES.items():
        for ns in groups.values():
            for n in ns:
                assert n in reg.TOOLS, f'{surface}: {n}'

@case
def alias():
    assert reg.canonical('list_dir') == 'list_files'

# ── validate_args ────────────────────────────────────────────────────────────
@case
def valid_args_pass_and_extras_drop():
    args, err = reg.validate_args('read_file', {'path': 'a.txt', 'bogus': 1})
    assert err is None and args == {'path': 'a.txt'}

@case
def missing_required():
    args, err = reg.validate_args('write_file', {'path': 'a.txt'})
    assert args is None and '"content"' in err['error'] and 'expected' in err

@case
def empty_content_is_allowed():
    args, err = reg.validate_args('write_file', {'path': 'a.txt', 'content': ''})
    assert err is None

@case
def coercions():
    args, err = reg.validate_args('run_command', {'command': 'ls', 'timeout': '5'})
    assert err is None and args['timeout'] == 5
    args, err = reg.validate_args('browser_type', {'ref': 3.0, 'text': 7, 'submit': 'true'})
    assert err is None and args == {'ref': 3, 'text': '7', 'submit': True}

@case
def wrong_type():
    args, err = reg.validate_args('browser_click', {'ref': 'the button'})
    assert args is None and '"ref" must be integer' in err['error']

@case
def bool_is_not_an_integer():
    args, err = reg.validate_args('browser_click', {'ref': True})
    assert args is None

@case
def step_limit_setting():
    w = _worker()
    assert w.agent_max_steps({}) == 200 and w.agent_max_steps(None) == 200
    assert w.agent_max_steps({'agentMaxSteps': '25'}) == 25
    assert w.agent_max_steps({'agentMaxSteps': 9999}) == 500
    assert w.agent_max_steps({'agentMaxSteps': 'x'}) == 200
    assert '25 model calls' in w.step_limit_error(25)

@case
def browser_tools_only_with_playwright():
    saved = reg._browser_ok
    try:
        perms = {'files': True, 'browser': True}
        reg._browser_ok = False
        got = names('pipeline', perms)
        assert 'read_file' in got and not any(n.startswith('browser_') for n in got), got
        reg._browser_ok = True
        assert 'browser_navigate' in names('pipeline', perms)
    finally:
        reg._browser_ok = saved

@case
def environment_note_names_missing_programs():
    w = _worker()
    saved_note, saved_which, saved_ok = w._env_note, w.shutil.which, reg._browser_ok
    try:
        w._env_note, reg._browser_ok = None, False
        w.shutil.which = lambda p: '/usr/bin/' + p if p in ('python3', 'git') else None
        note = w.environment_note()
        assert 'python3, git' in note and 'Not installed:' in note and 'node' in note, note
        assert 'no browser' in note, note
    finally:
        w._env_note, w.shutil.which, reg._browser_ok = saved_note, saved_which, saved_ok

# ── loop helpers (worker.py) ─────────────────────────────────────────────────
def _worker():
    import worker
    return worker

@case
def bad_json_arguments():
    w = _worker()
    args, err = w.parse_tool_args('{not json')
    assert args is None and 'not valid JSON' in err['error']
    assert w.parse_tool_args('{"a": 1}') == ({'a': 1}, None)
    assert w.parse_tool_args('') == ({}, None)
    assert w.parse_tool_args('[1]')[0] is None

@case
def results_are_capped():
    w = _worker()
    text = w.tool_result_text('x' * 50000, w.tool_result_cap(4096))
    assert len(text) < 4300 and 'cut' in text
    assert w.tool_result_text({'ok': True}, 100) == '{"ok": true}'

@case
def local_services_blocked():
    w = _worker()
    port = w._atlantis_port()
    assert w.local_service_block(f'http://127.0.0.1:{port}/api/settings')
    assert w.local_service_block('http://localhost:11434/api/tags')
    assert w.local_service_block('http://127.0.0.1:8123/') is None
    assert w.local_service_block('https://example.com/') is None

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
