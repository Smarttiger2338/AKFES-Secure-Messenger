"""Render the release contract locally without credentials or network access."""
import json
import os
from pathlib import Path
import re
import subprocess
import sys

root = Path(sys.argv[1])
compose = root / 'compose.yml'
required = set(re.findall(r'\$\{([A-Z_0-9]+):\?', compose.read_text()))
env = dict(os.environ)
for name in required:
    env[name] = 'ci-placeholder'
    if name.endswith('_IMAGE'):
        env[name] = 'example.invalid/test@sha256:' + '1' * 64
env.update(AKFES_DOMAIN='messenger.example.invalid', AKFES_DATA_DIR='/tmp/ci-data',
           AKFES_SECRETS_DIR='/tmp/ci-secrets')
command = ['docker', 'compose', '-f', str(compose), '--env-file', str(root / '.env.production'), 'config']
subprocess.run(command + ['--no-interpolate'], check=True, env=env,
               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
rendered = subprocess.run(command + ['--format', 'json'], check=True, env=env,
                          capture_output=True, text=True)
services = json.loads(rendered.stdout)['services']
assert {'api', 'auth', 'realtime', 'db'} <= services.keys()
ports = [p for service in services.values() for p in service.get('ports', [])]
assert ports and all(p.get('host_ip') in ('127.0.0.1', '::1') for p in ports)
assert all(services[n].get('read_only') for n in ('api', 'auth', 'realtime'))
print('Compose schema, required settings, published port bindings and read-only app services verified.')
