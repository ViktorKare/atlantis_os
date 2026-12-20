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

@case
def write_file_appends_in_parts():
    import tempfile, os
    w = _worker()
    with tempfile.TemporaryDirectory() as d:
        args, bad = reg.validate_args('write_file', {'path': 'PLAN.md', 'content': 'part 2', 'append': 'true'})
        assert bad is None and args['append'] is True, bad
        assert w.exec_tool('write_file', {'path': 'PLAN.md', 'content': 'part 1\n'}, work_root=d)['ok']
        r = w.exec_tool('write_file', args, work_root=d)
        assert r.get('appended') and open(os.path.join(d, 'PLAN.md')).read() == 'part 1\npart 2', r
        w.exec_tool('write_file', {'path': 'PLAN.md', 'content': 'new'}, work_root=d)
        assert open(os.path.join(d, 'PLAN.md')).read() == 'new'

@case
def reviewer_sees_changed_files():
    import tempfile, os, time
    w = _worker()
    with tempfile.TemporaryDirectory() as d:
        open(os.path.join(d, 'old.txt'), 'w').write('keep')
        open(os.path.join(d, 'gone.txt'), 'w').write('x')
        os.makedirs(os.path.join(d, 'node_modules'))
        before = w.workspace_files(d)
        assert w.changed_files_report(before, d) == ''
        time.sleep(0.01)
        open(os.path.join(d, 'index.html'), 'w').write('<h1>CV analysis</h1>\n' * 400)
        open(os.path.join(d, 'node_modules', 'lib.js'), 'w').write('skip me')
        open(os.path.join(d, 'logo.png'), 'wb').write(b'\x89PNG\0\0')
        os.remove(os.path.join(d, 'gone.txt'))
        rep = w.changed_files_report(before, d, cap=2000)
        assert '--- index.html (8400 bytes, new)' in rep and '<h1>CV analysis</h1>' in rep, rep[:300]
        assert '[... file continues]' in rep and 'logo.png' in rep and 'binary' in rep
        assert 'Deleted: gone.txt' in rep and 'node_modules' not in rep and 'old.txt' not in rep
        assert w.changed_files_report(None, d) == ''

@case
def big_workspace_reports_tool_writes():
    import tempfile, os
    w = _worker()
    with tempfile.TemporaryDirectory() as d:
        for i in range(30):
            open(os.path.join(d, f'f{i}.txt'), 'w').write('x')
        saved = w.workspace_files
        w.workspace_files = lambda root, limit=5000: saved(root, limit=10)   # "too big to scan"
        try:
            assert w.workspace_files(d) is None
            t0 = __import__('time').time()
            w.exec_tool('write_file', {'path': 'plans/PLAN.md', 'content': '# Plan'}, work_root=d)
            rep = w.changed_files_report(None, d, since=t0)
            assert '--- plans/PLAN.md (6 bytes, written)' in rep and '# Plan' in rep, rep
            assert not w.git_workspace_ready(d) and not os.path.exists(os.path.join(d, '.git'))
        finally:
            w.workspace_files = saved
        assert not w.git_workspace_ready(os.path.expanduser('~'))

@case
def engine_context_from_models_list():
    import engines
    assert engines._context_of({'id': 'qwen4', 'context_length': 65536, 'meta': {'n_ctx': 65536}}) == 65536
    assert engines._context_of({'id': 'm', 'max_model_len': 32768}) == 32768
    assert engines._context_of({'id': 'm', 'meta': {'n_ctx_train': 8192}}) == 8192
    assert engines._context_of({'id': 'm', 'context_length': True}) == 0
    assert engines.model_context({'base_url': 'http://127.0.0.1:9/v1', 'name': 'Down'}, 'm', timeout=1) == 0

@case
def pipelines_get_their_own_folder():
    import tempfile, os, contextlib, sqlite3
    from pathlib import Path
    w = _worker()
    saved_root, saved_db = w.get_fs_root, w.db_session
    mem = sqlite3.connect(':memory:')
    mem.execute('CREATE TABLE pipelines (id TEXT, work_dir TEXT)')
    mem.execute("INSERT INTO pipelines VALUES ('42', '')")
    @contextlib.contextmanager
    def fake_db():
        yield mem
    with tempfile.TemporaryDirectory() as d:
        w.get_fs_root, w.db_session = (lambda: Path(d)), fake_db
        try:
            root = w.pipeline_work_root({'id': '42', 'name': 'Create CV analysis website!', 'work_dir': ''})
            assert root == os.path.join(d, 'pipelines', 'create-cv-analysis-website') and os.path.isdir(root), root
            assert mem.execute("SELECT work_dir FROM pipelines WHERE id='42'").fetchone()[0] == root
            shared = os.path.join(d, 'library', 'zone', 'pipelines')
            r2 = w.pipeline_work_root({'id': '7', 'name': '', 'work_dir': None}, {'pipelinesFolder': shared})
            assert r2 == os.path.join(shared, 'pipeline-7'), r2
            assert w.pipeline_work_root({'id': '42', 'work_dir': '/srv/site '}) == '/srv/site'
        finally:
            w.get_fs_root, w.db_session = saved_root, saved_db

@case
def checkers_see_agent_instructions():
    w = _worker()
    planner = {'id': 'p1', 'name': 'Planner', 'role': 'planner',
               'system_prompt': 'Only make the plan, do not write code.\nStore plans in your zone.',
               'agent_goal': 'A plan', 'expected_output': 'PLAN.md'}
    text = w.agent_rules_text(planner)
    assert 'do not write code' in text and 'Goal: A plan' in text and 'Expected output: PLAN.md' in text
    assert w.agent_rules_text({'system_prompt': 'x' * 50}, cap=20).endswith('[...]')
    assert w.agent_rules_text({}) == '' and w.agent_rules_text(None) == ''
    msgs = w.build_orchestrator_prompt({'goal': 'Site'}, [planner], [], '')
    body = msgs[0]['content']
    assert 'instructions: "Only make the plan, do not write code. Store plans in your zone."' in body, body[:600]
    assert 'broke them' in body

@case
def new_loop_on_by_default():
    w = _worker()
    assert all(w.new_loop_enabled({}, s) for s in w.NEW_LOOP_SURFACES)
    assert not w.new_loop_enabled({'newAgentLoop': []}, 'pipeline')
    assert w.new_loop_enabled({'newAgentLoop': ['chat']}, 'chat')
    assert not w.new_loop_enabled({'newAgentLoop': ['chat']}, 'pipeline')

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
