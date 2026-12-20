"""One agent loop for every engine.

    result = run_agent(adapter, model, messages, tools, exec_tool=..., ...)

An adapter turns one model call into a stream of events. Three adapters live
here: Ollama's native /api/chat, any OpenAI-compatible server (Basalt,
llama.cpp, vLLM; see engines.py), and Anthropic's Messages API. The loop
itself knows nothing about HTTP, so tests drive it with a scripted adapter
(test_loop.py).

What the loop guarantees:
- every run ends with a stop reason: done, step_limit, cancelled, length or
  error;
- tool calls carry ids, arguments are checked against the tool registry, and
  bad JSON or unknown tools go back to the model as errors it can act on;
- tool results are capped, and old ones are shortened when the conversation
  outgrows the context window, instead of the engine silently dropping the
  start of the conversation;
- cancel works at any point: while the model reads the prompt (the socket is
  shut), while it writes, and while a tool runs.

Internal message format (Ollama-like, with OpenAI-style ids):
    {'role': 'assistant', 'content': str,
     'tool_calls': [{'id': str, 'function': {'name': str, 'arguments': dict}}]}
    {'role': 'tool', 'tool_call_id': str, 'tool_name': str, 'content': str}
"""
import http.client
import json
import re
import socket
import ssl
import threading
import time
import urllib.parse

import engines
import tool_registry

STOP_DONE, STOP_STEPS, STOP_CANCELLED, STOP_LENGTH, STOP_ERROR = (
    'done', 'step_limit', 'cancelled', 'length', 'error')

MAX_BAD_CALLS = 2


def bad_call_feedback(e):
    return (f'Your call to {e.tool} could not be read: its arguments were not valid JSON ({e.detail}). '
            f'Call {e.tool} again with a JSON object whose string values are properly escaped '
            '(quotes as \\", newlines as \\n). For long file contents, write a shorter file first '
            'and add the rest with edit_file.')


MAX_OVERFLOWS = 3   # retries after the engine refuses a request as too big for its context
_OVERFLOW_RE = re.compile(r'(exceed|too long|too large|maximum context|context (window|length))', re.I)


def context_overflow(message):
    """For an engine error saying the prompt does not fit its context: the prompt's
    token count when the message gives one, else 1. 0 for any other error."""
    msg = message or ''
    if not (_OVERFLOW_RE.search(msg) and re.search(r'context', msg, re.I)):
        return 0
    m = re.search(r'prompt \((\d+) tokens\)|(\d+) tokens? (?:in|of) (?:the )?(?:prompt|messages)', msg)
    return int(m.group(1) or m.group(2)) if m else 1


MAX_CUT_OFF = 2   # retries after the output hit the length limit mid tool call


def cut_off_feedback(context_tokens):
    room = f' (the context holds {context_tokens} tokens in all)' if context_tokens else ''
    return ('Your last reply hit the output length limit' + room + ' while you were writing a '
            'tool call, so the call was cut off and NOT run: nothing was written. Make each call '
            'smaller. For a long file, call write_file with the first part only (a few hundred '
            'lines at most), then add each next part with write_file and append: true. Do not '
            'repeat text you already wrote.')


NUDGE_TEXT = ('Please now execute the plan using the available tools. '
              'Call the tools directly — do not describe what you will do.')


class Cancelled(Exception):
    pass


class EngineError(Exception):
    pass


class BadToolCall(EngineError):
    """The engine could not parse a tool call the model wrote (Ollama aborts
    the stream with "invalid arguments in call to tool ..."). The model can
    fix this, so the loop tells it what went wrong and lets it try again."""
    def __init__(self, tool, detail):
        super().__init__(0, f'Invalid arguments in call to tool "{tool}": {detail}')
        self.tool, self.detail = tool, detail


_BAD_CALL_RE = re.compile(r'invalid arguments in call to tool "([^"]+)":?\s*(.*)', re.S | re.I)


def bad_tool_call(message):
    """BadToolCall for an engine message about unparseable tool arguments, else None."""
    m = _BAD_CALL_RE.search(message or '')
    return BadToolCall(m.group(1), m.group(2).strip()[:300]) if m else None


class CancelToken:
    """Wraps an is_cancelled() callable, polled at most every `interval` s."""

    def __init__(self, is_cancelled=None, interval=0.5):
        self._fn = is_cancelled or (lambda: False)
        self._interval = interval
        self._last = 0.0
        self._set = False

    def is_set(self):
        if self._set:
            return True
        now = time.monotonic()
        if now - self._last >= self._interval:
            self._last = now
            try:
                self._set = bool(self._fn())
            except Exception:
                pass
        return self._set

    def wait(self, seconds):
        """Sleep up to `seconds`; True as soon as the token is set."""
        end = time.monotonic() + seconds
        while not self.is_set():
            left = end - time.monotonic()
            if left <= 0:
                return False
            time.sleep(min(0.1, left))
        return True


class Result:
    def __init__(self, text, stop_reason, error=None, steps=0, usage=None):
        self.text = text
        self.stop_reason = stop_reason
        self.error = error
        self.steps = steps
        self.usage = usage or {}

    def __repr__(self):
        return f'Result(stop={self.stop_reason!r}, steps={self.steps}, error={self.error!r}, text={self.text[:60]!r})'


# ── HTTP that cancel can interrupt ────────────────────────────────────────────

def stream_lines(url, body, headers=None, cancel=None, timeout=300, connect_timeout=10):
    """POST JSON and yield response lines. A watcher thread shuts the socket
    when `cancel` is set, so a cancel lands even while the server is still
    reading a long prompt and has sent nothing yet. Raises Cancelled, or
    EngineError(status, text) for an HTTP error."""
    u = urllib.parse.urlsplit(url)
    cls = http.client.HTTPSConnection if u.scheme == 'https' else http.client.HTTPConnection
    kwargs = {'context': ssl.create_default_context()} if u.scheme == 'https' else {}
    conn = cls(u.hostname, u.port, timeout=connect_timeout, **kwargs)
    done = threading.Event()
    state = {'cancelled': False}

    def watch():
        while not done.wait(0.25):
            if cancel is not None and cancel.is_set():
                state['cancelled'] = True
                try:
                    conn.sock and conn.sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
                return

    try:
        conn.connect()
        conn.sock.settimeout(timeout)
        threading.Thread(target=watch, daemon=True).start()
        path = u.path + (f'?{u.query}' if u.query else '')
        conn.request('POST', path, body=json.dumps(body).encode(),
                     headers={'Content-Type': 'application/json', **(headers or {})})
        resp = conn.getresponse()
        if resp.status >= 400:
            raise EngineError(resp.status, resp.read().decode('utf-8', errors='replace'))
        while True:
            line = resp.readline()
            if not line:
                break
            yield line.decode('utf-8', errors='replace').rstrip('\r\n')
    except (OSError, http.client.HTTPException):
        if state['cancelled']:
            raise Cancelled()
        raise
    finally:
        done.set()
        conn.close()
    if state['cancelled']:
        raise Cancelled()


def _error_message(text):
    try:
        j = json.loads(text)
        err = j.get('error', j)
        return err.get('message') if isinstance(err, dict) else str(err)
    except (ValueError, AttributeError):
        return text.strip()[:500]


# ── Adapters ──────────────────────────────────────────────────────────────────
# stream(model, messages, tools, think, options, cancel) yields
#   ('content', str) | ('thinking', str) | ('tool_calls', [call]) |
#   ('finish', reason) | ('usage', dict)
# where call = {'id': str, 'name': str, 'arguments': str | dict}.

class OllamaAdapter:
    name = 'Ollama'

    def __init__(self, endpoint, num_ctx=0, keep_alive=None):
        self.endpoint = endpoint.rstrip('/')
        self.num_ctx = num_ctx
        self.keep_alive = keep_alive

    def context_tokens(self):
        return self.num_ctx or 0

    def stream(self, model, messages, tools, think=None, options=None, cancel=None):
        opts = dict(options or {})
        if self.num_ctx:
            opts['num_ctx'] = self.num_ctx
        body = {'model': model, 'messages': self._messages(messages), 'stream': True}
        if opts:
            body['options'] = opts
        if tools:
            body['tools'] = tools
        if think is not None:
            body['think'] = think
        if self.keep_alive is not None:
            body['keep_alive'] = self.keep_alive
        try:
            yield from self._read(body, cancel)
        except BadToolCall:
            raise
        except EngineError as e:
            if not e.args[0]:
                raise
            msg = _error_message(e.args[1])
            if think is not None and 'does not support thinking' in msg:
                # Newer Ollama rejects `think` on models without a thinking mode.
                body.pop('think', None)
                yield from self._read(body, cancel)
                return
            raise bad_tool_call(msg) or EngineError(e.args[0], f'Ollama HTTP {e.args[0]}: {msg}')

    def _read(self, body, cancel):
        n = 0
        for line in stream_lines(f'{self.endpoint}/api/chat', body, cancel=cancel):
            if not line.strip():
                continue
            try:
                chunk = json.loads(line)
            except ValueError:
                continue
            if chunk.get('error'):
                raise bad_tool_call(chunk['error']) or EngineError(0, f"Ollama: {chunk['error']}")
            msg = chunk.get('message') or {}
            if msg.get('content'):
                yield 'content', msg['content']
            if msg.get('thinking'):
                yield 'thinking', msg['thinking']
            if msg.get('tool_calls'):
                calls = []
                for tc in msg['tool_calls']:
                    fn = tc.get('function') or {}
                    n += 1
                    calls.append({'id': tc.get('id') or f'call_{n}', 'name': fn.get('name', ''),
                                  'arguments': fn.get('arguments', {})})
                yield 'tool_calls', calls
            if chunk.get('done'):
                yield 'finish', 'length' if chunk.get('done_reason') == 'length' else 'stop'
                yield 'usage', {'prompt_tokens': chunk.get('prompt_eval_count'),
                                'completion_tokens': chunk.get('eval_count')}

    @staticmethod
    def _messages(messages):
        out = []
        for m in messages:
            m = dict(m)
            if m.get('tool_calls'):
                m['tool_calls'] = [{'id': tc.get('id'), 'function': tc['function']} for tc in m['tool_calls']]
            out.append(m)
        return out


class OpenAIAdapter:
    def __init__(self, engine, context_tokens=0):
        self.engine = engine
        self.name = engine['name']
        self._ctx = context_tokens

    def context_tokens(self):
        return self._ctx

    def stream(self, model, messages, tools, think=None, options=None, cancel=None):
        body = engines.chat_body(model, messages, tools=tools, think=think, options=options)
        headers = {'Authorization': f"Bearer {self.engine['api_key']}"} if self.engine.get('api_key') else {}
        calls = {}
        try:
            for line in stream_lines(self.engine['base_url'] + '/chat/completions', body,
                                     headers=headers, cancel=cancel):
                if not line.startswith('data:'):
                    continue
                data = line[5:].strip()
                if data == '[DONE]':
                    break
                try:
                    chunk = json.loads(data)
                except ValueError:
                    continue
                if chunk.get('error'):
                    raise EngineError(0, f"{self.name}: {_error_message(json.dumps(chunk))}")
                if chunk.get('usage'):
                    yield 'usage', chunk['usage']
                for choice in chunk.get('choices') or []:
                    delta = choice.get('delta') or {}
                    if delta.get('content'):
                        yield 'content', delta['content']
                    reasoning = delta.get('reasoning_content') or delta.get('reasoning')
                    if reasoning:
                        yield 'thinking', reasoning
                    for tc in delta.get('tool_calls') or []:
                        slot = calls.setdefault(tc.get('index', len(calls)), {'id': None, 'name': '', 'arguments': ''})
                        slot['id'] = tc.get('id') or slot['id']
                        fn = tc.get('function') or {}
                        slot['name'] += fn.get('name') or ''
                        slot['arguments'] += fn.get('arguments') or ''
                    if choice.get('finish_reason'):
                        yield 'finish', 'length' if choice['finish_reason'] == 'length' else 'stop'
        except EngineError as e:
            if e.args[0]:
                msg = _error_message(e.args[1])
                raise bad_tool_call(msg) or EngineError(e.args[0], f'{self.name} HTTP {e.args[0]}: {msg}')
            raise
        if calls:
            yield 'tool_calls', [{'id': c['id'] or f'call_{i}', 'name': c['name'], 'arguments': c['arguments']}
                                 for i, c in sorted(calls.items())]


class AnthropicAdapter:
    name = 'Anthropic'
    URL = 'https://api.anthropic.com/v1/messages'

    def __init__(self, api_key, max_tokens=8192):
        self.api_key = api_key
        self.max_tokens = max_tokens

    def context_tokens(self):
        return 200000

    def stream(self, model, messages, tools, think=None, options=None, cancel=None):
        if not self.api_key:
            raise EngineError(0, 'No Anthropic API key in Settings > API Keys')
        system, msgs = self._messages(messages)
        body = {'model': model, 'max_tokens': self.max_tokens, 'messages': msgs, 'stream': True}
        if system:
            body['system'] = system
        if tools:
            body['tools'] = [{'name': t['function']['name'], 'description': t['function'].get('description', ''),
                              'input_schema': t['function']['parameters']} for t in tools]
        for k in ('temperature', 'top_p'):
            if (options or {}).get(k) is not None:
                body[k] = options[k]
        headers = {'x-api-key': self.api_key, 'anthropic-version': '2023-06-01'}
        blocks, event = {}, None
        try:
            for line in stream_lines(self.URL, body, headers=headers, cancel=cancel):
                if line.startswith('event:'):
                    event = line[6:].strip()
                    continue
                if not line.startswith('data:'):
                    continue
                try:
                    d = json.loads(line[5:].strip())
                except ValueError:
                    continue
                if event == 'content_block_start':
                    cb = d.get('content_block', {})
                    blocks[d.get('index', 0)] = {'type': cb.get('type'), 'id': cb.get('id'),
                                                 'name': cb.get('name'), 'json': ''}
                elif event == 'content_block_delta':
                    delta, b = d.get('delta', {}), blocks.get(d.get('index', 0))
                    if delta.get('type') == 'text_delta':
                        yield 'content', delta.get('text', '')
                    elif delta.get('type') == 'thinking_delta':
                        yield 'thinking', delta.get('thinking', '')
                    elif delta.get('type') == 'input_json_delta' and b is not None:
                        b['json'] += delta.get('partial_json', '')
                elif event == 'message_delta':
                    reason = (d.get('delta') or {}).get('stop_reason')
                    if reason:
                        yield 'finish', 'length' if reason == 'max_tokens' else 'stop'
                    if d.get('usage'):
                        yield 'usage', d['usage']
                elif event == 'error':
                    raise EngineError(0, f"Anthropic: {(d.get('error') or {}).get('message', d)}")
        except EngineError as e:
            if e.args[0]:
                raise EngineError(e.args[0], f'Anthropic HTTP {e.args[0]}: {_error_message(e.args[1])}')
            raise
        calls = [{'id': b['id'], 'name': b['name'], 'arguments': b['json'] or '{}'}
                 for _, b in sorted(blocks.items()) if b['type'] == 'tool_use']
        if calls:
            yield 'tool_calls', calls

    @staticmethod
    def _messages(messages):
        system, out = [], []
        for m in messages:
            role = m.get('role')
            if role == 'system':
                system.append(m.get('content') or '')
            elif role == 'tool':
                block = {'type': 'tool_result', 'tool_use_id': m.get('tool_call_id'),
                         'content': m.get('content') or ''}
                if m.get('is_error'):
                    block['is_error'] = True
                # Consecutive tool results share one user turn.
                if out and out[-1]['role'] == 'user' and isinstance(out[-1]['content'], list) \
                        and all(b.get('type') == 'tool_result' for b in out[-1]['content']):
                    out[-1]['content'].append(block)
                else:
                    out.append({'role': 'user', 'content': [block]})
            elif role == 'assistant' and m.get('tool_calls'):
                content = [{'type': 'text', 'text': m['content']}] if m.get('content') else []
                for tc in m['tool_calls']:
                    args = tc['function'].get('arguments') or {}
                    content.append({'type': 'tool_use', 'id': tc['id'], 'name': tc['function']['name'],
                                    'input': args if isinstance(args, dict) else {}})
                out.append({'role': 'assistant', 'content': content})
            elif role in ('user', 'assistant'):
                out.append({'role': role, 'content': m.get('content') or ''})
        return '\n\n'.join(s for s in system if s), out


# ── Context window ────────────────────────────────────────────────────────────

def estimate_tokens(messages, scale=1.0):
    """Rough count (about 4 characters per token), enough to act before the
    engine silently drops the start of the conversation. `scale` corrects it with
    what the engine really counted on earlier calls (code runs nearer 3 per token)."""
    chars = 0
    for m in messages:
        chars += len(m.get('content') or '') + 8
        if m.get('tool_calls'):
            chars += len(json.dumps(m['tool_calls']))
    return int(chars / 4 * scale)


def _shorten_call_args(args, keep=300):
    """Tool-call arguments with long string values (file contents, edits, scripts)
    replaced by a note: the call already ran, so the model needs only its shape."""
    if not isinstance(args, dict):
        return args, False
    out, changed = {}, False
    for k, v in args.items():
        if isinstance(v, str) and len(v) > keep and not v.startswith('[sent earlier'):
            out[k] = f'[sent earlier: {len(v)} characters, removed to fit the context window]'
            changed = True
        else:
            out[k] = v
    return out, changed


def _compaction_note(removed):
    """A user message standing in for removed turns: which tools ran, which files
    were written, so the model knows what it already did."""
    tools, files = {}, []
    for m in removed:
        for c in m.get('tool_calls') or []:
            fn = c.get('function') or {}
            name = fn.get('name', '?')
            tools[name] = tools.get(name, 0) + 1
            args = fn.get('arguments') if isinstance(fn.get('arguments'), dict) else {}
            if name in ('write_file', 'edit_file') and args.get('path') and args['path'] not in files:
                files.append(args['path'])
    did = ', '.join(f'{n} x{k}' for n, k in sorted(tools.items(), key=lambda x: -x[1])) or 'no tools'
    note = (f'[Context compacted: {len(removed)} earlier messages were removed to fit the context '
            f'window. Tool calls in them: {did}.')
    if files:
        note += ' Files written or edited: ' + ', '.join(files[:40]) + ('...' if len(files) > 40 else '') + '.'
    return note + ' Your task above still stands. Read any file again if you need its current content.]'


def fit_context(messages, budget_tokens, keep_recent=2, scale=1.0):
    """Compact the conversation in place until the estimate fits the budget, in
    stages: (1) shorten old tool results, oldest first; (2) shorten the arguments
    and long text of old assistant turns; (3) drop the oldest turns, keeping the
    opening messages and the last few, with a note of what they did. The last
    `keep_recent` tool results and turns stay whole. Returns a dict of what was
    done ({} when nothing was needed)."""
    def over():
        return estimate_tokens(messages, scale) > budget_tokens
    if not budget_tokens or not over():
        return {}
    done = {}
    # (1) old tool results
    tool_idx = [i for i, m in enumerate(messages) if m.get('role') == 'tool']
    for i in (tool_idx[:-keep_recent] if keep_recent else tool_idx):
        content = messages[i].get('content') or ''
        if len(content) > 200 and not content.startswith('[earlier result'):
            messages[i] = {**messages[i], 'content':
                           f'[earlier result of {messages[i].get("tool_name", "a tool")} removed to fit '
                           f'the context window ({len(content)} characters); call the tool again if needed]'}
            done['results'] = done.get('results', 0) + 1
            if not over():
                return done
    # (2) old assistant turns: call arguments and long text
    asst_idx = [i for i, m in enumerate(messages) if m.get('role') == 'assistant']
    for i in asst_idx[:-keep_recent] if keep_recent else asst_idx:
        m = messages[i]
        changed = False
        calls = []
        for c in m.get('tool_calls') or []:
            fn = c.get('function') or {}
            args, ch = _shorten_call_args(fn.get('arguments'))
            changed |= ch
            calls.append({**c, 'function': {**fn, 'arguments': args}})
        content = m.get('content') or ''
        if len(content) > 1500:
            content = content[:600] + f'\n[... {len(content) - 600} more characters removed to fit the context window]'
            changed = True
        if changed:
            messages[i] = {**m, 'content': content, **({'tool_calls': calls} if calls else {})}
            done['turns'] = done.get('turns', 0) + 1
            if not over():
                return done
    # (3) drop the oldest turns: keep the leading system/user messages and the
    # last `keep_recent` turns, cutting only where an assistant turn starts so
    # every tool result keeps its call. Drop as little as fits.
    head = 0
    while head < len(messages) and messages[head].get('role') in ('system', 'user'):
        head += 1
    starts = [i for i in range(head, len(messages)) if messages[i].get('role') == 'assistant']
    last = starts[-max(1, keep_recent)] if len(starts) > max(1, keep_recent) else None
    if last is None:
        return done
    for cut in [i for i in starts if head < i <= last]:
        trial = (messages[:head] + [{'role': 'user', 'content': _compaction_note(messages[head:cut])}]
                 + messages[cut:])
        if estimate_tokens(trial, scale) <= budget_tokens or cut == last:
            done['dropped'] = cut - head
            messages[:] = trial
            break
    return done


def result_cap(context_tokens):
    """Characters of one tool result the model gets to see."""
    if not context_tokens:
        return 12000
    return max(2000, min(12000, context_tokens))   # about a quarter of the window


def result_text(result, cap):
    text = result if isinstance(result, str) else json.dumps(result, ensure_ascii=False)
    if len(text) > cap:
        text = (text[:cap] + f'\n[... cut: the result was {len(text)} characters, only the first '
                f'{cap} are shown. Ask for a smaller part if you need more.]')
    return text


def args_cut_off(raw):
    """True when raw arguments are JSON that stops early (the error is at the very end),
    as when the output ran out mid call; False for whole or otherwise broken JSON."""
    if not isinstance(raw, str) or not raw.strip():
        return False
    try:
        json.loads(raw)
        return False
    except ValueError as e:
        # A string that never closes runs to the end of the input: cut off too.
        return (str(e).startswith('Unterminated string')
                or getattr(e, 'pos', 0) >= len(raw.rstrip()) - 1)


def parse_args(raw):
    """(dict, None) or (None, error result)."""
    if isinstance(raw, dict):
        return raw, None
    if raw in (None, ''):
        return {}, None
    if isinstance(raw, str):
        try:
            parsed = json.loads(raw)
        except ValueError as e:
            return None, {'error': f'The arguments were not valid JSON ({e}). Call the tool again '
                                   'with a JSON object.', 'raw': raw[:500]}
        if isinstance(parsed, dict):
            return parsed, None
    return None, {'error': 'The arguments must be a JSON object.'}


# ── The loop ──────────────────────────────────────────────────────────────────

def run_agent(adapter, model, messages, tools, exec_tool, *, emit=None, cancel=None,
              client_tool_names=(), request_client_tool=None, think=None, options=None,
              max_steps=10, nudge=False, step_idx=0):
    """Run model calls and tool calls until the model answers without tools.

    exec_tool(name, args, cancel) runs a server tool and returns a result.
    request_client_tool(name, args) blocks until the browser answers.
    emit(event) receives the same events the classic loops sent:
    step_chunk, step_thinking, tool_calls_started, tool_call, plus
    context_trimmed when old tool results were shortened.
    Returns a Result; .text is the final answer (the model's last turn)."""
    emit = emit or (lambda e: None)
    cancel = cancel if isinstance(cancel, CancelToken) else CancelToken(cancel)
    msgs = list(messages)
    allowed = {t['function']['name'] for t in tools or []}
    client_tool_names = set(client_tool_names or ())
    context = adapter.context_tokens()
    cap = result_cap(context)
    budget = int(context * 0.8) if context else 0
    nudged = not nudge
    used_tools = False
    bad_calls = 0
    cut_offs = 0
    last_text, all_text, thinking, usage = '', [], [], {}

    scale = 1.0          # estimate_tokens correction, learnt from the engine's own counts
    overflows = 0        # requests the engine refused as too big for its context
    for step in range(1, max_steps + 1):
        trimmed = fit_context(msgs, budget, scale=scale)
        if trimmed:
            emit({'type': 'context_trimmed', 'stepIndex': step_idx, **trimmed})
        sent_estimate = estimate_tokens(msgs)
        text, calls, finish = [], [], 'stop'
        pending = []

        def flush():
            for e in pending:
                emit(e)
            pending.clear()

        try:
            for kind, value in adapter.stream(model, msgs, tools, think=think, options=options, cancel=cancel):
                if kind == 'content':
                    text.append(value)
                    pending.append({'type': 'step_chunk', 'stepIndex': step_idx, 'chunk': value})
                elif kind == 'thinking':
                    thinking.append(value)
                    pending.append({'type': 'step_thinking', 'stepIndex': step_idx, 'chunk': value})
                elif kind == 'tool_calls':
                    calls.extend(value)
                elif kind == 'finish':
                    finish = value
                elif kind == 'usage':
                    usage = value or usage
                if len(pending) >= 20:
                    flush()
                if cancel.is_set():
                    raise Cancelled()
        except Cancelled:
            flush()
            return Result(''.join(all_text + text), STOP_CANCELLED, 'cancelled', step, usage)
        except BadToolCall as e:
            flush()
            bad_calls += 1
            if bad_calls > MAX_BAD_CALLS:
                return Result(''.join(all_text + text), STOP_ERROR, f'{e.args[1]} (gave up after '
                              f'{MAX_BAD_CALLS} retries)', step, usage)
            emit({'type': 'tool_call_rejected', 'stepIndex': step_idx, 'tool': e.tool, 'reason': e.detail})
            partial = ''.join(text)
            if partial:
                all_text.append(partial)
                msgs.append({'role': 'assistant', 'content': partial})
            msgs.append({'role': 'user', 'content': bad_call_feedback(e)})
            continue
        except EngineError as e:
            flush()
            # Too big for the engine's context after all: count more tightly,
            # compact again and retry, a few times at most.
            if budget and context_overflow(e.args[-1]) and overflows < MAX_OVERFLOWS:
                overflows += 1
                scale = max(scale * 1.3, (context_overflow(e.args[-1]) or 0) / max(1, sent_estimate) * 1.05)
                emit({'type': 'context_trimmed', 'stepIndex': step_idx, 'overflow': True})
                continue
            return Result(''.join(all_text), STOP_ERROR, e.args[-1], step, usage)
        except Exception as e:
            flush()
            return Result(''.join(all_text), STOP_ERROR, f'{adapter.name}: {e}', step, usage)
        flush()
        # Learn how far off the estimate runs for this model (only ever upwards:
        # engines with a prompt cache may count only the new part).
        real = (usage or {}).get('prompt_tokens')
        if isinstance(real, int) and sent_estimate > 1000 and real > sent_estimate * scale:
            scale = min(3.0, real / sent_estimate)

        content = ''.join(text)
        if content:
            all_text.append(content)
            last_text = content

        # Cut off at the length limit while writing a tool call: the engine either
        # dropped the call (Ollama, nothing but a 'length' stop) or passed on a half
        # one (a missing "path", or JSON ending mid-string). Running a half call could
        # save a truncated file, so run none of them and ask for smaller calls.
        if tools and ((finish == 'length' and (calls or not content.strip()))
                      or any(args_cut_off(c['arguments']) for c in calls)):
            if cut_offs >= MAX_CUT_OFF:
                return Result(''.join(all_text), STOP_LENGTH,
                              'The model kept hitting the output length limit in the middle of a '
                              f'tool call ({cut_offs + 1} times), so the call was not run.', step, usage)
            cut_offs += 1
            emit({'type': 'tool_call_rejected', 'stepIndex': step_idx,
                  'tool': ', '.join(c['name'] for c in calls) or '(unfinished call)',
                  'reason': 'output hit the length limit mid tool call; asked for smaller parts'})
            if content:
                msgs.append({'role': 'assistant', 'content': content})
            msgs.append({'role': 'user', 'content': cut_off_feedback(context)})
            continue

        if not calls:
            if finish == 'length':
                return Result(last_text or ''.join(thinking), STOP_LENGTH,
                              'The model stopped because it ran out of output length.', step, usage)
            # Nudge only a model that described a plan instead of acting: once,
            # and only before it has called any tool.
            if tools and content and not nudged and not used_tools:
                nudged = True
                msgs += [{'role': 'assistant', 'content': content}, {'role': 'user', 'content': NUDGE_TEXT}]
                continue
            return Result(last_text or ''.join(thinking), STOP_DONE, None, step, usage)

        used_tools = True
        # Check every call before running any, so the UI sees the batch at once.
        checked = []
        for c in calls:
            name = tool_registry.canonical(c['name'])
            args, bad = parse_args(c['arguments'])
            if bad is None:
                if name not in allowed:
                    bad = {'error': f'Tool not available: {c["name"]}. Available: {", ".join(sorted(allowed)) or "none"}.'}
                else:
                    args, bad = tool_registry.validate_args(name, args)
            checked.append((c['id'], name, args, bad))
        msgs.append({'role': 'assistant', 'content': content, 'tool_calls': [
            {'id': cid, 'function': {'name': name, 'arguments': args if args is not None else {}}}
            for cid, name, args, bad in checked]})
        emit({'type': 'tool_calls_started', 'stepIndex': step_idx, 'calls': [
            {'id': cid, 'tool': name, 'args': args if args is not None else {}} for cid, name, args, bad in checked]})

        for cid, name, args, bad in checked:
            if cancel.is_set():
                return Result(''.join(all_text), STOP_CANCELLED, 'cancelled', step, usage)
            if bad is not None:
                result = bad
            elif name in client_tool_names:
                result = request_client_tool(name, args)
            else:
                try:
                    result = exec_tool(name, args, cancel)
                except Cancelled:
                    return Result(''.join(all_text), STOP_CANCELLED, 'cancelled', step, usage)
                except Exception as e:
                    result = {'error': f'{type(e).__name__}: {e}'}
            is_error = isinstance(result, dict) and 'error' in result
            emit({'type': 'tool_call', 'stepIndex': step_idx, 'id': cid, 'tool': name, 'result': result})
            msgs.append({'role': 'tool', 'tool_call_id': cid, 'tool_name': name,
                         'content': result_text(result, cap), **({'is_error': True} if is_error else {})})

    return Result(last_text or ''.join(all_text), STOP_STEPS,
                  f'Stopped after {max_steps} model calls without finishing (step limit). '
                  'The task may be only partly done.', max_steps, usage)
