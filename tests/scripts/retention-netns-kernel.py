"""Hosted-CI kernel proof: only inside fresh mount AND network namespaces. No Docker or units."""
import importlib.util
import os
from pathlib import Path
import tempfile


def main():
    if (os.environ.get('RUNNER_ENVIRONMENT') != 'github-hosted' or os.environ.get('GITHUB_ACTIONS') != 'true'
            or os.geteuid() != 0 or any(os.path.samefile(f'/proc/self/ns/{n}', f'/proc/1/ns/{n}') for n in ('mnt', 'net'))):
        raise SystemExit('refusing non-isolated target')
    source = Path(__file__).resolve().parents[2] / 'ops/retention/nucleo-retention-netns.py'
    spec = importlib.util.spec_from_file_location('netns', source)
    assert spec and spec.loader
    module = importlib.util.module_from_spec(spec); spec.loader.exec_module(module)
    with tempfile.TemporaryDirectory() as d:
        target = Path(d) / 'probe'
        setattr(module, 'TARGET', target)
        target.touch(mode=0o600)
        initial = module.mount_key(target)
        with module.fd(Path('/proc/self/ns/net'), os.O_RDONLY) as ns:
            key = module.identity(os.fstat(ns))
            module.bind(ns)
            try:
                mounted = module.mount_key(target)
                assert mounted[:2] == key and mounted[2] != initial[2]
            finally:
                module.unbind()
        assert module.mount_key(target) == initial
    print('Private namespace FD bind, mount identity and unbind verified')


if __name__ == '__main__':
    main()
