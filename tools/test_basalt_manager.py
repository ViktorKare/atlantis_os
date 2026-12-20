#!/usr/bin/env python3
"""Standalone tests for basalt_manager.py — run: python3 tools/test_basalt_manager.py
No framework (repo has no test runner); prints one line per case, exits non-zero on failure."""
import json
import sys
import tempfile
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).parent))
import basalt_manager as bm

CASES = []
def case(fn):
    CASES.append((fn.__name__, fn))
    return fn


def setup_dirs():
    d = Path(tempfile.mkdtemp())
    (d / 'models').mkdir()
    cfg = d / 'basalt.json'
    cfg.write_text('{\n  // test config\n  "version": 2,\n  "models": [\n'
                   '    { "model": "' + str(d / 'models' / 'Qwen4-35B-A3B-NVFP4.basalt').replace('\\', '/') +
                   '", "alias": "qwen4", "gpu": 0, "kv": "int8", "max-context": 65536 }\n  ],\n'
                   '  "server": { "port": 8080 }\n}\n', encoding='utf-8')
    (d / 'models' / 'Qwen4-35B-A3B-NVFP4.basalt').write_bytes(b'x')
    (d / 'models' / 'Gemma-4-12B-it-F8.basalt').write_bytes(b'y')
    bm.ARGS = SimpleNamespace(config=str(cfg), models_dir=str(d / 'models'), basalt_dir=str(d),
                              basalt_url='http://127.0.0.1:9', restart_task='', restart_command='true')
    bm.gpu_info = lambda: {}
    bm.subprocess = SimpleNamespace(run=fake_run)
    return d


PLANS = []
def fake_run(cmd, **kw):
    """basalt --gpu-plan as the real one answers: Gemma refuses an int8 KV cache;
    a model named Huge never fits. Anything else (the restart command) succeeds."""
    if isinstance(cmd, list) and '--gpu-plan' in cmd:
        model, kv = cmd[cmd.index('--model') + 1], cmd[cmd.index('--kv') + 1]
        PLANS.append((Path(model).name, kv))
        if 'Gemma' in model and kv == 'int8':
            return SimpleNamespace(returncode=2, stdout='', stderr=(
                'basalt gemma4: error: --kv int8: invalid value; accepted: fp16 (default), fp8'))
        verdict = 'no' if 'Huge' in model else 'ram'
        return SimpleNamespace(returncode=0, stderr='', stdout='loading\n' + json.dumps(
            {'memory': {'verdict': verdict, 'why': 'test', 'largest_context': 65536}}))
    return SimpleNamespace(returncode=0, stdout='', stderr='')


@case
def params_from_names():
    assert bm.parse_params('Qwen4-35B-A3B-NVFP4.basalt') == (35.0, 3.0)
    assert bm.parse_params('Gemma-4-12B-it-F8.basalt') == (12.0, None)
    assert bm.parse_params('Gemma-4-26B-A4B-it-NVFP4-F8') == (26.0, 4.0)
    assert bm.parse_params('Mistral-5-Nano-Preview-MXFP4.basalt') == (95, 7)
    assert bm.parse_params('Inkling-2-Mini-NVFP4-MX8.basalt') == (None, None)
    assert bm.parse_params('Qwen3.8-27B-QUASAR-NVFP4') == (27.0, None)
    assert bm.params_label(35.0, 3.0) == '35B, 3B active' and bm.params_label(None, None) == 'size unknown'


@case
def aliases():
    assert bm.alias_for('Gemma-4-12B-it-F8.basalt') == 'gemma-4-12b'
    assert bm.alias_for('Qwen4-35B-A3B-NVFP4.basalt') == 'qwen4-35b-a3b'
    assert bm.alias_for('Qwen3.8-FN-UD-IQ1_M.basalt') == 'qwen3.8-fn'


@case
def config_round_trip_keeps_comment():
    d = setup_dirs()
    cfg, comments = bm.read_config()
    assert comments == ['  // test config'] and cfg['models'][0]['alias'] == 'qwen4'
    bm.write_config(cfg, comments)
    text = Path(bm.ARGS.config).read_text()
    assert '// test config' in text and Path(bm.ARGS.config + '.bak').exists()
    assert bm.read_config()[0] == cfg


@case
def activate_adds_entry_like_the_first():
    setup_dirs()
    res = bm.activate('Gemma-4-12B-it-F8.basalt')
    assert res == {'alias': 'gemma-4-12b', 'changed': True}, res
    models = bm.read_config()[0]['models']
    # Gemma takes no int8 KV cache: the planner's answer picks fp8 instead.
    assert len(models) == 2 and models[1]['kv'] == 'fp8' and models[1]['max-context'] == 65536, models[1]
    assert models[1]['model'].endswith('/Gemma-4-12B-it-F8.basalt')
    assert bm.activate('Gemma-4-12B-it-F8.basalt')['changed'] is False


@case
def packs_show_config_state():
    setup_dirs()
    packs = {p['file']: p for p in bm.installed_packs()}
    assert packs['Qwen4-35B-A3B-NVFP4.basalt']['active'] and packs['Qwen4-35B-A3B-NVFP4.basalt']['alias'] == 'qwen4'
    assert not packs['Gemma-4-12B-it-F8.basalt']['active']


@case
def delete_refuses_a_model_in_use():
    setup_dirs()
    try:
        bm.delete_pack('Qwen4-35B-A3B-NVFP4.basalt')
        assert False, 'deleted a model Basalt uses'
    except ValueError as e:
        assert 'config' in str(e)
    assert bm.delete_pack('Gemma-4-12B-it-F8.basalt') == {'file': 'Gemma-4-12B-it-F8.basalt'}


@case
def deactivate_keeps_at_least_one():
    setup_dirs()
    try:
        bm.deactivate('qwen4')
        assert False, 'removed the last model'
    except ValueError as e:
        assert 'at least one' in str(e)


@case
def download_rejects_bad_names():
    setup_dirs()
    for repo, f in [('', 'a.basalt'), ('r', '../x.basalt'), ('r', 'x.gguf'), ('r', 'Qwen4-35B-A3B-NVFP4.basalt')]:
        try:
            bm.start_download(repo, f)
            assert False, f
        except ValueError:
            pass


@case
def fit_guess_rules():
    gpu, ram = {'vram_mib': 16303}, 31 * 2**30
    moe, dense = {'expertsInRam': True}, {'expertsInRam': False}
    assert bm.fit_guess(34.4e9, moe, gpu, ram)[0] == 'likely'
    assert bm.fit_guess(59.2e9, moe, gpu, ram)[0] == 'too_big'
    assert bm.fit_guess(14.4e9, dense, gpu, ram)[0] == 'likely'
    assert bm.fit_guess(21.1e9, dense, gpu, ram)[0] == 'too_big'
    assert bm.fit_guess(1e9, dense, None, ram)[0] == 'unknown'


@case
def fit_swaps_a_refused_kv_type():
    setup_dirs()
    PLANS.clear()
    res = bm.check_fit('Gemma-4-12B-it-F8.basalt')
    assert res['kv'] == 'fp8' and res['verdict'] == 'ram', res
    assert PLANS == [('Gemma-4-12B-it-F8.basalt', 'int8'), ('Gemma-4-12B-it-F8.basalt', 'fp8')], PLANS
    assert bm.check_fit('Qwen4-35B-A3B-NVFP4.basalt')['kv'] == 'int8'
    assert bm.accepted_kv('--kv int8: invalid value; accepted: fp16 (default), fp8') == ['fp16', 'fp8']


@case
def activate_refuses_a_model_that_cannot_fit():
    d = setup_dirs()
    (d / 'models' / 'Huge-400B-NVFP4.basalt').write_bytes(b'z')
    try:
        bm.activate('Huge-400B-NVFP4.basalt')
        raise AssertionError('activated a model that does not fit')
    except ValueError as e:
        assert 'does not fit' in str(e), e
    assert len(bm.read_config()[0]['models']) == 1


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
