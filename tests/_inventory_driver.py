"""Offline installed-Hermes inventory check. Run in an isolated subprocess only."""
import json
import os
import sys
from pathlib import Path

if os.getenv('OR_PICKER_DISPOSABLE_INVENTORY') != '1':
    raise SystemExit('Run via test_installed_inventory.py in a disposable home only')


def offline(event, args):
    if event in {'socket.connect', 'socket.getaddrinfo', 'socket.sendto'}:
        raise OSError('offline inventory fixture')


sys.addaudithook(offline)
from hermes_cli.inventory import build_model_options_payload, load_picker_context

if 'replace' in sys.argv:
    sys.path.insert(0, str(Path(os.environ['HERMES_HOME']) / 'plugins' / 'openrouter-picker'))
    from dashboard import plugin_api
    assert plugin_api._add_id('fixture/two')['ok']
    assert plugin_api._remove_id('fixture/one')['ok']

rows = build_model_options_payload(load_picker_context(), explicit_only=True)['providers']
if 'warm' in sys.argv:
    from hermes_cli.models import cached_provider_model_ids
    assert cached_provider_model_ids('or-picker', force_refresh=True) == ['fixture/one']
print(json.dumps({row['slug']: row['models'] for row in rows
                  if row['slug'] in ('or-picker', 'openrouter')}))
