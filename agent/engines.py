"""OpenAI-compatible engines: Basalt, llama.cpp, vLLM, LM Studio, cloud APIs.

Engines are kept in the `engines` setting as a list of
    {"id": "basalt", "name": "Basalt", "base_url": "http://host:8080/v1", "api_key": "..."}
(api_key may be "file:/path/to/keyfile" to keep the key out of the database)
and a model on one of them is written "<engine id>::<model>", e.g.
"basalt::qwen4", wherever Atlantis takes a model name (agents, chat, tiers).
Plain names without "::" stay Ollama models, as before.

This module only speaks HTTP; the agent loop that uses it lives in worker.py
(openai_agentic), next to the Ollama loop.
"""
import json
import os
import re
import time
import urllib.error
import urllib.request

SEP = '::'


def slug(name):
    return re.sub(r'[^a-z0-9]+', '-', (name or '').lower()).strip('-') or 'engine'


def load_engines(cfg):
    out, seen = [], set()
    for e in (cfg or {}).get('engines') or []:
        if not isinstance(e, dict) or not (e.get('base_url') or '').strip():
            continue
        eid = slug(e.get('id') or e.get('name'))
        if eid in seen:
            continue
        seen.add(eid)
        out.append({'id': eid, 'name': (e.get('name') or eid).strip(),
                    'base_url': e['base_url'].strip().rstrip('/'),
                    'api_key': _key(e.get('api_key')),
                    # Optional: a Basalt manager (tools/basalt_manager.py) next to the engine,
                    # for model sizes, downloads and switching models from the Models page.
                    'manager': (e.get('manager') or '').strip().rstrip('/')})
    return out


def parse_params(name):
    """(35.0, 3.0) for 'Qwen4-35B-A3B-NVFP4', (8.0, None) for '8.0B', (None, None) when the
    name doesn't say. Same rule as tools/basalt_manager.py."""
    m = re.search(r'(?<![\d.])(\d+(?:\.\d+)?)B(?:-A(\d+(?:\.\d+)?)B)?(?![a-z])', name or '')
    if not m:
        return None, None
    return float(m.group(1)), (float(m.group(2)) if m.group(2) else None)


def params_label(total, active=None):
    if total is None:
        return ''
    return f'{total:g}B, {active:g}B active' if active else f'{total:g}B'


def manager_request(engine, method, path, body=None, timeout=20):
    """JSON from the engine's Basalt manager. Raises ValueError when it has none."""
    if not engine.get('manager'):
        raise ValueError(f"{engine['name']} has no manager URL in Settings > Engines")
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(engine['manager'] + path, data=data, method=method,
                                 headers={'Content-Type': 'application/json',
                                          'Authorization': f"Bearer {engine['api_key']}"})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def _manager_sizes(engine):
    """{alias: (total, active)} from the manager's config listing, or {} without one."""
    if not engine.get('manager'):
        return {}
    try:
        packs = manager_request(engine, 'GET', '/packs', timeout=3)
        return {m['alias']: (m.get('params'), m.get('active_params')) for m in packs.get('config_models') or []}
    except Exception:
        return {}


def _key(value):
    """An API key, or "file:/path" to read it from a private file, so it
    needn't sit in data.db (which may be on a shared drive)."""
    value = (value or '').strip()
    if value.startswith('file:'):
        try:
            with open(os.path.expanduser(value[5:].strip())) as f:
                return f.read().strip()
        except OSError:
            return ''
    return value


def split_model(model):
    """('basalt', 'qwen4') for 'basalt::qwen4'; (None, model) for an Ollama model."""
    if model and SEP in model:
        eid, name = model.split(SEP, 1)
        return eid, name
    return None, model


def find_engine(cfg, engine_id):
    return next((e for e in load_engines(cfg) if e['id'] == engine_id), None)


def _request(engine, path, body=None, timeout=300):
    headers = {'Content-Type': 'application/json'}
    if engine.get('api_key'):
        headers['Authorization'] = f"Bearer {engine['api_key']}"
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(engine['base_url'] + path, data=data, headers=headers,
                                 method='POST' if data is not None else 'GET')
    return urllib.request.urlopen(req, timeout=timeout)


def http_error_text(engine, e):
    msg = ''
    try:
        raw = e.read().decode('utf-8', errors='replace')
        try:
            j = json.loads(raw)
            err = j.get('error')
            msg = err.get('message') if isinstance(err, dict) else (err or j.get('detail') or raw)
        except ValueError:
            msg = raw
    except Exception:
        pass
    return f"{engine['name']} HTTP {e.code}: {(msg or e.reason or '').strip()[:500]}"


def list_models(engine, timeout=4):
    """Model ids the engine serves, or raises."""
    with _request(engine, '/models', timeout=timeout) as r:
        data = json.load(r)
    return [m.get('id') for m in data.get('data') or [] if m.get('id')]


_MODELS_CACHE = {'at': 0.0, 'key': None, 'value': None}
_CONTEXT_CACHE = {}   # (base_url, model) -> (monotonic time, tokens)


def _context_of(entry):
    """The context window in a /models entry: Basalt and others say context_length,
    vLLM max_model_len, llama.cpp meta.n_ctx. 0 when it says nothing."""
    meta = entry.get('meta') if isinstance(entry.get('meta'), dict) else {}
    for v in (entry.get('context_length'), entry.get('max_model_len'), entry.get('max_context'),
              entry.get('context_window'), meta.get('n_ctx'), meta.get('n_ctx_train')):
        if isinstance(v, int) and not isinstance(v, bool) and v > 0:
            return v
    return 0


def model_context(engine, model, timeout=4, max_age=300):
    """Tokens of context the engine gives `model`, from its /models list; 0 when
    the engine does not say or cannot be reached. Cached for a few minutes."""
    key = (engine.get('base_url'), model)
    hit = _CONTEXT_CACHE.get(key)
    if hit and time.monotonic() - hit[0] < max_age:
        return hit[1]
    tokens = 0
    try:
        with _request(engine, '/models', timeout=timeout) as r:
            data = json.load(r)
        tokens = next((_context_of(m) for m in data.get('data') or [] if m.get('id') == model), 0)
    except Exception:
        tokens = 0
    _CONTEXT_CACHE[key] = (time.monotonic(), tokens)
    return tokens


def all_models(cfg, max_age=20):
    """[{'id': 'basalt::qwen4', 'engine': 'Basalt', 'model': 'qwen4'}], plus
    per-engine errors, cached briefly so the web app's model poll stays cheap."""
    engines = load_engines(cfg)
    key = json.dumps(engines, sort_keys=True)
    now = time.monotonic()
    if _MODELS_CACHE['key'] == key and now - _MODELS_CACHE['at'] < max_age:
        return _MODELS_CACHE['value']
    models, errors = [], {}
    for e in engines:
        try:
            sizes = _manager_sizes(e)
            for m in list_models(e):
                total, active = sizes.get(m) or parse_params(m)
                models.append({'id': f"{e['id']}{SEP}{m}", 'engine': e['name'], 'engine_id': e['id'],
                               'model': m, 'params': total, 'active_params': active,
                               'params_label': params_label(total, active)})
        except urllib.error.HTTPError as err:
            errors[e['id']] = http_error_text(e, err)
        except Exception as err:
            errors[e['id']] = f"{e['name']}: {err}"
    value = {'models': models, 'errors': errors}
    _MODELS_CACHE.update(at=now, key=key, value=value)
    return value


def to_openai_messages(messages):
    """Atlantis/Ollama-style history -> chat-completions messages."""
    out = []
    for m in messages:
        role = m.get('role')
        if role == 'tool':
            msg = {'role': 'tool', 'content': m.get('content') or ''}
            if m.get('tool_call_id'):
                msg['tool_call_id'] = m['tool_call_id']
            out.append(msg)
        elif role == 'assistant' and m.get('tool_calls'):
            calls = []
            for i, tc in enumerate(m['tool_calls']):
                fn = tc.get('function', {})
                args = fn.get('arguments', {})
                calls.append({'id': tc.get('id') or f'call_{i}', 'type': 'function',
                              'function': {'name': fn.get('name', ''),
                                           'arguments': args if isinstance(args, str) else json.dumps(args)}})
            out.append({'role': 'assistant', 'content': m.get('content') or None, 'tool_calls': calls})
        elif role in ('system', 'user', 'assistant'):
            out.append({'role': role, 'content': m.get('content') or ''})
    return out


def chat_body(model, messages, tools=None, think=None, options=None, stream=True, json_mode=False):
    body = {'model': model, 'messages': to_openai_messages(messages), 'stream': stream}
    if stream:
        body['stream_options'] = {'include_usage': True}
    if tools:
        body['tools'] = tools
    if think is False:
        body['reasoning_effort'] = 'none'
    for k in ('temperature', 'top_p', 'max_tokens'):
        if (options or {}).get(k) is not None:
            body[k] = options[k]
    if json_mode:
        body['response_format'] = {'type': 'json_object'}
    return body


def stream_chat(engine, body, timeout=300):
    """Yield ('content', text), ('thinking', text), ('tool_calls', [calls]) and
    ('usage', dict) from a streamed chat completion. Tool calls arrive in
    pieces; they are assembled and yielded once, at the end."""
    calls = {}
    with _request(engine, '/chat/completions', body, timeout=timeout) as resp:
        for raw in resp:
            line = raw.decode('utf-8', errors='replace').strip()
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
                err = chunk['error']
                raise RuntimeError(err.get('message') if isinstance(err, dict) else str(err))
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
                    slot = calls.setdefault(tc.get('index', len(calls)),
                                            {'id': None, 'name': '', 'arguments': ''})
                    if tc.get('id'):
                        slot['id'] = tc['id']
                    fn = tc.get('function') or {}
                    if fn.get('name'):
                        slot['name'] += fn['name']
                    if fn.get('arguments'):
                        slot['arguments'] += fn['arguments']
    if calls:
        yield 'tool_calls', [{'id': c['id'] or f'call_{i}',
                              'function': {'name': c['name'], 'arguments': c['arguments']}}
                             for i, c in sorted(calls.items())]


def chat_once(engine, model, messages, json_mode=False, max_tokens=None, timeout=300):
    """Single non-tool call. Returns (text, error)."""
    body = chat_body(model, messages, stream=True, json_mode=json_mode,
                     options={'max_tokens': max_tokens} if max_tokens else None)
    content, thinking = [], []
    try:
        for kind, value in stream_chat(engine, body, timeout=timeout):
            if kind == 'content':
                content.append(value)
            elif kind == 'thinking':
                thinking.append(value)
    except urllib.error.HTTPError as e:
        return None, http_error_text(engine, e)
    except Exception as e:
        return None, f"{engine['name']}: {e}"
    return ''.join(content) or ''.join(thinking), None
