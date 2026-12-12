"""Render review-only Mac/VM blocks. No arguments, private inputs or connections."""
import hashlib
from pathlib import Path
import re
import sys
import subprocess
import tempfile

BASE = Path(__file__).with_name('install-activation.md')
PIN = '4ca008ad288b2ea38224fcb6d69132dd124bc651217dce9aadcd1aa02b213e1f'
# Observe EXACT bytes, including final LF; never edit the wave procedure or accept
# a mode/minimum-cardinality switch there. Re-review the entire section on drift.

def render():
    orig = BASE.read_bytes()
    section = orig[orig.index(b'## Fase 7B '):orig.index(b'## Fase 8 '+ '— retorno'.encode())]
    if hashlib.sha256(section).hexdigest() != PIN:
        raise ValueError('review changed 7B before rendering')
    # Apply the reviewable unified diff to a private disposable copy, not a
    # checkout. patch(1) never sees any manifest, SQL payload or credentials.
    with tempfile.TemporaryDirectory() as work:
        src = Path(work)/'7B.md'
        src.write_bytes(section)
        subprocess.run(['patch','-s','-F','0','-o','pilot.md','7B.md'], cwd=work,
                       input=BASE.with_name('pilot-7b.patch').read_bytes(), check=True)
        text = (Path(work)/'pilot.md').read_text(encoding='utf-8')

    # Output only the eleven original Bash blocks, never a joined shell program
    # (different machines, sessions, approvals and refusal-only branches).
    roles = ['Mac: seleção','VM: chave','VM: inventário','Mac: prazo','Mac: SQL7','Mac: rota e estimativa',
             'Mac: capacidade','Mac: stream','Mac: SÓ recusa pré-dump confirmada','VM: restauro e cobertura','Mac: recibo']
    blocks = re.findall(r'^```bash\n(.*?)^```$',text,re.M|re.S)
    if len(blocks) != len(roles):
        raise ValueError('unexpected 7B blocks')
    return '# Piloto 7B — blocos para revisão, não executar como script\n\n' + '\n'.join(
        f'## {i}. {role}\n\n```bash\n{block}```\n' for i,(role,block) in enumerate(zip(roles,blocks),1))


if __name__ == '__main__':
    if len(sys.argv) != 1:
        sys.exit('no arguments permitted')
    sys.stdout.write(render())