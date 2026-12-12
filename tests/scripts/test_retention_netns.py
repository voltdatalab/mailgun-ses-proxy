"""Offline only: all subprocesses intercepted; real temp files/flock/proc fdinfo/pidfds."""
import concurrent.futures
import contextlib
import importlib.util
import io
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

OPS = Path(__file__).resolve().parents[2] / 'ops/retention'
spec = importlib.util.spec_from_file_location('netns', OPS / 'nucleo-retention-netns.py')
assert spec and spec.loader
n = importlib.util.module_from_spec(spec)
spec.loader.exec_module(n)
A, B = 'a' * 32, 'b' * 32
CID, IMAGE, TASK = 'c' * 64, 'sha256:' + 'd' * 64, 'e' * 25
PID = os.getpid()
PS = CID + '\n'
ROW = f'{CID} {IMAGE} running true {PID} {n.SERVICE} {TASK}\n'


class Netns(unittest.TestCase):
    def setUp(self):
        stack = self.stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.root = Path(stack.enter_context(tempfile.TemporaryDirectory()))
        self.target = self.root / 'public'
        self.state = self.root / 'state'
        self.lease = self.state / f'{A}-nightly'
        self.pin = self.root / 'pin'
        self.pin.write_text(IMAGE + '\n')
        self.pin.chmod(0o600)
        self.ns = self.root / 'net'
        self.ns.touch()
        self.host = self.root / 'host'
        self.host.touch()
        for key, value in {'STATE': self.state, 'TARGET': self.target, 'PIN': self.pin}.items():
            stack.enter_context(mock.patch.object(n, key, value))
        # The fixture owner substitutes for root only in this temporary tree. Keep
        # the production type/mode checks; don't require a privileged test runner.
        orig_dir = n.directory
        def fixture_dir(path, create=False, private=False):
            assert path == self.root or self.root in path.parents
            if create:
                path.mkdir(mode=0o700, exist_ok=True)
            assert path.is_dir() and not path.is_symlink()
            if private:
                assert path.stat().st_mode & 0o777 == 0o700
        self.real_directory = orig_dir
        self.real_trusted = n.trusted
        stack.enter_context(mock.patch.object(n, 'directory', fixture_dir))
        stack.enter_context(mock.patch.object(n, 'trusted', lambda st: n.require(not st.st_mode & 0o022)))
        stack.enter_context(mock.patch.object(n, 'namespace', lambda pid: self.host if pid == 1 else self.ns))
        self.real_key = n.mount_key
        stack.enter_context(mock.patch.object(n, 'mount_key', self.key))
        self.proc = stack.enter_context(mock.patch.object(n.subprocess, 'run', side_effect=self.execute))
        self.mounted: tuple[int, int, int] | None = None
        self.actions = []
        self.expected_worker = f'nucleo-retention-worker@{A}-nightly.service'
        self.ps, self.row = PS, ROW
        self.on_bind = lambda: None
        self.on_start = lambda: None
        self.on_stop = lambda: None

    def key(self, path):
        if path == self.target and self.mounted is not None:
            return self.mounted
        return self.real_key(path)

    def execute(self, args, **kw):
        self.assertEqual(kw['env'], {'LC_ALL': 'C', 'PATH': '/usr/bin:/bin', 'HOME': '/nonexistent'})
        self.assertEqual(kw['cwd'], '/')
        self.assertEqual(kw['stdin'], subprocess.DEVNULL)
        self.assertEqual(kw['stderr'], subprocess.DEVNULL)
        self.assertTrue(kw['check'])
        out = ''
        if args[:5] == ('/usr/bin/docker', '--host', 'unix:///run/docker.sock', '--config',
                        '/run/netns/.nucleo-retention-state'):
            if args[5] == 'ps':
                self.assertEqual(args[6:], ('--no-trunc', '--filter', 'status=running', '--filter',
                    'label=com.docker.swarm.service.name=srv-captain--nucleo-ses-proxy-db', '--format', '{{.ID}}'))
                out = self.ps
            else:
                self.assertEqual(args[5:], ('container', 'inspect', '--format', n.INSPECT, CID))
                self.assertNotIn('.Config.Env', args[-2])
                out = self.row
        elif args[0] == '/usr/bin/mount':
            (ns,) = kw['pass_fds']
            self.assertEqual(args[1:], ('--internal-only', '--no-mtab', '--no-canonicalize', '--bind',
                                        f'/proc/self/fd/{ns}', str(self.target)))
            self.assertEqual(n.identity(os.fstat(ns)), n.identity(self.ns.stat()))
            self.assertIsNone(self.mounted)
            self.mounted = (*n.identity(os.fstat(ns)), 1 + self.real_key(self.target)[2])
            self.actions.append('bind')
            self.on_bind()
        elif args[0] == '/usr/bin/umount':
            self.assertEqual(args[1:], ('--internal-only', '--no-mtab', '--no-canonicalize', str(self.target)))
            self.assertIsNotNone(self.mounted)
            self.actions.append('unbind')
            self.mounted = None
        elif args[0] == '/usr/bin/systemctl':
            self.assertEqual(args[1:3], ('--system', '--no-ask-password'))
            self.assertEqual(args[4], self.expected_worker)
            self.actions.append(args[3])
            {'start': self.on_start, 'stop': self.on_stop}[args[3]]()
        else:
            self.fail('unexpected command')
        return subprocess.CompletedProcess(args, 0, out.encode('ascii'))

    def call(self, action, who=A, mode='nightly'):
        n.lifecycle(action, who, mode)

    def test_cycle(self):
        with mock.patch.dict(os.environ, {'DOCKER_HOST': 'bad', 'PYTHONPATH': 'bad', 'PATH': 'bad'}):
            self.call('prepare')
            self.call('run')
            self.call('clean')
            self.call('clean')
        self.assertEqual(self.actions, ['bind', 'start', 'stop', 'unbind'])
        self.assertFalse(self.target.exists())
        self.assertEqual(list(self.state.iterdir()), [])

    def test_manual_resume_uses_only_its_own_oneshot(self):
        self.expected_worker = f'nucleo-retention-pilot-resume@{A}-resume.service'
        self.call('prepare', mode='resume')
        self.call('run', mode='resume')
        self.call('clean', mode='resume')
        self.assertEqual(self.actions, ['bind', 'start', 'stop', 'unbind'])
        unit = (OPS / 'nucleo-retention-pilot-resume@.service').read_text()
        self.assertEqual([x for x in unit.splitlines() if x.startswith('LoadCredential=')],
                         ['LoadCredential=proxy-password:/etc/nucleo-retention/secrets/proxy-password'])
        for required in ['ExecStart=/usr/bin/env -i ', 'AssertPathExists=/run/netns/.nucleo-retention-state/%i/ready',
                         'NetworkNamespacePath=/run/netns/nucleo-retention-proxy', 'User=nuclia',
                         '/opt/nucleo-retention/release/scripts/retention-pilot-resume.ts resume', 'Restart=no']:
            self.assertIn(required, unit)
        self.assertNotIn('retention-routine.mjs', unit)

    def test_manual_seal_routes_share_the_pinned_lease_not_writer_credentials(self):
        for mode in ('inspect', 'record'):
            with self.subTest(mode=mode):
                self.actions.clear()
                self.expected_worker = f'nucleo-retention-pilot-{mode}@{A}-seal-{mode}.service'
                for verb in ('prepare', 'run', 'clean'):
                    self.call(verb, mode=f'seal-{mode}')
                self.assertEqual(self.actions, ['bind', 'start', 'stop', 'unbind'])
                unit = (OPS / f'nucleo-retention-pilot-{mode}@.service').read_text()
                accounts = ['seal-reader-password'] + (['seal-writer-password'] if mode == 'record' else [])
                self.assertEqual([x for x in unit.splitlines() if x.startswith('LoadCredential=')],
                                 [f'LoadCredential={k}:/etc/nucleo-retention/secrets/{k}' for k in accounts])
                for line in ['User=nuclia', 'NetworkNamespacePath=/run/netns/nucleo-retention-proxy',
                             'AssertPathExists=/run/netns/.nucleo-retention-state/%i/ready',
                             'StandardOutput=null', 'NoNewPrivileges=yes', 'CapabilityBoundingSet=', 'Restart=no']:
                    self.assertIn(line, unit.splitlines())
                self.assertIn('ExecStart=/usr/bin/env -i ', unit)
                self.assertIn('/opt/nucleo-retention/release/scripts/retention-pilot-seal.ts '+mode+'\n', unit)

    def test_discovery_rejections(self):
        for ps in ['', CID[:12] + '\n', PS + PS, PS + '\n', CID.upper() + '\n', CID + 'x\n']:
            with self.subTest(ps=ps), self.assertRaises(n.Refused):
                self.ps = ps
                self.call('prepare')
        self.ps = PS
        for before, after in [(CID, 'f' * 64), (IMAGE, 'sha256:' + 'f' * 64), (IMAGE, 'mysql:8'),
                              (n.SERVICE, n.SERVICE + '-other'), ('running true', 'exited false'),
                              ('running true', 'running false'), (f' {PID} ', ' 1 '),
                              (f' {PID} ', ' 0 '), (TASK, '<no value>'), (TASK, TASK.upper())]:
            with self.subTest(after=after), self.assertRaises(n.Refused):
                self.row = ROW.replace(before, after)
                self.call('prepare')
        self.assertEqual(list(self.state.iterdir()), [])
        self.assertEqual(self.actions, [])

    def test_pin_never_inferred(self):
        for value in [IMAGE + '\n\n', IMAGE.upper(), 'mysql@' + IMAGE, 'mysql:8', '', ' ' + IMAGE, IMAGE + 'a']:
            self.pin.write_text(value)
            with self.subTest(value=value), self.assertRaises(n.Refused):
                self.call('prepare')
        self.pin.write_text(IMAGE)
        self.pin.chmod(0o666)
        with self.assertRaises(n.Refused):
            self.call('prepare')
        self.pin.unlink()
        for create in [lambda: self.pin.symlink_to(self.host), lambda: os.mkfifo(self.pin), lambda: None]:
            create()
            with self.assertRaises((n.Refused, OSError)):
                self.call('prepare')
            self.pin.unlink(missing_ok=True)
        self.proc.assert_not_called()
        for uid, mode in [(1000, 0o100600), (0, 0o100664), (0, 0o100602)]:
            with self.assertRaises(n.Refused):
                self.real_trusted(mock.Mock(st_uid=uid, st_mode=mode))

    def test_host_namespace_and_dead_pid_refused(self):
        self.ns.unlink()
        os.link(self.host, self.ns)
        with self.assertRaises(n.Refused):
            self.call('prepare')
        self.ns.unlink()
        self.ns.touch()
        # A real pidfd for a child already exited (but not reaped): no PID reuse race.
        child = os.fork()
        if child == 0:
            os._exit(0)
        try:
            os.waitid(os.P_PID, child, os.WEXITED | os.WNOWAIT)
            self.row = ROW.replace(f' {PID} ', f' {child} ')
            with self.assertRaises(n.Refused):
                self.call('prepare')
        finally:
            os.waitpid(child, 0)
        self.assertEqual(self.actions, [])

    def test_never_replace_existing_paths_or_stale_lease(self):
        for create in [self.target.touch, lambda: self.target.symlink_to(self.root / 'missing'),
                       lambda: self.target.symlink_to(self.ns), lambda: os.link(self.ns, self.target)]:
            create()
            old = self.target.lstat()
            with self.assertRaises(n.Refused):
                self.call('prepare')
            self.call('clean')
            self.assertEqual(n.identity(old), n.identity(self.target.lstat()))
            self.target.unlink()
        stale = self.state / 'unknown'
        stale.touch()
        with self.assertRaises(n.Refused):
            self.call('prepare')
        self.call('clean')
        self.assertTrue(stale.exists())
        self.assertEqual(self.actions, [])

    def test_real_directory_policy_including_ancestors(self):
        fake_path = Path('/etc/nucleo-retention/private')
        with mock.patch.object(n, 'trusted', self.real_trusted):
            for bad in [mock.Mock(st_uid=1000, st_mode=0o40700),
                        mock.Mock(st_uid=0, st_mode=0o40775),
                        mock.Mock(st_uid=0, st_mode=0o120755)]:
                def lstat(p):
                    return bad if p == fake_path.parent else mock.Mock(st_uid=0, st_mode=0o40700)
                with mock.patch.object(Path, 'lstat', lstat), self.assertRaises(n.Refused):
                    self.real_directory(fake_path, private=True)
            with mock.patch.object(Path, 'lstat', return_value=mock.Mock(st_uid=0, st_mode=0o40755)), self.assertRaises(n.Refused):
                self.real_directory(fake_path, private=True)

    def test_simultaneous_setup_is_serialized_and_loser_cleanup_is_inert(self):
        import threading
        bound, finish, competing = threading.Event(), threading.Event(), threading.Event()
        def pause():
            bound.set()
            self.assertTrue(finish.wait(5))
        self.on_bind = pause
        def lose():
            competing.set()
            with self.assertRaises(n.Refused):
                self.call('prepare', B, 'simulation')
            self.call('clean', B, 'simulation')
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            owner = pool.submit(self.call, 'prepare')
            try:
                self.assertTrue(bound.wait(5))
                # Independent open file description must not acquire the same advisory lock.
                with n.fd(self.state, os.O_RDONLY) as check, self.assertRaises(BlockingIOError):
                    n.fcntl.flock(check, n.fcntl.LOCK_EX | n.fcntl.LOCK_NB)
                loser = pool.submit(lose)
                self.assertTrue(competing.wait(5))
            finally:
                finish.set()
            owner.result(timeout=5)
            loser.result(timeout=5)
        self.assertEqual(self.actions, ['bind'])
        self.assertEqual(self.key(self.target), n.receipt(self.lease))
        self.call('clean')

    def test_before_bind_change_does_not_mount(self):
        orig = n.task
        count = 0
        def replacement(image):
            nonlocal count
            count += 1
            if count == 3:
                self.ps = PS + PS
            return orig(image)
        with mock.patch.object(n, 'task', replacement), self.assertRaises(n.Refused):
            self.call('prepare')
        self.call('clean')
        self.assertFalse(self.target.exists())
        self.assertEqual(self.actions, [])

    def test_after_bind_revalidate_namespace_task_and_selection(self):
        def change_inode():
            self.ns.unlink()
            self.ns.touch()
        for mutate in [change_inode, lambda: setattr(self, 'ps', PS + PS),
                       lambda: setattr(self, 'row', ROW.replace(TASK, 'f' * 25)),
                       lambda: setattr(self, 'row', ROW.replace(f' {PID} ', f' {PID + 1} '))]:
            self.ps, self.row, self.actions, self.on_bind = PS, ROW, [], mutate
            with self.subTest(mutate=mutate), self.assertRaises(n.Refused):
                self.call('prepare')
            self.assertFalse((self.lease / 'ready').exists())
            with self.assertRaises(n.Refused):
                self.call('run')
            self.call('clean')
            self.assertEqual(self.actions, ['bind', 'unbind'])
            self.assertFalse(self.target.exists())

    def test_different_mount_id_even_same_namespace_is_never_removed(self):
        self.call('prepare')
        assert self.mounted
        dev, ino, mid = self.mounted
        self.mounted = dev, ino, mid + 1
        for action in ['run', 'clean']:
            with self.assertRaises(n.Refused):
                self.call(action)
        self.assertNotIn('unbind', self.actions)
        self.assertTrue(self.target.exists())
        self.assertTrue(self.lease.exists())

    def test_replaced_underlying_path_stays(self):
        self.call('prepare')
        self.target.unlink()
        self.target.touch()  # replaced file hidden below the simulated mount
        with self.assertRaises(n.Refused):
            self.call('clean')
        self.assertTrue(self.target.exists())
        self.assertTrue(self.lease.exists())

    def test_ambiguous_bind_receipt_and_worker_stop(self):
        self.call('prepare')
        def stop_failure():
            raise subprocess.TimeoutExpired('redacted', 120)
        self.on_stop = stop_failure
        with self.assertRaises(subprocess.TimeoutExpired):
            self.call('clean')
        self.assertNotIn('unbind', self.actions)
        self.on_stop = lambda: None
        (self.lease / 'bound').unlink()
        with self.assertRaises(n.Refused):
            self.call('clean')
        self.assertNotIn('unbind', self.actions)
        self.assertTrue(self.target.exists())

    def test_competing_activation_and_stoppost_while_owner_runs(self):
        import threading
        worker, release = threading.Event(), threading.Event()
        def wait():
            worker.set()
            self.assertTrue(release.wait(5))
        self.on_start = wait
        self.call('prepare')
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
            run = pool.submit(self.call, 'run')
            try:
                self.assertTrue(worker.wait(5))
                for mode in ['check', 'simulation', 'nightly', 'resume']:
                    with self.assertRaises(n.Refused):
                        pool.submit(self.call, 'prepare', B, mode).result(timeout=3)
                    pool.submit(self.call, 'clean', B, mode).result(timeout=3)
                self.assertEqual(self.actions, ['bind', 'start'])
                self.assertEqual(self.key(self.target), n.receipt(self.lease))
            finally:
                release.set()
            run.result(timeout=3)
        self.call('clean')
        self.call('clean', B, 'simulation')
        self.assertEqual(self.actions, ['bind', 'start', 'stop', 'unbind'])

    def test_invocation_mode_and_operation_are_closed(self):
        for invocation in ['', '0' * 32, 'f' * 31, 'F' * 32, '../escape', A + '\n']:
            for action in ['prepare', 'run', 'clean']:
                with self.assertRaises(n.Refused):
                    self.call(action, invocation)
        for action, mode in [('prepare', '--help'), ('prepare', '../nightly'), ('exec', 'nightly')]:
            with self.assertRaises(n.Refused):
                self.call(action, mode=mode)
        self.proc.assert_not_called()
        self.assertFalse(self.state.exists())

    def test_failure_message_has_no_public_fields(self):
        stderr = io.StringIO()
        with mock.patch.dict(os.environ, {'INVOCATION_ID': A}), mock.patch.object(os, 'geteuid', return_value=0), \
             mock.patch.object(os, 'umask'), mock.patch.object(os.path, 'samefile', return_value=True), \
             mock.patch.object(sys, 'argv', ['helper', 'prepare', 'nightly']), \
             mock.patch.object(n, 'lifecycle', side_effect=ValueError(ROW)), contextlib.redirect_stderr(stderr):
            self.assertEqual(n.main(), 1)
        self.assertEqual(stderr.getvalue(), 'retention namespace operation refused\n')

    def test_units_separate_root_from_worker(self):
        controller = (OPS / 'nucleo-retention@.service').read_text()
        worker = (OPS / 'nucleo-retention-worker@.service').read_text()
        for directive, action in [('ExecStartPre', 'prepare'), ('ExecStart', 'run'), ('ExecStopPost', 'clean')]:
            self.assertIn(f'{directive}=+/usr/bin/python3 -I /usr/local/libexec/nucleo-retention-netns.py {action} %i\n', controller)
        for setting in ['NetworkNamespacePath=', 'EnvironmentFile=', 'LoadCredential=']:
            self.assertNotIn('\n' + setting, controller)
            self.assertIn('\n' + setting, worker)
        self.assertIn('\nUser=nuclia\n', worker)
        self.assertNotIn('ExecStart=+', worker)
        self.assertIn('\nNetworkNamespacePath=/run/netns/nucleo-retention-proxy\n', worker)
        self.assertIn('test /proc/self/ns/net -ef /run/netns/nucleo-retention-proxy;', worker)
        self.assertIn('AssertPathExists=/run/netns/.nucleo-retention-state/%i/ready', worker)
        self.assertIn('InaccessiblePaths=-/run/docker.sock -/run/containerd', worker)


if __name__ == '__main__':
    unittest.main()
