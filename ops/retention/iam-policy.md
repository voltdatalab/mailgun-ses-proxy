# Política IAM — somente Felippe, em janela AWS separada

O **JSON que deve ser aplicado** é `/run/nucleo-retention-access/sqs-policy.json`, produzido sem rede pelo passo 1 de [install-access.md](install-access.md). Não publicar os ARNs da infraestrutura no PR. A forma abaixo mostra todas as permissões; os seis lugares são preenchidos pelo gerador com ARNs literais, verificados contra `QueueArn` e `RedrivePolicy`. **Não aplicar placeholders, nomes deduzidos, `*` ou `sqs:*`.**

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": "sqs:GetQueueAttributes",
    "Resource": ["<ARN_ENVIO>", "<ARN_DLQ_ENVIO>", "<ARN_NOTIFICACOES>", "<ARN_DLQ_NOTIFICACOES>", "<ARN_TRANSACIONAL>", "<ARN_DLQ_TRANSACIONAL>"]
  }]
}
```

**Comandos futuros**, equivalentes à seção IAM de `install-access.md`; nunca rodar na sessão do agente. Na estação AWS privada de Felippe com AWS CLI v2, `jq`, Bash e perfil **administrativo já autenticado na conta aprovada**. `sqs-policy.json` é a cópia privada exata do arquivo gerado. Conferir seu `sha256sum` por canal independente. Não usar a conta do proxy ou a nova identidade como administrador; sem segunda sessão administrativa concorrente. Prefixo/partição mostrados para AWS comercial (para outra partição, parar/revisar). `PAGER` e debug desativados; não usar shell gravado nem gravar saída do comando que cria a chave. Para essa parte, Felippe pode usar a entrega de credenciais por cofre descrita no anexo.

1. **Conferir alvo e política (privadamente):**

```bash
set +x; set -euo pipefail; umask 077; unset HISTFILE; export AWS_PAGER=''
read -r -p 'Perfil administrativo aprovado: ' operator
read -r -p 'Conta AWS aprovada, 12 dígitos: ' account
[[ $account =~ ^[0-9]{12}$ ]]; A=(aws --no-cli-pager --profile "$operator" iam)
P="arn:aws:iam::$account:policy/nucleo-retention-read-six"; N=nucleo-retention
jq -e --arg a "$account" '(.Version=="2012-10-17") and (.Statement|length==1) and (.Statement[0]|(keys==["Action","Effect","Resource"]) and .Effect=="Allow" and .Action=="sqs:GetQueueAttributes" and (.Resource|length==6 and (unique|length)==6 and all(.[];test("^arn:aws:sqs:[a-z0-9-]+:"+$a+":[A-Za-z0-9_-]+(\\.fifo)?$"))))' sqs-policy.json >/dev/null
# Comparar os seis recursos com o inventário aprovado (sem postar).
jq -r '.Statement[0].Resource[]' sqs-policy.json
[[ $(aws --profile "$operator" sts get-caller-identity --query Account --output text) == "$account" ]]
```

O último comando confirma o alvo da **sessão administrativa**, não descobre os ARNs nem adiciona STS à política do serviço. Na conta, verificar antecipadamente que não há usuário, política ou grupos/roles desta implantação; qualquer resposta ambígua é bloqueio. Se já existirem, não reutilizar nem alterar. Registrar cada ARN/ID **criado e confirmado**; em falha parcial nunca desfazer objetos preexistentes.

2. **Criar a política, a identidade sem console e associar exatamente a mesma política como teto e permissão:**

```bash
[[ $("${A[@]}" create-policy --policy-name nucleo-retention-read-six --policy-document file://sqs-policy.json --query Policy.Arn --output text) == "$P" ]]
[[ $("${A[@]}" create-user --user-name "$N" --permissions-boundary "$P" --query User.Arn --output text) == "arn:aws:iam::$account:user/$N" ]]
"${A[@]}" attach-user-policy --user-name "$N" --policy-arn "$P"
v=$("${A[@]}" get-policy --policy-arn "$P" --query Policy.DefaultVersionId --output text)
diff -u <(jq -S . sqs-policy.json) <("${A[@]}" get-policy-version --version-id "$v" --policy-arn "$P" --query PolicyVersion.Document --output json | jq -S .)
[[ $("${A[@]}" get-user --user-name "$N" --query User.PermissionsBoundary.PermissionsBoundaryArn --output text) == "$P" ]]
[[ $("${A[@]}" list-attached-user-policies --user-name "$N" --query 'AttachedPolicies[].PolicyArn' --output text) == "$P" ]]
[[ $("${A[@]}" list-user-policies --user-name "$N" --query 'length(PolicyNames)' --output text) == 0 ]]
[[ $("${A[@]}" list-groups-for-user --user-name "$N" --query 'length(Groups)' --output text) == 0 ]]
[[ $("${A[@]}" list-access-keys --user-name "$N" --query 'length(AccessKeyMetadata)' --output text) == 0 ]]
```

Verificar também políticas das filas e ausência de grants diretos adicionais à identidade. Não provocar operações proibidas para testar. Se o IAM ainda não refletiu a alteração, conferir novamente por leitura; não recriar.

3. **Felippe — chave nova, nunca na tela.** Em armazenamento volátil privado da estação do operador, sem redirecionamento nem tracing pelo gateway. `aws-private` deve ser um diretório **novo**; se não for armazenamento privado, parar. Em falha após o pedido de criação, reconciliar por `list-access-keys`; não repetir automaticamente.

```bash
mkdir -m 0700 aws-private
( set -C; "${A[@]}" create-access-key --user-name "$N" --output json | jq -er '.AccessKey | select(.AccessKeyId and .SecretAccessKey) | "[nucleo-retention]\naws_access_key_id=\(.AccessKeyId)\naws_secret_access_key=\(.SecretAccessKey)"' > aws-private/aws-credentials )
test -s aws-private/aws-credentials && test "$(stat -c %a aws-private/aws-credentials)" = 600
[[ $("${A[@]}" list-access-keys --user-name "$N" --query 'length(AccessKeyMetadata[?Status==`Active`])' --output text) == 1 ]]
```

Pelo canal de cofre privado de Felippe, entregar **somente** este arquivo em `/run/nucleo-retention-access/aws-credentials` (N02, root 0600), conferir o destino conforme [acessos 2.3](install-access.md), então remover as cópias de estágio individuais: `unlink aws-private/aws-credentials; rmdir aws-private` na estação, `unlink /run/nucleo-retention-access/aws-credentials` no N02 após confirmação da cópia. Não pressupor que exista um plugin de cofre instalado: sem canal seguro aprovado, parar antes de gerar a chave.

4. **Desfazer — somente Felippe**, após confirmar pelos registros que a identidade, a única chave e a política pertencem a esta instalação e que nenhum worker as usa. Perda de ACK ou várias chaves/versões: parar para reconciliação. Não apagar identidades preexistentes.

```bash
[[ $("${A[@]}" list-access-keys --user-name "$N" --query 'length(AccessKeyMetadata)' --output text) == 1 ]]
k=$("${A[@]}" list-access-keys --user-name "$N" --query 'AccessKeyMetadata[0].AccessKeyId' --output text)
"${A[@]}" update-access-key --user-name "$N" --access-key-id "$k" --status Inactive
"${A[@]}" delete-access-key --user-name "$N" --access-key-id "$k"
[[ $("${A[@]}" list-access-keys --user-name "$N" --query 'length(AccessKeyMetadata)' --output text) == 0 ]]
"${A[@]}" detach-user-policy --user-name "$N" --policy-arn "$P"
"${A[@]}" delete-user-permissions-boundary --user-name "$N"
"${A[@]}" delete-user --user-name "$N"
"${A[@]}" delete-policy --policy-arn "$P"
```

Conferir por `get-user --user-name "$N"` e `get-policy --policy-arn "$P"` **somente** o erro `NoSuchEntity` na conta correta; erro de rede/acesso não é confirmação. No N02, remover exclusivamente o arquivo dedicado instalado depois de conferir sua propriedade/proveniência. Não tocar no token fonte Hermes nem nas filas.
