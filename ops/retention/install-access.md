# N02: instalar e verificar os acessos da retenção

**Procedimento futuro.** O PR não cria identidade, não lê o perfil Hermes e não instala nada. Pare antes da primeira ação no N02 ou na AWS até Felippe aprovar release, máquina, operador e escopo. A aprovação do provisionamento não autoriza simulação com mensagem, timer, `apply`, acesso Docker nem mudança no proxy. Use uma sessão administrativa privada, sem `set -x`, gravação de terminal, depurador ou histórico de conteúdo sensível. Nunca publique inventário, conta, URLs, chaves, nomes de filas ou resposta de API.

## 1. Preparar o inventário e gerar a política **sem rede**

1. O responsável da AWS fornece, por canal privado e a partir da configuração aprovada, a região, a conta esperada (12 dígitos, como texto) e **as três URLs regionais realmente configuradas**. Confirme separadamente região e conta com o titular. Para cada URL, peça `QueueArn` e a `RedrivePolicy` **atual daquela fila**, de inventário confiável ou, em janela autorizada, da tela de atributos SQS pelo operador que já tem acesso. Não descubra a conta via STS, não conceda `ListQueues` e não deduza DLQ por sufixo. Se faltar um registro, pare; não amplie a identidade nova para descobri-lo.
2. No N02, use somente o helper e o Node de uma release revisada, imutável e não gravável por `nuclia` nem por outro usuário sem privilégio. Em shell root privado, crie uma área volátil dedicada **nova**:

   ```sh
   umask 077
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

## 2. Criar a identidade e entregar apenas o perfil dedicado

1. Com autorização IAM, crie uma identidade exclusiva de serviço `nucleo-retention`, sem console, grupos, roles assumíveis ou chaves da aplicação. Por exemplo: usuário IAM dedicado, política gerenciada dedicada contendo **exatamente o arquivo gerado**, anexada como única permissão e como *permissions boundary*. No console administrativo confira de volta a versão efetiva, a lista de seis recursos e a única ação; revise grupos, políticas inline, políticas de recurso das filas e quaisquer acessos diretos à identidade. Uma política mínima **não retira** um grant existente. Não prossiga se houver qualquer outro acesso. Não adicione `ReceiveMessage`, envio, exclusão, alteração de atributos, `GetQueueUrl`, SES, STS ou acesso ao restante da conta. Não teste ações proibidas contra produção.
2. Gere a credencial **da nova identidade** em canal protegido do operador; use o cofre aprovado. Faça o cofre materializar **somente um** arquivo INI em `/run/nucleo-retention-access/aws-credentials`, root:root, regular, 0600, sem links. Sua única seção é `[nucleo-retention]`, com `aws_access_key_id` e `aws_secret_access_key` (e `aws_session_token` somente para credencial temporária desse mesmo escopo). Sem `[default]`, segundo perfil, `credential_process`, role, importação de `~/.aws` ou valores de aplicação. Não ponha valores na linha de comando, `pins.env`, `Environment=`, `.env`, console do journal, Git ou tópico.
3. No N02, em diretórios root confiáveis, sem links nem outros escritores:

   ```sh
   install -d -o root -g root -m 0700 /etc/nucleo-retention/secrets
   # Primeira instalação apenas: se o teste falhar, PARE (não sobrescreva).
   test ! -e /etc/nucleo-retention/secrets/aws-credentials &&
     test ! -L /etc/nucleo-retention/secrets/aws-credentials &&
     install -o root -g root -m 0600 /run/nucleo-retention-access/aws-credentials /etc/nucleo-retention/secrets/aws-credentials
   ```

   Na unidade **worker** revisada (`nucleo-retention-worker@.service`), a integração deve ser a seguinte. O controlador privilegiado `nucleo-retention@.service` não recebe nenhuma dessas credenciais:

   ```ini
   LoadCredential=aws-credentials:/etc/nucleo-retention/secrets/aws-credentials
   Environment=AWS_PROFILE=nucleo-retention
   LoadCredential=telegram-token:/etc/nucleo-retention/secrets/telegram-token
   ```

   O wrapper fixa `AWS_SHARED_CREDENTIALS_FILE="$CREDENTIALS_DIRECTORY/aws-credentials"` usando o diretório entregue pelo systemd à instância; não copie o caminho de uma instância para outra. Não coloque AWS/Telegram no ambiente de processos filhos. O adaptador SQS lê somente seu INI privado, sem cadeia de credenciais ambiente/IMDS; SSH recebe apenas `PATH` e `LANG`. Não entregue `CREDENTIALS_DIRECTORY` a programas alheios. A unidade **não** deve importar o `.env` do Hermes. Não repita diretivas já presentes. `pins.env` contém `AWS_REGION` e as três mesmas URLs (mais os pins operacionais), nunca as chaves. Confira o arquivo da unidade aprovado antes de instalar.

## 3. Copiar só o token do perfil Hermes local

A origem proposta para este tópico é `/home/nuclia/.hermes/profiles/ses-proxy-retencao/.env` no N02. No planejamento foi conferido apenas que existe um arquivo regular modo 0600; **o conteúdo e a presença da chave não foram verificados**. Confirme com Felippe que esse é o perfil autorizado do bot do grupo; se não for, pare antes de ler. Não procure tokens em outros perfis se a chave não existir. O arquivo de origem é `.env`, pertencente a `nuclia`, modo 0400/0600, regular, não ligado a outro nome; a árvore até ele precisa ser confiável. Não use `cat`, `grep` com saída, `env`, `printenv`, `source`, `. arquivo`, `export $(...)`, `curl` com token ou cópia integral do arquivo. Como root, com o destino privado do passo 2 já criado:

```sh
/usr/bin/env -i PATH=/usr/bin:/bin LANG=C /opt/nucleo-retention/bin/node /opt/nucleo-retention/release/ops/retention/prepare-access.mjs token /home/nuclia/.hermes/profiles/ses-proxy-retencao
```

O helper abre o arquivo local sem seguir links, aceita apenas atribuições simples de uma linha, sem expansão/execução, valida uma única `TELEGRAM_BOT_TOKEN` literal e cria **apenas** `/etc/nucleo-retention/secrets/telegram-token` (root, 0600). Não substitui um destino existente e não imprime valores. Se houver chave ausente, duplicada, sintaxe ambígua, arquivo não privado, perfil incerto ou erro, **pare e avise Felippe**: “Não foi possível obter o token no perfil Hermes autorizado do N02; a retenção não foi habilitada.” Não peça o token em chat e não afrouxe a validação.

## 4. Verificar na unidade real, sem nenhuma campanha

Antes, confirme o pin independente da chave do host SSH existente e o procedimento aprovado do N02 para preparar o namespace efêmero `/run/netns/nucleo-retention-proxy` por ativação. Não monte o caminho manualmente nem aceite host key nova automaticamente. O controlador prepara, inicia um worker com o mesmo namespace da rotina e limpa a montagem; nunca inicie o worker diretamente. Instale apenas a release/unidade aprovadas **com timer desligado**. O ramo `check` do wrapper deve executar `node scripts/retention-access-check.mjs check` com o Node da release. Não use shell de login, `sudo -u`, `curl` do host, `systemd-run` em outro namespace ou uma descoberta sem candidatas como prova de acesso.

```sh
inicio=$(date '+%Y-%m-%d %H:%M:%S.%6N')
systemctl start nucleo-retention@check.service
systemctl show nucleo-retention@check.service -p Result -p ExecMainStatus
journalctl -u 'nucleo-retention-worker@*-check.service' --since "$inicio" -o cat --no-pager --grep='^\{"ok":'
```

Exija `Result=success`, `ExecMainStatus=0` e, no journal do **worker** com o namespace conferido antes do `exec`, o recibo desta ativação `{"ok":true,"ssh":true,"sqs":true,"telegram":true}`. Não é necessário criar manifesto ou encontrar campanha: o script `check` não chama descoberta, executor, banco, Docker ou relator. A preparação privilegiada do namespace pelo controlador é uma atividade distinta e só pode ocorrer na janela autorizada. Cada sonda dá uma prova positiva:

- **SSH** abre a conexão com o mesmo usuário, chave, verificação de host e rota do leitor Ghost, e exige a resposta fixa de um `printf` remoto. Prova transporte/autenticação, não acesso SQL.
- **SQS** faz de fato `GetQueueAttributes` em três filas e nas três DLQs derivadas das políticas atuais, confere identidade e atributos dos seis alvos. Não recebe mensagens; fila ocupada não significa falta de acesso. O recibo de acesso não libera o gate de carga para `apply`.
- **Telegram** faz `getMe` e `getChat` por HTTPS sem redirecionamento, valida o bot e o grupo/fórum esperado. Sem `sendMessage`, postagem, modificação de chat, exposição do token em argv ou impressão de respostas. Isso **não prova** permissão de postar nem a existência do tópico; a primeira simulação que enviar relatório precisa de outra autorização.

`false` ou falha de inicialização da unidade é bloqueio: não avance, não habilite timer. Informe a Felippe apenas a sonda que falhou (ou falha da unidade), sem diagnóstico bruto, ID de conta, chave, URL ou dados. Refaça a verificação após troca de namespace, chave, bot ou filas. Alterar filas exige regenerar/revisar a política; não acrescente curinga.

## 5. Encerrar, rotacionar ou desfazer

- Após conferência privada, remova os três arquivos conhecidos de `/run/nucleo-retention-access` (`inventory.json`, `sqs-policy.json`, `aws-credentials`) e o diretório vazio. Preserve a referência da política no cofre/registo de mudança, não no tópico. Não apague a origem Hermes.
- Para rotação aprovada: timer parado e nenhuma unidade ativa; confira o último recibo, materialize nova credencial dedicada em estágio privado, substitua atomicamente só seu arquivo sob root, repita `@check` e revogue a chave anterior pelo operador IAM. Token ausente ou revogado: consulte Felippe; o bot é compartilhado com Hermes, **não o revogue** para desinstalar a retenção.
- Para desfazer: confirme com o operador que não há campanha/transação em voo; pare/desabilite o timer caso tenha sido habilitado separadamente. Aguarde as unidades terminarem, sem matar `apply`. Remova somente os arquivos `aws-credentials` e `telegram-token` instalados em `/etc/nucleo-retention/secrets/` e as diretivas/unidade desta instalação conforme a mudança aprovada; `systemctl daemon-reload`. Não deixe uma unidade utilizável com credencial de fallback. Não remova senha do proxy, chaves SSH, `.env`, namespace, controles de reconciliação nem dados do banco.
- Na AWS desative e depois exclua as chaves **da identidade dedicada**, desanexe a política/limite e exclua identidade e política dedicadas conforme a aprovação. Releia no console IAM a ausência de chaves, grants e identidade; no N02 verifique a ausência dos dois arquivos por `test ! -e` e que o timer está inativo. Registre somente o estado e o responsável. Mudanças no principal do bot, no banco, no proxy ou nos serviços existentes exigem autorização separada.
