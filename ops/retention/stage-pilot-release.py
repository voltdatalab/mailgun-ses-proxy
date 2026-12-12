"""Administrative staging only. Use the separately delivered, reviewed helper, never the copy in the tar."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tarfile

BASE = Path('/opt/nucleo-retention')
READER = 'scripts/retention-pilot-inputs.mjs'
NODE = '3517c2df0b2f8cd7f422b4b8450ef81c6889f08eb03e281d6de9079b15e6a327'
BUN = '0b915853a0dc2687ffbb0741b9bcaffcd1478ff02d6997ec1df667d850bc7481'
RECEIPT = 'PILOT_BUILD.json'


def require(ok, message):
    if not ok:
        raise ValueError(message)


def wire(obj):
    return (json.dumps(obj, separators=(',', ':'), allow_nan=False) + '\n').encode('ascii')


def digest(stream):
    h = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b''):
        h.update(chunk)
    return h.hexdigest()


def private_stage(stage):
    require(os.geteuid() == 0 and os.getegid() == 0 and stage.parent == BASE and
            re.fullmatch(r'\.publicacao\.[A-Za-z0-9]{8}', stage.name), 'not a new administrative staging path')
    # Top down: no previously checked component can be replaced by the uploader/service.
    for p in (*reversed(stage.parents), stage):
        st = p.lstat()
        require(stat.S_ISDIR(st.st_mode) and st.st_uid == st.st_gid == 0 and not st.st_mode & 0o7022 and
                not {'system.posix_acl_default', 'system.posix_acl_access'}.intersection(os.listxattr(p)),
                'untrusted staging ancestor')
    require(stat.S_IMODE(st.st_mode) == 0o700, 'staging must be private')


def private_input(path):
    f = os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb')
    st = os.fstat(f.fileno())
    if not (stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == 0o400 and
            st.st_nlink == 1 and st.st_uid == st.st_gid == 0):
        f.close()
        raise ValueError('input must be a private root:root single-link 0400 regular file')
    return f


def materialize(package, tree):
    # Caller holds the publication lock and has checked the private physical parent.
    tree.mkdir(mode=0o700)  # exclusive; never adopt/repair a previous attempt
    seen = set()
    with tarfile.open(fileobj=package, mode='r:gz') as tar:
        for member in tar:
            parts = member.name.split('/')
            require(not any(p in ('', '.', '..') for p in parts) and parts[0] != RECEIPT and
                    member.name not in seen, 'invalid, duplicate or reserved member')
            seen.add(member.name)
            out = tree.joinpath(*parts)
            if member.isdir():
                out.mkdir(parents=True, exist_ok=True)
                continue
            require(member.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and not member.issparse(), 'not a regular member')
            out.parent.mkdir(parents=True, exist_ok=True)
            src = tar.extractfile(member)
            if src is None:
                raise ValueError('missing regular member data')
            with src, out.open('xb') as dst:
                shutil.copyfileobj(src, dst)
            out.chmod(0o555 if member.mode & 0o111 else 0o444)


def stage_release(stage, commit, artifact, acceptance):
    require(re.fullmatch('[0-9a-f]{40}', commit) and all(re.fullmatch('[0-9a-f]{64}', h)
            for h in (artifact, acceptance)), 'invalid approval pins')
    private_stage(stage)
    with private_input(stage / 'aceite') as f:
        data = f.read(16385)
    require(len(data) <= 16384 and hashlib.sha256(data).hexdigest() == acceptance, 'acceptance digest mismatch')
    a = json.loads(data)
    require(isinstance(a, dict) and set(a) == {'decision', 'sourceCommit', 'artifactSha256', 'applicationVersion',
            'packageJsonSha256', 'pilotReaderSha256'} and wire(a) == data and a['decision'] == 'accept-pilot-release-v1' and
            a['sourceCommit'] == commit and a['artifactSha256'] == artifact and
            re.fullmatch(r'[0-9]{1,4}(\.[0-9]{1,4}){2}', a['applicationVersion']) and
            all(re.fullmatch('[0-9a-f]{64}', a[k]) for k in ('packageJsonSha256', 'pilotReaderSha256')), 'wrong acceptance')
    tree = stage / 'tree'
    with private_input(stage / 'pacote') as f:
        require(digest(f) == artifact, 'private package digest mismatch')
        f.seek(0)  # unpack this same pinned inode, not a second pathname lookup
        materialize(f, tree)

    for name, mode, size_limit, expected in (
        ('SOURCE_COMMIT', 0o444, 41, hashlib.sha256((commit + '\n').encode()).hexdigest()),
        ('package.json', 0o444, 65536, a['packageJsonSha256']), (READER, 0o444, 131072, a['pilotReaderSha256']),
        ('runtime/node', 0o555, 512 * 1024**2, NODE), ('runtime/bun', 0o555, 512 * 1024**2, BUN),
    ):
        p = tree / name
        st = p.lstat()
        require(stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode) == mode and 0 < st.st_size <= size_limit, name)
        with p.open('rb') as f:
            require(digest(f) == expected, 'promoted bytes differ: ' + name)
    version = json.loads((tree / 'package.json').read_text(encoding='utf-8'))['version']
    require(version == a['applicationVersion'], 'application version mismatch')
    receipt = wire(dict(version=1, acceptance='reviewed-and-accepted', sourceCommit=commit, artifactSha256=artifact,
                        acceptanceSha256=acceptance, applicationVersion=version, nodeVersion='v22.23.2', bunVersion='1.3.6',
                        executorVersion='newsletter-retention/large-plan/header/v2'))
    with (tree / RECEIPT).open('xb') as dst:
        dst.write(receipt)
        dst.flush()
        os.fchmod(dst.fileno(), 0o444)
        os.fsync(dst.fileno())
    return hashlib.sha256(receipt).hexdigest()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('stage', type=Path)
    for name in ('commit', 'artifact', 'acceptance'):
        parser.add_argument(name, help='independently approved pin')
    args = parser.parse_args()
    os.umask(0o077)
    try:
        print(stage_release(args.stage, args.commit, args.artifact, args.acceptance))
    except (OSError, ValueError, TypeError, KeyError, tarfile.TarError, EOFError) as e:
        sys.exit(f'promotion refused: {e}')
