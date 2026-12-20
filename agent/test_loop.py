#!/usr/bin/env python3
"""Tests for loop.py with a scripted model: no engine, no network (except
the local socket used by the cancel test) — run: python3 agent/test_loop.py
No framework (repo has no test runner); prints one line per case, exits non-zero on failure."""
import http.server
import json
import sys
import threading
import time

import loop
import tool_registry

CASES = []
def case(fn):
    CASES.append((fn.__name__, fn))
    return fn


class Script:
    """Adapter that replays one list of events per model call and records
    the messages it was sent."""
    name = 'Fake'

    def __init__(self, *turns, context=0):
        self.turns = list(turns)
        self.sent = []
        self.context = context

    def context_tokens(self):
        return self.context

    def stream(self, model, messages, tools, think=None, options=None, cancel=None):
        self.sent.append([dict(m) for m in messages])
        turn = self.turns.pop(0) if self.turns else [('content', 'fallback')]
        for ev in turn:
            if ev[0] == 'raise':
                raise ev[1]
            if ev[0] == 'sleep':
                time.sleep(ev[1])
                continue
            yield ev


def call(name, args, cid='c1'):
    return ('tool_calls', [{'id': cid, 'name': name, 'arguments': args}])


TOOLS = tool_registry.toolset('chat', {'files': True})
USER = [{'role': 'user', 'content': 'go'}]


def run(adapter, **kw):
    ran = []
    events = []
    result = kw.pop('tool_result', {'entries': ['a.py', 'b.txt']})
    def exec_tool(name, args, cancel):
        ran.append((name, args))
        return result
    res = loop.run_agent(adapter, 'm', USER, kw.pop('tools', TOOLS), exec_tool, emit=events.append, **kw)
    return res, ran, events


@case
def plain_answer():
    res, ran, ev = run(Script([('content', 'Hel'), ('content', 'lo')]))
    assert res.stop_reason == 'done' and res.text == 'Hello' and not ran
    assert [e['chunk'] for e in ev if e['type'] == 'step_chunk'] == ['Hel', 'lo']

@case
def tool_then_answer_with_ids():
    a = Script([('content', 'Looking. '), call('list_files', '{"path": "x"}', 'abc')], [('content', 'Two files.')])
    res, ran, ev = run(a)
    assert res.stop_reason == 'done' and res.text == 'Two files.', res
    assert ran == [('list_files', {'path': 'x'})]
    tool_msg = a.sent[1][-1]
    assert tool_msg['role'] == 'tool' and tool_msg['tool_call_id'] == 'abc'
    assert a.sent[1][-2]['tool_calls'][0]['id'] == 'abc'
    assert [e['id'] for e in ev if e['type'] == 'tool_call'] == ['abc']

@case
def alias_name_runs_canonical_tool():
    res, ran, _ = run(Script([call('list_dir', {'path': 'x'})], [('content', 'ok')]))
    assert ran == [('list_files', {'path': 'x'})]

@case
def bad_json_goes_back_to_model():
    a = Script([call('read_file', '{oops')], [('content', 'sorry')])
    res, ran, _ = run(a)
    assert not ran and res.stop_reason == 'done'
    assert 'not valid JSON' in a.sent[1][-1]['content'] and a.sent[1][-1].get('is_error')

@case
def unknown_tool_is_refused_with_list():
    a = Script([call('run_command', {'command': 'rm -rf /'})], [('content', 'ok')])
    res, ran, _ = run(a)
    assert not ran
    assert 'Tool not available: run_command' in a.sent[1][-1]['content']

@case
def missing_argument():
    a = Script([call('read_file', {})], [('content', 'ok')])
    run(a)
    content = json.loads(a.sent[1][-1]['content'])
    assert 'missing required "path"' in content['error'] and 'expected' in content

@case
def step_limit_is_reported():
    a = Script(*[[('content', f's{i} '), call('list_files', {'path': '.'}, f'c{i}')] for i in range(5)])
    res, ran, _ = run(a, max_steps=3)
    assert res.stop_reason == 'step_limit' and 'step limit' in res.error and len(ran) == 3

@case
def length_stop_is_reported():
    res, _, _ = run(Script([('content', 'half an ans'), ('finish', 'length')]))
    assert res.stop_reason == 'length' and res.text == 'half an ans'

@case
def nudge_only_when_asked():
    res, _, _ = run(Script([('content', 'I will list files')], [call('list_files', {'path': '.'})], [('content', 'done')]))
    assert res.stop_reason == 'done' and res.text == 'I will list files'
    a = Script([('content', 'I will list files')], [call('list_files', {'path': '.'})], [('content', 'done')])
    res, ran, _ = run(a, nudge=True)
    assert res.text == 'done' and ran and loop.NUDGE_TEXT in a.sent[1][-1]['content']

@case
def no_nudge_after_tools_were_used():
    a = Script([call('list_files', {'path': '.'})], [('content', 'Two files.')], [('content', 'should not be asked')])
    res, ran, _ = run(a, nudge=True)
    assert res.text == 'Two files.' and len(a.sent) == 2

@case
def client_tools_go_to_the_browser():
    asked = []
    def ask(name, args):
        asked.append(name)
        return 'Blue'
    a = Script([call('ask_user', {'question': 'Color?'})], [('content', 'Blue it is')])
    res, ran, _ = run(a, client_tool_names={'ask_user'}, request_client_tool=ask)
    assert asked == ['ask_user'] and not ran and a.sent[1][-1]['content'] == 'Blue'

@case
def parallel_calls_keep_their_ids():
    a = Script([('tool_calls', [{'id': 'x1', 'name': 'read_file', 'arguments': {'path': 'a'}},
                                {'id': 'x2', 'name': 'read_file', 'arguments': {'path': 'b'}}])],
               [('content', 'ok')])
    res, ran, _ = run(a)
    assert [m['tool_call_id'] for m in a.sent[1] if m['role'] == 'tool'] == ['x1', 'x2']
    assert [r[1]['path'] for r in ran] == ['a', 'b']

@case
def tool_results_are_capped():
    a = Script([call('read_file', {'path': 'big'})], [('content', 'ok')], context=4096)
    run(a, tool_result='x' * 50000)
    assert len(a.sent[1][-1]['content']) < 4300

@case
def old_results_are_trimmed_to_fit():
    turns = [[call('read_file', {'path': f'f{i}'}, f'c{i}')] for i in range(6)] + [[('content', 'ok')]]
    a = Script(*turns, context=4096)
    res, ran, ev = run(a, tool_result='y' * 3500)
    last = a.sent[-1]
    tools = [m for m in last if m['role'] == 'tool']
    assert tools[0]['content'].startswith('[earlier result'), tools[0]['content'][:40]
    assert tools[-1]['content'].startswith('yyy') and tools[-2]['content'].startswith('yyy')
    assert any(e['type'] == 'context_trimmed' for e in ev)
    assert loop.estimate_tokens(last) <= 4096

@case
def engine_error_stops_with_message():
    res, _, _ = run(Script([('raise', loop.EngineError(500, 'Fake HTTP 500: boom'))]))
    assert res.stop_reason == 'error' and 'boom' in res.error

@case
def cancel_during_stream():
    flag = {'c': False}
    a = Script([('content', 'a'), ('sleep', 0.6), ('content', 'b'), ('content', 'c')])
    threading.Timer(0.2, lambda: flag.update(c=True)).start()
    res, _, _ = run(a, cancel=loop.CancelToken(lambda: flag['c'], interval=0.05))
    assert res.stop_reason == 'cancelled', res

@case
def cancel_during_tool():
    flag = {'c': False}
    def exec_tool(name, args, cancel):
        flag['c'] = True
        if cancel.wait(5):
            raise loop.Cancelled()
        return {}
    t = time.time()
    res = loop.run_agent(Script([call('list_files', {'path': '.'})]), 'm', USER, TOOLS, exec_tool,
                         cancel=loop.CancelToken(lambda: flag['c'], interval=0.05))
    assert res.stop_reason == 'cancelled' and time.time() - t < 2

@case
def cancel_while_server_is_silent():
    """The server accepts the request and sends nothing (a model reading a long
    prompt). Cancel must still end the call within about a second."""
    class Silent(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers['Content-Length']))
            time.sleep(10)
        def log_message(self, *a):
            pass
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Silent)
    srv.daemon_threads = True
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    flag = {'c': False}
    threading.Timer(0.5, lambda: flag.update(c=True)).start()
    t = time.time()
    res = loop.run_agent(loop.OllamaAdapter(f'http://127.0.0.1:{srv.server_port}'), 'm', USER, [],
                         lambda *a: {}, cancel=loop.CancelToken(lambda: flag['c'], interval=0.05))
    took = time.time() - t
    srv.shutdown()
    assert res.stop_reason == 'cancelled' and took < 2.5, (res, took)

@case
def unreadable_tool_call_is_retried():
    bad = loop.BadToolCall('write_file', "invalid character '<' looking for beginning of value")
    a = Script([('content', 'Plan done. '), ('raise', bad)],
               [call('write_file', {'path': 'plan.md', 'content': '<h1>Plan</h1>'})], [('content', 'Saved.')])
    res, ran, ev = run(a, tools=tool_registry.toolset('pipeline', {'files': True}))
    assert res.stop_reason == 'done' and res.text == 'Saved.', res
    assert ran == [('write_file', {'path': 'plan.md', 'content': '<h1>Plan</h1>'})]
    feedback = a.sent[1][-1]
    assert feedback['role'] == 'user' and 'could not be read' in feedback['content']
    assert a.sent[1][-2] == {'role': 'assistant', 'content': 'Plan done. '}
    assert any(e['type'] == 'tool_call_rejected' for e in ev)

@case
def unreadable_tool_calls_give_up_eventually():
    bad = loop.BadToolCall('write_file', 'nope')
    res, _, _ = run(Script(*[[('raise', bad)]] * 5))
    assert res.stop_reason == 'error' and 'gave up after 2 retries' in res.error, res

@case
def ollama_stream_error_becomes_bad_tool_call():
    """The exact error Ollama sent in a failed pipeline run on 2026-12-19."""
    class Broken(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            self.rfile.read(int(self.headers['Content-Length']))
            self.send_response(200); self.end_headers()
            self.wfile.write(json.dumps({'message': {'content': 'Writing it. '}}).encode() + b'\n')
            self.wfile.write(json.dumps({'error': 'invalid arguments in call to tool "write_file": invalid '
                             "character '<' looking for beginning of value\nrepair failed to produce valid "
                             'JSON arguments'}).encode() + b'\n')
        def log_message(self, *a):
            pass
    srv = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Broken)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        events = list(loop.OllamaAdapter(f'http://127.0.0.1:{srv.server_port}').stream('m', USER, TOOLS))
    except loop.BadToolCall as e:
        assert e.tool == 'write_file' and "invalid character '<'" in e.detail
    else:
        raise AssertionError(f'no BadToolCall, got {events}')
    finally:
        srv.shutdown()

@case
def anthropic_message_conversion():
    system, msgs = loop.AnthropicAdapter._messages([
        {'role': 'system', 'content': 'S'}, {'role': 'user', 'content': 'go'},
        {'role': 'assistant', 'content': 'hm', 'tool_calls': [
            {'id': 't1', 'function': {'name': 'read_file', 'arguments': {'path': 'a'}}},
            {'id': 't2', 'function': {'name': 'read_file', 'arguments': {'path': 'b'}}}]},
        {'role': 'tool', 'tool_call_id': 't1', 'content': 'A'},
        {'role': 'tool', 'tool_call_id': 't2', 'content': 'B', 'is_error': True}])
    assert system == 'S'
    assert [b['type'] for b in msgs[1]['content']] == ['text', 'tool_use', 'tool_use']
    assert len(msgs) == 3 and [b['tool_use_id'] for b in msgs[2]['content']] == ['t1', 't2']
    assert msgs[2]['content'][1]['is_error'] is True

@case
def cut_off_call_is_not_run():
    # Ollama with a full context: a half write_file (content, no path) and a 'length' stop.
    a = Script([call('write_file', {'content': '# Plan\n...'}), ('finish', 'length')],
               [call('write_file', {'path': 'PLAN.md', 'content': 'part 1'}, 'c2'), ('finish', 'stop')],
               [('content', 'done')], context=16384)
    res, ran, events = run(a)
    assert ran == [('write_file', {'path': 'PLAN.md', 'content': 'part 1'})], ran
    assert res.text == 'done', res
    fb = a.sent[1][-1]['content']
    assert 'length limit' in fb and 'append: true' in fb and '16384' in fb, fb
    assert any(e['type'] == 'tool_call_rejected' for e in events)


@case
def dropped_call_at_length_limit_retries():
    # Ollama drops a cut-off call entirely: no text, no call, just a 'length' stop.
    a = Script([('finish', 'length')], [('content', 'ok')])
    res, ran, _ = run(a)
    assert res.text == 'ok' and res.stop_reason == loop.STOP_DONE, res
    assert 'cut off' in a.sent[1][-1]['content']


@case
def unterminated_arguments_count_as_cut_off():
    # An OpenAI-style engine passes on JSON that ends mid-string, even without a 'length' stop.
    a = Script([call('write_file', '{"path": "a.md", "content": "abc'), ('finish', 'stop')],
               [('content', 'ok')])
    res, ran, _ = run(a)
    assert ran == [] and res.text == 'ok', (ran, res)
    assert loop.args_cut_off('{"a": [1, 2') and not loop.args_cut_off('{"a": x}')


@case
def repeated_cut_offs_stop_without_running():
    half = [call('write_file', {'path': 'a.md', 'content': 'x'}), ('finish', 'length')]
    a = Script(half, half, half, [('content', 'never')])
    res, ran, _ = run(a)
    assert ran == [] and res.stop_reason == loop.STOP_LENGTH, (ran, res)


def _history(n_turns, file_chars=4000, result_chars=4000):
    msgs = [{'role': 'system', 'content': 'You are the Developer.'}, {'role': 'user', 'content': 'Build the site.'}]
    for i in range(n_turns):
        msgs.append({'role': 'assistant', 'content': f'Writing part {i}.', 'tool_calls': [
            {'id': f't{i}', 'function': {'name': 'write_file',
                                         'arguments': {'path': f'js/part{i}.js', 'content': 'x' * file_chars}}}]})
        msgs.append({'role': 'tool', 'tool_call_id': f't{i}', 'tool_name': 'write_file', 'content': 'r' * result_chars})
    return msgs


@case
def compaction_shortens_old_call_arguments():
    msgs = _history(6)
    done = loop.fit_context(msgs, 4500)
    assert done.get('results') and done.get('turns') and 'dropped' not in done, done
    assert loop.estimate_tokens(msgs) <= 4500
    assert msgs[2]['tool_calls'][0]['function']['arguments']['content'].startswith('[sent earlier')
    assert msgs[2]['tool_calls'][0]['function']['arguments']['path'] == 'js/part0.js'
    assert msgs[-2]['tool_calls'][0]['function']['arguments']['content'] == 'x' * 4000   # recent stay whole


@case
def compaction_drops_oldest_turns_with_a_note():
    msgs = _history(30, file_chars=200, result_chars=150)
    done = loop.fit_context(msgs, 1500)
    assert done.get('dropped'), done
    assert [m['role'] for m in msgs[:3]] == ['system', 'user', 'user'], [m['role'] for m in msgs[:4]]
    note = msgs[2]['content']
    assert 'Context compacted' in note and 'write_file x' in note and 'js/part0.js' in note, note
    assert msgs[3]['role'] == 'assistant'   # a tool result never loses its call
    ids = {c['id'] for m in msgs if m.get('tool_calls') for c in m['tool_calls']}
    assert all(m['tool_call_id'] in ids for m in msgs if m['role'] == 'tool')
    assert msgs[-1]['tool_call_id'] == 't29'


@case
def engine_overflow_compacts_and_retries():
    err = loop.EngineError(400, 'Basalt HTTP 400: request exceeds the context window: prompt (65716 tokens) '
                                'leaves no room to answer in the context (65536)')
    assert loop.context_overflow(err.args[-1]) == 65716
    assert loop.context_overflow('HTTP 500: out of memory') == 0
    a = Script([('raise', err)], [('content', 'done')], context=8000)
    res, ran, events = run(a)
    assert res.text == 'done' and res.stop_reason == loop.STOP_DONE, res
    assert any(e['type'] == 'context_trimmed' and e.get('overflow') for e in events)


@case
def measured_tokens_tighten_the_estimate():
    # The engine counts 2x the estimate: the next call must be compacted to fit.
    big = 'y' * 12000
    a = Script([call('read_file', {'path': 'a'}), ('usage', {'prompt_tokens': 3000})],
               [call('read_file', {'path': 'b'}, 'c2')], [call('read_file', {'path': 'c'}, 'c3')],
               [('content', 'ok')], context=6000)
    res, ran, events = run(a, tool_result={'content': big})
    assert res.text == 'ok', res
    assert any(e['type'] == 'context_trimmed' for e in events), [e['type'] for e in events]


@case
def openai_message_conversion():
    import engines
    out = engines.to_openai_messages([
        {'role': 'assistant', 'content': '', 'tool_calls': [
            {'id': 't1', 'function': {'name': 'read_file', 'arguments': {'path': 'a'}}}]},
        {'role': 'tool', 'tool_call_id': 't1', 'tool_name': 'read_file', 'content': 'A', 'is_error': True}])
    assert out[0]['tool_calls'][0]['function']['arguments'] == '{"path": "a"}'
    assert out[1] == {'role': 'tool', 'content': 'A', 'tool_call_id': 't1'}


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
