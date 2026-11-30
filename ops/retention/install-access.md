# N02: instalar e verificar os acessos da retenção

**Procedimento futuro; não executar na revisão.** A identidade, a política e a chave IAM já existem. São três decisões diferentes: conferir a permissão existente, instalar a credencial no N02 e testar a unidade com rede. Uma não autoriza a seguinte. Nenhuma autoriza mudar IAM, simular envio, habilitar timer, executar `apply` ou mudar o proxy. Nunca publicar inventário, conta, URLs, chaves, bot ou respostas de API.

**Ordem das fases de [INSTALL.md](INSTALL.md):** o inventário pode ser reunido na fase 1; o gerador do §1 depende da **release já instalada e conferida na fase 2** ([publicação](install-release.md)), não do DBA nem das credenciais. A conferência de Felippe em [iam-policy.md](iam-policy.md) usa a política esperada do §1; seu resultado não é autorização para abrir o cofre. Só na **fase 4**, com essa conferência válida e aprovação específica, Felippe executa §§2–3. O §4 é o teste da **fase 7**, depois dos pins da fase 5 e das unidades da fase 6. Pode parar ao fim de qualquer etapa; ao retomar, reconfira autorização, alvo, proveniência e estado dos arquivos. Não repita uma publicação confirmada nem trate um arquivo preexistente como recibo.

## 1. Preparar o inventário e gerar a política **sem rede**

1. O responsável da AWS fornece, por canal privado e a partir da configuração aprovada, a região, a conta esperada (12 dígitos, como texto) e **as três URLs regionais realmente configuradas**. Confirme separadamente região e conta com o titular. Para cada URL, peça `QueueArn` e a `RedrivePolicy` **atual daquela fila**, de inventário confiável ou, em janela autorizada, da tela de atributos SQS pelo operador que já tem acesso. Não descubra a conta via STS, não conceda `ListQueues` e não deduza DLQ por sufixo. Se faltar um registro, pare; não use a credencial do serviço para descobri-lo.
2. No N02, em Bash root privado, sem outro instalador/promotor: **antes de cada uso do helper** (inclusive após pausa e no §3), confira a cadeia da fase 2: pacote/SHA aprovados por canal independente, Node, helper e import `scripts/retention-queue-refs.mjs`, caminhos reais e ancestrais root sem escrita delegada nem ACL permissiva. Nunca execute código do checkout, HOME, upload ou `/run` como root. Use o seguinte preâmbulo em cada nova sessão:

   ```bash
   set +x; set -euo pipefail; unset HISTFILE; ulimit -c 0; umask 077
   cd /; export PATH=/usr/bin:/bin
   [[ $(id -u):$(id -g) == 0:0 && $(hostname -s) == nucleotech-02 ]]
   read -r -p 'SHA completo da fase 2 aprovada: ' sha
   [[ $sha == 5edb196648f287b35de25f954a4af41250f86c17 ]]  # código aprovado na fase 1
   R=/opt/nucleo-retention/releases/$sha
   [[ $(realpath -e /opt/nucleo-retention/release) == "$R" && $(<"$R/SOURCE_COMMIT") == "$sha" ]]
   [[ $(realpath -e /opt/nucleo-retention/bin/node) == "$R/runtime/node" ]]
   ```

   Para a **primeira geração** crie a área volátil nova, sem reutilizar diretório existente:

   ```sh
   mkdir -m 0700 /run/nucleo-retention-access
   ```

   Coloque ali `inventory.json`, regular, root:root, 0600, sem links. Estrutura abaixo **não é uma política**: substitua os campos ilustrativos por dados reais, em editor privado sem swap/backup. `RedrivePolicy` aceita objeto JSON ou a string JSON original devolvida pelo SQS.

   ```json
   {
     "region": "REGIAO_CONFIRMADA",
     "account": "CONTA_CONFIRMADA",
     "queues": {
       "NEWSLETTER_QUEUE": {"url":"URL_ENVIO", "QueueArn":"ARN_ENVIO", "RedrivePolicy":{"deadLetterTargetArn":"ALVO_REAL_ENVIO"}},
       "NEWSLETTER_NOTIFICATION_QUEUE": {"url":"URL_NOTIFICACOES", "QueueArn":"ARN_NOTIFICACOES", "RedrivePolicy":{"deadLetterTargetArn":"ALVO_REAL_NOTIFICACOES"}},
       "TRANSACTIONAL_NOTIFICATION_QUEUE": {"url":"URL_TRANSACIONAL", "QueueArn":"ARN_TRANSACIONAL", "RedrivePolicy":{"deadLetterTargetArn":"ALVO_REAL_TRANSACIONAL"}}
     }
   }
   ```

   ```sh
   /usr/bin/env -i PATH=/usr/bin:/bin LANG=C /opt/nucleo-retention/bin/node /opt/nucleo-retention/release/ops/retention/prepare-access.mjs policy
   ```

   O resultado é **`/run/nucleo-retention-access/sqs-policy.json`** (0600, sem sobrescrita, nada no stdout). Um único `Allow` com `Action: "sqs:GetQueueAttributes"`, `Resource` com **seis ARNs literais distintos**, sem `*`: três derivados das URLs e conferidos com `QueueArn`; os outros três vêm dos respectivos `deadLetterTargetArn`. Região, partição e conta devem coincidir nos seis; nem fila principal nem DLQ podem ser repetidas. Não use o exemplo de inventário como permissão.

**Ponto de pausa.** Mantenha uma cópia privada aprovada do inventário e os SHA-256 de `inventory.json` e `sqs-policy.json` no registro privado da mudança. A política é a referência de comparação, **não** um pedido para aplicá-la. `/run` não sobrevive a reboot. Se faltar o estágio e ainda houver consumidor, restaure o inventário aprovado em área nova, gere novamente e compare ambos os hashes com os registrados antes de continuar. Se a área ainda existir, confira dono/modos, ausência de links e hashes; não rode o gerador sobre a saída existente. Estágio incompleto, hash divergente ou filas/RedrivePolicy alteradas exigem reconciliação e nova conferência, não uma permissão mais ampla.

## 2. Conferir IAM existente; só depois materializar na fase 4 (Felippe)

**Porta de entrada, somente leitura.** Na estação AWS privada, Felippe segue **somente a verificação** de [iam-policy.md](iam-policy.md) com a política exata do §1. Confirmar conta e principal aprovados, versão efetiva, política anexada e limite, nenhuma permissão adicional por grupo, inline ou grant direto nas filas, nenhum console e a chave ativa esperada associada a essa identidade. Exigir somente `sqs:GetQueueAttributes` nos mesmos seis ARNs literais, sem `*`. O `OK` do anexo cobre a política, não a ausência de outros grants nem a procedência da chave. Para esta última, Felippe obtém por canal privado independente o SHA-256 hexadecimal do ID ASCII da chave ativa aprovada (sem quebra de linha), a partir dos metadados administrativos já conferidos, nunca do próprio item que será lido. Não testar ações proibidas. Ausência, mudança ou dúvida é bloqueio, não motivo para alterar a AWS. Registrar somente o resultado no tópico; guardar a referência privada da conferência para a fase 4.

**Fase 4 — somente Felippe, nunca o agente.** No cliente Proton Pass confiável de Felippe, confirmar a conta e resolver sem ambiguidade o cofre **`nuclia`** e nele o item **`AWS nucleo-retention key`**, pelos identificadores/proveniência confirmados, não pela primeira ocorrência de um título. Confirmar privadamente quais dois campos contêm o ID da chave ativa conferida e seu segredo. Os nomes **no INI** abaixo não são pressupostos sobre rótulos do Proton Pass. Item duplicado, campo incerto, chave diferente ou temporária: parar antes de instalar. Não exportar item, cofre ou JSON; não supor plugin, versão ou sintaxe de CLI.

O canal deste procedimento é a **inserção privada de um campo por vez** por Felippe em prompt sem eco no N02 autenticado. Usar só um canal já aprovado que permita inserir o campo oculto diretamente, sem revelá-lo na tela, histórico de clipboard, sincronização, gravação de sessão/stdin (inclusive sudo/SSH), depurador, chat ou gateway. Sem esse canal, **parar**; não usar pipe nomeado, editor, workspace, argumentos, variáveis de shell/ambiente ou arquivo intermediário de transporte. Enviar somente um campo de linha única ao prompt correspondente **após** sua aparição. Não colar valores no shell. Desabilitar core dumps e verificar que o host não captura memória/swap em claro.

No N02, primeira instalação apenas, sem worker, timer ou administrador concorrente. Usar o preâmbulo do §1 em um shell root confiável e não gravado, com Python do sistema revisado. O diretório pai vem da instalação local; não modificar dono/modo de árvore existente para passar na checagem. Confirmar também ausência de ACL que delegue escrita nos ancestrais.

```bash
D=/etc/nucleo-retention/secrets
for p in / /etc /etc/nucleo-retention; do
  [[ -d $p && ! -L $p && $(stat -c %u:%g "$p") == 0:0 ]]
  m=$(stat -c %a "$p"); (( (8#$m & 0022) == 0 ))
done
if [[ ! -e $D && ! -L $D ]]; then mkdir -m 0700 -- "$D"; fi
[[ -d $D && ! -L $D && $(stat -c %u:%g:%a "$D") == 0:0:700 ]]
[[ ! -e $D/aws-credentials && ! -L $D/aws-credentials ]]
```

Leitura sem eco e sem fallback para stdin. O INI só ganha nome **depois** dos dois campos completos, validação, `fsync` e releitura; `link` não substitui nem um symlink pendente. Se o filesystem não suportar `O_TMPFILE` publicável, parar sem improvisar uma cópia. O arquivo não tem `[default]`, token, segundo perfil ou diretiva executável.

```bash
/usr/bin/env -i PATH=/usr/bin:/bin LANG=C /usr/bin/python3 -I - <<'PY'
import getpass, hashlib, os, re, stat, warnings

def require(ok):
    if not ok:
        raise ValueError()

def install():
    warnings.simplefilter('error', getpass.GetPassWarning)
    d = os.open('/etc/nucleo-retention/secrets', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    name = 'aws-credentials'
    try:
        s = os.fstat(d)
        require(s.st_uid == s.st_gid == 0 and stat.S_IMODE(s.st_mode) == 0o700)
        flags = os.O_RDWR | os.O_TMPFILE
        with os.fdopen(os.open('.', flags, 0o600, dir_fd=d), 'w+b') as f:
            pin = getpass.getpass('SHA-256 do ID aprovado (registro independente, sem eco): ')
            require(re.fullmatch(r'[0-9a-f]{64}', pin))
            k = getpass.getpass('ID da chave (sem eco): ')
            require(re.fullmatch(r'AKIA[A-Z0-9]{16}', k) and hashlib.sha256(k.encode('ascii')).hexdigest() == pin)
            v = getpass.getpass('Segredo da mesma chave (sem eco): ')
            require(re.fullmatch(r'[A-Za-z0-9/+=]{40}', v))
            data = f'[nucleo-retention]\naws_access_key_id={k}\naws_secret_access_key={v}\n'.encode('ascii')
            require(f.write(data) == len(data)); f.flush(); os.fsync(f.fileno())
            f.seek(0); require(f.read() == data)
            s = os.fstat(f.fileno())
            require(stat.S_ISREG(s.st_mode) and stat.S_IMODE(s.st_mode) == 0o600
                    and s.st_uid == s.st_gid == s.st_nlink == 0)
            os.link(f'/proc/self/fd/{f.fileno()}', name, dst_dir_fd=d, follow_symlinks=True)
            os.fsync(d)
            t = os.stat(name, dir_fd=d, follow_symlinks=False)
            require(os.path.samestat(s, t) and t.st_nlink == 1)
    finally:
        os.close(d)

try:
    install()
except (Exception, KeyboardInterrupt):
    raise SystemExit('Instalação não confirmada; parar e reconciliar o destino.') from None
PY
[[ -f $D/aws-credentials && ! -L $D/aws-credentials && $(stat -c %u:%g:%a:%h "$D/aws-credentials") == 0:0:600:1 ]]
```

O único destino é `/etc/nucleo-retention/secrets/aws-credentials`, regular, root:root 0600, somente `[nucleo-retention]`. Registre a confirmação, não o conteúdo. Perda de confirmação, inclusive após `link`: não repetir nem sobrescrever; Felippe reconcilia a proveniência e os metadados. O teste funcional é posterior, não nesta sessão.

   Na unidade **worker** revisada (`nucleo-retention-worker@.service`), a integração deve ser a seguinte. O controlador privilegiado `nucleo-retention@.service` não recebe nenhuma dessas credenciais:

   ```ini
   LoadCredential=aws-credentials:/etc/nucleo-retention/secrets/aws-credentials
   Environment=AWS_PROFILE=nucleo-retention
   LoadCredential=telegram-token:/etc/nucleo-retention/secrets/telegram-token
   ```

   O wrapper fixa `AWS_SHARED_CREDENTIALS_FILE="$CREDENTIALS_DIRECTORY/aws-credentials"` usando o diretório entregue pelo systemd à instância; não copie o caminho de uma instância para outra. Não coloque AWS/Telegram no ambiente de processos filhos. O adaptador SQS lê somente seu INI privado, sem cadeia de credenciais ambiente/IMDS; SSH recebe apenas `PATH` e `LANG`. Não entregue `CREDENTIALS_DIRECTORY` a programas alheios. A unidade **não** deve importar o `.env` do Hermes. Não repita diretivas já presentes. `pins.env` contém `AWS_REGION` e as três mesmas URLs (mais os pins operacionais), nunca as chaves. Confira o arquivo da unidade aprovado antes de instalar.

## 3. Copiar só o token do perfil Hermes local

A origem proposta para este tópico é `/home/nuclia/.hermes/profiles/ses-proxy-retencao/.env` no N02. No planejamento foi conferido apenas que existe um arquivo regular modo 0600; **o conteúdo e a presença da chave não foram verificados**. Confirme com Felippe que esse é o perfil autorizado do bot do grupo; se não for, pare antes de ler. Não procure tokens em outros perfis se a chave não existir. O arquivo de origem é `.env`, pertencente a `nuclia`, modo 0400/0600, regular, não ligado a outro nome; a árvore até ele precisa ser confiável. Não use `cat`, `grep` com saída, `env`, `printenv`, `source`, `. arquivo`, `export $(...)`, `curl` com token ou cópia integral do arquivo. Na fase 4, Felippe usa o preâmbulo do §1 e o diretório privado conferido no §2. Após pausa, não reinstale o INI AWS para copiar o token:

```sh
/usr/bin/env -i PATH=/usr/bin:/bin LANG=C /opt/nucleo-retention/bin/node /opt/nucleo-retention/release/ops/retention/prepare-access.mjs token /home/nuclia/.hermes/profiles/ses-proxy-retencao
```

O helper abre o arquivo local sem seguir links, aceita apenas atribuições simples de uma linha, sem expansão/execução, valida uma única `TELEGRAM_BOT_TOKEN` literal e cria **apenas** `/etc/nucleo-retention/secrets/telegram-token` (root, 0600). Não substitui um destino existente e não imprime valores. Se houver chave ausente, duplicada, sintaxe ambígua, arquivo não privado, perfil incerto ou erro, **pare e avise Felippe**: “Não foi possível obter o token no perfil Hermes autorizado do N02; a retenção não foi habilitada.” Não peça o token em chat e não afrouxe a validação.

## 4. Verificar na unidade real, sem nenhuma campanha

Somente na fase 7, com aprovação de rede, pins e unidades das fases 5–6 já conferidos, confirme o pin independente da chave do host SSH existente e o procedimento aprovado do N02 para preparar o namespace efêmero `/run/netns/nucleo-retention-proxy` por ativação. Não monte o caminho manualmente nem aceite host key nova automaticamente. O controlador prepara, inicia um worker com o mesmo namespace da rotina e limpa a montagem; nunca inicie o worker diretamente. Exija release/unidades aprovadas **com timer desligado**. O ramo `check` do wrapper deve executar `node scripts/retention-access-check.mjs check` com o Node da release. Não use shell de login, `sudo -u`, `curl` do host, `systemd-run` em outro namespace ou uma descoberta sem candidatas como prova de acesso.

```sh
inicio=$(date '+%Y-%m-%d %H:%M:%S.%6N')
systemctl start nucleo-retention@check.service
systemctl show nucleo-retention@check.service -p Result -p ExecMainStatus
journalctl -u 'nucleo-retention-worker@*-check.service' --since "$inicio" -o cat --no-pager --grep='^\{"ok":'
test ! -e /run/netns/nucleo-retention-proxy && test ! -L /run/netns/nucleo-retention-proxy
```

Exija `Result=success`, `ExecMainStatus=0` e, no journal do **worker** com o namespace conferido antes do `exec`, o recibo desta ativação `{"ok":true,"ssh":true,"sqs":true,"telegram":true}`. Não é necessário criar manifesto ou encontrar campanha: o script `check` não chama descoberta, executor, banco, Docker ou relator. A preparação privilegiada do namespace pelo controlador é uma atividade distinta e só pode ocorrer na janela autorizada. Cada sonda dá uma prova positiva:

- **SSH** abre a conexão com o mesmo usuário, chave, verificação de host e rota do leitor Ghost, e exige a resposta fixa de um `printf` remoto. Prova transporte/autenticação, não acesso SQL.
- **SQS** faz de fato `GetQueueAttributes` em três filas e nas três DLQs derivadas das políticas atuais, confere identidade e atributos dos seis alvos. Não recebe mensagens; fila ocupada não significa falta de acesso. O recibo de acesso não libera o gate de carga para `apply`.
- **Telegram** faz `getMe` e `getChat` por HTTPS sem redirecionamento, valida o bot e o grupo/fórum esperado. Sem `sendMessage`, postagem, modificação de chat, exposição do token em argv ou impressão de respostas. Isso **não prova** permissão de postar nem a existência do tópico; a primeira simulação que enviar relatório precisa de outra autorização.

`false` ou falha de inicialização da unidade é bloqueio: não avance, não habilite timer. Informe a Felippe apenas a sonda que falhou (ou falha da unidade), sem diagnóstico bruto, ID de conta, chave, URL ou dados. Refaça a verificação após troca de namespace, chave, bot ou filas. Alterar filas exige regenerar/revisar a política; não acrescente curinga.

## 5. Encerrar ou desfazer somente a instalação local

- A conferência IAM é leitura: não há rollback na AWS. Não alterar/revogar chave, política, limite, grants, principal nem item no Proton Pass. Rotação é mudança separada de Felippe, não remédio para falha local. Não revogar o bot compartilhado nem alterar sua origem Hermes.
- `inventory.json` ainda é insumo da **fase 5** (`pins.env`); `sqs-policy.json` é a referência para a conferência IAM. Não limpar `/run/nucleo-retention-access` antes da última conferência que os consome. Depois do aceite, e só se os dois arquivos forem os desta janela e seus hashes coincidirem com o registro privado: `unlink /run/nucleo-retention-access/sqs-policy.json`, `unlink /run/nucleo-retention-access/inventory.json`, `rmdir /run/nucleo-retention-access`. Se houver conteúdo inesperado, parar; não usar remoção recursiva. Nenhuma chave passa por esse diretório.
- Para desfazer a fase 4, exigir autorização local e recibos de criação dos arquivos exatos; não remover objeto preexistente, trocado ou de origem incerta. Com timer inativo/desabilitado, sem campanha/transação em voo e unidades retiradas conforme a mudança aprovada (nunca matar `apply`), Felippe remove **somente** os destinos confirmados, individualmente: `unlink /etc/nucleo-retention/secrets/aws-credentials` e/ou `unlink /etc/nucleo-retention/secrets/telegram-token`. Para cada destino removido, `test ! -e "$dest" && test ! -L "$dest"` com `dest` fixado no respectivo caminho. Não deixar unidade utilizável com fallback. Preservar senha do proxy, chaves SSH, `.env`, namespace, controles de reconciliação e banco. Registrar apenas estado e responsável.
