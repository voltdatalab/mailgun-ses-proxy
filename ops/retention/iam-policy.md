# IAM: conferir a política existente, sem alterar a AWS

**Felippe, somente após a release aprovada e a geração de `/run/nucleo-retention-access/sqs-policy.json`** conforme [inventário e geração, §1](install-access.md). A referência são as três filas realmente configuradas (`QueueArn` conferido com a URL) e os três destinos das respectivas `RedrivePolicy`; não deduza nomes de DLQ. Sem inventário atual ou sem o JSON gerado, pare.

Na estação privada, use a cópia exata do arquivo como `./sqs-policy.json`, seu SHA-256 recebido por canal independente e um perfil de consulta **já autenticado** na conta atestada independentemente no inventário privado aprovado. Use Bash, AWS CLI v2 e Python 3, endpoints oficiais, sem gravação, tracing ou debug. Não use credenciais do serviço. O bloco consulta a versão **padrão** da política `nucleo-retention-read-six` e verifica se ela é tanto o único anexo direto quanto o limite de permissões (*boundary*) de `nucleo-retention`.

```bash
set +x
read -r -p 'Perfil AWS de consulta: ' perfil
read -r -p 'SHA-256 aprovado do JSON gerado: ' sha
python3 -I - "$perfil" "$sha" <<'PY'
import hashlib, json, re, subprocess, sys
from pathlib import Path

from getpass import getpass
account = getpass('Conta esperada do inventário privado aprovado (não inferir da sessão AWS): ')
if not re.fullmatch(r'[0-9]{12}', account): sys.exit('PARE: pin da conta inválido')
region = 'us-east-2'
user, name = 'nucleo-retention', 'nucleo-retention-read-six'
base = f'arn:aws:iam::{account}:'
policy = base + 'policy/' + name

def require(ok, msg):
    if not ok:
        sys.exit('PARE: ' + msg)

def unique_keys(pairs):
    obj = dict(pairs)
    require(len(obj) == len(pairs), 'campo JSON duplicado')
    return obj

def aws(*args):
    cmd = ['aws', '--profile', sys.argv[1], '--region', region, '--no-cli-pager', '--output', 'json']
    return json.loads(subprocess.check_output(cmd + list(args)), object_pairs_hook=unique_keys)

def six(doc):
    def array(x): return x if isinstance(x, list) else [x]
    require(isinstance(doc, dict) and set(doc) == {'Version', 'Statement'} and
            doc['Version'] == '2012-10-17', 'cabeçalho da política')
    stmts = array(doc['Statement'])
    require(len(stmts) == 1 and isinstance(stmts[0], dict), 'esperada uma única declaração')
    s = stmts[0]
    require(set(s) - {'Sid'} == {'Effect', 'Action', 'Resource'} and
            isinstance(s.get('Sid', ''), str) and s['Effect'] == 'Allow' and
            array(s['Action']) == ['sqs:GetQueueAttributes'], 'campos, efeito ou ação divergentes')
    refs = array(s['Resource'])
    queue = rf'arn:aws:sqs:{region}:{account}:[A-Za-z0-9_-]+(?:\.fifo)?'
    require(len(refs) == 6 and all(isinstance(r, str) and re.fullmatch(queue, r) and
            len(r.rsplit(':', 1)[1]) <= 80 for r in refs) and len(set(refs)) == 6,
            'esperados seis ARNs SQS literais distintos na região e conta aprovadas')
    return sorted(refs)  # Os demais campos já foram validados; só Sid não afeta a decisão.

require(bool(sys.argv[1]), 'perfil ausente')
raw = Path('sqs-policy.json').read_bytes()
require(hashlib.sha256(raw).hexdigest() == sys.argv[2], 'hash do arquivo gerado')
expected = six(json.loads(raw, object_pairs_hook=unique_keys))
require(aws('sts', 'get-caller-identity')['Account'] == account, 'conta da sessão')

def iam_user(op): return aws('iam', op, '--user-name', user)
def default_version():
    p = aws('iam', 'get-policy', '--policy-arn', policy)['Policy']
    require(p['Arn'] == policy and p['PolicyName'] == name, 'política alvo')
    return p['DefaultVersionId']

u = iam_user('get-user')['User']
require(u['Arn'] == base + 'user/' + user and u['PermissionsBoundary'] == {
    'PermissionsBoundaryType': 'Policy', 'PermissionsBoundaryArn': policy}, 'usuário ou boundary')
require([p['PolicyArn'] for p in iam_user('list-attached-user-policies')['AttachedPolicies']]
        == [policy], 'anexos do usuário')
require(iam_user('list-user-policies')['PolicyNames'] == [] and
        iam_user('list-groups-for-user')['Groups'] == [], 'políticas inline ou grupos')
v = default_version()
actual = aws('iam', 'get-policy-version', '--policy-arn', policy, '--version-id', v)['PolicyVersion']
require(actual['VersionId'] == v and actual['IsDefaultVersion'] is True, 'versão não é a padrão')
require(six(actual['Document']) == expected, 'recursos diferentes do inventário')
require(default_version() == v, 'versão padrão mudou durante a leitura')
print(f'OK: versão padrão {v}, seis recursos conferidos, anexo e boundary corretos.')
PY
```

Somente `OK` com saída zero confirma esta leitura; não comprova ausência de grants nas políticas das próprias filas. Em erro, ausência ou divergência, pare e informe a etapa a Felippe, sem publicar inventário ou respostas da AWS. **Não há rollback remoto:** nada foi alterado. Não crie nem atualize política, versão, usuário, associação, boundary, grant ou chave para fazer a comparação passar.
