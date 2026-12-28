"""Offline exercise of the real installer and journal with a disposable host."""
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from danube import deploy as d

read_candidate = d.candidate
read_tip = d.tip
OLD, NEW, TREE = 'a' * 40, 'b' * 40, 'c' * 40


def kit(extra=None, evaluator=b'ok'):
    files = {name: b'ok' for name in d.BINARIES}
    files['danube-evaluate'] = evaluator
    for name in ['ingress/workspace.sh', 'ingress/workspace.nginx.conf', 'web/index.html', 'workspace/index.html']:
        files[name] = b'ok'
    files['SHA256SUMS'] = ''.join(f'{d.sha(files[name])}  ./{name}\n' for name in sorted(files)).encode()
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:gz') as archive:
        for name, data in files.items():
            info = tarfile.TarInfo('./' + name)
            info.size = len(data)
            archive.addfile(info, io.BytesIO(data))
        if extra:
            archive.addfile(extra)
    return buf.getvalue()


class Deployment(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        old = self.root / OLD
        old.mkdir()
        d.unpack(kit(), old)
        (old / 'REVISION').write_text(OLD)
        self.pins = {'workspace': str(old), 'full': str(old)}
        policy = self.root / 'policy'
        d.save(policy, dict(repository='crpier/danube', publish_history=True, activation='d' * 64,
                            baseline=OLD, initial=self.pins, compatible_backend_trees=[TREE]))
        self.calls = []
        self.fail = None
        self.full = False
        self.verdict = {'subject': {'commit': NEW}, 'run': 'run-1'}
        self.enterContext(patch.multiple(d, STATE=self.root, RELEASES=self.root, PUBLIC=self.root/'public',
                                         POLICY=policy, host=self.host, git=self.git))
        self.enterContext(patch.object(d.time, 'sleep'))
        self.tip = self.enterContext(patch.object(d, 'tip', return_value=self.verdict))
        self.stage = self.enterContext(patch.object(d, 'candidate', return_value=kit()))

    def git(self, op, *_):
        if op == 'rev-parse':
            return TREE.encode()
        return b'backend/controller' if self.full and op == 'diff' else b''

    def host(self, op, *args):
        self.calls.append(op)
        if op == 'snapshot':
            return json.dumps(self.pins)
        if op == 'switch':
            if self.fail == 'busy':
                raise subprocess.CalledProcessError(75, op)
            self.pins['workspace'] = args[1]
            if args[0] == 'full':
                self.pins['full'] = args[1]
            if self.fail == 'crash':
                raise SystemExit(1)
        if op == 'restore':
            if self.fail == 'restore':
                raise subprocess.CalledProcessError(1, op)
            self.pins = dict(workspace=args[0], full=args[1])
        if op == 'health' and self.fail == 'unhealthy' and args[0].endswith(NEW):
            raise subprocess.CalledProcessError(1, op)

    def public(self):
        return json.loads(d.PUBLIC.read_bytes())

    def test_verdict_exit_codes(self):
        for code, state in [(3, 'pending'), (3, 'missing'), (1, 'failed'), (1, 'cancelled')]:
            raw = json.dumps({'coverage': {'archived': False, 'verdict': {'state': state}}}).encode()
            with patch.object(d, 'mirror', side_effect=subprocess.CalledProcessError(code, 'tip', raw)):
                self.assertIsNone(read_tip('d'*64))
        with patch.object(d, 'mirror', side_effect=subprocess.CalledProcessError(1, 'tip')):
            with self.assertRaises(subprocess.CalledProcessError):
                read_tip('d'*64)

    def test_shallow_history(self):
        raw = f'tree {TREE}\nparent {OLD}\n\nmessage\n'.encode()
        import hashlib
        commit = hashlib.sha1(b'commit ' + str(len(raw)).encode() + b'\0' + raw).hexdigest()
        missing = subprocess.CalledProcessError(1, 'merge-base')
        with patch.object(d, 'git', side_effect=[missing, raw]):
            d.require_descendant(OLD, commit)
        with patch.object(d, 'git', side_effect=[missing, raw + b'changed']):
            with self.assertRaisesRegex(ValueError, 'object id'):
                d.require_descendant(OLD, commit)

    def test_read_handoff(self):
        active = 'd' * 64
        folder = Path(d.INBOX) / f'{active}-{NEW}'
        data = kit()
        receipt = dict(verdict=self.verdict, artifact=dict(bytes=len(data), digest=d.sha(data)))
        with patch.object(d, 'mirror', return_value=f'{folder}\n'.encode()), \
             patch.object(d, 'command', return_value=json.dumps(receipt).encode()), \
             patch.object(subprocess, 'check_output', side_effect=[data, data[:-1] + b'x']):
            self.assertEqual(read_candidate(active, self.verdict), data)
            with self.assertRaisesRegex(ValueError, 'artifact changed'):
                read_candidate(active, self.verdict)

    def test_explicit_baseline_adoption(self):
        # Model an existing manual release with a short directory name.
        old = self.root / OLD
        short = self.root / OLD[:8]
        old.rename(short)
        self.pins = {'workspace': str(short), 'full': str(short)}
        policy = json.loads(d.POLICY.read_bytes())
        policy['initial'] = self.pins
        self.verdict['subject']['commit'] = OLD
        d.save(d.POLICY, policy)
        d.reconcile()
        self.stage.assert_not_called()
        policy['adopt_baseline_artifact'] = '0' * 64
        d.save(d.POLICY, policy)
        with self.assertRaisesRegex(ValueError, 'unexpected baseline'):
            d.reconcile()
        self.assertNotIn('switch', self.calls)
        policy['adopt_baseline_artifact'] = d.sha(self.stage.return_value)
        d.save(d.POLICY, policy)
        d.reconcile()
        d.reconcile()
        self.assertEqual(self.calls.count('switch'), 1)
        self.assertEqual(self.pins, {'workspace': str(old), 'full': str(short)})

    def test_workspace_and_duplicate(self):
        d.reconcile()
        d.reconcile()
        self.assertEqual(self.calls.count('switch'), 1)
        self.assertTrue(self.pins['full'].endswith(OLD))
        self.assertEqual(self.public()['current'], NEW)
        self.assertNotIn('receipts', self.public())
        self.assertEqual((self.root/NEW/'workspace/index.html').read_bytes(), b'ok')
        self.assertEqual(self.stage.call_count, 1)

    def test_busy_then_full(self):
        self.full = True
        self.fail = 'busy'
        d.reconcile()
        self.assertEqual(self.public()['events'], [])
        self.fail = None
        d.reconcile()
        self.assertTrue(self.pins['full'].endswith(NEW))
        self.assertEqual(self.public()['events'][0]['kind'], 'full')

    def test_failed_health_quarantines_commit(self):
        self.fail = 'unhealthy'
        with self.assertRaises(RuntimeError):
            d.reconcile()
        d.reconcile()
        self.assertEqual(self.calls.count('switch'), 1)
        self.assertEqual(self.public()['current'], OLD)
        self.assertEqual(self.public()['events'][0]['state'], 'rolled_back')

    def test_restart_recovers_without_policy_or_controller_tip(self):
        self.fail = 'crash'
        with self.assertRaises(SystemExit):
            d.reconcile()
        self.tip.side_effect = AssertionError
        d.POLICY.unlink()
        self.fail = 'restore'
        with self.assertRaises(subprocess.CalledProcessError):
            d.reconcile()
        self.fail = None
        d.reconcile()
        self.assertEqual(self.calls.count('restore'), 2)
        self.assertTrue(self.pins['workspace'].endswith(OLD))
        self.assertEqual(self.public()['events'][0]['commit'], NEW)

    def test_no_current_verdict_or_paused(self):
        self.tip.return_value = None
        d.reconcile()
        (d.STATE/'paused').touch()
        self.tip.side_effect = AssertionError
        d.reconcile()
        self.stage.assert_not_called()

    def test_movement(self):
        self.tip.side_effect = [self.verdict, None]
        with self.assertRaisesRegex(ValueError, 'target changed'):
            d.reconcile()
        self.assertNotIn('switch', self.calls)

    def test_changed_evaluator(self):
        self.full = True
        self.stage.return_value = kit(evaluator=b'changed')
        with self.assertRaisesRegex(ValueError, 'evaluator'):
            d.reconcile()
        self.assertNotIn('switch', self.calls)

    def test_unreviewed_backend(self):
        self.full = True
        self.git = lambda *args: b'e' * 40
        with patch.object(d, 'git', self.git), self.assertRaisesRegex(ValueError, 'compatibility'):
            d.reconcile()
        self.stage.assert_not_called()

    def test_invalid_archive(self):
        link = tarfile.TarInfo('link')
        link.type = tarfile.SYMTYPE
        link.linkname = 'workspace'
        for item in (link, tarfile.TarInfo('../other'), tarfile.TarInfo('unexpected'), tarfile.TarInfo('danube')):
            self.stage.return_value = kit(item)
            with self.assertRaises((ValueError, FileExistsError)):
                d.reconcile()
        self.assertNotIn('switch', self.calls)


if __name__ == '__main__':
    unittest.main()
