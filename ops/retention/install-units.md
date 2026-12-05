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
   for f in "$H" "$T" "$U/nucleo-retention@.service" "$U/nucleo-retention-worker@.service" "$U/nucleo-retention.timer" /run/netns/nucleo-retention-proxy; do if [[ -e $f || -L $f ]]; then exit 1; fi; done
   # No systemd 249, consulta com padrão sem correspondências pode retornar 1.
   # Exigir sucesso das listagens completas e só então exigir ausência de unidades da retenção.
   files=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-unit-files --no-pager --no-legend --full) || exit 1
   units=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-units --all --plain --no-pager --no-legend --full) || exit 1
   # Filtrar o nome da unidade (não a descrição); os dois produtores já tiveram status conferido.
   matches=$(awk '$1 ~ /^nucleo-retention/ {print $1}' <<< "$files"$'\n'"$units") || exit 1
   [[ -z $matches ]] || { printf 'Unidades restantes: %s\n' "$matches" >&2; exit 1; }
   paths=$(SYSTEMD_COLORS=0 systemctl show -p UnitPath --value) || exit 1
   [[ -n $paths && $paths != *$'\n'* ]] || exit 1
   read -r -a dirs <<< "$paths"; (( ${#dirs[@]} )) || exit 1
   unset GLOBIGNORE; shopt -s nullglob
   for dir in "${dirs[@]}"; do
     # Só aceitar caminhos absolutos inequívocos; não interpretar escapes ou executar a saída.
     [[ $dir =~ ^/[a-zA-Z0-9._/@+-]+$ ]] || exit 1
     if [[ ! -e $dir && ! -L $dir ]]; then continue; fi
     [[ -d $dir && -r $dir && -x $dir ]] || exit 1
     for drop in "$dir"/nucleo-retention*.d; do
       printf 'Drop-in inesperado: %s\n' "$drop" >&2; exit 1
     done
   done
   shopt -u nullglob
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
   for n in nucleo-retention@.service nucleo-retention-worker@.service nucleo-retention.timer; do
     headers=$(SYSTEMD_COLORS=0 systemctl --no-pager cat "$n" | grep '^# /') || exit 1
     [[ $headers == "# $U/$n" ]] || exit 1
     cmp -- "$O/$n" "$U/$n"
   done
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
for p in "$R" "$D" "$F"; do if [[ -e $p || -L $p ]]; then exit 1; fi; done
dest=$(realpath -e -- /etc/resolv.conf) || exit 1
[[ -f $dest && -s $dest ]] || exit 1
# Nesta janela aceitar somente a sequência de serviços aprovada: files dns.
# Assim nenhum resolve (nem após dns) ou ação NSS pode desviar a checagem pelo host.
LC_ALL=C awk '
  { sub(/#.*/, ""); if ($0 ~ /\\[[:space:]]*$/) bad=1 }
  { sub(/^[[:space:]]*/, "") }
  tolower($0) ~ /^hosts([[:space:]:]|$)/ && $0 !~ /^hosts:/ { bad=1 }
  /^hosts:/ {
    lines++; sub(/^hosts:/, ""); if (NF!=2 || $1!="files" || $2!="dns") bad=1
  }
  END { if (lines!=1 || bad) exit 1 }
' /etc/nsswitch.conf || exit 1
cmp -- "$O/$worker" "$U/$worker"
# O único fragmento antes deste bloco deve ser o da release, sem override de fornecedor/local.
headers=$(SYSTEMD_COLORS=0 systemctl --no-pager cat "$worker" | grep '^# /')
[[ $headers == "# $U/$worker" ]]
dns_resolver() { printf '%s\n' 'nameserver 127.0.0.11'; }
dns_dropin() { printf '%s\n' '[Unit]' 'AssertFileNotEmpty=/etc/resolv.conf' '' '[Service]' 'BindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf'; }
# Primeiro abrir um recibo privado novo. Anotar o caminho impresso no registro da janela.
# Sob exclusividade, criar R → D → F; confirmar o registro em disco ANTES de gravar bytes.
/usr/bin/python3 -I - "$R" "$D" "$F" <<'PY'
import json, os, stat, sys, tempfile
r, d, f = sys.argv[1:]
fd, receipt = tempfile.mkstemp(prefix='retention-dns-receipt.', dir='/root')
print('Recibo privado:', receipt, flush=True)
with os.fdopen(fd, 'w') as log:
    def record(path, st):
        print(json.dumps(dict(path=path, dev=st.st_dev, ino=st.st_ino, size=st.st_size)), file=log)
        log.flush(); os.fsync(log.fileno())
        # Tornar durável também a entrada do recibo no diretório, antes de prosseguir.
        parent = os.open('/root', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try: os.fsync(parent)
        finally: os.close(parent)
    def create(path, data):
        with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600), 'wb') as out:
            st = os.fstat(out.fileno()); record(path, st)
            if st.st_size or not stat.S_ISREG(st.st_mode): raise SystemExit('arquivo inicial inesperado')
            out.write(data); out.flush(); os.fchown(out.fileno(), 0, 0); os.fchmod(out.fileno(), 0o644); os.fsync(out.fileno())
    create(r, b'nameserver 127.0.0.11\n')
    os.mkdir(d, 0o755); record(d, os.lstat(d)); os.chown(d, 0, 0); os.chmod(d, 0o755)
    create(f, b'[Unit]\nAssertFileNotEmpty=/etc/resolv.conf\n\n[Service]\nBindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf\n')
PY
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

**Conferência:** o `systemctl cat` deve mostrar os bytes do worker da release seguidos de exatamente `dns.conf`, sem outro drop-in. Em divergência ou aviso do `verify` relativo às unidades da retenção, não seguir para §3. **Se o bloco parar no meio:** não repetir nem completar por tentativa; usar a recuperação parcial do §4, com o recibo das criações **desta** janela. **Desfazer:** §4.

<a id="teste-de-acesso"></a>

3. **Agente após autorização para a checagem de rede, Felippe autoriza as leituras AWS — teste de acesso.** Na fase 5, somente depois dos blocos de pins (§1), unidades (§2) e DNS do worker (§2a) conferidos, com timer desligado e host key já conferida:

```bash
set -euo pipefail
U=/etc/systemd/system; O=/opt/nucleo-retention/release/ops/retention
worker=nucleo-retention-worker@.service; D=$U/$worker.d
# Repetir a varredura agora: o §2 pode pertencer a uma janela anterior.
paths=$(SYSTEMD_COLORS=0 systemctl show -p UnitPath --value) || exit 1
[[ -n $paths && $paths != *$'\n'* ]] || exit 1
read -r -a dirs <<< "$paths"; (( ${#dirs[@]} )) || exit 1
unset GLOBIGNORE; shopt -s nullglob
for dir in "${dirs[@]}"; do
  # Só aceitar caminhos absolutos inequívocos; não interpretar escapes ou executar a saída.
  [[ $dir =~ ^/[a-zA-Z0-9._/@+-]+$ ]] || exit 1
  if [[ ! -e $dir && ! -L $dir ]]; then continue; fi
  [[ -d $dir && -r $dir && -x $dir ]] || exit 1
  for drop in "$dir"/nucleo-retention*.d; do
    if [[ $drop == "$D" && -d $drop && ! -L $drop ]]; then continue; fi
    printf 'Drop-in inesperado: %s\n' "$drop" >&2; exit 1
  done

  # Verificar dependências em TODAS as unidades do UnitPath, não só nas da retenção.
  for deps in "$dir"/*.wants "$dir"/*.requires; do
    [[ -d $deps && -r $deps && -x $deps ]] || exit 1
    for entry in "$deps"/*; do
      name=${entry##*/}
      if [[ $name == nucleo-retention* ]]; then exit 1; fi
      if [[ -L $entry ]]; then
        target=$(readlink -- "$entry") || exit 1
        final=$(realpath -m -- "$entry") || exit 1
        if [[ ${target##*/} == nucleo-retention* || ${final##*/} == nucleo-retention* ]]; then exit 1; fi
      fi
    done
  done
done
shopt -u nullglob
# Não basta inspecionar o template: o controlador @check não recebe o drop-in do worker.
headers=$(SYSTEMD_COLORS=0 systemctl cat nucleo-retention@check.service --no-pager | grep '^# /') || exit 1
[[ $headers == "# $U/nucleo-retention@.service" ]] || exit 1
cmp -- "$O/nucleo-retention@.service" "$U/nucleo-retention@.service"
headers=$(SYSTEMD_COLORS=0 systemctl cat "$worker" --no-pager | grep '^# /') || exit 1
[[ $headers == "# $U/$worker"$'\n'"# $D/dns.conf" ]] || exit 1
cmp -- "$O/$worker" "$U/$worker"
cmp -- "$D/dns.conf" <(printf '%s\n' '[Unit]' 'AssertFileNotEmpty=/etc/resolv.conf' '' '[Service]' 'BindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf')
# O disco e a definição carregada devem concordar. Não recarregar para passar pela guarda.
check=nucleo-retention@check.service
# No systemd 249, consultar a instância: ela carrega o fragmento do template.
reload=$(SYSTEMD_COLORS=0 systemctl show -p NeedDaemonReload --value "$check") || exit 1
[[ $reload == no ]] || { printf 'Parar: NeedDaemonReload não é no para %s\n' "$check" >&2; exit 1; }
# WorkingDirectory=/, slice padrão por template no systemd de sistema e sysinit.
# Comparar o conjunto inteiro, sem depender da ordem nem permitir *.mount ou *.slice genéricos.
escaped=$(systemd-escape -- nucleo-retention) || exit 1
required=$(SYSTEMD_COLORS=0 systemctl show -p Requires --value "$check") || exit 1
[[ -n $required && $required != *$'\n'* ]] || exit 1
# O systemctl cita e escapa nomes na lista; interpretar como dados, nunca como comandos.
python3 -I - "$required" "system-$escaped.slice" <<'PY' || exit 1
import shlex, sys
try:
    actual = shlex.split(sys.argv[1], posix=True)
except ValueError:
    sys.exit('Parar: Requires malformado em @check.')
if sorted(actual) != sorted(['sysinit.target', '-.mount', sys.argv[2]]):
    sys.exit('Parar: Requires inesperado em @check.')
PY
rc=0
inicio=$(date '+%Y-%m-%d %H:%M:%S.%6N')
systemctl start nucleo-retention@check.service || rc=$?
systemctl show nucleo-retention@check.service -p Result -p ExecMainStatus || { (( rc != 0 )) || rc=1; }
SYSTEMD_COLORS=0 journalctl -u 'nucleo-retention-worker@*-check.service' --since "$inicio" -o cat --no-pager --grep='^\{"ok":' || { (( rc != 0 )) || rc=1; }
if [[ -e /run/netns/nucleo-retention-proxy || -L /run/netns/nucleo-retention-proxy ]]; then exit 1; fi
exit "$rc"
```

Do namespace real exige SSH autenticado ao N01 com host key já conhecida, seis `GetQueueAttributes`, e `getMe`/`getChat` no Telegram sem enviar mensagem. Não toca em campanhas. Conferir recibo com quatro `true`, saída zero do controlador e ausência do vínculo após a saída. Uma falha de DNS no worker pode produzir `ssh:true, sqs:false, telegram:false`: esse padrão é compatível com falha de resolução, não prova erro de credencial. Se falhar, parar: não substituir por teste no host, aceitar outra host key ou dar privilégios. **Desfazer:** sem escrita remota pela sonda; se a limpeza falhar, preservar a montagem para identificação, sem `umount` genérico.

4. **Agente apenas se aprovado; somente objetos locais — desinstalar.** Conferir as unidades da retenção na listagem completa abaixo e o último recibo. Não interromper operação em voo, não limpar `RUNNING`, `BATCH`, `PAUSE` ou lease ambíguo. Esperar conclusão; se houver divergência, parar e reconciliar. Primeira instalação, arquivos desta janela ainda idênticos:

   ```bash
   set -euo pipefail; O=/opt/nucleo-retention/release/ops/retention; U=/etc/systemd/system
   units=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-units --all --plain --no-pager --no-legend --full) || exit 1
   # Fila global vazia: não filtrar por nome; a sentinela preserva quebras de linha.
   jobs=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-jobs --no-legend --no-pager --full && printf '.') || exit 1
   [[ $jobs == . ]] || exit 1
   # Nome, carga, estado e subestado: não desmontar na presença de instância em voo ou falha não reconciliada.
   awk '$1 ~ /^nucleo-retention/ {print $1,$2,$3,$4; if ($3!="inactive") bad=1} END {exit bad+0}' <<< "$units" || exit 1
   [[ $(systemctl is-active nucleo-retention.timer || :) == inactive && $(systemctl is-enabled nucleo-retention.timer || :) == disabled ]]
   if [[ -e /run/netns/nucleo-retention-proxy || -L /run/netns/nucleo-retention-proxy ]]; then exit 1; fi
   for n in nucleo-retention@.service nucleo-retention-worker@.service nucleo-retention.timer; do cmp -- "$O/$n" "$U/$n"; done
   cmp -- "$O/nucleo-retention-netns.py" /usr/local/libexec/nucleo-retention-netns.py
   cmp -- /etc/tmpfiles.d/nucleo-retention-netns.conf <(printf '%s\n' 'd /run/netns 0755 root root -')
   # Reverter o §2a se consta como instalado nesta mudança. Nunca remover por nome apenas.
   R=/etc/nucleo-retention/resolv.conf; D=$U/nucleo-retention-worker@.service.d; F=$D/dns.conf
   if [[ -e $D || -L $D || -e $R || -L $R ]]; then
     [[ -d $D && ! -L $D && $(stat -c '%u:%g:%a' -- "$D") == 0:0:755 ]]
     # Antes do primeiro unlink do bloco, conferir inclusive entradas ocultas.
     ( unset GLOBIGNORE; shopt -s dotglob nullglob; entries=("$D"/*)
       [[ ${#entries[@]} == 1 && ${entries[0]-} == "$F" ]] ) || exit 1
     for p in "$F" "$R"; do [[ -f $p && ! -L $p && $(stat -c '%u:%g:%a:%h' -- "$p") == 0:0:644:1 ]]; done
     cmp -- "$F" <(printf '%s\n' '[Unit]' 'AssertFileNotEmpty=/etc/resolv.conf' '' '[Service]' 'BindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf')
     cmp -- "$R" <(printf '%s\n' 'nameserver 127.0.0.11')
     unlink "$F"; rmdir -- "$D"; unlink "$R"  # rmdir só aceita diretório vazio
   fi
   for n in nucleo-retention@.service nucleo-retention-worker@.service nucleo-retention.timer; do unlink "$U/$n"; done
   unlink /usr/local/libexec/nucleo-retention-netns.py; unlink /etc/tmpfiles.d/nucleo-retention-netns.conf
   systemctl daemon-reload
   files=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-unit-files --no-pager --no-legend --full) || exit 1
   units=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-units --all --plain --no-pager --no-legend --full) || exit 1
   # Filtrar o nome da unidade (não a descrição); os dois produtores já tiveram status conferido.
   matches=$(awk '$1 ~ /^nucleo-retention/ {print $1}' <<< "$files"$'\n'"$units") || exit 1
   [[ -z $matches ]] || { printf 'Unidades restantes: %s\n' "$matches" >&2; exit 1; }
   ```

   **Recuperação parcial do §2a (alternativa ao bloco completo acima).** Abrir nova Bash root na janela exclusiva aprovada, sem outro escritor nem ativação. Usar o recibo privado **da tentativa interrompida**, cujo caminho foi anotado no §2a; não usar o “mais recente” nem reconstruir o recibo com `stat` depois da falha. Se a queda ocorreu entre a criação e o registro correspondente, a ausência de prova bloqueia a remoção. Os tamanhos registrados são os da criação: zero nos arquivos, não o tamanho esperado após a escrita. O diretório pode mudar de tamanho ao ganhar ou perder a entrada `dns.conf`.

   ```bash
   set -euo pipefail; umask 077
   U=/etc/systemd/system; B=/etc/nucleo-retention; O=/opt/nucleo-retention/release/ops/retention
   worker=nucleo-retention-worker@.service; D=$U/$worker.d; F=$D/dns.conf; R=$B/resolv.conf
   [[ $(id -u) == 0 && $(hostname -s) == nucleotech-02 ]] || exit 1
   [[ -d $B && ! -L $B && $(stat -c '%u:%g:%a' -- "$B") == 0:0:755 ]] || exit 1
   [[ $(systemctl is-active nucleo-retention.timer || :) == inactive && $(systemctl is-enabled nucleo-retention.timer || :) == disabled ]] || exit 1
   if [[ -e /run/netns/nucleo-retention-proxy || -L /run/netns/nucleo-retention-proxy ]]; then exit 1; fi
   # Fila global vazia: não filtrar por nome; a sentinela preserva quebras de linha.
   jobs=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-jobs --no-legend --no-pager --full && printf '.') || exit 1
   [[ $jobs == . ]] || exit 1
   units=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-units --all --plain --no-pager --no-legend --full) || exit 1
   awk '$1 ~ /^nucleo-retention/ && $3!="inactive" {bad=1} END {exit bad+0}' <<< "$units" || exit 1
   IFS= read -r -p 'Caminho do recibo privado desta tentativa: ' receipt </dev/tty
   [[ $receipt =~ ^/root/retention-dns-receipt\.[a-zA-Z0-9_]+$ ]] || exit 1
   /usr/bin/python3 -I - "$receipt" "$R" "$D" "$F" <<'PY'
   import json, os, stat, sys
   log, r, d, f = sys.argv[1:]; paths = [r, d, f]; records = {}
   def need(ok):
       if not ok: raise SystemExit('PARAR: recibo, identidade ou conteúdo divergente')
   expected = {r: b'nameserver 127.0.0.11\n', f: b'[Unit]\nAssertFileNotEmpty=/etc/resolv.conf\n\n[Service]\nBindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf\n'}
   with os.fdopen(os.open(log, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)) as src:
       st = os.fstat(src.fileno()); need(stat.S_ISREG(st.st_mode) and st.st_uid == 0 and st.st_nlink == 1 and stat.S_IMODE(st.st_mode) == 0o600)
       for line in src:
           row = json.loads(line); idx = len(records)
           need(idx < len(paths) and row['path'] == paths[idx] and all(type(row[k]) is int and row[k] >= 0 for k in ('dev','ino','size')))
           need(row['path'] == d or row['size'] == 0); records[row['path']] = row
   # Conferir TODOS antes da primeira remoção; lstat distingue symlink pendente de ausência.
   owned = set()
   def check(p):
       st = os.lstat(p); row = records.get(p)
       need(row and (st.st_dev, st.st_ino) == (row['dev'], row['ino']) and st.st_uid == st.st_gid == 0)
       if p == d:
           need(stat.S_ISDIR(st.st_mode) and stat.S_IMODE(st.st_mode) in (0o700,0o755))
           need(set(os.listdir(d)) <= {'dns.conf'}); return
       data = expected[p]; need(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and stat.S_IMODE(st.st_mode) in (0o600,0o644) and st.st_size <= len(data))
       with os.fdopen(os.open(p, os.O_RDONLY | os.O_NOFOLLOW), 'rb') as src:
           need(os.path.samestat(st, os.fstat(src.fileno())) and src.read(len(data)+1) == data[:st.st_size])
   for p in paths:
       try: os.lstat(p)
       except FileNotFoundError: continue
       check(p); owned.add(p)
   # Vazio, prefixo incompleto ou conteúdo final são aceitos só no inode comprovado.
   for p in reversed(paths):
       if p not in owned: continue
       check(p)
       if p == d: os.rmdir(p)
       else: os.unlink(p)
   need(not any(os.path.lexists(p) for p in paths))
   PY
   systemctl daemon-reload
   headers=$(SYSTEMD_COLORS=0 systemctl --no-pager cat "$worker" | grep '^# /') || exit 1
   [[ $headers == "# $U/$worker" ]] || exit 1; cmp -- "$O/$worker" "$U/$worker"
   [[ $(systemctl is-enabled nucleo-retention.timer || :) == disabled && $(systemctl is-active nucleo-retention.timer || :) == inactive ]] || exit 1
   ```

   Manter o recibo no registro privado. Este bloco não depende de variáveis da sessão interrompida nem remove as unidades do §2.

   Não remover `/run/netns` compartilhado. Se aprovado separadamente, reverter os pins (§1) e depois as fases locais 4, 3 e 2 nessa ordem, sem revogar chaves nem alterar IAM, cada qual com suas verificações e aprovação; **nunca** remover o perfil Hermes de origem nem tocar em linhas de campanhas. Em interrupção parcial, não executar a sequência inteira: comparar o registro e desfazer só os objetos criados nesta janela.
