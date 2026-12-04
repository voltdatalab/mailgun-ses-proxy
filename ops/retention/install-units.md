# Fase 5 · pins, unidades e acesso pelo namespace

Cada bloco abaixo exige a aprovação indicada na [fase 5](INSTALL.md); não iniciar a simulação aqui.

1. **Agente com aprovação — gravar pins não secretos; manter simulação.** Bash root em terminal privado, sem gravação/xtrace, depois das fases 3 e 4 de [INSTALL.md](INSTALL.md). As três URLs vêm do mesmo inventário privado já conferido com a política; não adivinhar pins nem permitir entradas de ambiente arbitrárias. Não seguir/sobrescrever arquivos existentes. Em caso de falha parcial, não repetir: registrar quais nomes foram criados e comparar com a mudança aprovada.

   ```bash
   set -euo pipefail; umask 077
   cd /run/nucleo-retention-access
   for f in inventory.json sqs-policy.json; do
     [[ -f $f && ! -L $f && $(stat -c %u:%g:%a:%h "$f") == 0:0:600:1 ]]
     read -r -p "SHA-256 privado da fase 2 para $f: " sha
     [[ $sha =~ ^[0-9a-f]{64}$ ]]; printf '%s  %s\n' "$sha" "$f" | sha256sum --check --status
   done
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

   **Conferência:** comparar privadamente os pins com o registro aprovado na fase 1; nenhum token/senha em `pins.env`. **Desfazer:** quando não houver consumidor, remover só os dois arquivos criados e conferidos nesta instalação: `unlink /etc/nucleo-retention/pins.env` e `unlink /etc/nucleo-retention/proxy-image-id`.

2. **Agente com aprovação — instalar hooks/unidades, NÃO iniciar nem habilitar.** Em Bash root; primeira instalação somente. O controlador usa `ExecStartPre=+` no host: exige exatamente uma tarefa local em execução com rótulos do serviço e imagem de ID aprovado. Prende o namespace por descritor, revalida Docker/PID/inode, monta em `/run/netns/nucleo-retention-proxy`. No `ExecStopPost=+` para apenas o worker desta invocação e desfaz apenas a sua própria montagem. Outra instância, pin divergente ou vínculo ambíguo bloqueiam o trabalho. **Não preparar o vínculo à mão.** O `NetworkNamespacePath=` fica no worker `nuclia`: no systemd 249 esse caminho deve existir antes do fork, inclusive para hooks `+`. O controlador não recebe os arquivos de credenciais. O diretório pai `/run/netns` é recriado no boot por tmpfiles, **sem** criar o vínculo.

   ```bash
   set -euo pipefail; umask 077
   O=/opt/nucleo-retention/release/ops/retention; U=/etc/systemd/system
   H=/usr/local/libexec/nucleo-retention-netns.py; T=/etc/tmpfiles.d/nucleo-retention-netns.conf
   [[ $(id -u) == 0 ]]; [[ $(hostname -s) == nucleotech-02 ]]
   systemd --version; /usr/bin/python3 -I -c 'import os; assert hasattr(os,"pidfd_open")'
   for cmd in /usr/bin/docker /usr/bin/mount /usr/bin/umount /usr/bin/systemctl /usr/bin/python3; do test -x "$cmd"; done
   for f in "$H" "$T" "$U/nucleo-retention@.service" "$U/nucleo-retention-worker@.service" "$U/nucleo-retention.timer" /run/netns/nucleo-retention-proxy; do [[ ! -e $f && ! -L $f ]]; done
   # Confirmar também ausência de overrides, unidades de fornecedor e timers/transações anteriores.
   # No systemd 249, sem correspondências a listagem pode sair com 1. É informativa;
   # o teste explícito de cada caminho acima continua obrigatório. Erro de consulta não prova ausência.
   systemctl list-unit-files 'nucleo-retention*' --no-pager || :
   systemctl list-units --all 'nucleo-retention*' --no-pager || :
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

   **Conferência:** examinar os avisos do `verify` (nenhum das unidades da retenção); `systemctl cat nucleo-retention@.service nucleo-retention-worker@.service nucleo-retention.timer` deve corresponder aos bytes aprovados, sem drop-ins além do DNS do §2a (somente após sua instalação). Não usar `enable`, `enable --now`, nem iniciar a instância noturna. **Desfazer:** §4 deste anexo.

<a id="dns-do-worker"></a>

**§2a — DNS do worker (aprovação própria).** Executar em Bash root após o §2, sem reinstalar as unidades e sem iniciar serviços. O worker entra no namespace de rede da tarefa, mas herdaria o `/etc/resolv.conf` do host. O stub `127.0.0.53` do `systemd-resolved` do host não é alcançável nesse namespace. `127.0.0.11` é o DNS embutido do Docker que o próprio contêiner usa: esse endereço serve como resolvedor dentro do netns da tarefa, sem depender do stub do host. O bind é somente leitura e só no worker; não alterar o DNS do host, da tarefa ou do controlador.

```bash
set -euo pipefail; umask 077
O=/opt/nucleo-retention/release/ops/retention; U=/etc/systemd/system
B=/etc/nucleo-retention; R=$B/resolv.conf; worker=nucleo-retention-worker@.service
D=$U/$worker.d; F=$D/dns.conf
[[ $(id -u) == 0 && $(hostname -s) == nucleotech-02 ]]
[[ $(systemctl is-enabled nucleo-retention.timer || :) == disabled ]]
[[ $(systemctl is-active nucleo-retention.timer || :) == inactive ]]
# Janela exclusiva, sem ativação nem outro instalador. Confirmar os ancestrais protegidos.
namei -l "$U" "$B" "$U/$worker"
[[ ! -L $B && -d $B && $(stat -c '%u:%g:%a' -- "$B") == 0:0:755 ]]
for p in "$R" "$D" "$F"; do [[ ! -e $p && ! -L $p ]]; done
cmp -- "$O/$worker" "$U/$worker"
# O único fragmento antes deste bloco deve ser o da release, sem override de fornecedor/local.
headers=$(SYSTEMD_COLORS=0 systemctl --no-pager cat "$worker" | grep '^# /')
[[ $headers == "# $U/$worker" ]]
dns_resolver() { printf '%s\n' 'nameserver 127.0.0.11'; }
dns_dropin() { printf '%s\n' '[Service]' 'BindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf'; }
# Sem -p e sem sobrescrita; parar e reconciliar pelo registro se houver criação parcial.
mkdir -m 0755 -- "$D"; chown root:root -- "$D"
( set -C; dns_resolver >"$R"; dns_dropin >"$F" )
chown root:root -- "$R" "$F"; chmod 0644 -- "$R" "$F"
[[ $(stat -c '%u:%g:%a' -- "$D") == 0:0:755 ]]
for p in "$R" "$F"; do [[ -f $p && ! -L $p && $(stat -c '%u:%g:%a:%h' -- "$p") == 0:0:644:1 ]]; done
cmp -- "$R" <(dns_resolver); cmp -- "$F" <(dns_dropin)
systemd-analyze verify "$U/nucleo-retention@.service" "$U/$worker" "$U/nucleo-retention.timer"
systemctl daemon-reload
SYSTEMD_COLORS=0 systemctl --no-pager cat "$worker"
headers=$(SYSTEMD_COLORS=0 systemctl --no-pager cat "$worker" | grep '^# /')
[[ $headers == "# $U/$worker"$'\n'"# $F" ]]
cmp -- "$O/$worker" "$U/$worker"; cmp -- "$F" <(dns_dropin)
[[ $(systemctl is-enabled nucleo-retention.timer || :) == disabled ]]
[[ $(systemctl is-active nucleo-retention.timer || :) == inactive ]]
```

**Conferência:** o `systemctl cat` deve mostrar os bytes do worker da release seguidos de exatamente `dns.conf`, sem outro drop-in. Em divergência ou aviso do `verify` relativo às unidades da retenção, não seguir para §3. **Desfazer:** §4.

<a id="teste-de-acesso"></a>

3. **Agente após autorização para a checagem de rede, Felippe autoriza as leituras AWS — teste de acesso.** Na fase 5, somente depois dos blocos de pins (§1), unidades (§2) e DNS do worker (§2a) conferidos, com timer desligado e host key já conferida:

```sh
inicio=$(date '+%Y-%m-%d %H:%M:%S.%6N')
systemctl start nucleo-retention@check.service
systemctl show nucleo-retention@check.service -p Result -p ExecMainStatus
journalctl -u 'nucleo-retention-worker@*-check.service' --since "$inicio" -o cat --no-pager --grep='^\{"ok":'
test ! -e /run/netns/nucleo-retention-proxy && test ! -L /run/netns/nucleo-retention-proxy
```

Do namespace real exige SSH autenticado ao N01 com host key já conhecida, seis `GetQueueAttributes`, e `getMe`/`getChat` no Telegram sem enviar mensagem. Não toca em campanhas. Conferir recibo com quatro `true`, saída zero do controlador e ausência do vínculo após a saída. Uma falha de DNS no worker pode produzir `ssh:true, sqs:false, telegram:false`: esse padrão é compatível com falha de resolução, não prova erro de credencial. Se falhar, parar: não substituir por teste no host, aceitar outra host key ou dar privilégios. **Desfazer:** sem escrita remota pela sonda; se a limpeza falhar, preservar a montagem para identificação, sem `umount` genérico.

4. **Agente apenas se aprovado; somente objetos locais — desinstalar.** Verificar primeiro `systemctl list-units --all 'nucleo-retention*'` e o último recibo. Não interromper operação em voo, não limpar `RUNNING`, `BATCH`, `PAUSE` ou lease ambíguo. Esperar conclusão; se houver divergência, parar e reconciliar. Primeira instalação, arquivos desta janela ainda idênticos:

   ```bash
   set -euo pipefail; O=/opt/nucleo-retention/release/ops/retention; U=/etc/systemd/system
   [[ $(systemctl is-active nucleo-retention.timer || :) == inactive && $(systemctl is-enabled nucleo-retention.timer || :) == disabled ]]
   test ! -e /run/netns/nucleo-retention-proxy && test ! -L /run/netns/nucleo-retention-proxy
   for n in nucleo-retention@.service nucleo-retention-worker@.service nucleo-retention.timer; do cmp -- "$O/$n" "$U/$n"; done
   cmp -- "$O/nucleo-retention-netns.py" /usr/local/libexec/nucleo-retention-netns.py
   cmp -- /etc/tmpfiles.d/nucleo-retention-netns.conf <(printf '%s\n' 'd /run/netns 0755 root root -')
   # Reverter o §2a se consta como instalado nesta mudança. Nunca remover por nome apenas.
   R=/etc/nucleo-retention/resolv.conf; D=$U/nucleo-retention-worker@.service.d; F=$D/dns.conf
   if [[ -e $D || -L $D || -e $R || -L $R ]]; then
     [[ -d $D && ! -L $D && $(stat -c '%u:%g:%a' -- "$D") == 0:0:755 ]]
     for p in "$F" "$R"; do [[ -f $p && ! -L $p && $(stat -c '%u:%g:%a:%h' -- "$p") == 0:0:644:1 ]]; done
     cmp -- "$F" <(printf '%s\n' '[Service]' 'BindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf')
     cmp -- "$R" <(printf '%s\n' 'nameserver 127.0.0.11')
     unlink "$F"; rmdir -- "$D"; unlink "$R"  # rmdir só aceita diretório vazio
   fi
   for n in nucleo-retention@.service nucleo-retention-worker@.service nucleo-retention.timer; do unlink "$U/$n"; done
   unlink /usr/local/libexec/nucleo-retention-netns.py; unlink /etc/tmpfiles.d/nucleo-retention-netns.conf
   systemctl daemon-reload; systemctl list-unit-files 'nucleo-retention*' --no-pager
   ```

   Não remover `/run/netns` compartilhado. Se aprovado separadamente, reverter os pins (§1) e depois as fases locais 4, 3 e 2 nessa ordem, sem revogar chaves nem alterar IAM, cada qual com suas verificações e aprovação; **nunca** remover o perfil Hermes de origem nem tocar em linhas de campanhas. Em interrupção parcial, não executar a sequência inteira: comparar o registro e desfazer só os objetos criados nesta janela.
