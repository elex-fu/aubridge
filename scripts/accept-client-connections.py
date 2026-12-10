#!/usr/bin/env python3
"""Check registered access and old upgrades in disposable profiles, with optional live inference."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def read_json(path):
    return json.loads(path.read_text())


def dump(path, value):
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def child_env(home):
    env = {'HOME': str(home), 'PATH': os.environ['PATH'], 'LANG': 'en_US.UTF-8',
           'NO_PROXY': '127.0.0.1,localhost,::1', 'no_proxy': '127.0.0.1,localhost,::1',
           'CODEX_HOME': str(home / '.codex'), 'CLAUDE_CONFIG_DIR': str(home / '.claude')}
    for field in ('config', 'data', 'state', 'cache'):
        env[f'XDG_{field.upper()}_HOME'] = str(home / field)
    for name in ('MODELS_FETCH', 'AUTOUPDATE', 'DEFAULT_PLUGINS', 'EXTERNAL_SKILLS',
                 'LSP_DOWNLOAD', 'CLAUDE_CODE', 'SHARE'):
        env[f'OPENCODE_DISABLE_{name}'] = '1'
    return env


class Gateway:
    def __init__(self, binary, root, key):
        self.binary = binary
        self.home = root / 'gateway-home'
        self.home.mkdir()
        self.data = root / 'gateway'
        self.env = {**child_env(self.home), 'PLUGINS_DIR': str(self.data / 'plugins')}
        if key is not None:
            auth = Path(self.env['XDG_DATA_HOME']) / 'opencode/auth.json'
            auth.parent.mkdir(parents=True)
            dump(auth, {'openrouter': {'type': 'api', 'key': key}})
            if sys.platform == 'darwin':
                # Security.framework needs the default keychain search path;
                # all CLI paths and the gateway HOME stay in the fixture.
                self.env['CFFIXED_USER_HOME'] = str(Path.home())
        for name in ('https_proxy', 'http_proxy', 'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY',
                     'all_proxy', 'NO_PROXY', 'no_proxy'):
            if name in os.environ:
                self.env[name] = os.environ[name]
        self.http = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        self.proc = None

    def start(self):
        self.proc = subprocess.Popen([str(self.binary)], cwd=self.home, env=self.env,
                                     stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        path = self.data / 'gateway-session.json'
        for _ in range(300):
            require(self.proc.poll() is None, 'isolated gateway exited before publishing its session')
            if path.exists():
                self.session = read_json(path)
                require(urllib.parse.urlparse(self.session['endpoint']).hostname == '127.0.0.1',
                        'isolated gateway must bind to loopback')
                return
            time.sleep(.1)
        raise RuntimeError('isolated gateway startup timed out')

    def stop(self):
        if self.proc and self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(10)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()
                raise RuntimeError('isolated gateway did not stop gracefully')

    def api(self, path, payload=None, token=None, token_header='Authorization'):
        body = None if payload is None else json.dumps(payload).encode()
        token = self.session['admin_token'] if token is None else token
        request = urllib.request.Request(self.session['endpoint'] + path, body, {
            token_header: 'Bearer ' + token if token_header == 'Authorization' else token,
            'Content-Type': 'application/json'})
        try:
            with self.http.open(request, timeout=35) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, {}

    def admin(self, path, payload=None):
        status, data = self.api('/admin/' + path, payload)
        require(200 <= status < 300, f'admin {path.split("?")[0]} returned HTTP {status}')
        return data

    def history(self, client_id, request_id=None):
        query = {'client_id': client_id}
        if request_id:
            query['request_id'] = request_id
        result = self.admin('gateway?' + urllib.parse.urlencode(query))
        require(result.get('history_status') == 'available', 'history storage unavailable')
        return result


def project_secret(envfile):
    if os.environ.get('KEY_OPENROUTER'):
        return os.environ['KEY_OPENROUTER']
    if envfile:
        for line in envfile.read_text().splitlines():
            name, _, value = line.partition('=')
            if name.strip() == 'KEY_OPENROUTER' and value.strip():
                return value.strip()
    raise RuntimeError('provide an existing KEY_OPENROUTER or an explicit --source-env file')


def write_opencode(profile, base, secret, model):
    target = profile / 'config/opencode/opencode.json'
    target.parent.mkdir(parents=True, exist_ok=True)
    dump(target, {'enabled_providers': ['aubridge'], 'model': f'aubridge/{model}',
                  'small_model': f'aubridge/{model}', 'provider': {'aubridge': {
                      'npm': '@ai-sdk/openai-compatible', 'name': 'Aubridge',
                      'options': {'baseURL': base + '/v1', 'apiKey': secret},
                      'models': {model: {'name': model}}}}})
    return target


def events(output):
    result = []
    for line in output.splitlines():
        try:
            event = json.loads(line)
        except ValueError:
            continue
        if isinstance(event, dict):
            result.append(event)
    return result


def cli_turn(args, root, client, caller, gateway, model, expect_denial=False, managed=None):
    home = root / client
    project = root / 'project'
    project.mkdir(exist_ok=True)
    env = child_env(home)
    marker = 'AB' + secrets.token_hex(4)
    prompt = f'Reply with exactly {marker}. Do not call any tools.'
    if client == 'opencode':
        config = (managed['opencode'] if managed else
                  write_opencode(home, gateway.session['endpoint'], caller['secret'], model))
        env['OPENCODE_CONFIG'] = str(config)
        command = [args.opencode, '--standalone', 'run', '--format', 'json', '--model',
                   f'aubridge/{model}', '--', prompt]
    else:
        home.mkdir(exist_ok=True)
        env.update(CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1', DISABLE_TELEMETRY='1')
        settings = []
        if managed:
            settings = ['--settings', str(managed['claude-code'])]
        else:
            env.update(ANTHROPIC_BASE_URL=gateway.session['endpoint'], ANTHROPIC_API_KEY=caller['secret'])
        command = [args.claude, '--bare', '--print', '--output-format', 'json', '--model', model,
                   '--no-session-persistence', '--tools', '', '--strict-mcp-config', *settings, '--', prompt]
    run = subprocess.run(command, env=env, cwd=project, capture_output=True, text=True,
                         stdin=subprocess.DEVNULL, timeout=180)
    records = events(run.stdout)
    if client == 'opencode':
        answers = [e.get('part', {}).get('text', '') for e in records if e.get('type') == 'text']
    else:
        answers = [e.get('result', '') for e in records if e.get('type') == 'result' and not e.get('is_error')]
    answered = ''.join(answers).strip() == marker
    errors = [e.get('error', e.get('result')) for e in records
              if e.get('type') == 'error' or e.get('is_error')]
    diagnostics = json.dumps(errors, ensure_ascii=False).lower()
    denied = bool(errors) and not answers and (
        bool(re.search(r'\b401\b', diagnostics)) or any(
            s in diagnostics for s in ('invalid api key', 'invalid aubridge key')))
    result = {'client': client, 'exit': run.returncode, 'matched_reply': answered,
              'auth_denial_visible': denied,
              'events': sorted({str(e.get('type')) for e in records})}
    if not answered:
        # Only the disposable client's local bearer is in this child. Limit its
        # diagnostics to known error categories and numeric HTTP statuses.
        clues = ['websocket', 'environment variable', 'context window', 'config profile',
                 'invalid request', 'invalid api key', 'not found', 'unsupported', 'connection refused',
                 'stream disconnected', 'rate limit', 'login', 'content type', 'unrecognized field',
                 'not allowed', 'invalid model', 'blocked', 'keyring', 'certificate']
        result['clues'] = [c for c in clues if c in diagnostics]
        result['http_errors'] = sorted(set(re.findall(r'\b[45]\d\d\b', diagnostics)))
    if expect_denial:
        require(denied and not answered and 'error' in result['events'],
                f'{client}: expected an authentication denial, got {result}')
    else:
        require(run.returncode == 0 and answered, f'{client}: reply did not match, got {result}')
    return result


def audited_turn(args, root, gateway, client, caller, other_id, model, managed=None):
    client_id = caller['connection']['id']
    previous = {row['request_id'] for row in gateway.history(client_id)['requests']}
    print(f'Checking live {client} reply and request usage', flush=True)
    try:
        cli = cli_turn(args, root, client, caller, gateway, model, managed=managed)
    except (RuntimeError, subprocess.TimeoutExpired) as error:
        rows = [r for r in gateway.history(client_id)['requests'] if r['request_id'] not in previous]
        diagnostic = [{'id': r['request_id'], 'outcome': r['outcome'],
                       'attempts': [(a.get('id'), a.get('status'), a.get('reason')) for a in r['attempts']]}
                      for r in rows]
        reason = 'client timed out' if isinstance(error, subprocess.TimeoutExpired) else str(error)
        raise RuntimeError(f'{reason}; gateway decisions: {diagnostic}') from None
    for _ in range(50):
        rows = [row for row in gateway.history(client_id)['requests']
                if row['request_id'] not in previous and row['outcome'] == 'ok']
        if rows:
            break
        time.sleep(.1)
    require(rows, f'no new successful {client} request in this connection')
    return {**cli, 'client_id': client_id,
            'requests': verify_requests(gateway, rows, client_id, other_id, model)}


def verify_requests(gateway, rows, client_id, other_id, model):
    verified = []
    for row in rows:
        rid = row['request_id']
        matched = gateway.history(client_id, rid)
        wrong = gateway.history(other_id, rid)
        require(len(matched['requests']) == 1 and not wrong['requests'] and not wrong['usage'],
                'exact connection/request filter mismatch')
        decision = matched['requests'][0]
        require(decision['client_id'] == client_id and decision['request_id'] == rid
                and decision['provider'] == 'openrouter' and decision['served_model'] == model,
                'actual source or connection differs from configured selection')
        usage = [{k: entry.get(k) for k in ('provider', 'model', 'input_tokens', 'output_tokens',
                                             'cache_read_tokens', 'cache_write_tokens', 'accounting')}
                 for entry in matched['usage']]
        verified.append({'request_id': rid, 'provider': decision['provider'],
                         'served_model': decision['served_model'], 'usage': usage})
    require(any(isinstance(u['input_tokens'], int) and isinstance(u['output_tokens'], int)
                for r in verified for u in r['usage']), 'no reported token counts for this turn')
    return verified


def denied_turn(args, root, gateway, caller, model):
    status, _ = gateway.api('/v1/models', token=caller['secret'])
    require(status == 401, f'disabled credential returned HTTP {status} from model list')
    return {'models_http': status,
            **cli_turn(args, root, 'opencode', caller, gateway, model, expect_denial=True)}


def wait_gui(root, phase):
    print(f'GUI {phase}: private case {root}', flush=True)
    marker = root / (phase + '.done')
    for _ in range(300):
        if marker.is_file():
            return 'acknowledged separately'
        time.sleep(1)
    return 'timed out; no GUI evidence'


def legacy_profiles(home):
    paths = {
        'claude-code': home / '.claude/settings.json',
        'opencode': home / 'config/opencode/opencode.json',
        'codex': home / '.codex/aubridge.config.toml',
        'gemini': home / '.gemini/.env',
    }
    for path in paths.values():
        path.parent.mkdir(parents=True, exist_ok=True)
    dump(paths['claude-code'], {'env': {'MIGRATION_PROBE': 'preserve'}})
    dump(paths['opencode'], {'enabled_providers': ['aubridge']})
    paths['codex'].with_name('config.toml').write_text('approval_policy = "never"\n')
    dump(paths['gemini'].with_name('settings.json'), {'ui': {'theme': 'Default'}})
    paths['gemini'].write_text('MIGRATION_PROBE=preserve\n')
    return paths


def profile_keys(paths):
    codex = re.search(r'^experimental_bearer_token\s*=\s*"([^"\n]+)"',
                      paths['codex'].read_text(), re.MULTILINE)
    gemini = re.search(r'^GEMINI_API_KEY=(.+)$', paths['gemini'].read_text(), re.MULTILINE)
    require(codex and gemini, 'missing managed CLI fields')
    return {
        'codex': codex[1],
        'gemini': gemini[1].strip().strip('"'),
        'opencode': read_json(paths['opencode'])['provider']['aubridge']['options']['apiKey'],
        'claude-code': read_json(paths['claude-code'])['env']['ANTHROPIC_AUTH_TOKEN'],
    }


def check_preservation(paths):
    require(read_json(paths['claude-code'])['env'].get('MIGRATION_PROBE') == 'preserve',
            'Claude user setting changed')
    require(read_json(paths['opencode']).get('enabled_providers') == ['aubridge'],
            'OpenCode user setting changed')
    require(paths['codex'].with_name('config.toml').read_text() == 'approval_policy = "never"\n',
            'Codex default configuration changed')
    require('MIGRATION_PROBE=preserve' in paths['gemini'].read_text() and
            read_json(paths['gemini'].with_name('settings.json')).get('ui') == {'theme': 'Default'},
            'Gemini user setting changed')


def check_model_access(gateway, keys, disabled):
    statuses = {}
    for name, key in keys.items():
        if name == 'gemini':
            status, _ = gateway.api('/v1beta/models', token=key, token_header='x-goog-api-key')
        else:
            status, _ = gateway.api('/v1/models', token=key)
        statuses[name] = status
    require(all(status == (401 if name in disabled else 200) for name, status in statuses.items()),
            f'unexpected credential status: {statuses}')
    return statuses


def create_old_installation(args, gateway, paths, report):
    legacy = args.legacy_gateway
    gateway.binary = legacy
    gateway.env['HOME'] = str(gateway.home)
    gateway.env['GEMINI_CLI_HOME'] = str(gateway.home)
    gateway.env['OPENCODE_CONFIG'] = str(paths['opencode'])
    gateway.start()
    try:
        build = gateway.admin('build')
        require(gateway.api('/admin/client-connections')[0] == 404, 'baseline already has client grants')
        if not args.auth_only:
            catalog = gateway.admin('providers/openrouter/catalog', {})
            require(not catalog.get('issue') and not catalog['stale'] and any(
                row['id'] == args.model and row['pricing_verified'] and row['tools']
                for row in catalog['models']), 'baseline has no verified free target in its official catalog')
        gateway.admin('settings', {'cost_intent': 'confirmed_free_only', 'subscription_authorizations': []})
        for agent in paths:
            gateway.admin(f'agents/{agent}/enable', {'on': True})
        keys = profile_keys(paths)
        require(all(key == 'aubridge-' + name for name, key in keys.items()), 'unexpected old profile keys')
        require(all(row['wired'] for row in gateway.admin('agents')['agents']), 'old wiring incomplete')
        check_preservation(paths)
        report['legacy'] = {'revision': build.get('git_revision'), 'tree': build.get('git_tree'),
                            'sha256': hashlib.sha256(legacy.read_bytes()).hexdigest(),
                            'profile_http': check_model_access(gateway, keys, set())}
    finally:
        gateway.stop()
    database = gateway.data / "ledger.sqlite"
    with closing(sqlite3.connect(database.resolve().as_uri() + '?mode=rw', uri=True)) as db:
        db.execute('PRAGMA query_only = ON')
        tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        require(db.execute('PRAGMA user_version').fetchone() == (0,)
                and 'decisions' in tables and 'client_connections' not in tables and 'client_auth_mode' not in tables,
                'baseline database is not a legacy ledger')
        report['legacy']['original_schema_verified'] = True
    return keys


def migrate_installation(gateway, paths, old, report):
    preview_path = 'client-connections/migration'
    view = gateway.admin(preview_path)
    require(view['mode'] == 'compat' and all(row['status'] == 'legacy' for row in view['agents'])
            and {row['id'] for row in view['agents']} == set(paths)
            and view['manual_legacy_unknown'], 'upgraded runtime did not identify all four legacy profiles')
    report['compat_legacy_http'] = check_model_access(gateway, old, set())
    def switch_body(current, confirmed):
        return {'target': 'registered', 'expected_revision': current['revision'],
                'preview_id': current['preview_id'], 'confirmed': confirmed}
    require(gateway.api('/admin/client-connections/mode', switch_body(view, True))[0] == 409,
            'premature strict-mode cutover was accepted')
    # Model a setting edited by the user between reading and applying the preview.
    path = paths['claude-code']
    original = path.read_bytes()
    changed = read_json(path)
    changed['env']['ANTHROPIC_BASE_URL'] = 'http://127.0.0.1:1'
    dump(path, changed)
    drift_bytes = path.read_bytes()
    stale_status, _ = gateway.api('/admin/' + preview_path + '/claude-code',
                                  {'preview_id': view['preview_id']})
    current = gateway.admin(preview_path)
    kind = next(row['status'] for row in current['agents'] if row['id'] == 'claude-code')
    require(stale_status == 409 and kind == 'drifted' and path.read_bytes() == drift_bytes,
            f'changed profile not preserved: HTTP {stale_status}, state {kind}')
    path.write_bytes(original)
    view = gateway.admin(preview_path)
    report['profile_drift'] = {'tool': 'claude-code', 'status': kind, 'migration_http': stale_status,
                               'user_edit_preserved': True}
    for agent in paths:
        gateway.admin(f'{preview_path}/{agent}', {'preview_id': view['preview_id']})
        view = gateway.admin(preview_path)
        row = next(row for row in view['agents'] if row['id'] == agent)
        require(row['status'] == 'migrated', f'{agent} was not migrated: {row["status"]}')
    require(view['can_switch'] and view['mode'] == 'compat', 'expected explicit mode confirmation')
    report['unconfirmed_status'] = gateway.api('/admin/client-connections/mode', switch_body(view, False))[0]
    require(report['unconfirmed_status'] in (400, 409), 'unconfirmed cutover was accepted')
    gateway.admin('client-connections/mode', switch_body(view, True))
    listing = gateway.admin('client-connections')
    require(listing['mode'] == 'registered', 'strict cutover did not commit')
    published = {row['kind']: row for row in listing['connections']}
    keys = profile_keys(paths)
    require(len(set(keys.values())) == 4 and all(keys[k] != old[k] for k in keys)
            and set(published) == set(paths), 'expected four independently migrated connections')
    for endpoint in ('agents', 'client-connections', preview_path):
        document = json.dumps(gateway.admin(endpoint))
        require(not any(secret in document for secret in keys.values()),
                f'{endpoint} returned a private CLI credential')
    check_preservation(paths)
    report['connections'] = {tool: row['id'] for tool, row in published.items()}
    return {tool: {'connection': row, 'secret': keys[tool]} for tool, row in published.items()}


def run_upgrade(args, root, report):
    binary = root / 'candidate-aubridged'
    shutil.copy2(args.gateway, binary)
    report['candidate_sha256'] = hashlib.sha256(binary.read_bytes()).hexdigest()
    report['model_checks'] = {'gemini': 'GET /v1beta/models (x-goog-api-key)',
                              'other': 'GET /v1/models (Bearer)'}
    gateway = Gateway(binary, root, None if args.auth_only else project_secret(args.source_env))
    paths = legacy_profiles(gateway.home)
    old = create_old_installation(args, gateway, paths, report)
    old.update({'bare': 'aubridge', 'unregistered_suffix': 'aubridge-example-unregistered'})
    gateway.binary = binary
    # A separate disposable HOME proves that all four CLI roots are honored.
    decoy = root / 'decoy'
    decoy.mkdir()
    gateway.env['HOME'] = str(decoy)
    gateway.start()
    try:
        callers = migrate_installation(gateway, paths, old, report)
        report['strict_old_credentials'] = check_model_access(gateway, old, set(old))
    finally:
        gateway.stop()
    # Use the original disposable home for the optional provider check. Its
    # OpenCode auth entry and CLI files were populated before the upgrade.
    gateway.env['HOME'] = str(gateway.home)
    gateway.start()
    try:
        for tool in (() if args.auth_only else ('opencode', 'claude')):
            home = root / (tool + '-version')
            home.mkdir()
            version = subprocess.check_output([getattr(args, tool), '--version'],
                                              cwd=home, env=child_env(home), text=True)
            report.setdefault('client_versions', {})[tool] = re.search(r'\d+\.\d+\.\d+', version)[0]
        require(gateway.admin('settings')['cost_intent'] == 'confirmed_free_only', 'cost policy changed')
        if not args.auth_only:
            src = next(row for row in gateway.admin('providers?sample=0')['providers'] if row['id'] == 'openrouter')
            report['source'] = {'provider': 'openrouter', 'key_source': src['key_source'],
                                'ready': src['ready'], 'cost_intent': 'confirmed_free_only', 'model': args.model}
            require(src['ready'] and src['key_source'] == 'opencode',
                    f"isolated OpenRouter source unavailable ({src['key_source']})")
        def turn(client):
            tool, other = (('claude-code', 'opencode') if client == 'claude' else ('opencode', 'claude-code'))
            return audited_turn(args, root, gateway, client, callers[tool], callers[other]['connection']['id'],
                                args.model, managed=paths)
        keys = profile_keys(paths)
        require(all(keys[k] == callers[k]['secret'] for k in keys), 'restart changed managed credentials')
        report['before_disable'] = check_model_access(gateway, keys, set())
        if not args.auth_only:
            report['a_before_disable'] = turn('opencode')
            report['b_before_disable'] = turn('claude')
        disabled = set()
        def disable(tool):
            row = callers[tool]['connection']
            gateway.admin(f'client-connections/{row["id"]}/disable', {'expected_revision': row['revision']})
            disabled.add(tool)
            return check_model_access(gateway, keys, disabled)
        report['after_first_disable'] = disable('opencode')
        reenable, _ = gateway.api('/admin/agents/opencode/enable', {'on': True})
        require(reenable == 400 and profile_keys(paths) == keys, 'normal wiring revived or rewrote the disabled connection')
        report['disabled_wiring_enable_http'] = reenable
        if not args.auth_only:
            report['real_a_denied'] = cli_turn(args, root, 'opencode', callers['opencode'], gateway, args.model,
                                               expect_denial=True, managed=paths)
            report['b_after_disable'] = turn('claude')
        gateway.stop()
        gateway.start()
        require(gateway.admin('client-connections')['mode'] == 'registered', 'strict mode lost on restart')
        require(keys == profile_keys(paths), 'restart rewrote managed secrets')
        report['after_restart'] = check_model_access(gateway, keys, disabled)
        report['old_after_restart'] = check_model_access(gateway, old, set(old))
        if not args.auth_only:
            report['real_a_denied_after_restart'] = cli_turn(
                args, root, 'opencode', callers['opencode'], gateway, args.model, expect_denial=True, managed=paths)
            report['b_after_restart'] = turn('claude')
        report['successive_disables'] = {tool: disable(tool) for tool in ('gemini', 'codex', 'claude-code')}
        gateway.stop()
        gateway.start()
        require(gateway.admin('client-connections')['mode'] == 'registered', 'strict mode lost on final restart')
        require(keys == profile_keys(paths), 'final restart rewrote managed secrets')
        report['final_restart'] = check_model_access(gateway, keys, disabled)
        report['old_after_final_restart'] = check_model_access(gateway, old, set(old))
        check_preservation(paths)
        report['unrelated_fields_preserved'] = True
        report['status'] = 'passed'
    finally:
        gateway.stop()


def run(args, root, report):
    binary = root / 'aubridged'
    shutil.copy2(args.gateway, binary)
    gateway = Gateway(binary, root, project_secret(args.source_env))
    try:
        versions = {}
        for name in ('opencode', 'claude'):
            home = root / (name + '-version')
            home.mkdir()
            result = subprocess.run([getattr(args, name), '--version'], env=child_env(home), cwd=home,
                                    capture_output=True, text=True, timeout=20, check=True)
            match = re.search(r'\d+\.\d+\.\d+(?:[-+][\w.-]+)?', result.stdout)
            require(match, f'could not read {name} version')
            versions[name] = match.group(0)
        report['client_versions'] = versions
        gateway.start()
        report['candidate_sha256'] = hashlib.sha256(binary.read_bytes()).hexdigest()
        registry = gateway.admin('client-connections')
        require(registry['mode'] == 'registered' and not registry['connections'],
                'expected a fresh registered-only application registry')
        report['mode'] = registry['mode']
        source = next(row for row in gateway.admin('providers?sample=0')['providers']
                      if row['id'] == 'openrouter')
        report['source'] = {k: source.get(k) for k in ('id', 'key_source', 'ready')}
        require(source['ready'], f"OpenRouter source not ready ({source.get('key_source')})")
        require(source.get('key_source') == 'opencode', 'expected isolated OpenCode credential source')
        directory = gateway.admin('providers/openrouter/catalog', {})
        require(directory.get('issue') is None and not directory['stale'], 'public free directory unavailable')
        require(any(m['id'] == args.model and m['pricing_verified'] and m['tools']
                    for m in directory['models']), 'model lacks fresh free-pricing/tool evidence')
        gateway.admin('settings', {'cost_intent': 'confirmed_free_only', 'subscription_authorizations': []})
        require(gateway.admin('settings')['cost_intent'] == 'confirmed_free_only', 'cost policy not saved')
        group = 'ab-live-validation'
        gateway.admin('model-groups', {'name': group, 'members': [args.model], 'rule': 'free_first'})
        preview = gateway.admin('routing/preview?model=' + group)
        require([(p['id'], p['model']) for p in preview['candidates']] == [('openrouter', args.model)],
                'preview did not resolve to a single verified free source')
        auto = gateway.admin('routing/preview?model=aubridge&client_access=registered')
        providers = {p['id'] for p in auto['candidates']}
        require(auto['cost_policy_issue'] is None and providers == {'openrouter'},
                'registered auto preview disagrees with the chosen fee scope')
        report['fee'] = {'policy': 'confirmed_free_only', 'fetched_at': directory['fetched_at'],
                         'provider': 'openrouter', 'model': args.model,
                         'registered_auto_candidates': len(auto['candidates']),
                         'registered_auto_providers': sorted(providers)}
        a = gateway.admin('client-connections', {'id': 'opencode-a', 'name': 'OpenCode A'})
        b = gateway.admin('client-connections', {'id': 'claude-b', 'name': 'Claude Code B'})
        require(a['secret'] != b['secret'], 'two independent credentials expected')
        report['connections'] = [x['connection']['id'] for x in (a, b)]
        report['b_before_disable'] = audited_turn(args, root, gateway, 'claude', b, 'opencode-a', args.model)
        report['a_before_disable'] = audited_turn(args, root, gateway, 'opencode', a, 'claude-b', args.model)
        if args.gui_wait:
            gui_before = {row['request_id'] for row in gateway.history('opencode-a')['requests']}
            gui_config = write_opencode(root / 'gui', gateway.session['endpoint'], a['secret'], args.model)
            dump(root / 'gui-info.json', {'config': str(gui_config), 'endpoint': gateway.session['endpoint'],
                                          'model': args.model, 'client_id': a['connection']['id']})
            report['gui_positive_handoff'] = wait_gui(root, 'gui-positive')
            gui_rows = [row for row in gateway.history('opencode-a')['requests']
                        if row['request_id'] not in gui_before and row['outcome'] == 'ok']
            if gui_rows:
                report['gui_window_requests'] = verify_requests(gateway, gui_rows, 'opencode-a',
                                                                 'claude-b', args.model)
        gateway.admin('client-connections/opencode-a/disable', {'expected_revision': a['connection']['revision']})
        report['a_after_disable'] = denied_turn(args, root, gateway, a, args.model)
        if args.gui_wait and report.get('gui_positive_handoff') == 'acknowledged separately':
            report['gui_disabled_handoff'] = wait_gui(root, 'gui-disabled')
        report['b_after_disable'] = audited_turn(args, root, gateway, 'claude', b, 'opencode-a', args.model)
        gateway.stop()
        gateway.start()
        require(gateway.admin('settings')['cost_intent'] == 'confirmed_free_only', 'fee policy lost on restart')
        require(gateway.admin('client-connections')['mode'] == 'registered', 'access mode lost on restart')
        report['a_after_restart'] = denied_turn(args, root, gateway, a, args.model)
        report['b_after_restart'] = audited_turn(args, root, gateway, 'claude', b, 'opencode-a', args.model)
        report['status'] = 'passed'
    finally:
        gateway.stop()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--gateway', required=True, type=Path)
    parser.add_argument('--legacy-gateway', type=Path, help='generate and upgrade an actual old four-CLI installation')
    parser.add_argument('--auth-only', action='store_true', help='verify upgraded CLI profiles against local model listing without model generation or provider keys')
    parser.add_argument('--opencode', type=Path)
    parser.add_argument('--claude', type=Path)
    parser.add_argument('--source-env', type=Path)
    parser.add_argument('--model', default='nvidia/nemotron-3.5-super-vl:free')
    parser.add_argument('--receipt', required=True, type=Path)
    parser.add_argument('--gui-wait', action='store_true', help='wait for optional GUI checks on connection A')
    args = parser.parse_args()
    if args.legacy_gateway and args.gui_wait:
        parser.error('--gui-wait is available for fresh registered access only')
    if args.auth_only and not args.legacy_gateway:
        parser.error('--auth-only requires --legacy-gateway')
    if not args.auth_only and (not args.claude or not args.opencode):
        parser.error('live inference requires --claude and --opencode')
    if args.legacy_gateway:
        args.legacy_gateway = args.legacy_gateway.resolve(strict=True)
    for name in (('gateway',) if args.auth_only else ('gateway', 'claude', 'opencode')):
        setattr(args, name, getattr(args, name).resolve(strict=True))
    require(not args.receipt.exists(), 'choose a new receipt path')
    args.receipt.parent.mkdir(parents=True, exist_ok=True)
    os.umask(0o077)
    report = {'status': 'incomplete', 'upstream': 'local model listing only' if args.auth_only else 'live OpenRouter'}
    with tempfile.TemporaryDirectory(prefix='aubridge-live-clients-') as temp:
        try:
            (run_upgrade if args.legacy_gateway else run)(args, Path(temp), report)
        except (RuntimeError, OSError, sqlite3.Error, subprocess.SubprocessError, KeyError) as error:
            # Subprocess exceptions may embed arguments. Never include raw output or a URL query.
            report['failure'] = str(error) if isinstance(error, (RuntimeError, KeyError)) else type(error).__name__
        finally:
            dump(args.receipt, report)
    print(json.dumps({'status': report['status'], 'receipt': str(args.receipt),
                      'failure': report.get('failure')}), flush=True)
    return 0 if report['status'] == 'passed' else 1


if __name__ == '__main__':
    sys.exit(main())
