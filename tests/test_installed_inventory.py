"""Full installed Hermes integration, beyond the minimal discovery-only CI runtime."""
import json
import os
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]


@pytest.mark.integration
@pytest.mark.skipif(not os.getenv('HERMES_AGENT_PYTHON'), reason='requires full Hermes runtime')
@pytest.mark.parametrize('shell', ['bash', 'pwsh'])
def test_installed_inventory(tmp_path, shell):
    root = tmp_path / '.hermes'
    profile = root / 'profiles' / 'secondary'
    legacy = profile / 'plugins' / 'model-providers' / 'or-picker'
    legacy.parent.mkdir(parents=True)
    share = root / 'plugins' / 'model-providers' / 'or-picker'
    share.parent.mkdir(parents=True)
    share.symlink_to(root / 'plugins' / 'openrouter-picker')
    legacy.symlink_to(share)
    picks = root / 'openrouter-supplemental-models.json'
    picks.write_text(json.dumps({'providers': {'openrouter': {'models': [{'id': 'fixture/one'}]}}}))
    env = dict(PATH=os.environ['PATH'], HOME=str(tmp_path), HERMES_HOME=str(profile),
               USERPROFILE=str(tmp_path), LOCALAPPDATA=str(tmp_path / 'local'),
               OR_PICKER_DISPOSABLE_INVENTORY='1',
               PYTHONDONTWRITEBYTECODE='1', PYTHONPATH=os.getenv('HERMES_AGENT_SRC', ''))
    cmd = ['bash', str(ROOT / 'install.sh')] if shell == 'bash' else [
        'pwsh', '-NoProfile', '-File', str(ROOT / 'install.ps1')]
    subprocess.run(cmd, env=env, check=True)
    for home, action, expected in ((root, 'warm', 'one'), (profile, 'warm', 'one'),
                                   (root, 'replace', 'two'), (profile, 'read', 'two')):
        result = subprocess.run([os.environ['HERMES_AGENT_PYTHON'], str(ROOT / 'tests' / '_inventory_driver.py'), action],
                                env=dict(env, HERMES_HOME=str(home), OPENROUTER_API_KEY='fixture-only'),
                                text=True, capture_output=True, timeout=30)
        assert result.returncode == 0, result.stderr[-600:]
        rows = json.loads(result.stdout.strip().splitlines()[-1])
        assert rows.get('or-picker') == ['fixture/' + expected], (home, action, result.stderr[-400:])
        assert 'openrouter' in rows and not any(mid.startswith('fixture/') for mid in rows['openrouter'])
        assert 'removed from the Hermes plugin catalog' not in result.stderr
