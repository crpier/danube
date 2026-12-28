#!/usr/bin/python3 -B
"""Exercise the journal with two verified kits in a disposable, offline namespace."""
import json
import os
import subprocess
import sys
import tempfile
import urllib.parse
import urllib.request
from pathlib import Path
from unittest.mock import patch

import deploy as d


def check(value, message):
    if not value:
        raise RuntimeError(message)


def run(previous, candidate):
    old, new = '1' * 40, '2' * 40
    with tempfile.TemporaryDirectory() as work:
        base = Path(work)
        state = base / 'state'
        state.mkdir(mode=0o700)
        initial = base / old
        initial.mkdir()
        d.unpack(previous, initial)
        (initial / 'REVISION').write_text(old)
        paths = {'workspace': str(initial), 'full': str(initial)}
        policy = base / 'policy'
        d.save(policy, dict(repository='crpier/danube', publish_history=True, baseline=old,
                            activation='3' * 64, initial=paths, compatible_backend_trees=['4' * 40]))
        env = dict(PATH='/usr/bin', HOME=str(base), DANUBE_STATE=str(state), DANUBE_WASMTIME_LIB='/usr/lib')
        server = None
        origin = None
        starts = []

        def cli(*args):
            return subprocess.check_output(args, cwd=state, env=env)

        def stop():
            nonlocal server
            if server is not None:
                server.kill()
                server.wait()
                server.stdout.close()
                server = None

        def start(release, bootstrap=False):
            nonlocal server, origin
            env.update(DANUBE_BACKEND=str(release), DANUBE_EVALUATOR=str(release/'danube-evaluate'))
            controller = release / 'danube-controller'
            if bootstrap:
                cli(controller, 'bootstrap')
            cli(controller, 'audit')
            env['DANUBE_PORT'] = 'auto'
            server = subprocess.Popen([controller, 'serve', release/'web'], cwd=state, env=env,
                                      stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True)
            origin = server.stdout.readline().strip()
            check(origin.startswith('http://127.0.0.1:'), 'not loopback')
            starts.append(release.name)

        def host(op, *args):
            if op == 'snapshot':
                return json.dumps(paths)
            if op in ('idle', 'resume'):
                return
            if op in ('switch', 'restore'):
                if op == 'switch':
                    check(args[0] == 'full', 'expected full change')
                stop()
                paths.update(full=args[1], workspace=args[1])
                start(Path(args[1]))
                return
            check(op == 'health' and paths['full'] == args[1], 'wrong health target')
            release = Path(args[1])
            live = json.loads(cli(release/'danube', 'doctor'))
            check(live['transport'] == 'loopback' and live['controller'] == before, 'changed history')
            with urllib.request.urlopen(urllib.parse.urljoin(origin, '/'), timeout=10) as response:
                check(response.read() == (release/'web/index.html').read_bytes(), 'wrong live bytes')
            if release.name == new:
                # Simulate a candidate crash and loss of the supervisor before acceptance.
                stop()
                raise SystemExit(75)

        try:
            start(initial, True)
            before = json.loads(cli(initial/'danube', 'doctor'))['controller']
            verdict = {'subject': {'commit': new}, 'run': 'synthetic'}
            with patch.multiple(d, STATE=base, RELEASES=base, PUBLIC=base/'public', POLICY=policy,
                                host=host, git=lambda *a: b'4'*40, candidate=lambda *a: candidate,
                                tip=lambda active: verdict):
                try:
                    d.reconcile()
                except SystemExit as error:
                    check(error.code == 75, 'unexpected failure')
                else:
                    raise RuntimeError('missing trial crash')
                check(json.loads((base/'journal').read_bytes())['pending']['commit'] == new, 'lost intent')
                d.reconcile()
                d.reconcile()
                check(starts == [old, new, old], 'wrong startup sequence')
                record = json.loads((base/'public').read_bytes())
                check(record['current'] == old and record['events'][0]['state'] == 'rolled_back', 'wrong history')
            stop()
            cli(initial/'danube-controller', 'audit')
            print('Isolated controller trial: baseline, candidate crash, recovery, quarantine and audit passed')
        finally:
            stop()


if __name__ == '__main__':
    os.umask(0o077)
    check(os.geteuid() != 0 and not os.getenv('DANUBE_STATE'), 'use an isolated non-root account')
    kits = []
    for i in [1, 3]:
        data = Path(sys.argv[i]).read_bytes()
        check(d.sha(data) == sys.argv[i+1], 'unexpected kit')
        kits.append(data)
    run(*kits)
