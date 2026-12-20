#!/usr/bin/env python3
"""Basalt manager: lets Atlantis browse, download and switch Basalt models.

Basalt (an inference engine for NVIDIA Blackwell GPUs) has no download API: its
models are single `.basalt` files from Hugging Face, listed in its config file
and served by one server that swaps between them. Atlantis usually runs on
another machine, so this small helper runs next to Basalt and does the parts
that need the local disk: the catalog, downloads, the config and restarts.

Standard library only. Every request except /health needs Basalt's own API key
as `Authorization: Bearer <key>`. Run it next to Basalt, for example:

    python basalt_manager.py --basalt-dir C:/basalt/basalt-windows-x64 \
        --config C:/basalt/basalt.json --models-dir D:/models \
        --api-key-file C:/basalt/api-key.txt --restart-task Basalt

The port (default 8081) must be reachable from the Atlantis machine. In
Atlantis, put this helper's URL in Settings > Engines > Manager for the
Basalt engine.

Endpoints (JSON):
  GET  /health                  no key; {"ok": true, "version": ...}
  GET  /status                  disk, RAM, GPU, Basalt's health, installed packs
  GET  /catalog                 Basalt's model catalog with pack files, sizes and a fit guess
  GET  /packs                   installed .basalt files and the config's models
  GET  /downloads               downloads with progress
  POST /downloads               {"repo": "...", "file": "....basalt"} starts or resumes one
  POST /downloads/cancel        {"file": "..."}
  POST /fit                     {"file": "..."} asks Basalt's planner whether an installed pack fits
  POST /activate                {"file": "...", "alias": "..."} adds it to the config and restarts Basalt
  POST /deactivate              {"alias": "..."} removes it from the config and restarts Basalt
  POST /delete                  {"file": "..."} deletes a pack that is not in the config
"""
import argparse
import hmac
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VERSION = '1'
HF = 'https://huggingface.co'
CATALOG_TTL = 6 * 3600
CHUNK = 4 * 1024 * 1024

# Sizes the docs give for models whose names don't carry them.
KNOWN_PARAMS = {
    'Mistral-5-Nano': (95, 7),
}

ARGS = None
API_KEY = ''
_lock = threading.Lock()
_downloads = {}          # file -> dict
_catalog_cache = {'at': 0.0, 'data': None}


# ── helpers ───────────────────────────────────────────────────────────────────

def parse_params(name):
    """'Qwen4-35B-A3B-NVFP4' -> (35.0, 3.0); 'Gemma-4-12B-it' -> (12.0, None)."""
    for key, val in KNOWN_PARAMS.items():
        if name.startswith(key):
            return val
    m = re.search(r'(?<![\d.])(\d+(?:\.\d+)?)B(?:-A(\d+(?:\.\d+)?)B)?(?![a-z])', name)
    if not m:
        return None, None
    total = float(m.group(1))
    active = float(m.group(2)) if m.group(2) else None
    return total, active


def params_label(total, active):
    if total is None:
        return 'size unknown'
    fmt = lambda x: f'{x:g}B'
    return f'{fmt(total)}, {fmt(active)} active' if active else fmt(total)


def http_json(url, timeout=20):
    req = urllib.request.Request(url, headers={'User-Agent': 'basalt-manager'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.load(r)


def read_config():
    """Basalt's config allows // comments; keep the comment lines aside."""
    text = Path(ARGS.config).read_text(encoding='utf-8-sig')
    comments = [l for l in text.splitlines() if l.strip().startswith('//')]
    body = '\n'.join(l for l in text.splitlines() if not l.strip().startswith('//'))
    return json.loads(body), comments


def write_config(cfg, comments):
    path = Path(ARGS.config)
    shutil.copy2(path, str(path) + '.bak')
    lines = json.dumps(cfg, indent=2).splitlines()
    if comments:
        lines = lines[:1] + comments + lines[1:]
    path.write_text('\n'.join(lines) + '\n', encoding='utf-8')


def config_models():
    cfg, _ = read_config()
    out = []
    for m in cfg.get('models', []):
        f = Path(m.get('model', '')).name
        total, active = parse_params(f)
        out.append({'alias': m.get('alias') or Path(f).stem, 'file': f, 'path': m.get('model'),
                    'max_context': m.get('max-context'), 'kv': m.get('kv'),
                    'params': total, 'active_params': active, 'params_label': params_label(total, active)})
    return out


def installed_packs():
    d = Path(ARGS.models_dir)
    in_cfg = {m['file']: m['alias'] for m in config_models()}
    out = []
    for p in sorted(d.glob('*.basalt')):
        total, active = parse_params(p.name)
        out.append({'file': p.name, 'bytes': p.stat().st_size, 'alias': in_cfg.get(p.name),
                    'active': p.name in in_cfg, 'params': total, 'active_params': active,
                    'params_label': params_label(total, active)})
    return out


def gpu_info():
    try:
        out = subprocess.run(['nvidia-smi', '--query-gpu=name,memory.total,memory.used',
                              '--format=csv,noheader,nounits'], capture_output=True, text=True, timeout=10).stdout
        name, total, used = [x.strip() for x in out.splitlines()[0].split(',')]
        return {'name': name, 'vram_mib': int(total), 'used_mib': int(used)}
    except Exception:
        return None


def ram_bytes():
    if sys.platform == 'win32':
        import ctypes

        class MEMSTAT(ctypes.Structure):
            _fields_ = [('dwLength', ctypes.c_ulong), ('dwMemoryLoad', ctypes.c_ulong),
                        ('ullTotalPhys', ctypes.c_ulonglong), ('ullAvailPhys', ctypes.c_ulonglong),
                        ('ullTotalPageFile', ctypes.c_ulonglong), ('ullAvailPageFile', ctypes.c_ulonglong),
                        ('ullTotalVirtual', ctypes.c_ulonglong), ('ullAvailVirtual', ctypes.c_ulonglong),
                        ('ullAvailExtendedVirtual', ctypes.c_ulonglong)]
        s = MEMSTAT(); s.dwLength = ctypes.sizeof(MEMSTAT)
        ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(s))
        return s.ullTotalPhys
    try:
        return os.sysconf('SC_PAGE_SIZE') * os.sysconf('SC_PHYS_PAGES')
    except (ValueError, OSError, AttributeError):
        return 0


def basalt_health():
    try:
        return http_json(ARGS.basalt_url.rstrip('/') + '/health', timeout=5)
    except Exception as e:
        return {'status': 'unreachable', 'error': str(e)}


def fit_guess(size_bytes, entry, gpu, ram):
    """A rough verdict before download; /fit asks Basalt's planner once it is on disk.
    MoE models whose experts may live in RAM need GPU + RAM room; the rest must fit the card."""
    if not gpu:
        return 'unknown', 'no NVIDIA GPU found'
    vram = gpu['vram_mib'] * 2**20 - 1.5 * 2**30
    spare_ram = max(0, ram - 8 * 2**30)
    if entry.get('expertsInRam'):
        ok = size_bytes <= vram + spare_ram
        why = 'experts can sit in RAM: needs GPU + RAM room'
    else:
        ok = size_bytes <= vram
        why = 'must fit in GPU memory'
    return ('likely' if ok else 'too_big'), why


def build_catalog():
    with _lock:
        if _catalog_cache['data'] and time.time() - _catalog_cache['at'] < CATALOG_TTL:
            return _catalog_cache['data']
    src = Path(ARGS.basalt_dir) / 'docs' / 'models' / 'models.json'
    entries = json.loads(src.read_text(encoding='utf-8')).get('models', [])
    gpu, ram = gpu_info(), ram_bytes()
    installed = {p['file']: p for p in installed_packs()}
    trees = {}
    out = []
    for e in entries:
        repo = (e.get('pack') or '').replace(HF + '/', '') or None
        files = []
        if repo:
            if repo not in trees:
                try:
                    trees[repo] = http_json(f'{HF}/api/models/{repo}/tree/main')
                except Exception as ex:
                    trees[repo] = {'error': str(ex)}
            tree = trees[repo]
            if isinstance(tree, list):
                stem = e['id'].replace('Qwen3.8-Flash-Next', 'Qwen3.8-FN')
                for f in tree:
                    name = f.get('path', '')
                    if not name.endswith('.basalt') or not name.startswith(stem):
                        continue
                    size = (f.get('lfs') or {}).get('size') or f.get('size') or 0
                    verdict, why = fit_guess(size, e, gpu, ram)
                    total, active = parse_params(name)
                    if total is None:
                        total, active = parse_params(e['id'])
                    files.append({'file': name, 'bytes': size, 'fit': verdict, 'fit_why': why,
                                  'installed': name in installed, 'active': bool(installed.get(name, {}).get('active')),
                                  'params': total, 'active_params': active, 'params_label': params_label(total, active)})
        total, active = parse_params(e['id'])
        out.append({**e, 'repo': repo, 'files': files, 'params': total, 'active_params': active,
                    'params_label': params_label(total, active),
                    'error': trees.get(repo, {}).get('error') if isinstance(trees.get(repo), dict) else None})
    data = {'models': out, 'gpu': gpu, 'ram_bytes': ram}
    with _lock:
        _catalog_cache.update(at=time.time(), data=data)
    return data


# ── downloads ─────────────────────────────────────────────────────────────────

def _download(file, repo):
    d = _downloads[file]
    dest = Path(ARGS.models_dir) / file
    part = Path(str(dest) + '.part')
    url = f'{HF}/{repo}/resolve/main/{urllib.parse.quote(file)}'
    try:
        while True:
            have = part.stat().st_size if part.exists() else 0
            req = urllib.request.Request(url, headers={'User-Agent': 'basalt-manager',
                                                       **({'Range': f'bytes={have}-'} if have else {})})
            with urllib.request.urlopen(req, timeout=60) as r:
                if have and r.status != 206:
                    have = 0            # server ignored the range: start over
                total = have + int(r.headers.get('Content-Length') or 0)
                d.update(total=total, bytes=have, status='downloading')
                t0, b0 = time.time(), have
                with open(part, 'ab' if have else 'wb') as fh:
                    while True:
                        if d.get('cancel'):
                            d.update(status='cancelled')
                            return
                        chunk = r.read(CHUNK)
                        if not chunk:
                            break
                        fh.write(chunk)
                        d['bytes'] += len(chunk)
                        dt = time.time() - t0
                        if dt > 2:
                            d['bytes_per_s'] = (d['bytes'] - b0) / dt
            if d['bytes'] >= d['total'] > 0:
                break
        os.replace(part, dest)
        d.update(status='done', bytes_per_s=0)
        with _lock:
            _catalog_cache['data'] = None
    except Exception as e:
        d.update(status='failed', error=str(e))


def start_download(repo, file):
    if not repo or not file or '/' in file or '\\' in file or not file.endswith('.basalt'):
        raise ValueError('need a repo and a .basalt file name')
    if (Path(ARGS.models_dir) / file).exists():
        raise ValueError(f'{file} is already installed')
    with _lock:
        cur = _downloads.get(file)
        if cur and cur['status'] in ('starting', 'downloading'):
            return cur
        need = 0
        try:
            tree = http_json(f'{HF}/api/models/{repo}/tree/main')
            need = next(((f.get('lfs') or {}).get('size') or f.get('size') or 0
                         for f in tree if f.get('path') == file), 0)
        except Exception:
            pass
        free = shutil.disk_usage(ARGS.models_dir).free
        if need and need > free - 2**30:
            raise ValueError(f'not enough disk space: {need / 1e9:.1f} GB needed, {free / 1e9:.1f} GB free')
        _downloads[file] = {'file': file, 'repo': repo, 'status': 'starting', 'bytes': 0, 'total': need,
                            'bytes_per_s': 0, 'started': time.time()}
    threading.Thread(target=_download, args=(file, repo), daemon=True).start()
    return _downloads[file]


# ── fit, activate, restart ────────────────────────────────────────────────────

def basalt_exe():
    exe = Path(ARGS.basalt_dir) / 'bin' / ('basalt.exe' if sys.platform == 'win32' else 'basalt')
    return str(exe)


KV_PREFERENCE = ('int8', 'fp8', 'fp16')   # smallest cache first


def accepted_kv(message):
    """The KV cache types a model accepts, from Basalt's error for one it does not
    ("--kv int8: invalid value; accepted: fp16 (default), fp8"), else []."""
    m = re.search(r'--kv \S+: invalid value; accepted: ([^\n]+)', message or '')
    if not m:
        return []
    return [re.sub(r'\s*\(.*?\)', '', a).strip() for a in m.group(1).split(',') if a.strip()]


def check_fit(file, max_context=65536, kv='int8'):
    """Basalt's own fit plan for an installed pack. Models differ in the KV cache
    types they take (Gemma 4 has no int8), so a refused type is swapped for the
    smallest one the model accepts; the answer says which was used."""
    path = Path(ARGS.models_dir) / file
    if not path.exists():
        raise ValueError(f'{file} is not installed')
    gpu = gpu_info() or {}
    # Count the memory a running Basalt holds as free: the new model would replace it.
    reclaim = []
    if basalt_health().get('loaded') and gpu.get('used_mib'):
        reclaim = ['--plan-reclaim-mib', f"0:{max(0, gpu['used_mib'] - 600)}"]
    for _ in range(2):
        out = subprocess.run([basalt_exe(), '--model', str(path), '--kv', kv, '--max-context', str(max_context),
                              '--gpu', '0', '--gpu-plan', *reclaim],
                             capture_output=True, text=True, timeout=180, cwd=ARGS.basalt_dir)
        line = next((l for l in reversed(out.stdout.splitlines()) if l.startswith('{')), '')
        if line:
            break
        accepted = accepted_kv(out.stderr + out.stdout)
        choice = next((k for k in KV_PREFERENCE if k in accepted), accepted[0] if accepted else None)
        if not choice or choice == kv:
            break
        kv = choice
    if not line:
        raise RuntimeError((out.stderr or out.stdout or 'no answer from basalt --gpu-plan').strip()[-500:])
    plan = json.loads(line)
    mem = plan.get('memory') or {}
    return {'file': file, 'max_context': max_context, 'kv': kv, 'verdict': mem.get('verdict'),
            'why': mem.get('why'), 'largest_context': mem.get('largest_context')}


def restart_basalt():
    if sys.platform != 'win32' or not ARGS.restart_task:
        if ARGS.restart_command:
            subprocess.run(ARGS.restart_command, shell=True, timeout=120)
            return
        raise RuntimeError('no way to restart Basalt: pass --restart-task or --restart-command')
    subprocess.run(['schtasks', '/End', '/TN', ARGS.restart_task], capture_output=True, timeout=30)
    subprocess.run(['taskkill', '/F', '/IM', 'basalt.exe'], capture_output=True, timeout=30)
    time.sleep(3)
    r = subprocess.run(['schtasks', '/Run', '/TN', ARGS.restart_task], capture_output=True, text=True, timeout=30)
    if r.returncode != 0:
        raise RuntimeError(f'could not start the {ARGS.restart_task} task: {r.stderr or r.stdout}')


def alias_for(file):
    stem = Path(file).stem
    base = re.sub(r'-(NVFP4|MXFP4|MXFP8|F8|MX8|Q\d.*|UD-.*|IQ\d.*|DQ\d.*|STQ.*|it)(-.*)?$', '', stem)
    return re.sub(r'[^a-z0-9.]+', '-', base.lower()).strip('-') or stem.lower()


def activate(file, alias=None, max_context=None):
    path = Path(ARGS.models_dir) / file
    if not path.exists():
        raise ValueError(f'{file} is not installed')
    cfg, comments = read_config()
    models = cfg.setdefault('models', [])
    for m in models:
        if Path(m.get('model', '')).name == file:
            return {'alias': m.get('alias'), 'changed': False}
    alias = alias or alias_for(file)
    if any(m.get('alias') == alias for m in models):
        raise ValueError(f'the alias "{alias}" is taken')
    template = dict(models[0]) if models else {'gpu': 0, 'kv': 'int8', 'max-context': 65536}
    template.update(model=str(path).replace('\\', '/'), alias=alias)
    if max_context:
        template['max-context'] = int(max_context)
    # Ask Basalt's planner first: it picks a KV type this model takes, and a model
    # that cannot fit at all is refused here instead of failing on its first request.
    fit = check_fit(file, int(template.get('max-context') or 65536), template.get('kv') or 'int8')
    if fit.get('verdict') == 'no':
        raise ValueError(f'{file} does not fit this machine at {template.get("max-context")} tokens of '
                         f'context: {fit.get("why") or "not enough GPU and RAM"}')
    template['kv'] = fit['kv']
    models.append(template)
    write_config(cfg, comments)
    restart_basalt()
    return {'alias': alias, 'changed': True}


def deactivate(alias):
    cfg, comments = read_config()
    models = cfg.get('models', [])
    keep = [m for m in models if m.get('alias') != alias]
    if len(keep) == len(models):
        raise ValueError(f'no model "{alias}" in the config')
    if not keep:
        raise ValueError('Basalt needs at least one model in its config')
    cfg['models'] = keep
    write_config(cfg, comments)
    restart_basalt()
    return {'alias': alias}


def delete_pack(file):
    if any(m['file'] == file for m in config_models()):
        raise ValueError(f'{file} is in Basalt\'s config: remove it there first')
    path = Path(ARGS.models_dir) / file
    if not path.exists() or path.suffix != '.basalt':
        raise ValueError(f'{file} is not installed')
    path.unlink()
    with _lock:
        _catalog_cache['data'] = None
    return {'file': file}


# ── HTTP ──────────────────────────────────────────────────────────────────────

class Handler(BaseHTTPRequestHandler):
    server_version = 'basalt-manager/' + VERSION

    def log_message(self, fmt, *args):
        sys.stderr.write('%s %s\n' % (time.strftime('%H:%M:%S'), fmt % args))

    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authed(self):
        got = (self.headers.get('Authorization') or '').removeprefix('Bearer ').strip()
        return bool(API_KEY) and hmac.compare_digest(got, API_KEY)

    def _body(self):
        n = int(self.headers.get('Content-Length') or 0)
        return json.loads(self.rfile.read(n) or b'{}') if n else {}

    def do_GET(self):
        path = self.path.split('?')[0]
        if path == '/health':
            return self._send(200, {'ok': True, 'version': VERSION})
        if not self._authed():
            return self._send(401, {'error': 'missing or wrong API key'})
        try:
            if path == '/status':
                du = shutil.disk_usage(ARGS.models_dir)
                return self._send(200, {'disk_free': du.free, 'disk_total': du.total, 'ram_bytes': ram_bytes(),
                                        'gpu': gpu_info(), 'basalt': basalt_health(), 'packs': installed_packs(),
                                        'config_models': config_models()})
            if path == '/catalog':
                return self._send(200, build_catalog())
            if path == '/packs':
                return self._send(200, {'packs': installed_packs(), 'config_models': config_models()})
            if path == '/downloads':
                return self._send(200, {'downloads': list(_downloads.values())})
            return self._send(404, {'error': 'not found'})
        except Exception as e:
            return self._send(500, {'error': str(e)})

    def do_POST(self):
        if not self._authed():
            return self._send(401, {'error': 'missing or wrong API key'})
        path = self.path.split('?')[0]
        try:
            b = self._body()
            if path == '/downloads':
                return self._send(200, start_download(b.get('repo'), b.get('file')))
            if path == '/downloads/cancel':
                d = _downloads.get(b.get('file'))
                if not d:
                    return self._send(404, {'error': 'no such download'})
                d['cancel'] = True
                return self._send(200, {'ok': True})
            if path == '/fit':
                return self._send(200, check_fit(b.get('file'), int(b.get('max_context') or 65536)))
            if path == '/activate':
                return self._send(200, activate(b.get('file'), b.get('alias'), b.get('max_context')))
            if path == '/deactivate':
                return self._send(200, deactivate(b.get('alias')))
            if path == '/delete':
                return self._send(200, delete_pack(b.get('file')))
            return self._send(404, {'error': 'not found'})
        except ValueError as e:
            return self._send(400, {'error': str(e)})
        except Exception as e:
            return self._send(500, {'error': str(e)})


def main(argv=None):
    global ARGS, API_KEY
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--basalt-dir', required=True, help="Basalt's release folder (has bin/ and docs/)")
    ap.add_argument('--config', required=True, help="Basalt's --config file")
    ap.add_argument('--models-dir', required=True, help='where .basalt packs are kept')
    ap.add_argument('--api-key-file', required=True, help="Basalt's API key file; the same key protects this helper")
    ap.add_argument('--basalt-url', default='http://127.0.0.1:8080')
    ap.add_argument('--restart-task', default='', help='Windows scheduled task that starts Basalt')
    ap.add_argument('--restart-command', default='', help='shell command that restarts Basalt (other systems)')
    ap.add_argument('--host', default='0.0.0.0')
    ap.add_argument('--port', type=int, default=8081)
    ARGS = ap.parse_args(argv)
    API_KEY = Path(ARGS.api_key_file).read_text(encoding='utf-8-sig').strip()
    Path(ARGS.models_dir).mkdir(parents=True, exist_ok=True)
    for part in Path(ARGS.models_dir).glob('*.basalt.part'):
        name = part.name[:-len('.part')]
        _downloads[name] = {'file': name, 'repo': None, 'status': 'paused', 'bytes': part.stat().st_size,
                            'total': 0, 'bytes_per_s': 0}
    print(f'basalt-manager {VERSION} on {ARGS.host}:{ARGS.port}, models in {ARGS.models_dir}', flush=True)
    ThreadingHTTPServer((ARGS.host, ARGS.port), Handler).serve_forever()


if __name__ == '__main__':
    main()
