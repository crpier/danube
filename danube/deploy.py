#!/usr/bin/python3 -I
"""One reconciliation for the operator-installed Danube release timer."""
import fcntl
import gzip
import hashlib
import io
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
POLICY = Path('/etc/danube/deploy.json')
STATE = Path('/var/lib/danube-deploy')
PUBLIC = Path('/var/lib/danube-public/deployments.json')
RELEASES = Path('/opt/danube')
OPS = '/root/danube-bootstrap/ops'
REGISTRATION = 'self-v3'
MIRROR = '/home/danube/.local/share/danube/github/self'
INBOX = '/home/danube/.local/state/release-inbox'
ARCHIVE = 'danube-linux-x64.tar.gz'
BINARIES = {'danube', 'danube-controller', 'danube-report', 'danube-evaluate', 'pull-cycle'}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def hex_id(value, size=40):
    require(re.fullmatch('[0-9a-f]{%d}' % size, value), 'invalid pin')
    return value


def sha(data):
    return hashlib.sha256(data).hexdigest()


def sync_dir(directory):
    fd = os.open(directory, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def save(path, data, mode=0o600):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        f.write(json.dumps(data, separators=(',', ':')).encode() + b'\n')
        f.flush()
        os.fchmod(f.fileno(), mode)
        os.fsync(f.fileno())
    os.replace(f.name, path)
    sync_dir(path.parent)


def command(*args):
    return subprocess.check_output(args, stdin=subprocess.DEVNULL)


def host(*args):
    return command(HERE / 'deploy-host', *args)


def mirror(*args):
    # Neither the repository nor any controller command runs as the installer.
    backend = '/home/danube/.local/opt/danube'
    return command(OPS, '/usr/bin/env', f'DANUBE_BACKEND={backend}',
                   f'DANUBE_EVALUATOR={backend}/danube-evaluate', 'PATH=' + backend + ':/usr/bin',
                   '/usr/bin/bash', '-ec', 'cd "$1"; shift; exec "$@"', '--', MIRROR, *args)


def git(*args):
    return mirror('/usr/bin/env', '-i', 'PATH=/usr/bin', 'GIT_CONFIG_NOSYSTEM=1',
                  'GIT_CONFIG_GLOBAL=/dev/null', 'GIT_ALLOW_PROTOCOL=', '/usr/bin/git',
                  '--no-lazy-fetch', '--no-replace-objects', '-c', 'core.fsmonitor=false', *args)


def require_descendant(old, commit):
    try:
        git('merge-base', '--is-ancestor', old, commit)
        return
    except subprocess.CalledProcessError as error:
        if error.returncode != 1:
            raise
    # The App fetches shallow tips. Check raw first-parent links between
    # retained objects; never infer ancestry from timestamps or run numbers.
    for _ in range(64):
        raw = git('cat-file', 'commit', commit)
        require(hashlib.sha1(b'commit ' + str(len(raw)).encode() + b'\0' + raw).hexdigest() == commit,
                'commit differs from object id')
        parent = re.match(rb'tree [a-f0-9]{40}\nparent ([a-f0-9]{40})\n', raw)
        require(parent, 'missing parent')
        commit = parent[1].decode()
        if commit == old:
            return
    raise ValueError('incomplete main ancestry')


def tip(active):
    try:
        raw = mirror('danube', 'pushes', REGISTRATION, active, '--tip')
    except subprocess.CalledProcessError as error:
        # print_tip returns a structured non-zero verdict while building or red.
        if error.returncode not in (1, 3) or not error.output:
            raise
        result = json.loads(error.output)['coverage']
        expected = ('failed', 'cancelled') if error.returncode == 1 else ('pending', 'missing')
        if result['verdict']['state'] not in expected and not result['archived']:
            raise
        return None
    coverage = json.loads(raw)['coverage']
    v = coverage.get('verdict')
    if not v or v['state'] != 'succeeded' or coverage['archived']:
        return None
    subject = v['subject']
    require(subject['registration'] == REGISTRATION and subject['activation'] == active, 'wrong subject')
    hex_id(subject['commit'])
    return v


def candidate(active, verdict):
    commit = verdict['subject']['commit']
    folder = Path(INBOX) / f'{active}-{commit}'
    require(mirror(HERE / 'stage-main', active, INBOX, REGISTRATION).decode().strip() == str(folder), 'unexpected handoff')
    receipt = json.loads(command(OPS, 'head', '-c', '65537', folder / 'receipt.json'))
    require(receipt['verdict'] == verdict, 'verdict changed')
    artifact = receipt['artifact']
    require(0 < artifact['bytes'] <= 32 * 1024**2, 'invalid size')
    data = subprocess.check_output([OPS, 'head', '-c', str(artifact['bytes'] + 1), folder / ARCHIVE],
                                   stdin=subprocess.DEVNULL)
    require(len(data) == artifact['bytes'] and sha(data) == artifact['digest'], 'artifact changed')
    return data


def unpack(data, root):
    # Never extract archive metadata, follow links, or run a candidate as root.
    remaining = 256 * 1024**2
    hashes = {}
    # Bound expanded headers too, not just sizes declared by members.
    with gzip.GzipFile(fileobj=io.BytesIO(data)) as stream:
        raw = stream.read(remaining + 1)
    require(len(raw) <= remaining, 'archive too large')
    with tarfile.open(fileobj=io.BytesIO(raw), mode='r:') as archive:
        for index, item in enumerate(archive):
            name = item.name.removeprefix('./')
            require(index < 4096 and len(name) < 256 and re.fullmatch(r'[A-Za-z0-9./_@-]+', name)
                    and not name.startswith('/') and '..' not in name.split('/'), 'invalid archive path')
            path = root / name
            if item.isdir():
                path.mkdir(exist_ok=True, parents=True)
                continue
            require(item.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and not item.sparse
                    and 0 <= item.size <= remaining and name != 'REVISION', 'unexpected member')
            remaining -= item.size
            content = archive.extractfile(item).read()
            require(len(content) == item.size, 'truncated member')
            path.parent.mkdir(exist_ok=True, parents=True)
            with path.open('xb') as f:
                f.write(content)
                os.fchmod(f.fileno(), 0o755 if name in BINARIES else 0o644)
                os.fsync(f.fileno())
            if name != 'SHA256SUMS':
                hashes[name] = sha(content)
    manifest = ''.join(f'{hashes[name]}  ./{name}\n' for name in sorted(hashes))
    require((root / 'SHA256SUMS').read_bytes() == manifest.encode(), 'manifest mismatch')
    require(BINARIES | {'workspace/index.html', 'ingress/workspace.sh', 'web/index.html'} <= hashes.keys(),
            'incomplete kit')
    return hashes


def install(data, commit, full, kind):
    release = RELEASES / commit
    with tempfile.TemporaryDirectory(dir=RELEASES) as tmp:
        root = Path(tmp) / 'kit'
        root.mkdir()
        hashes = unpack(data, root)
        if kind == 'full':
            require(hashes['danube-evaluate'] == sha((full / 'danube-evaluate').read_bytes()),
                    'evaluator change requires operator review')
        else:
            for name in ('ingress/workspace.sh', 'ingress/workspace.nginx.conf'):
                require(hashes[name] == sha((full / name).read_bytes()), 'workspace ingress changed')
        with (root / 'REVISION').open('xb') as f:
            f.write((commit + '\n').encode())
            f.flush()
            os.fchmod(f.fileno(), 0o644)
            os.fsync(f.fileno())
        for directory, _, _ in root.walk(top_down=False):
            directory.chmod(0o755)
            sync_dir(directory)
        if release.exists():
            # A crash before intent persistence can leave a complete unused kit.
            require(not release.is_symlink() and all(not p.is_symlink() for p in release.rglob('*')),
                    'invalid release')
            expected = {p.relative_to(root) for p in root.rglob('*') if p.is_file()}
            require(expected == {p.relative_to(release) for p in release.rglob('*') if p.is_file()}
                    and all((release / p).read_bytes() == (root / p).read_bytes() for p in expected),
                    'existing release differs')
        else:
            root.rename(release)
            sync_dir(RELEASES)
    return str(release)


def healthy(pins):
    for delay in (0, 2, 4, 8, 15, 30):
        time.sleep(delay)
        try:
            host('health', pins['workspace'], pins['full'])
            return
        except subprocess.CalledProcessError:
            pass
    raise RuntimeError('release not healthy')


def publish(state):
    save(PUBLIC, {'version': 1, 'current': state['current'], 'events': state['events'][:20]}, 0o644)


def finish(state, result):
    intent = state['pending']
    updated = dict(state, pending=None)
    if result == 'deployed':
        updated.update(current=intent['commit'], pins=intent['next'])
    event = dict(commit=intent['commit'], current=updated['current'], state=result,
                 kind=intent['kind'], at=time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()))
    updated['events'] = [event, *state['events']]
    updated['receipts'] = [intent, *state.get('receipts', [])]
    save(STATE / 'journal', updated)
    publish(updated)
    print(result, intent['commit'], flush=True)


def accept(pins, kind):
    healthy(pins)
    if kind == 'full':
        host('resume')
        healthy(pins)


def recover(state):
    # Does not need GitHub, a working new controller, or a readable activation.
    pins = state['pins']
    host('restore', pins['workspace'], pins['full'])
    accept(pins, state['pending']['kind'])
    finish(state, 'rolled_back')


def reconcile():
    journal = STATE / 'journal'
    if journal.exists():
        state = json.loads(journal.read_bytes())
        if state['pending']:
            return recover(state)
    else:
        state = None
    policy = json.loads(POLICY.read_bytes())
    require(policy['repository'] == 'crpier/danube' and policy['publish_history'] is True,
            'public deployment history not authorized')
    active = hex_id(policy['activation'], 64)
    pins = json.loads(host('snapshot'))
    if state is None:
        require(pins == policy['initial'], 'initial service pins differ')
        current = hex_id((Path(pins['workspace']) / 'REVISION').read_text().strip())
        require(current == policy['baseline'], 'unexpected initial commit')
        healthy(pins)
        state = dict(current=current, pins=pins, pending=None, events=[], receipts=[])
        save(journal, state)
    require(state['pins'] == pins, 'service pin drift')
    publish(state)
    if (STATE / 'paused').exists():
        return
    verdict = tip(active)
    if not verdict:
        return
    commit = verdict['subject']['commit']
    if any(e['commit'] == commit for e in state['events']):
        return
    if commit == state['current']:
        # One explicit cutover from a manually installed workspace at the same
        # SHA. Require an operator-pinned artifact in addition to the live gate.
        if state['events'] or not policy.get('adopt_baseline_artifact'):
            return
        require(commit == policy['baseline'] and pins == policy['initial'], 'baseline drift')
    else:
        require_descendant(state['current'], commit)
    require(shutil.disk_usage(RELEASES).free > 2 * 1024**3, 'low release space')
    changed = git('diff', '--no-ext-diff', '--no-textconv', '--name-only', '-z', state['current'], commit, '--', 'backend')
    kind = 'full' if changed else 'workspace'
    if kind == 'full':
        tree = hex_id(git('rev-parse', '--verify', commit + ':backend').decode().strip())
        require(isinstance(policy['compatible_backend_trees'], list) and tree in policy['compatible_backend_trees'], 'backend needs compatibility review')
        try:
            host('idle')
        except subprocess.CalledProcessError as error:
            if error.returncode == 75:
                return
            raise
    data = candidate(active, verdict)
    if commit == state['current']:
        require(kind == 'workspace' and sha(data) == policy['adopt_baseline_artifact'],
                'unexpected baseline artifact')
    release = install(data, commit, Path(pins['full']), kind)
    target = dict(workspace=release, full=release if kind == 'full' else pins['full'])
    require(json.loads(host('snapshot')) == pins and tip(active) == verdict
            and json.loads(POLICY.read_bytes()) == policy, 'target changed')
    if (STATE / 'paused').exists():
        return
    state['pending'] = dict(commit=commit, kind=kind, next=target, artifact=sha(data), run=verdict['run'])
    save(journal, state)
    try:
        host('switch', kind, release)
        accept(target, kind)
    except subprocess.CalledProcessError as error:
        if error.returncode == 75 and json.loads(host('snapshot')) == pins:
            healthy(pins)
            # The second idle check saw a new admission before any pin changed.
            state['pending'] = None
            save(journal, state)
            return
        recover(state)
        raise
    except Exception:
        recover(state)
        raise
    finish(state, 'deployed')


if __name__ == '__main__':
    os.umask(0o077)
    with (STATE / 'lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        reconcile()
