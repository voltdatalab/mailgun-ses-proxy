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

<a id="unidades-manuais-do-piloto"></a>

### §2b · Promoção opcional dos workers manuais (também em instalação existente)

**É uma janela só de arquivos.** Não repetir §§1–2a, iniciar controlador/worker, sondar a rede, alterar `pins.env`, credenciais, grants, `PAUSE`, claims ou timer. O fluxo padrão continua sem estes templates. `resume` prepara apenas a retomada; `seal` prepara **o par** inspeção/registro; `full` prepara os três. Um template isolado com o helper antigo **não funciona**. O aceite do novo helper deve cobrir seus seis modos fixos e o roteamento pelo ID da invocação, mesmo quando só um subconjunto dos templates for publicado. Na revisão do commit exato, executar `python3 -B tests/scripts/test_retention_netns.py` **na VM descartável sem privilégios**: os testes de roteamento `resume` e `seal-{inspect,record}` usam substitutos de Docker/mount/systemctl, não executar hooks para testar no N02. Para executar, há decisões distintas em [resume](../../scripts/retention-pilot-resume.md) e [selo](pilot-seal.md).

**Antes da janela.** Concluir §§2 e 2a e reconciliar a instalação anterior pelos recibos privados. Registrar o commit físico que forneceu os bytes **instalados** (`OLD`, não deduzir do apontador atual), o perfil efetivamente autorizado (`BEFORE=base|resume|seal|full`), caminhos, donos, modos, identidades disponíveis e SHA-256 de cada arquivo antigo. Sem prova de que uma unidade existente é **nossa**, parar mesmo que tenha o nome ou conteúdo esperado. Não adotar objetos avulsos. Instalação com atributos imutáveis do filesystem, layouts mistos, alteração das três unidades de base, onda 8 ainda instalada ou outra gestão de configuração concorrente exige outra mudança; não usar `chattr`, `--force` ou overrides para passar. Manter as duas árvores físicas. A nova (`NEW`, pode ser igual a `OLD` numa ampliação) já passou pela [rota piloto da release](install-release.md), inclusive o hash independente `BUILD` dos bytes finais de `PILOT_BUILD.json`. Do registro de aprovação vêm também `PKG`, `ACCEPT` e os hashes dos blobs novos; não usar o próprio N02 como origem de pins. Rever a cadeia privilegiada do §3 de install-release, inclusive Python do sistema e seus imports.

**Preparação comum.** Bash de root limpa no N02 em janela exclusiva (nenhum outro operador, start, reload, rotação de release ou runner fora do manager; piloto OFF). Preencher `OLD NEW BUILD PKG ACCEPT BEFORE AFTER` do registro; `AFTER=resume|seal|full` inclui tudo de `BEFORE`. Em **nova sessão de rollback**, repetir este bloco com os mesmos pins, ainda na release `NEW`. A trava é a mesma de publicação da release. `PAUSE_ID` vem da reconciliação desta janela (`absent` ou `dev:ino` do latch íntegro); conferir só metadados. O latch permanece sob custódia, sem criação, remoção nem substituição. Na reversão, usar a observação reconciliada dessa nova janela, não supor que o estado do latch continua igual ao da instalação.

```bash
set +x; set -euo pipefail; umask 077; export LC_ALL=C SYSTEMD_COLORS=0 PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 && $(hostname -s) == nucleotech-02 ]]
B=/opt/nucleo-retention; U=/etc/systemd/system; C=nucleo-retention@.service
W=nucleo-retention-worker@.service; T=nucleo-retention.timer; D=$U/$W.d/dns.conf
O=$B/releases/${NEW:?}/ops/retention
[[ ${OLD:?} =~ ^[0-9a-f]{40}$ && $NEW =~ ^[0-9a-f]{40}$ ]]
for h in "${BUILD:?}" "${PKG:?}" "${ACCEPT:?}"; do [[ $h =~ ^[0-9a-f]{64}$ ]]; done
exec 9<"$B"; flock -nx 9
present() { [[ -e $1 || -L $1 ]]; }
has() { [[ $1 == full || $1 == "$2" || ( $1 == seal && $2 != resume ) ]]; }
[[ ${BEFORE:?} =~ ^(base|resume|seal|full)$ && ${AFTER:?} =~ ^(resume|seal|full)$ ]]
for m in resume inspect record; do if has "$BEFORE" "$m"; then has "$AFTER" "$m"; fi; done
prop() { systemctl --no-pager show -p "$2" --value -- "$1"; }
quiet() {
  local x j units marker=/var/lib/nucleo-retention/PAUSE pins=/etc/nucleo-retention/pins.env uid
  if present "$marker"; then
    uid=$(id -u nuclia); [[ -f $marker && ! -L $marker && $(stat -c '%u:%a:%h:%s' "$marker") == "$uid:600:1:0" ]]
    [[ ${PAUSE_ID:?} == "$(stat -c %d:%i "$marker")" ]]
  else [[ ${PAUSE_ID:?} == absent ]]; fi
  [[ -f $pins && ! -L $pins && $(stat -c '%u:%g:%a:%h' "$pins") == 0:0:600:1 ]]
  awk -F= '$0 !~ /^[A-Z][A-Z0-9_]*=[A-Za-z0-9:\/._-]+$/ || seen[$1]++ {bad=1}
    $1=="RETENTION_LARGE_PILOT" && $2!="0" {bad=1} END{exit bad+0}' "$pins"
  [[ $(prop "$T" ActiveState) == inactive && $(prop "$T" UnitFileState) == disabled ]]
  j=$(systemctl list-jobs --full --no-legend --no-pager && printf '.'); [[ $j == . ]]
  units=$(systemctl list-units --all --plain --full --no-legend --no-pager)
  awk '$1~/^nucleo-retention/ && $3!="inactive" {bad=1} END{exit bad+0}' <<< "$units"
  for x in /var/lib/nucleo-retention/{RUNNING,BATCH} /run/nucleo-retention-wave /run/netns/nucleo-retention-proxy; do if present "$x"; then exit 1; fi; done
  x=/run/netns/.nucleo-retention-state
  if present "$x"; then [[ -d $x && ! -L $x && $(stat -c %u:%g:%a "$x") == 0:0:700 ]]; (shopt -s dotglob nullglob; a=("$x"/*); (( ${#a[@]} == 0 ))); fi
}
# UnitPath inteiro, inclusive precedências inferiores, máscaras, aliases, árvores por ID e links de boot.
scan() {
  local paths; paths=$(systemctl show -p UnitPath --value)
  /usr/bin/python3 -I - "$paths" "$U" "$1" "$C" "$W" "$T" <<'PY'
import os,re,sys
from pathlib import Path
paths,u,profile,c,w,t=sys.argv[1:]; u=Path(u); d=u/(w+'.d')
allowed={u/c,u/w,u/t,d}
for m in ('resume','inspect','record'):
    if profile=='full' or profile==m or (profile=='seal' and m!='resume'): allowed.add(u/f'nucleo-retention-pilot-{m}@.service')
dirs=paths.split(' ')
if str(u) not in dirs or not all(re.fullmatch('/[a-zA-Z0-9._/@+-]+',p) for p in dirs): sys.exit('UnitPath inválido')
def ours(p): return p.name.startswith('nucleo-retention')
def alias(p): return p.is_symlink() and (ours(Path(os.readlink(p))) or ours(p.resolve()))
for base in map(Path,dirs):
    if not os.path.lexists(base): continue
    for p in base.iterdir():
        if (ours(p) or alias(p)) and p not in allowed: sys.exit('fragmento/alias/drop-in: '+str(p))
        if p.name.endswith(('.wants','.requires','.upholds')):
            if any(ours(e) or alias(e) for e in p.iterdir()): sys.exit('dependência em '+str(p))
if set(d.iterdir())!={d/'dns.conf'}: sys.exit('drop-in DNS divergente')
PY
}
# Sem start. Conferir instâncias, não só o cat do template (systemd 249).
loaded() {
  local unit=$1 frag=$2 drop=${3-} headers expected actual
  headers=$(systemctl --no-pager cat "$unit" | grep '^# /'); expected="# $frag"
  if [[ -n $drop ]]; then expected+=$'\n'"# $drop"; fi
  [[ $headers == "$expected" && $(prop "$unit" LoadState) == loaded && $(prop "$unit" FragmentPath) == "$frag" ]]
  actual=$(prop "$unit" DropInPaths); [[ $actual == "$drop" && $(prop "$unit" NeedDaemonReload) == no && $(prop "$unit" ActiveState) == inactive ]]
}
manager() {
  local profile=$1 m mode f inst id=11111111111111111111111111111111 s rc cmd out
  local -a verify=("$U/$C" "$U/$W" "$U/$T")
  local files n state
  files=$(systemctl list-unit-files --full --no-legend --no-pager)
  while read -r n state _; do
    [[ $n == nucleo-retention* ]] || continue
    if [[ $n == "$T" ]]; then [[ $state == disabled ]]; continue; fi
    if [[ $n == "$C" || $n == "$W" ]]; then [[ $state == static ]]; continue; fi
    [[ $n =~ ^nucleo-retention-pilot-(resume|inspect|record)@\.service$ ]]; has "$profile" "${BASH_REMATCH[1]}"; [[ $state == static ]]
  done <<< "$files"
  scan "$profile"; loaded "$T" "$U/$T"; loaded "${W/@./@${id}-nightly.}" "$U/$W" "$D"
  for m in resume inspect record; do
    mode=$m; if [[ $m != resume ]]; then mode=seal-$m; fi
    loaded "${C/@./@$mode.}" "$U/$C"
    f=nucleo-retention-pilot-$m@.service; inst=${f/@./@${id}-$mode.}
    if has "$profile" "$m"; then
      loaded "$inst" "$U/$f"; verify+=("$U/$f")
      [[ $(prop "$inst" User) == nuclia && $(prop "$inst" NetworkNamespacePath) == /run/netns/nucleo-retention-proxy ]]
      [[ $(prop "$inst" UnitFileState) == static && $(prop "$inst" NoNewPrivileges) == yes ]]
      cmd=$(prop "$inst" ExecStart); s=seal; if [[ $m == resume ]]; then s=resume; fi
      [[ $cmd == *"/opt/nucleo-retention/release/scripts/retention-pilot-$s.ts $m ;"* ]]
    else
      rc=0; out=$(prop "$inst" LoadState) || rc=$?; [[ ( $rc == 0 || $rc == 4 ) && $out == not-found ]]
    fi
  done
  # Qualquer diagnóstico bloqueia; nunca recarregar para ocultar divergência inicial.
  out=$(systemd-analyze verify "${verify[@]}" 2>&1) || { printf '%s\n' "$out" >&2; exit 1; }; [[ -z $out ]]
}
```

**Inventário e troca.** Na mesma Bash, definir a operação abaixo. Os únicos destinos mutáveis são três templates fixos e o helper; nem controlador, worker ordinário, timer ou DNS são substituídos. O perfil anterior é uma declaração do recibo, não uma descoberta. As folhas antigas precisam corresponder à release física anterior, as comuns às duas releases. O plano guarda SHA-256 e `dev:ino` antes e depois; os slots privados no filesystem de cada destino preservam o inode original para rollback. Arquivos idênticos já nossos não são regravados.

```bash
units_tx() {
  /usr/bin/python3 -I - "$1" "$A" "$OLD" "$NEW" "$BUILD" "$PKG" "$ACCEPT" "$BEFORE" "$AFTER" "${PLAN_SHA-}" "${PLAN_ID-}" <<'PY'
import ctypes, hashlib, json, os, re, stat, sys
from pathlib import Path
act,a,old,new,build,pkg,accept,before,after,pin,pid=sys.argv[1:]; a=Path(a)
b=Path('/opt/nucleo-retention'); u=Path('/etc/systemd/system'); h=Path('/usr/local/libexec/nucleo-retention-netns.py')
c,w,t='nucleo-retention@.service','nucleo-retention-worker@.service','nucleo-retention.timer'
d=u/(w+'.d')/'dns.conf'; resolv=Path('/etc/nucleo-retention/resolv.conf'); plan=a/'plan.json'
def need(ok,why):
    if not ok: sys.exit('PARAR: '+str(why))
def sha(data): return hashlib.sha256(data).hexdigest()
def syncdir(p):
    fd=os.open(p,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW)
    try: os.fsync(fd)
    finally: os.close(fd)
def trust(p):
    st=p.lstat(); need(st.st_uid==st.st_gid==0 and not st.st_mode & 0o7022,p)
    need(not {'system.posix_acl_default','system.posix_acl_access','security.capability'}.intersection(os.listxattr(p,follow_symlinks=False)),p); return st
def directory(p):
    for q in (*reversed(p.parents),p): need(stat.S_ISDIR(trust(q).st_mode),q)
def file(p,mode):
    directory(p.parent); st=trust(p)
    need(stat.S_ISREG(st.st_mode) and stat.S_IMODE(st.st_mode)==mode and st.st_nlink==1,p)
    digest=hashlib.sha256()
    with p.open('rb') as f:
        for chunk in iter(lambda:f.read(1024*1024),b''): digest.update(chunk)
    return [st.st_dev,st.st_ino,digest.hexdigest()]
def observed(p,mode):
    try: p.lstat()
    except FileNotFoundError: return None
    return file(p,mode)
def save(p,data,mode):
    with p.open('xb') as f:
        f.write(data); f.flush(); os.fchmod(f.fileno(),mode); os.fsync(f.fileno())
    syncdir(p.parent)
def move(src,dst):  # Linux/glibc: no-replace MESMO para link pendente; sem fallback destrutivo
    fn=ctypes.CDLL(None,use_errno=True).renameat2
    if fn(-100,os.fsencode(src),-100,os.fsencode(dst),1): raise OSError(ctypes.get_errno(),'renameat2',str(dst))
    syncdir(src.parent); syncdir(dst.parent)
def paths(profile):
    return {u/f'nucleo-retention-pilot-{m}@.service' for m in ('resume','inspect','record') if
            profile=='full' or profile==m or (profile=='seal' and m!='resume')}
need(re.fullmatch(r'/root/retention-units\.[A-Za-z0-9]{8}',str(a)) and act in ('prepare','publish','new','rollback','old'),a)
directory(a); need(stat.S_IMODE(a.stat().st_mode)==0o700,a)
oldtree=b/'releases'/old; tree=b/'releases'/new
for root in (oldtree,tree):
    p=root/'SOURCE_COMMIT'; file(p,0o444); need(p.read_bytes()==(root.name+'\n').encode(),p)
for name,target in [('release','releases/'+new),('bin','release/runtime')]:
    p=b/name; st=p.lstat(); need(stat.S_ISLNK(st.st_mode) and st.st_uid==st.st_gid==0 and st.st_nlink==1 and os.readlink(p)==target,p)
receipt=tree/'PILOT_BUILD.json'; need(file(receipt,0o444)[2]==build,receipt); v=json.loads(receipt.read_bytes())
need((v['version'],v['acceptance'],v['sourceCommit'],v['artifactSha256'],v['acceptanceSha256'],v['nodeVersion'])==
     (1,'reviewed-and-accepted',new,pkg,accept,'v22.23.2'),receipt)
# Arquivos ordinários já aceitos, inclusive o drop-in DNS que NÃO se aplica aos manuais.
base={}
node=tree/'runtime/node'; base[str(node)]=file(node,0o555)
need((b/'bin/node').resolve(strict=True)==node and base[str(node)][2]=='3517c2df0b2f8cd7f422b4b8450ef81c6889f08eb03e281d6de9079b15e6a327',node)
for name in ['typescript.mjs','inputs.mjs','live.mjs','manifest.ts','resume-lock.mjs']+(
        ['resume.ts'] if after in ('full','resume') else [])+(['seal.ts','preseal.ts'] if after in ('full','seal') else []):
    p=tree/'scripts'/('retention-pilot-'+name); base[str(p)]=file(p,0o444)
for n in (c,w,t):
    p=u/n; base[str(p)]=file(p,0o644)
    for root in (oldtree,tree): need(file(root/'ops/retention'/n,0o444)[2]==base[str(p)][2],p)
for p,raw in [(resolv,b'nameserver 127.0.0.11\n'),(d,b'[Unit]\nAssertFileNotEmpty=/etc/resolv.conf\n\n[Service]\nBindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf\n')]:
    base[str(p)]=file(p,0o644); need(base[str(p)][2]==sha(raw),p)
prev=paths(before)|{h}; wanted=paths(after)|{h}; need(prev<=wanted,'perfil')
fixed=sorted(paths('full'))+[h]  # publicar o helper por último, revertê-lo primeiro
mode=lambda p: 0o555 if p==h else 0o644
slots=lambda p: p.parent/('.'+a.name)
def slot(p,key): return slots(p)/(p.name+'.'+key)
def source(root,p): return root/'ops/retention'/p.name
def sourcehash(root,p): return file(source(root,p),0o444)[2]
for p in paths(after):
    m=p.name.split('-')[-1].split('@')[0]; file(source(tree,p),0o444)
    lines=source(tree,p).read_text().splitlines(); creds={'resume':['proxy-password'],'inspect':['seal-reader-password'],
        'record':['seal-reader-password','seal-writer-password']}[m]
    need('[Install]' not in lines and [l for l in lines if l.startswith('LoadCredential=')]==
         ['LoadCredential='+k+':/etc/nucleo-retention/secrets/'+k for k in creds],p)
context=[str(a),old,new,build,pkg,accept,before,after]
if act=='prepare':
    need(not any(a.iterdir()),a); rows={}
    for p in fixed:
        x=observed(p,mode(p)); need((x is not None)==(p in prev),p)
        if x: need(x[2]==sourcehash(oldtree,p),p)
        rows[str(p)]=[x,x]
    for parent in sorted({slots(p) for p in wanted}):
        directory(parent.parent); parent.mkdir(mode=0o700); syncdir(parent.parent)
    for p in fixed:
        if p not in wanted: continue
        oldid=rows[str(p)][0]; digest=sourcehash(tree,p)
        if oldid and oldid[2]==digest: continue
        q=slot(p,'new'); save(q,source(tree,p).read_bytes(),mode(p)); rows[str(p)][1]=file(q,mode(p)); need(rows[str(p)][1][2]==digest,q)
    save(plan,(json.dumps([context,base,rows],sort_keys=True,indent=2)+'\n').encode(),0o600)
    print('PLAN_SHA e PLAN_ID:',file(plan,0o600)[2],f'{plan.stat().st_dev}:{plan.stat().st_ino}'); sys.exit(0)
identity=file(plan,0o600); need(identity[2]==pin and f'{identity[0]}:{identity[1]}'==pid,plan)
ctx,common,rows=json.loads(plan.read_bytes()); need(ctx==context and common==base and set(rows)==set(map(str,fixed)),plan)
for p in wanted: directory(slots(p)); need(stat.S_IMODE(slots(p).stat().st_mode)==0o700,slots(p))
def check(p,i):
    x,y=rows[str(p)]; need(observed(p,mode(p))==(x,y)[i],p)
    need(observed(slot(p,'new'),mode(p))==(y if i==0 and x!=y else None),p)
    need(observed(slot(p,'old'),mode(p))==(x if i==1 and x!=y else None),p)
i=int(act in ('new','rollback'))
for p in fixed:
    x,y=rows[str(p)]; need((x is not None)==(p in prev) and (y is not None)==(p in wanted),p)
    if x: need(sourcehash(oldtree,p)==x[2],p)
    if y: need(sourcehash(tree,p)==y[2],p)
    check(p,i)  # conferir TODOS antes da primeira alteração
journal=['publish.intent','published','rollback.intent','rolled-back']
length={'publish':0,'new':2,'rollback':2,'old':4}[act]
for j,k in enumerate(journal):
    row=observed(a/k,0o600)
    need((row is not None)==(j<length) and (not row or row[2]==sha((pin+'\n').encode())),a/k)
if act in ('new','old'): sys.exit(0)
save(a/(act+'.intent'),(pin+'\n').encode(),0o600)  # tentativa única, durável antes de qualquer rename
for p in (reversed(fixed) if i else fixed):
    x,y=rows[str(p)]; check(p,i)
    if x==y: continue
    if i: move(p,slot(p,'new'))
    elif x: move(p,slot(p,'old'))
    if i and x: move(slot(p,'old'),p)
    if not i: move(slot(p,'new'),p)
    check(p,1-i)
for p in fixed: check(p,1-i)
save(a/('rolled-back' if i else 'published'),(pin+'\n').encode(),0o600)
PY
}
```

**Publicar (novo sim).** Usar o plano **exato** desta tentativa. Conferir em privado `plan.json`: identidades e hashes antigos versus o recibo/inventário anterior; hashes novos (inclusive loader e entradas TS) versus os blobs do commit aprovado pelo revisor, Node versus o pin da distribuição; `null` só para ausência aprovada. Arquivar plano e pins independentemente **antes** do sim de escrita. Não substituir um pin aprovado pelo hash que a máquina acaba de imprimir. Se não fechar, parar sem publicar.

```bash
quiet; manager "$BEFORE"
A=$(mktemp -d /root/retention-units.XXXXXXXX); sync -f /root
units_tx prepare; printf 'Registro privado: %s\n' "$A"; cat -- "$A/plan.json"
read -r -p 'PLAN_SHA do plano aceito: ' PLAN_SHA; read -r -p 'PLAN_ID dev:ino aceito: ' PLAN_ID
quiet; manager "$BEFORE"
# Verificar também os candidatos antes de tocar nos nomes instalados. Não executar seus payloads.
candidates=("$O/$C" "$O/$W" "$O/$T")
for m in resume inspect record; do if has "$AFTER" "$m"; then candidates+=("$O/nucleo-retention-pilot-$m@.service"); fi; done
diag=$(systemd-analyze verify "${candidates[@]}" 2>&1) || { printf '%s\n' "$diag" >&2; exit 1; }; [[ -z $diag ]]
units_tx publish
systemctl daemon-reload; quiet; manager "$AFTER"; units_tx new
flock -u 9; exec 9<&-
```

**Aceite:** arquivar recibo, perfis, pins, cópia privada do plano, estado do timer e resultado da verificação no manager. `published` prova a troca de arquivos, **não** o reload ou uma execução. O `cat` da instância deve ser somente o fragmento pinado (DNS só no worker ordinário); conferir `ExecStart`, `User=nuclia`, netns, `LoadCredential` e ausência de `[Install]`/drop-ins contra as cópias aprovadas. `resume`: só `proxy-password`, `retention-pilot-resume.ts resume`; `inspect`: só `seal-reader-password`; `record`: leitor + `seal-writer-password`, ambos `retention-pilot-seal.ts` com argumento literal correspondente. Os três usam Node fixado, loader `retention-pilot-typescript.mjs`, as cinco variáveis de pins e identidade/credenciais da invocação, sem shell, AWS nem Telegram. Os controladores `@resume`, `@seal-inspect` e `@seal-record` não recebem credenciais. O único drop-in DNS da fase 5 é do template ordinário; os workers manuais usam o SSH com destino numérico e o MySQL em loopback, não copiar o drop-in nem reutilizar o teste de acesso como prova de grants do selo. A instalação **não** publica `manifest.json`, `restore.json`, `approval.json`, `resume.json`, `seal-inspect.json` ou `seal-record.json` nem abre seus conteúdos. Parar aqui sem `start`/`enable`.

**Rollback só com autorização dos objetos desta tentativa.** Guardar `A`, seus slots e ambas as releases. Para reverter uma promoção **concluída**, voltar à preparação comum e à definição de `units_tx`, com `A`, `PLAN_ID`, `PLAN_SHA` literais do recibo, sem criar outro `A`. Executar sob a mesma exclusividade com timer desligado:

```bash
quiet; manager "$AFTER"; units_tx new; units_tx rollback
systemctl daemon-reload; quiet; manager "$BEFORE"; units_tx old
flock -u 9; exec 9<&-
```

Isso restaura os **mesmos inodes e bytes** antigos e retira apenas os templates criados, sem mexer nos de terceiros. Numa cadeia de ampliações, desfazer a mais recente primeiro; cada recibo exige sua release `NEW` ainda selecionada. Se outra publicação interveio, reconciliar a cadeia inteira antes de qualquer troca. O rollback do **apontador de código**, se necessário, é outro aceite em [install-release → Desfazer](install-release.md#desfazer--administrador-mesma-janela-sem-execuções), **depois** da reversão dos arquivos e ainda sem ativação. Guardar os estágios privados fora de uso para auditoria; não os apagar com glob. Se qualquer passo falhar (incluindo reload, reboot, queda entre renames ou recibo incompleto), não iniciar nada, não repetir publish/rollback, não adivinhar o alvo anterior. Preservar plano, intents, slots e manager; reconciliar para cada nome destino/`.old`/`.new` por dev:ino, bytes, modos e recibo. Se a troca física terminou e só falta conferência, fazer apenas a conferência faltante sob novo aceite; em estado misto, exigir plano de recuperação específico dos objetos positivamente identificados. Não rodar §4 (primeira instalação) nem a fase 9 legada com perfil manual presente.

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
   # §4 é só a instalação de base. Não retirar controlador/helper usados por workers opcionais.
   paths=$(systemctl show -p UnitPath --value); [[ -n $paths && $paths != *$'\n'* ]]; read -ra dirs <<< "$paths"
   shopt -s nullglob
   for dir in "${dirs[@]}"; do [[ $dir =~ ^/[a-zA-Z0-9._/@+-]+$ ]]; rest=("$dir"/nucleo-retention-pilot-*); (( ${#rest[@]} == 0 )); done
   shopt -u nullglob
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
