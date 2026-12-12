#!/usr/bin/python3 -I
"""Host-only systemd hooks. No operator-supplied paths, Docker settings or image defaults."""
import contextlib
import fcntl
import os
from pathlib import Path
import re
import select
import stat
import subprocess
import sys

TARGET = Path('/run/netns/nucleo-retention-proxy')
# Same mount as TARGET even on hosts where /run/netns is a separate mount.
STATE = TARGET.parent / '.nucleo-retention-state'
PIN = Path('/etc/nucleo-retention/proxy-image-id')
SERVICE = 'srv-captain--nucleo-ses-proxy-db'
LABEL = 'com.docker.swarm.service.name'
# This root-only state directory contains no Docker config.json. Never use a login's CLI config.
DOCKER = ('/usr/bin/docker', '--host', 'unix:///run/docker.sock', '--config', str(STATE))
ENV = {'HOME': '/nonexistent', 'LC_ALL': 'C', 'PATH': '/usr/bin:/bin'}
INSPECT = ('{{.Id}} {{.Image}} {{.State.Status}} {{.State.Running}} {{.State.Pid}} '
           '{{index .Config.Labels "com.docker.swarm.service.name"}} '
           '{{index .Config.Labels "com.docker.swarm.task.id"}}')


class Refused(Exception):
    pass


def require(ok):
    if not ok:
        raise Refused()


def trusted(st):
    require(st.st_uid == 0 and not st.st_mode & 0o022)


def directory(path, create=False, private=False):
    # Every ancestor must already be a real root-controlled directory.
    for p in (*reversed(path.parents), path):
        if p == path and create:
            p.mkdir(mode=0o700 if private else 0o755, exist_ok=True)
        st = p.lstat()
        trusted(st)
        require(stat.S_ISDIR(st.st_mode))
    if private:
        require(stat.S_IMODE(path.lstat().st_mode) == 0o700)


def image_pin():
    directory(PIN.parent)
    with os.fdopen(os.open(PIN, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
        st = os.fstat(f.fileno())
        trusted(st)
        require(stat.S_ISREG(st.st_mode))
        raw = f.read(73)
        require(re.fullmatch(rb'sha256:[a-f0-9]{64}\n?', raw))
        return raw.rstrip(b'\n').decode('ascii')


def command(*args, fds=(), timeout=15):
    return subprocess.run(args, env=ENV, cwd='/', stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True,
                          timeout=timeout, pass_fds=fds).stdout.decode('ascii')


def task(image):
    raw = command(*DOCKER, 'ps', '--no-trunc', '--filter', 'status=running', '--filter',
                  f'label={LABEL}={SERVICE}', '--format', '{{.ID}}')
    require(re.fullmatch(r'[0-9a-f]{64}\n', raw))
    cid = raw[:-1]
    row = command(*DOCKER, 'container', 'inspect', '--format', INSPECT, cid)
    pattern = (f'{cid} {image} running true ([1-9][0-9]*) {SERVICE} ([a-z0-9]{{25}})\n')
    match = re.fullmatch(pattern, row)
    if not match or not 1 < int(match[1]) <= 2**31 - 1:
        raise Refused()
    return cid, int(match[1]), match[2]


def identity(st):
    return st.st_dev, st.st_ino


def namespace(pid):
    return Path(f'/proc/{pid}/ns/net')


@contextlib.contextmanager
def fd(path, flags):
    n = os.open(path, flags)
    try:
        yield n
    finally:
        os.close(n)


@contextlib.contextmanager
def pinned(image):
    selected = task(image)
    pid = selected[1]
    pidfd = os.pidfd_open(pid)
    try:
        dead = select.poll()
        dead.register(pidfd, select.POLLIN)
        with fd(namespace(pid), os.O_RDONLY) as ns:
            key = identity(os.fstat(ns))

            def validate():
                require(task(image) == selected and identity(namespace(pid).stat()) == key
                        and key != identity(namespace(1).stat()) and not dead.poll(0))

            validate()
            yield ns, key, validate
    finally:
        os.close(pidfd)


def mount_key(path):
    # A second bind of the *same* namespace has the same dev/ino, not mount ID.
    with fd(path, os.O_PATH | os.O_NOFOLLOW) as n:
        fields = Path(f'/proc/self/fdinfo/{n}').read_text('ascii')
        mid = re.search(r'^mnt_id:\s*([0-9]+)$', fields, re.MULTILINE)
        if not mid:
            raise Refused()
        return (*identity(os.fstat(n)), int(mid[1]))


def bind(ns):
    command('/usr/bin/mount', '--internal-only', '--no-mtab', '--no-canonicalize',
            '--bind', f'/proc/self/fd/{ns}', str(TARGET), fds=(ns,))


def unbind():
    command('/usr/bin/umount', '--internal-only', '--no-mtab', '--no-canonicalize', str(TARGET))


@contextlib.contextmanager
def locked():
    # Administrator provides this root-controlled, worker-traversable directory.
    directory(TARGET.parent)
    directory(STATE, create=True, private=True)
    with fd(STATE, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW) as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


def prepare(lease):
    # Never adopt, overwrite, unmount or unlink a predecessor (even if it looks correct).
    require(not any(STATE.iterdir()) and not os.path.lexists(TARGET))
    with pinned(image_pin()) as (ns, key, validate):
        lease.mkdir(0o700)
        anchor = lease / 'anchor'
        anchor.touch(mode=0o600, exist_ok=False)
        os.link(anchor, TARGET)  # atomic no-replace; hard link pins underlying identity
        require(mount_key(anchor) == mount_key(TARGET))
        validate()
        bind(ns)
        mounted = mount_key(TARGET)
        require(mounted[:2] == key and mounted[2] != mount_key(anchor)[2])
        # If killed before this receipt exists, leave an ambiguous mount for manual review.
        with (lease / 'bound').open('x', encoding='ascii') as f:
            f.write('%d %d %d\n' % mounted)
        validate()
        require(mount_key(TARGET) == mounted)
        (lease / 'ready').touch(mode=0o600, exist_ok=False)


def receipt(lease):
    s = (lease / 'bound').read_text('ascii')
    require(re.fullmatch(r'[0-9]+ [0-9]+ [0-9]+\n', s))
    return tuple(map(int, s.split()))


def worker_unit(lease):
    # Same immutable namespace lease; manual resume gets only its DB credential.
    if lease.name.endswith('-resume'):
        return f'nucleo-retention-pilot-resume@{lease.name}.service'
    for action in ('inspect', 'record'):
        if lease.name.endswith('-seal-' + action):
            return f'nucleo-retention-pilot-{action}@{lease.name}.service'
    return f'nucleo-retention-worker@{lease.name}.service'


def systemctl(verb, lease):
    command('/usr/bin/systemctl', '--system', '--no-ask-password', verb, worker_unit(lease),
            timeout=3100 if verb == 'start' else 120)


def clean(lease):
    if not os.path.lexists(lease):
        return  # This activation lost setup. Its StopPost owns nothing.
    directory(lease, private=True)
    anchor, bound, ready = (lease / k for k in ('anchor', 'bound', 'ready'))
    require(set(lease.iterdir()) <= {anchor, bound, ready})
    if ready.exists():
        # In particular, cancel/wait for this exact worker if the controller was stopped.
        systemctl('stop', lease)
    if os.path.lexists(TARGET):
        exposed = mount_key(TARGET)
        if bound.exists():
            require(exposed == receipt(lease))
            unbind()
        require(mount_key(TARGET) == mount_key(anchor))
        TARGET.unlink()
    elif bound.exists() or ready.exists():
        raise Refused()
    for item in (ready, bound, anchor):
        item.unlink(missing_ok=True)
    lease.rmdir()


def lifecycle(action, invocation, mode):
    require(action in ('prepare', 'run', 'clean') and mode in ('check', 'simulation', 'nightly', 'resume', 'seal-inspect', 'seal-record')
            and re.fullmatch(r'[0-9a-f]{32}', invocation) and invocation != '0' * 32)
    lease = STATE / f'{invocation}-{mode}'
    with locked():
        if action == 'clean':
            return clean(lease)
        if action == 'prepare':
            return prepare(lease)
        require((lease / 'ready').is_file() and mount_key(TARGET) == receipt(lease))
    # Don't hold the flock while the worker runs. The exclusive lease persists.
    systemctl('start', lease)


def main():
    try:
        invocation = os.environ.get('INVOCATION_ID', '')
        os.environ.clear()
        os.umask(0o077)
        require(os.geteuid() == 0 and len(sys.argv) == 3 and sys.flags.isolated)
        for ns in ('net', 'mnt'):
            require(os.path.samefile(f'/proc/self/ns/{ns}', f'/proc/1/ns/{ns}'))
        lifecycle(sys.argv[1], invocation, sys.argv[2])
        return 0
    except Exception:
        # No container metadata, argv, paths, subprocess diagnostics or environment in journal.
        print('retention namespace operation refused', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
