"""Manual N02 DBA runbook helper. No default action; see install-database.md."""
import hashlib
import os
from pathlib import Path
import re
import secrets
import stat
import subprocess
import sys

BASE = Path('/etc/nucleo-retention')
KEY = BASE / 'proxy-rsa-public.pem'
PW = BASE / 'secrets/proxy-password'
TEMPLATE = Path(__file__).with_name('mysql-user.sql')
TEMPLATE_SHA = '0e221a158590ef6f9c7d6118eea9d8668ba30eecfb3236128a337d72983f002c'


def require(ok):
    if not ok:
        raise ValueError('precondition')


def checked_dirs():
    require(os.geteuid() == 0 and os.getegid() == 0)
    for p in (Path('/'), Path('/etc'), BASE, PW.parent):
        s = p.lstat()
        require(stat.S_ISDIR(s.st_mode) and s.st_uid == s.st_gid == 0 and not s.st_mode & 0o022)
    require(stat.S_IMODE(PW.parent.lstat().st_mode) == 0o700)


def exclusive(path, content, mode):
    # Never truncate or replace, even after a failed previous run.
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY, 0o600), 'wb') as f:
        s = os.fstat(f.fileno())
        print(f'NEW {path} dev:ino={s.st_dev}:{s.st_ino}', flush=True)
        f.write(content)
        f.flush()
        os.fchmod(f.fileno(), mode)
        os.fsync(f.fileno())
    d = os.open(path.parent, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW)
    try:
        os.fsync(d)
    finally:
        os.close(d)


def public_key(pem, pin):
    require(re.fullmatch(rb'-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+\n-----END PUBLIC KEY-----\n?', pem))
    der = subprocess.run(['/usr/bin/openssl', 'rsa', '-pubin', '-pubout', '-outform', 'DER'],
                         input=pem, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True).stdout
    require(re.fullmatch('[0-9a-f]{64}', pin) and hashlib.sha256(der).hexdigest() == pin)


def create_sql(password):
    raw = TEMPLATE.read_bytes()
    require(hashlib.sha256(raw).hexdigest() == TEMPLATE_SHA)
    lines = [ln[3:] for ln in raw.splitlines() if ln.startswith(b'-- CREATE USER ')]
    require(len(lines) == 1 and re.fullmatch(b'[0-9a-f]{64}', password))
    return lines[0].replace(b'SOURCE_IP', b'127.0.0.1').replace(
        b'IDENTIFIED BY <SECRET_LITERAL>', b"IDENTIFIED WITH caching_sha2_password BY '" + password + b"'") + b'\n'


def main(args):
    checked_dirs()
    if len(args) == 2 and args[0] == 'pin':
        data = sys.stdin.buffer.read(16385)
        require(len(data) <= 16384 and re.fullmatch(b'(?:[0-9A-F]{2})+\n', data))
        pem = bytes.fromhex(data.decode('ascii')).rstrip(b'\n') + b'\n'
        public_key(pem, args[1])
        exclusive(KEY, pem, 0o644)
        public_key(KEY.read_bytes(), args[1])
    elif len(args) > 3 and args[0] == 'create':
        # The runbook supplies the verified docker exec argv; no TTY/shell and
        # no SQL (or credential) in argv. Even mysql parse errors are private.
        public_key(KEY.read_bytes(), args[1])
        guard = args[2].encode('ascii')
        cmd = args[3:]
        require(guard.startswith(b'SET @retention_guard = (SELECT ') and guard.endswith(b';')
                and cmd[:4] == ['/usr/bin/docker', '--host=unix:///var/run/docker.sock', 'exec', '-i']
                and '--protocol=SOCKET' in cmd and '--batch' in cmd and '--skip-reconnect' in cmd)
        password = secrets.token_hex(32).encode('ascii')
        statement = guard + b'\n' + create_sql(password)
        exclusive(PW, password, 0o600)
        print('CREATE submitting; absence of ACK means UNKNOWN', flush=True)
        subprocess.run(cmd, input=statement, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       check=True, timeout=30)
        print('CREATE acknowledged', flush=True)
    else:
        raise ValueError('usage')


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, subprocess.SubprocessError):
        sys.exit('STOP: precondition, file or client failed; reconcile, never replay.')
