# N02 · primeira instalação e simulação (plano; não executar ao revisar o PR)

**Limite:** sem merge/deploy do proxy, porta publicada, alteração na tarefa MySQL, recebimento de mensagens, exclusão de campanhas ou ativação do timer. Uma aprovação de código não aprova provisionamento. Os anexos abaixo são partes numeradas deste procedimento, não sugestões alternativas. Em cada etapa **agente** significa “no N02, apenas com aprovação do comando no Telegram”; **Felippe** opera AWS, fornece pins independentes e lida privadamente com segredos. Se faltar ferramenta, canal seguro, rota DBA, evidência ou aprovação, **pare no comando**. Não publique valores privados e não instale dependências de sistema para contornar um bloqueio.

1. **Felippe — aprovar a janela e os insumos não secretos.** Registrar SHA completo revisado (incluindo estes hooks), hash do pacote antes da promoção, ID local da imagem da plataforma `sha256:…` independente da tarefa, schema e UUID do proxy e Ghost, site Núcleo, fingerprint da chave RSA pública do MySQL e host key SSH do N01. Identificar o perfil Hermes já usado pelo grupo, as três URLs SQS, conta/região e as três `RedrivePolicy` reais. Não enviar credenciais pelo Telegram. Confirmar MySQL 8 e uma rota DBA por socket do [passo DBA 1](install-database.md); se só houver senha root em env ou faltar o pin independente, não há autorização implícita para outro método. **Conferência:** duas pessoas concordam em alvo e pins antes de ler do alvo. **Desfazer:** cancelar a janela; sem mudanças.

2. **Agente/construtor com aprovação, Felippe revisa o pacote — release imutável.** Executar [release 1–3](install-release.md), cada bloco na máquina indicada: VM de build descartável sem segredos, `npm ci` pelo lock, Prisma gerado sem rede; Node v22.23.2 e Bun 1.3.6 por hash; cópia/checagem do pacote selado no N02. Não rodar scripts npm como root. Caso não haja VM/canal de transferência aprovado, parar aqui. **Conferência:** SHA Git e SHA-256 do pacote independentes, `release` e `bin` resolvem para a mesma árvore root não gravável por `nuclia`. **Desfazer:** seção “Desfazer” da mesma parte, restaurando o apontador anterior anotado.

3. **Agente com aprovação DBA específica; Felippe se a rota administrativa for exclusiva dele — MySQL.** Executar [DBA 1–7](install-database.md), incluindo validação do socket/UUID e política de logs **antes** de gerar senha. Conta nova `newsletter_retention`@`127.0.0.1`, seis grants de `mysql-user.sql`; senha gerada no N02 diretamente em `/etc/nucleo-retention/secrets/proxy-password` (root:root 0600), sem argv, tela ou tópico. Publicar somente a chave **pública** conferida, `/etc/nucleo-retention/proxy-rsa-public.pem`. **Conferência:** primeiro login via TCP no namespace, `CURRENT_USER()`, schema, UUID e `SHOW GRANTS`; não usar DELETE para testar. **Desfazer:** [DBA 8](install-database.md); sem ACK de criação não descartar nada nem repetir DDL.

4. **Felippe — AWS e Telegram.** Seguir [acessos 1–3](install-access.md). Gerar a [política JSON](iam-policy.md) com os seis ARNs **reais**, sem curinga; validar e criar a identidade IAM. Materializar somente o INI dedicado em `/etc/nucleo-retention/secrets/aws-credentials`. Para o bot, confirmar primeiro o perfil local que atende o tópico; o helper lê apenas o valor `TELEGRAM_BOT_TOKEN` da fonte autorizada e publica só esse token em `secrets/telegram-token`; não importa o `.env` no serviço. **Conferência:** propriedade, modos e existência sem ler conteúdo em tela, política efetiva com uma ação, seis recursos, nenhuma outra permissão. **Desfazer:** [acessos 5](install-access.md) e comandos finais da [política](iam-policy.md). O token do bot em uso pelo Hermes não deve ser revogado.

5. **Agente com aprovação — gravar pins não secretos; manter simulação.** Bash root em terminal privado, sem gravação/xtrace, depois dos passos 3 e 4. As três URLs vêm do mesmo inventário privado já conferido com a política; não adivinhar pins nem permitir entradas de ambiente arbitrárias. Não seguir/sobrescrever arquivos existentes. Em caso de falha parcial, não repetir: registrar quais nomes foram criados e comparar com a mudança aprovada.

   ```bash
   set -euo pipefail; umask 077
   cd /etc/nucleo-retention
   test "$(stat -c '%u:%g:%a' .)" = 0:0:755
   /usr/bin/python3 -I - <<'PY'
   import json, os, pathlib, re
   def pin(label, pattern):
       with open('/dev/tty') as tty:
           print(label+': ', end='', flush=True); s=tty.readline().rstrip('\n')
       if not re.fullmatch(pattern,s): raise SystemExit('pin inválido')
       return s
   inv=json.loads(pathlib.Path('/run/nucleo-retention-access/inventory.json').read_text())
   region=inv['region']; account=inv['account']; dns='amazonaws.com.cn' if region.startswith('cn-') else 'amazonaws.com'
   assert re.fullmatch(r'[a-z]{2}(?:-[a-z0-9]+)+-\d+',region) and re.fullmatch(r'\d{12}',account)
   data={'RETENTION_MODE':'simulate','RETENTION_LIMIT':'10','AWS_REGION':region}
   for k in ['NEWSLETTER_QUEUE','NEWSLETTER_NOTIFICATION_QUEUE','TRANSACTIONAL_NOTIFICATION_QUEUE']:
       u=inv['queues'][k]['url']; prefix=f'https://sqs.{region}.{dns}/{account}/'
       assert u.startswith(prefix) and re.fullmatch(r'[\w-]+(?:\.fifo)?',u[len(prefix):],re.ASCII); data[k]=u
   data['NUCLEO_SITE_ID']=pin('site Núcleo aprovado',r'[a-zA-Z0-9._-]{1,191}')
   for db in ['PROXY','GHOST']:
       data[f'NUCLEO_{db}_DATABASE_NAME']=pin('schema '+db,r'[A-Za-z0-9_-]{1,64}')
       data[f'NUCLEO_{db}_SERVER_UUID']=pin('UUID '+db,r'[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}')
   assert data['NUCLEO_PROXY_SERVER_UUID'] != data['NUCLEO_GHOST_SERVER_UUID']
   image=pin('ID da imagem aprovada (config digest, não tag nem digest do índice)',r'sha256:[a-f0-9]{64}')
   for name,value in [('proxy-image-id',image+'\n'),('pins.env',''.join(f'{k}={v}\n' for k,v in data.items()))]:
       with open(name,'x') as f: f.write(value); f.flush(); os.fsync(f.fileno())
   PY
   test "$(stat -c '%u:%g:%a:%h' pins.env)" = 0:0:600:1
   test "$(stat -c '%u:%g:%a:%h' proxy-image-id)" = 0:0:600:1
   grep -Fxq 'RETENTION_MODE=simulate' pins.env && grep -Fxq 'RETENTION_LIMIT=10' pins.env
   ```

   **Conferência:** comparar privadamente os pins com o passo 1; nenhum token/senha em `pins.env`. **Desfazer:** quando não houver consumidor, remover só os dois arquivos criados e conferidos nesta instalação: `unlink /etc/nucleo-retention/pins.env` e `unlink /etc/nucleo-retention/proxy-image-id`.

6. **Agente com aprovação — instalar hooks/unidades, NÃO iniciar nem habilitar.** Em Bash root; primeira instalação somente. O controlador usa `ExecStartPre=+` no host: exige exatamente uma tarefa local em execução com rótulos do serviço e imagem de ID aprovado. Prende o namespace por descritor, revalida Docker/PID/inode, monta em `/run/netns/nucleo-retention-proxy`. No `ExecStopPost=+` para apenas o worker desta invocação e desfaz apenas a sua própria montagem. Outra instância, pin divergente ou vínculo ambíguo bloqueiam o trabalho. **Não preparar o vínculo à mão.** O `NetworkNamespacePath=` fica no worker `nuclia`: no systemd 249 esse caminho deve existir antes do fork, inclusive para hooks `+`. O controlador não recebe os arquivos de credenciais. O diretório pai `/run/netns` é recriado no boot por tmpfiles, **sem** criar o vínculo.

   ```bash
   set -euo pipefail; umask 077
   O=/opt/nucleo-retention/release/ops/retention; U=/etc/systemd/system
   H=/usr/local/libexec/nucleo-retention-netns.py; T=/etc/tmpfiles.d/nucleo-retention-netns.conf
   [[ $(id -u) == 0 ]]; [[ $(hostname -s) == nucleotech-02 ]]
   systemd --version; /usr/bin/python3 -I -c 'import os; assert hasattr(os,"pidfd_open")'
   for cmd in /usr/bin/docker /usr/bin/mount /usr/bin/umount /usr/bin/systemctl /usr/bin/python3; do test -x "$cmd"; done
   for f in "$H" "$T" "$U/nucleo-retention@.service" "$U/nucleo-retention-worker@.service" "$U/nucleo-retention.timer" /run/netns/nucleo-retention-proxy; do [[ ! -e $f && ! -L $f ]]; done
   # Confirmar também ausência de overrides, unidades de fornecedor e timers/transações anteriores.
   systemctl list-unit-files 'nucleo-retention*' --no-pager
   systemctl list-units --all 'nucleo-retention*' --no-pager
   # Parar se houver uma definição, drop-in ou ativação anterior. Sem sobrescritas.
   test -d /usr/local/libexec || mkdir -m 0755 /usr/local/libexec
   namei -l /usr/local/libexec "$U" /etc/tmpfiles.d "$O/nucleo-retention-netns.py"
   # Exigir root e ausência de escrita delegada nos caminhos reais; janela sem outro instalador.
   install -o root -g root -m 0555 "$O/nucleo-retention-netns.py" "$H"
   for n in nucleo-retention@.service nucleo-retention-worker@.service nucleo-retention.timer; do
     install -o root -g root -m 0644 "$O/$n" "$U/$n"; cmp -- "$O/$n" "$U/$n"
   done
   cmp -- "$O/nucleo-retention-netns.py" "$H"
   # Se /run/netns existe, não alterar modo, dono nem objetos de outros serviços.
   [[ ! -e /run/netns && ! -L /run/netns ]] || [[ -d /run/netns && ! -L /run/netns && $(stat -c %u:%g:%a /run/netns) == 0:0:755 ]]
   printf '%s\n' 'd /run/netns 0755 root root -' > "$T"; chmod 0644 "$T"
   systemd-tmpfiles --create "$T"
   systemd-analyze verify "$U/nucleo-retention@.service" "$U/nucleo-retention-worker@.service" "$U/nucleo-retention.timer"
   systemctl daemon-reload
   [[ $(systemctl is-enabled nucleo-retention.timer || :) == disabled ]]
   [[ $(systemctl is-active nucleo-retention.timer || :) == inactive ]]
   ```

   **Conferência:** examinar os avisos do `verify` (nenhum das unidades da retenção); `systemctl cat nucleo-retention@.service nucleo-retention-worker@.service nucleo-retention.timer` deve corresponder aos bytes aprovados, sem drop-ins. Não usar `enable`, `enable --now`, nem iniciar a instância noturna. **Desfazer:** passo 9.

7. **Agente após autorização para a checagem de rede, Felippe autoriza as leituras AWS — teste de acesso.** Executar o bloco [acessos 4](install-access.md): `systemctl start nucleo-retention@check.service`. Do namespace real exige SSH autenticado ao N01 com host key já conhecida, seis `GetQueueAttributes`, e `getMe`/`getChat` no Telegram sem enviar mensagem. Não toca em campanhas. Conferir recibo com quatro `true`, saída zero do controlador e ausência do vínculo **após** a saída (`test ! -e /run/netns/nucleo-retention-proxy && test ! -L /run/netns/nucleo-retention-proxy`). Se falhar, parar: não substituir por teste no host, aceitar outra host key ou dar privilégios. **Desfazer:** sem escrita remota pela sonda; se a limpeza falhar, preservar a montagem para identificação, sem `umount` genérico.

8. **Agente com autorização expressa da primeira simulação e do relatório no tópico.** Somente após sucesso do passo 7; não é uma onda de exclusão. Janela sem outra ativação:

   ```bash
   set -euo pipefail
   inicio=$(date '+%Y-%m-%d %H:%M:%S.%6N')
   systemctl start nucleo-retention@simulation.service
   systemctl show nucleo-retention@simulation.service -p Result -p ExecMainStatus
   journalctl -u 'nucleo-retention-worker@*-simulation.service' --since "$inicio" -o cat --no-pager
   test ! -e /run/netns/nucleo-retention-proxy && test ! -L /run/netns/nucleo-retention-proxy
   [[ $(systemctl is-enabled nucleo-retention.timer || :) == disabled && $(systemctl is-active nucleo-retention.timer || :) == inactive ]]
   ```

   **Conferência:** `Result=success`, worker em `simulate`, limite 10; confrontar com o relatório do tópico **43569**, tentativas, puladas por motivo e recibos `preflight_ok` das simuladas, zero commits. Zero candidatas não prova paridade de uma campanha. Resultado `paused`, `locked`, envio não confirmado, falta do recibo ou falha de desmontagem não são sucesso operacional. Conferir o journal privadamente, não reenviar nem repetir às cegas. **Desfazer:** não há DML a reverter. Manter manifesto e recibos; não iniciar timer, não executar `apply`.

9. **Agente apenas se aprovado; Felippe para revogação IAM — desinstalar.** Verificar primeiro `systemctl list-units --all 'nucleo-retention*'` e o último recibo. Não interromper operação em voo, não limpar `RUNNING`, `BATCH`, `PAUSE` ou lease ambíguo. Esperar conclusão; se houver divergência, parar e reconciliar. Primeira instalação, arquivos desta janela ainda idênticos:

   ```bash
   set -euo pipefail; O=/opt/nucleo-retention/release/ops/retention; U=/etc/systemd/system
   [[ $(systemctl is-active nucleo-retention.timer || :) == inactive && $(systemctl is-enabled nucleo-retention.timer || :) == disabled ]]
   test ! -e /run/netns/nucleo-retention-proxy && test ! -L /run/netns/nucleo-retention-proxy
   for n in nucleo-retention@.service nucleo-retention-worker@.service nucleo-retention.timer; do cmp -- "$O/$n" "$U/$n"; done
   cmp -- "$O/nucleo-retention-netns.py" /usr/local/libexec/nucleo-retention-netns.py
   cmp -- /etc/tmpfiles.d/nucleo-retention-netns.conf <(printf '%s\n' 'd /run/netns 0755 root root -')
   for n in nucleo-retention@.service nucleo-retention-worker@.service nucleo-retention.timer; do unlink "$U/$n"; done
   unlink /usr/local/libexec/nucleo-retention-netns.py; unlink /etc/tmpfiles.d/nucleo-retention-netns.conf
   systemctl daemon-reload; systemctl list-unit-files 'nucleo-retention*' --no-pager
   ```

   Não remover `/run/netns` compartilhado. Reverter os passos 5, 4, 3 e 2 nessa ordem, cada qual com suas verificações e aprovação; **nunca** remover o perfil Hermes de origem nem tocar em linhas de campanhas. Em interrupção parcial, não executar a sequência inteira: comparar o registro e desfazer só os objetos criados nesta janela.
