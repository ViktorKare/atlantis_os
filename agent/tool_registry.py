"""The one list of agent tools.

Every surface (pipelines, Chat, Tasks, Brain, the code editor) gets its tool
definitions from here, and the server decides which tools a run may use. The
web app no longer keeps its own copies.

A tool belongs to a permission group (an agent's `tools` setting, e.g.
{"files": true, "shell": true}). Client tools are answered by the browser
(ask_user, the editor's propose_* review cards) instead of running on the
server.
"""
import importlib.util
import json

EDIT_REGION_HELP = (
    'Write the NEW version of just the region you are changing. Use a comment line '
    'containing "..." (e.g. "// ... existing code ...") for unchanged spans: everything you '
    'skip is kept as-is. START and END each region with 1-3 unchanged lines copied from the '
    'file; these anchor lines locate the region (close-enough copies are fine). For a pure '
    'insertion, include the existing line above AND below the insertion point. Separate '
    'multiple changed regions with a "..." marker line. Write only what the region should '
    'look like after the edit.'
)
INTENT = {'type': 'string', 'description': 'One short sentence describing the intent of the change'}


def _t(name, group, description, properties=None, required=(), client=False):
    return {'name': name, 'group': group, 'client': client, 'description': description,
            'properties': properties or {}, 'required': list(required)}


TOOLS = {t['name']: t for t in [
    # ── files ──
    _t('read_file', 'files', 'Read the contents of a file.',
       {'path': {'type': 'string'}}, ['path']),
    _t('write_file', 'files',
       'Write content to a file, creating it if needed. Overwrites the whole file; prefer '
       'edit_file for small changes. For a long file, write it in parts: the first part '
       'normally, then each next part with append: true.',
       {'path': {'type': 'string'}, 'content': {'type': 'string'},
        'append': {'type': 'boolean', 'description': 'Add content to the end of the file '
                   'instead of replacing it.'}}, ['path', 'content']),
    _t('edit_file', 'files', 'Edit a file. ' + EDIT_REGION_HELP,
       {'path': {'type': 'string'}, 'edit': {'type': 'string'}, 'instructions': INTENT},
       ['path', 'edit']),
    _t('list_files', 'files', 'List files and directories at a path.',
       {'path': {'type': 'string', 'description': 'Directory (default: workspace root)'}}),
    _t('search_files', 'files',
       'Search file contents recursively under a directory. Pattern is a regex (falls back to '
       'literal text). Returns file, line number, and matching line.',
       {'pattern': {'type': 'string'},
        'path': {'type': 'string', 'description': 'Directory to search (default: workspace root)'}},
       ['pattern']),
    # ── editor review cards (client) ──
    _t('propose_edit', 'files', 'Edit a file. ' + EDIT_REGION_HELP +
       ' Shown to the user as a reviewable diff, not applied immediately unless auto-accept is on.',
       {'path': {'type': 'string'}, 'edit': {'type': 'string'}, 'instructions': INTENT},
       ['path', 'edit'], client=True),
    _t('propose_new_file', 'files',
       'Propose creating a new file with the given content. Shown to the user as a reviewable '
       'diff against an empty file, not applied immediately unless auto-accept is on.',
       {'path': {'type': 'string'}, 'content': {'type': 'string'}}, ['path', 'content'], client=True),
    _t('propose_rewrite', 'files',
       'Propose replacing the ENTIRE contents of an existing file with new content. content '
       'REPLACES the file byte-for-byte: it must be the complete file, unchanged parts included '
       'in full. Never write a placeholder like "rest of the file stays the same": anything not '
       'literally in content is deleted. For a small change in a large file use propose_edit '
       'instead. Always shown to the user for manual review, regardless of auto-accept. Set '
       'confirm_large_deletion:true only if you are intentionally removing most of the file.',
       {'path': {'type': 'string'}, 'content': {'type': 'string'},
        'confirm_large_deletion': {'type': 'boolean'}}, ['path', 'content'], client=True),
    # ── web ──
    _t('web_search', 'web', 'Search the web and return titles, URLs, and snippets.',
       {'query': {'type': 'string'}}, ['query']),
    _t('web_fetch', 'web', 'Fetch the text content of a public URL.',
       {'url': {'type': 'string'}}, ['url']),
    _t('http_request', 'web',
       'Make an HTTP request (any method, headers, body) and return status and body. Works '
       'against localhost and the local network, so you can test APIs and servers you run; '
       'Atlantis itself and the local Ollama are off limits.',
       {'url': {'type': 'string'}, 'method': {'type': 'string'},
        'headers': {'type': 'object'}, 'body': {'type': 'string'}}, ['url']),
    # ── shell ──
    _t('run_command', 'shell',
       'Run a bash command and return exit code, stdout, and stderr. Times out after `timeout` '
       'seconds (default 60, max 120). Background processes (cmd &) keep running after it returns.',
       {'command': {'type': 'string'},
        'cwd': {'type': 'string', 'description': 'Working directory (default: workspace root)'},
        'timeout': {'type': 'integer'}}, ['command']),
    # ── browser ──
    _t('browser_navigate', 'browser',
       'Open a URL in a headless browser. Returns page title, visible text, and numbered '
       'interactive elements.', {'url': {'type': 'string'}}, ['url']),
    _t('browser_snapshot', 'browser',
       'Re-read the current browser page: title, visible text, and numbered interactive elements.'),
    _t('browser_click', 'browser',
       'Click an element by its ref number from the latest snapshot. Returns a fresh snapshot.',
       {'ref': {'type': 'integer'}}, ['ref']),
    _t('browser_type', 'browser',
       'Type text into an input by its ref number. Set submit=true to press Enter after. '
       'Returns a fresh snapshot.',
       {'ref': {'type': 'integer'}, 'text': {'type': 'string'}, 'submit': {'type': 'boolean'}},
       ['ref', 'text']),
    _t('browser_console', 'browser',
       'Return recent browser console messages and page errors; check after interactions to '
       'catch JS errors.'),
    _t('browser_screenshot', 'browser', 'Save a PNG screenshot of the current page to a file path.',
       {'path': {'type': 'string'}, 'full_page': {'type': 'boolean'}}),
    # ── always available where a person is present (client) ──
    _t('ask_user', 'ask',
       'Ask the user a clarifying question with clickable options and/or free text. Blocks '
       'until they answer.',
       {'question': {'type': 'string'}, 'options': {'type': 'array', 'items': {'type': 'string'}},
        'allow_multiple': {'type': 'boolean'}, 'allow_free_text': {'type': 'boolean'}},
       ['question'], client=True),
]}

# Old names models or saved prompts may still use.
ALIASES = {'list_dir': 'list_files'}

# Which tools each surface offers, per permission group, in display order.
SURFACES = {
    # Pipeline steps run unattended: no ask_user.
    'pipeline': {'files': ['read_file', 'write_file', 'edit_file', 'list_files', 'search_files'],
                 'web': ['web_search', 'web_fetch', 'http_request'],
                 'shell': ['run_command'],
                 'browser': ['browser_navigate', 'browser_snapshot', 'browser_click',
                             'browser_type', 'browser_console', 'browser_screenshot']},
    # Chat and Tasks: the pipeline set plus ask_user.
    'chat': None,
    # Brain changes files only through its confirm cards (```action blocks).
    'brain': {'files': ['read_file', 'list_files', 'search_files'],
              'web': ['web_search', 'web_fetch', 'http_request']},
    # The code editor reads directly and proposes changes as review cards.
    'editor': {'files': ['read_file', 'list_files', 'search_files',
                         'propose_edit', 'propose_new_file', 'propose_rewrite'],
               'shell': ['run_command']},
}
SURFACES['chat'] = SURFACES['pipeline']
ASK_SURFACES = {'chat', 'brain', 'editor'}
# Brain always has these, whatever agent is selected.
FIXED_PERMS = {'brain': {'files': True, 'web': True}}


def canonical(name):
    return ALIASES.get(name, name)


def tool_def(name):
    """Ollama / OpenAI chat-completions format."""
    t = TOOLS[name]
    return {'type': 'function', 'function': {
        'name': t['name'], 'description': t['description'],
        'parameters': {'type': 'object', 'properties': t['properties'], 'required': t['required']}}}


_browser_ok = None

def browser_available():
    """Whether Playwright is installed. Without it the browser tools can only fail,
    so they are left out rather than offered to a model that will try them."""
    global _browser_ok
    if _browser_ok is None:
        _browser_ok = importlib.util.find_spec('playwright') is not None
    return _browser_ok


def tool_names(surface, perms):
    """Tool names a run on `surface` may use, given an agent's permission groups."""
    groups = SURFACES.get(surface)
    if groups is None:
        raise ValueError(f'unknown surface: {surface}')
    perms = FIXED_PERMS.get(surface, perms) or {}
    names = [n for g, ns in groups.items() if perms.get(g) and (g != 'browser' or browser_available())
             for n in ns]
    if names and surface in ASK_SURFACES:
        names.insert(0, 'ask_user')
    return names


def toolset(surface, perms):
    return [tool_def(n) for n in tool_names(surface, perms)]


def client_tool_names(names):
    return {n for n in names if TOOLS[n]['client']}


_TYPES = {'string': str, 'integer': int, 'number': (int, float), 'boolean': bool,
          'array': list, 'object': dict}


def _coerce(value, typ):
    """Models often send "3" for 3 or "true" for true: accept those."""
    if typ == 'integer' and isinstance(value, str) and value.strip().lstrip('-').isdigit():
        return int(value.strip())
    if typ == 'integer' and isinstance(value, float) and value.is_integer():
        return int(value)
    if typ == 'number' and isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            return value
    if typ == 'boolean' and isinstance(value, str) and value.lower() in ('true', 'false'):
        return value.lower() == 'true'
    if typ == 'string' and isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    if typ == 'string' and isinstance(value, (dict, list)):
        return json.dumps(value)
    return value


def validate_args(name, args):
    """(clean_args, None) or (None, error result the model can act on)."""
    t = TOOLS.get(canonical(name))
    if t is None:
        return args, None   # unknown tools are refused by the allow-list
    clean = {}
    problems = []
    for key, value in (args or {}).items():
        spec = t['properties'].get(key)
        if spec is None:
            continue   # ignore extras rather than fail on them
        typ = spec.get('type')
        value = _coerce(value, typ)
        want = _TYPES.get(typ)
        if want and (not isinstance(value, want) or (typ in ('integer', 'number') and isinstance(value, bool))):
            problems.append(f'"{key}" must be {typ}, got {type(value).__name__}')
            continue
        clean[key] = value
    missing = [k for k in t['required'] if clean.get(k) is None]
    if missing:
        problems.append('missing required ' + ', '.join(f'"{k}"' for k in missing))
    if problems:
        return None, {'error': f'Invalid arguments for {t["name"]}: ' + '; '.join(problems) + '.',
                      'expected': {'properties': t['properties'], 'required': t['required']}}
    return clean, None
