# Ativação da retenção — roteiro para janelas futuras

**Revisão documental. Não executar hoje.** Este anexo de [INSTALL.md](INSTALL.md) não dá autorização de operação. Em cada fase, apresentar a Felippe o host, o operador, o SHA da release, a revisão deste roteiro, os blocos e o critério de parada; aguardar o sim específico. Não fazer deploy, consultar produção, abrir o cofre, acionar unidade/timer da rotina nem executar `apply` por ocasião da revisão.

## Fase 8 — onda manual com manifesto aprovado

**Após o aceite da fase 7:** 8A instala a rota; 8B descobre e para para aprovação do SHA e das três primeiras campanhas. **Intercalar 7B aqui**, depois do SHA e antes de 8C. O recibo de restauração para aquele SHA e um novo sim para 8C são obrigatórios para excluir. As janelas são exclusivas, timer `disabled/inactive`, mesmos pins, release, DNS e credenciais das fases 3–6. Conferir os destinatários do relatório pela leitura local da fase 6. Não iniciar a rotina como root, por shell de login, por `nsenter`, por `nightly` nem por uma unidade transitória com isolamento diferente. Não transmitir ao tópico o manifesto, nomes de campanhas, payload ou credenciais.

### 8A — instalar a rota volátil (aprovação própria, sem despacho)

Na release legada aprovada para esta onda o hook só reconhece três modos. Esta rota volátil não instala nem substitui os [workers manuais do piloto](install-units.md#unidades-manuais-do-piloto); não combinar as janelas. Usamos **`check` apenas como etiqueta interna do lease**, não como comando de aplicação: um controlador local em `/run/systemd/system/nucleo-retention-wave@.service` chama os **mesmos** `prepare/run/clean` da release. A ordem no controlador é **autorizar e consumir o bilhete → `prepare check` da release → conferir de novo a autorização e o lease atual, montar a configuração → `run check`**. A primeira guarda não exige um lease ainda inexistente; a segunda não escreve overrides sem o `ready` do ID exato. A configuração vale só para **aquela invocação**: o único override `zz-wave.conf` é de um worker com ID exato, nunca do template ou do `@check` habitual. O helper original ainda confere a montagem e controla o ciclo de vida do worker. O DNS, `User`, `StateDirectory`, `LoadCredential`, namespace e hardening vêm do worker da fase 5. Um restart não reutiliza a autorização de execução. Nenhuma unidade tem `[Install]` novo e não se cria dependência de boot.

**Bash root na janela de administração** (não é a shell de execução da CLI). `RELEASE_SHA` e `N02_HOST` são pins independentes, não valores descobertos no alvo. `W` é privado de root; `P` aponta para a unidade volátil; usar Bash sem xtrace. Registrar caminhos, identidades e hashes **fora de `/run`**, no registro privado da mudança, inclusive nos pontos intermediários. Em reboot ou troca da tarefa/release não retomar a onda por suposição.

```bash
set +x; set -euo pipefail; umask 077; export LC_ALL=C SYSTEMD_COLORS=0
[[ $EUID == 0 && $(hostname -s) == "${N02_HOST:?}" && ${RELEASE_SHA:?} =~ ^[0-9a-f]{40}$ ]]
W=/run/nucleo-retention-wave; U=/run/systemd/system; E=/etc/systemd/system
P=$U/nucleo-retention-wave@.service; S=/var/lib/nucleo-retention
O=/opt/nucleo-retention/release/ops/retention; M=$S/manifests/onda-manual.json
prop() { systemctl show "$1" -p "$2" --value; }
quiet8() {
  local v j a
  v=$(prop nucleo-retention.timer UnitFileState) || return 1; [[ $v == disabled ]] || return 1
  v=$(prop nucleo-retention.timer ActiveState) || return 1; [[ $v == inactive ]] || return 1
  j=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-jobs --no-legend --no-pager --full && printf '.') || return 1
  [[ $j == . ]] || return 1
  a=$(systemctl list-units --all --full --plain --no-legend --no-pager) || return 1
  awk '$1 ~ /^nucleo-retention.*\.service$/ && $3!="inactive" {bad=1} END{exit bad+0}' <<< "$a" || return 1
  for v in "$S/PAUSE" "$S/RUNNING" "$S/BATCH" /run/netns/nucleo-retention-proxy; do
    if [[ -e $v || -L $v ]]; then return 1; fi
  done
}
quiet8 || exit 1
[[ $(realpath -e /opt/nucleo-retention/release) == "/opt/nucleo-retention/releases/$RELEASE_SHA" ]]
[[ $(cat /opt/nucleo-retention/release/SOURCE_COMMIT) == "$RELEASE_SHA" ]]
cmp "$O/nucleo-retention-netns.py" /usr/local/libexec/nucleo-retention-netns.py
for n in nucleo-retention@.service nucleo-retention-worker@.service nucleo-retention.timer; do cmp "$O/$n" "$E/$n"; done
# Repetir, sem start, as guardas de definição/UnitPath de install-units.md §3.
# Para o NOVO nome, exigir ausência inclusive em caminhos de maior prioridade e aliases.
paths=$(systemctl show -p UnitPath --value); read -ra dirs <<< "$paths"; (( ${#dirs[@]} )); shopt -s nullglob
for dir in "${dirs[@]}"; do
  [[ $dir =~ ^/[a-zA-Z0-9._/@+-]+$ ]]; clash=("$dir"/nucleo-retention-wave* "$dir"/*.wants/nucleo-retention-wave* "$dir"/*.requires/nucleo-retention-wave*); (( ${#clash[@]} == 0 ))
done
for f in "$W" "$P" "$M"; do if [[ -e $f || -L $f ]]; then exit 1; fi; done
[[ -d $U && ! -L $U && $(stat -c '%u:%g' "$U") == 0:0 ]]
# Registro privado persistente desta janela; anotar R fora do host antes da primeira criação em /run.
R=$(mktemp -d /root/retention-wave.XXXXXXXX); BOOT8=$(cat /proc/sys/kernel/random/boot_id)
printf 'recibo=%s host=%s boot=%s release=%s utc=%s\n' "$R" "$N02_HOST" "$BOOT8" "$RELEASE_SHA" "$(date -u +%FT%TZ)" | tee "$R/window"
# Somente metadados; nunca registrar o conteúdo do manifesto ou bilhete nesta lista.
log8() {
  local p=$1 kind meta h=-
  if [[ -d $p && ! -L $p ]]; then kind=d
  elif [[ -f $p && ! -L $p && $(stat -c %h -- "$p") == 1 ]]; then
    kind=f; h=$(sha256sum < "$p") || return 1; h=${h%% *}
  else return 1; fi
  meta=$(stat -c '%d:%i:%u:%g:%a' -- "$p") || return 1
  printf 'OWN8\t%s\t%s\t%s\t%s\n' "$p" "$kind" "$meta" "$h" >> "$R/objects.tsv" && sync -f "$R"
}
mkdir -m 0700 -- "$W"; log8 "$W"
set -C
cat >"$W/stage.py" <<'PY'
# Executado por python3 -I, só no ExecStartPre root do controlador manual.
import hashlib, json, os, pwd, re, stat, subprocess, sys
from datetime import datetime, timedelta, timezone
from pathlib import Path
w=Path('/run/nucleo-retention-wave'); u=Path('/run/systemd/system'); e=Path('/etc/systemd/system'); o=Path('/opt/nucleo-retention/release/ops/retention')
state=Path('/var/lib/nucleo-retention'); file=state/'manifests/onda-manual.json'
def need(ok):
    if not ok: raise SystemExit('PARAR: guarda da onda manual')
def ctl(*args):
    return subprocess.check_output(['/usr/bin/systemctl','--no-pager',*args],env={'LC_ALL':'C','PATH':'/usr/bin:/bin','SYSTEMD_COLORS':'0'},text=True).rstrip('\n')
def headers(unit): return [s[2:] for s in ctl('cat',unit).splitlines() if s.startswith('# /')]
def val(unit,key): return ctl('show','-p',key,'--value',unit)
def create(p,data,mode):
    with os.fdopen(os.open(p,os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_WRONLY,mode),'wb') as f:
        f.write(data); f.flush(); os.fchmod(f.fileno(),mode); os.fsync(f.fileno())
def record(p):
    st=p.lstat(); d=stat.S_ISDIR(st.st_mode); need(d or (stat.S_ISREG(st.st_mode) and st.st_nlink==1))
    meta=f'{st.st_dev}:{st.st_ino}:{st.st_uid}:{st.st_gid}:{stat.S_IMODE(st.st_mode):o}'
    print('OWN8',p,'d' if d else 'f',meta,'-' if d else hashlib.sha256(p.read_bytes()).hexdigest(),sep='\t',flush=True)
def private_bytes(p,uid=0,gid=0):
    with os.fdopen(os.open(p,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as f:
        s=os.fstat(f.fileno()); need(stat.S_ISREG(s.st_mode) and s.st_nlink==1 and (s.st_uid,s.st_gid)==(uid,gid))
        need(stat.S_IMODE(s.st_mode)==0o600 and 0<s.st_size<=1048576)
        b=f.read(s.st_size+1); end=p.lstat()
        need(len(b)==s.st_size and os.path.samestat(s,end) and s.st_ctime_ns==end.st_ctime_ns)
        return b
def directory8(p,uid,gid):
    s=p.lstat(); need(p.resolve(strict=True)==p and stat.S_ISDIR(s.st_mode) and
                      (s.st_uid,s.st_gid,stat.S_IMODE(s.st_mode))==(uid,gid,0o700))
def unique(pairs):
    obj=dict(pairs); need(len(obj)==len(pairs)); return obj
def apply_evidence(ticket,pins,raw,manifest):
    # Formato fechado: manifesto SP recibo SP cifra LF; nem o formato antigo nem campos extras.
    h='[0-9a-f]{64}'; match=re.fullmatch(fr'({h}) ({h}) ({h})\n',ticket.decode('ascii'))
    need(match and ticket==pins); approved,receipt,cipher=match.groups()
    need(hashlib.sha256(manifest).hexdigest()==approved and hashlib.sha256(raw).hexdigest()==receipt)
    need(raw.endswith(b'\n') and raw.count(b'\n')==1 and b'\r' not in raw)
    r=json.loads(raw.decode('utf-8'),object_pairs_hook=unique); m=json.loads(manifest.decode('utf-8'),object_pairs_hook=unique)
    need(type(r) is dict and set(r)=={'fase','restaurado','manifesto','cifrado','utc','campanhas'})
    need(r['fase']=='7B' and r['restaurado'] is True and r['manifesto']==approved and r['cifrado']==cipher)
    need(re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z',r['utc']))
    restored=datetime.strptime(r['utc'],'%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=timezone.utc)
    created=datetime.strptime(m['createdAtUtc'],'%Y-%m-%dT%H:%M:%S.%fZ').replace(tzinfo=timezone.utc)
    now=datetime.now(timezone.utc); need(created.replace(microsecond=0)<=restored<=now and created<=now<created+timedelta(days=1))
    need(type(m['campaigns']) is list and type(r['campanhas']) is list and len(r['campanhas'])==len(m['campaigns'])>=3)
    ids=[c['campaignSha256'] for c in m['campaigns']]; need(all(re.fullmatch(h,x) for x in ids) and len(ids)==len(set(ids)))
    for row,expected in zip(r['campanhas'],ids):
        need(type(row) is dict and set(row)=={'sha','bmen'} and row['sha']==expected)
        counts=row['bmen']; need(type(counts) is list and len(counts)==4 and all(type(n) is int and n>=0 for n in counts) and counts[0]>0)
    return approved
step,mode=sys.argv[1:]; iid=os.environ['INVOCATION_ID']; need(os.geteuid()==0 and step in ('authorize','stage') and mode in ('discover','apply') and re.fullmatch('[a-f0-9]{32}',iid))
directory8(w,0,0)
need(val('nucleo-retention.timer','UnitFileState')=='disabled' and val('nucleo-retention.timer','ActiveState')=='inactive')
need(all(not os.path.lexists(state/k) for k in ('PAUSE','RUNNING','BATCH')))
worker='nucleo-retention-worker@'+iid+'-check.service'; template='nucleo-retention-worker@.service'
ticket=w/(mode+'.permit'); consumed=w/(mode+'.used'); invocation=w/(mode+'.invocation'); identity=(iid+'\n').encode()
if step=='authorize':
    # Tomar uma vez, antes de prepare; nem um erro reemite o bilhete. Conservá-lo para 8D.
    original=private_bytes(ticket); os.link(ticket,consumed,follow_symlinks=False); ticket.unlink()
    need(private_bytes(consumed)==original); record(consumed)
else:
    need(not os.path.lexists(ticket) and private_bytes(invocation)==identity)
    lease=Path('/run/netns/.nucleo-retention-state')/(iid+'-check'); need((lease/'ready').is_file())
permit=private_bytes(consumed); extra=''; guard=''
if mode=='discover':
    need(permit==b'discover\n' and not os.path.lexists(file))
else:
    owner=pwd.getpwnam('nuclia'); sealed=w/'sealed'; directory8(sealed,owner.pw_uid,owner.pw_gid)
    try:
        approved=apply_evidence(permit,private_bytes(w/'apply.pins'),private_bytes(w/'coverage.json'),
                                private_bytes(sealed/file.name,owner.pw_uid,owner.pw_gid))
    except (ValueError,TypeError,KeyError,OverflowError): need(False)
    extra='BindReadOnlyPaths='+str(sealed)+':'+str(file.parent)+'\n'
    guard='test "$$(/usr/bin/findmnt -rn -M '+str(file.parent)+' -o VFS-OPTIONS | /usr/bin/cut -d, -f1)" = ro; test "$$(/usr/bin/sha256sum '+str(file)+')" = "'+approved+'  '+str(file)+'"; '
if step=='authorize':
    create(invocation,identity,0o600); record(invocation); sys.exit(0)
base=e/template; dns=e/(template+'.d')/'dns.conf'
need(base.read_bytes()==(o/template).read_bytes() and headers(worker)==[str(base),str(dns)])
need(dns.read_text()=='[Unit]\nAssertFileNotEmpty=/etc/resolv.conf\n\n[Service]\nBindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf\n')
need(Path('/etc/nucleo-retention/resolv.conf').read_bytes()==b'nameserver 127.0.0.11\n')

frag=('[Service]\n'+extra+'ExecStart=\nExecStart=/bin/sh -euc \'test /proc/self/ns/net -ef /run/netns/nucleo-retention-proxy; '
      +'export AWS_SHARED_CREDENTIALS_FILE="$${CREDENTIALS_DIRECTORY:?}/aws-credentials" RETENTION_LIMIT=3; '
      +guard+'exec /opt/nucleo-retention/bin/node /opt/nucleo-retention/release/scripts/retention-routine.mjs '+mode+' '+str(file)+"'\n").encode()
folder=u/(worker+'.d'); f=folder/'zz-wave.conf'; create(w/(mode+'.expected'),frag,0o600); record(w/(mode+'.expected'))
folder.mkdir(mode=0o755); folder.chmod(0o755); record(folder)
create(f,frag,0o644); record(f)
subprocess.run(['/usr/bin/systemd-analyze','verify',worker],check=True)
ctl('daemon-reload'); need(headers(worker)==[str(base),str(dns),str(f)] and f.read_bytes()==frag)
need(val(worker,'NeedDaemonReload')=='no' and val(worker,'User')=='nuclia' and val(worker,'NetworkNamespacePath')=='/run/netns/nucleo-retention-proxy')
print('Definição efetiva do worker verificada; modo manual:',mode,flush=True)
PY
log8 "$W/stage.py"
# Bytes exatos do controlador: só estas substituições no template verificado da release.
python3 -I - "$O/nucleo-retention@.service" "$W/controller.expected" <<'PY'
import pathlib,sys
p,out=map(pathlib.Path,sys.argv[1:]); t=p.read_bytes()
for action in (b'prepare',b'run',b'clean'):
    old=b'nucleo-retention-netns.py '+action+b' %i'; assert t.count(old)==1
    t=t.replace(old,b'nucleo-retention-netns.py '+action+b' check')
hook=b'ExecStartPre=+/usr/bin/python3 -I /run/nucleo-retention-wave/stage.py '
for mark,step in ((b'ExecStartPre=+',b'authorize'),(b'ExecStart=+',b'stage')):
    assert t.count(mark)==1; t=t.replace(mark,hook+step+b' %i\n'+mark)
with out.open('xb') as f: f.write(t)
PY
log8 "$W/controller.expected"
cat "$W/controller.expected" >"$P"; chmod 0644 "$P"
log8 "$P"
sha256sum "$W/stage.py" "$P"; stat -c '%n %d:%i %u:%g %a' "$W/stage.py" "$W/controller.expected" "$P"
# Estes dois hashes vêm do roteiro revisto fora do N02, não da listagem acima.
[[ ${STAGE_SHA:?} =~ ^[0-9a-f]{64}$ && ${WAVE_UNIT_SHA:?} =~ ^[0-9a-f]{64}$ ]]
printf '%s  %s\n' "$STAGE_SHA" "$W/stage.py" "$WAVE_UNIT_SHA" "$P" | sha256sum --check --status
cmp "$P" "$W/controller.expected"; systemd-analyze verify "$P" "$E/nucleo-retention-worker@.service"
systemctl daemon-reload
for mode in discover apply; do
  n=nucleo-retention-wave@$mode.service
  h=$(systemctl cat "$n" | grep '^# /'); [[ $h == "# $P" && $(prop "$n" NeedDaemonReload) == no ]]
done
quiet8 || exit 1
```

Confrontar hashes do script e do template manual com bytes deste roteiro aprovados independentemente (não aceitar apenas o hash que o host acabou de imprimir); conferir `systemctl cat` e avisos de `verify`. O `stage.py` só instala bytes derivados de `discover` ou `apply`, ID do controlador e digest literal privado; **não recebe comandos** de arquivo do worker. Uma falha de `verify`, autorização ou validação de fragmentos ocorre antes do despacho. Não habilitar o controlador manual, não deixar nenhum destes auxiliares como preparação da fase 9.

### 8B — descobrir e parar

Com a aprovação de **descoberta**, primeiro comprovar disponibilidade local dos utilitários (`jq`, `runuser`, `python3`, `sha256sum`) sem instalar nada. Não usar dados da fase 6/7 como manifesto da onda. Continuar na sessão privada de 8A; se ela se perdeu, parar e reconciliar os objetos da mudança em vez de repetir o instalador. O nome fixo nunca é sobrescrito. Definir o despacho comum:

```bash
wave_start() {
  local mode=$1 n started rc=0 post=0 id worker result receipt
  n=nucleo-retention-wave@$mode.service
  printf '%s  %s\n' "$STAGE_SHA" "$W/stage.py" "$WAVE_UNIT_SHA" "$P" | sha256sum --check --status || return 1
  local heads
  heads=$(systemctl cat "$n" | grep '^# /') || return 1; [[ $heads == "# $P" && $(prop "$n" NeedDaemonReload) == no ]] || return 1
  quiet8 || return 1
  started=$(date '+%Y-%m-%d %H:%M:%S.%6N') || return 1
  printf 'boot=%s unit=%s since_local=%s utc=%s\n' "$BOOT8" "$n" "$started" "$(date -u +%FT%TZ)" >"$R/$mode.start" && sync -f "$R" || return 1
  systemctl start "$n" || rc=$?
  journalctl --since "$started" -b -u "$n" -o export --no-pager >"$R/$mode.controller.export" || post=1
  systemctl show "$n" -p Result -p ExecMainStatus -p InvocationID -p ActiveState -p SubState >"$R/$mode.result" || post=1
  printf 'start_rc=%s utc=%s\n' "$rc" "$(date -u +%FT%TZ)" >>"$R/$mode.result" && sync -f "$R" || post=1
  systemctl show "$n" -p Result -p ExecMainStatus || post=1
  journalctl --since "$started" -u "$n" -o cat --no-pager || post=1
  id=$(cat -- "$W/$mode.invocation") || return 1
  [[ $id =~ ^[0-9a-f]{32}$ ]] || return 1
  worker=nucleo-retention-worker@$id-check.service
  journalctl --since "$started" -b -u "$worker" -o export --no-pager >"$R/$mode.worker.export" || post=1
  journalctl --since "$started" -u "$worker" -o cat --no-pager >"$W/$mode.journal" || return 1
  log8 "$W/$mode.journal" && cp -- "$W/$mode.journal" "$R/$mode.worker.journal" && sync -f "$R" || return 1
  result=$(prop "$n" Result) || return 1; [[ $result == success ]] || post=1
  [[ ! -e /run/netns/nucleo-retention-proxy && ! -L /run/netns/nucleo-retention-proxy ]] || post=1
  [[ ! -e /run/netns/.nucleo-retention-state/$id-check && ! -L /run/netns/.nucleo-retention-state/$id-check ]] || post=1
  (( rc == 0 && post == 0 )) || return 1
  quiet8 || return 1
}
quiet8 || exit 1
( umask 077; set -C; printf 'discover\n' >"$W/discover.permit" )
log8 "$W/discover.permit"
wave_start discover || { printf 'Descoberta inconclusiva; não autorizar apply.\n' >&2; exit 1; }
jq -Rsec 'split("\n")|map(fromjson? | objects | select(has("eligible")))|select(length==1)|.[0]|select(.status=="completed" and .eligible>=3)' "$W/discover.journal" >/dev/null
```

**Parada obrigatória.** O primeiro start terminou, o vínculo foi removido, `discover` enviou o relatório de descoberta e não fez DML. Manter timer parado. Criar uma cópia privada **dos mesmos bytes** para revisão e bind: pai de staging root `0700` inacessível a `nuclia`; a folha e seu arquivo têm os modos/UID exatos exigidos por `loadManifest`. Ler a fonte **sem privilégios**; não seguir symlinks. O worker de `apply` vê o diretório inteiro como somente leitura e confere o hash **dentro** desse namespace, imediatamente antes da CLI; não há segundo caminho gravável para a cópia revisada.

```bash
quiet8 || exit 1
mkdir -m 0700 -- "$W/sealed"
runuser -u nuclia -- /usr/bin/python3 -I - "$M" >"$W/sealed/onda-manual.json" <<'PY'
import os,stat,sys
p=sys.argv[1]; assert os.path.realpath(p)==p
with os.fdopen(os.open(p,os.O_NOFOLLOW|os.O_RDONLY|os.O_NONBLOCK),'rb') as f:
    s=os.fstat(f.fileno()); assert stat.S_ISREG(s.st_mode) and s.st_uid==os.geteuid() and stat.S_IMODE(s.st_mode)==0o600 and s.st_nlink==1 and 0<s.st_size<=1048576
    b=f.read(s.st_size+1); assert len(b)==s.st_size and os.fstat(f.fileno()).st_ctime_ns==s.st_ctime_ns
    sys.stdout.buffer.write(b)
PY
sealed=$W/sealed/onda-manual.json
chown nuclia: "$W/sealed" "$sealed"; chmod 0700 "$W/sealed"; chmod 0600 "$sealed"
log8 "$W/sealed"; log8 "$sealed"
sha256sum -- "$sealed"; stat -c '%n %d:%i %u:%g %a %s' "$W/sealed" "$sealed"
jq -e '.campaigns|length>=3' "$sealed" >/dev/null
jq '{createdAtUtc,cutoffUtc,skips,lista:.campaigns,primeiras_tres:.campaigns[:3]}' "$sealed"  # privado
```

Felippe revisa o arquivo completo, os pins, a validade de 24 h e as três primeiras na ordem da release (mensagens+erros, depois notificações, depois compromisso), com B/M/E/N e as quatro contagens Ghost. Registra em privado o SHA-256 completo dos bytes selados, toda a lista e as três autorizáveis. Parar aqui: **sem `apply.permit`**. Entregar ao Mac os mesmos bytes por canal privado autenticado, sem reserializar; só depois da aprovação desse SHA solicitar o backup 7B. Sem congelamento entre descoberta, dump e `apply`; eventos SES atrasados excluídos depois do snapshot não são recuperáveis por ele. A política garante o estado no Ghost, não eventos brutos nem HTML individual. Só retornar a 8C após o aceite do recibo 7B, dentro da validade do manifesto. Em expiração ou troca do SHA: 8D e reconciliação com Felippe; não redescobrir para usar o mesmo recibo, não repetir o backup automaticamente.

## Fase 7B — backup único pré-ativação e prova de restauração no Mac

**Ordem: 7 → 8A/8B (descoberta e aprovação do SHA por Felippe) → 7B (esta seção) → 8C → 8D.** A autorização cobre uma fotografia das campanhas do manifesto, não tabelas inteiras. B/M/E/N são as quatro tabelas de newsletter. O (`NewsletterNotificationOrphan`) só entra como contexto quando o `messageId` coincide em bytes com o ID SES de M (`NewsletterMessages`), nunca pelo UUID local de E (`NewsletterErrors`). S (`SystemMails`) conserva DDL e contagem zero: qualquer colisão com chave de M **ou** E bloqueia a seleção inteira, não autoriza copiar o transacional. Sem manifesto aprovado, não abrir a janela; sem restauração conferida, não liberar 8C.

### 7B.1 — Autorizar a rota e preparar o destino

**Primeiro o Mac; DBA ainda fechado.** Não executar `open_window`, carregar credencial nem armar a limpeza DBA durante os preparativos abaixo. A liberação de abertura depende da primeira prova de prazo ao final de 7B.1.
- **Mac de Felippe e UTM:** fixar, por canal independente, a chave de host SSH do N02, a identidade SSH designada e o destinatário público **age X25519** (`age1…`). Reservar custódia da identidade correspondente fora do diretório do backup e meio privado de desbloqueio para a VM. Verificar a chave na VM antes de acessar o N02 (bloco abaixo). Preparar VM UTM Linux descartável no Mac, sem placa de rede, VPN, Docker remoto, integração de clipboard, snapshot/suspensão, sincronização ou backup do hipervisor. Imagem Oracle MySQL da **mesma versão completa e distribuição**, cliente e ferramentas aprovados já disponíveis offline. Só um compartilhamento **somente leitura**, limitado ao diretório novo desta tentativa, e a identidade por meio separado protegido e somente leitura. Nunca expor o HOME/cofre nem entregar a chave ao N02.
- **Sem spool:** não gravar arquivo de dump no N02. Felippe aceita, especificamente durante o dump, que trechos do payload selecionado possam ir ao **swap do N02**, pelo mesmo motivo já registrado para a senha de root na fase 3. Não desligar nem reconfigurar o swap. Essa exceção não autoriza spool, core, gravação de sessão, sudo I/O logging, tracers, captura SSH/Docker/API ou logs de conteúdo. No Mac não admitir paginação do payload para disco; na VM, restauração e temporários somente em RAM, sem swap, binlog, log de consultas, snapshot ou estado salvo. Só a cifra pode ser gravada intencionalmente com o conteúdo. Se qualquer outra condição falhar, parar.

**Mac — Bash dedicado** (não zsh; blocos Mac na mesma sessão, sem `tee`, `set -x` nem transcript). Preencher as variáveis exigidas com valores aprovados, não com o resultado de uma sondagem. `PRIVATE_PARENT` é um diretório real, local em volume privado cifrado, sem ACL delegada, indexação, sync, Time Machine ou snapshots; usar caminho absoluto canônico sem quebra de linha. `KH` é arquivo confiável com **apenas** o pin independente para `N02_ALIAS` (não `ssh-keyscan` em tempo de uso). `N02` é o destino SSH literal aprovado `usuario@host`; `SSH_ID` é a identidade privada já provisionada. Usar ferramentas locais de procedência conferida.

```bash
set +x; set -euo pipefail; set +o history; unset HISTFILE; ulimit -c 0; umask 077
export LC_ALL=C
: "${N02:?}" "${N02_ALIAS:?}" "${KH:?}" "${SSH_ID:?}" "${PRIVATE_PARENT:?}" "${RECIPIENT:?}"
[[ $N02 != -* && $KH == /* && $SSH_ID == /* && $PRIVATE_PARENT == /* && -d $PRIVATE_PARENT ]]
[[ $(cd -P -- "$PRIVATE_PARENT" && pwd -P) == "$PRIVATE_PARENT" && $(stat -f '%u:%Lp' "$PRIVATE_PARENT") == "$(id -u):700" ]]
[[ $RECIPIENT =~ ^age1[023456789acdefghjklmnpqrstuvwxyz]{58}$ ]]
for bin in ssh gzip age python3 shasum jq; do command -v "$bin" >/dev/null; done
SSH=(/usr/bin/ssh -F /dev/null -T -o BatchMode=yes -o StrictHostKeyChecking=yes
     -o "UserKnownHostsFile=$KH" -o GlobalKnownHostsFile=/dev/null -o "HostKeyAlias=$N02_ALIAS"
     -o UpdateHostKeys=no -o IdentitiesOnly=yes -i "$SSH_ID" -o ForwardAgent=no
     -o ClearAllForwardings=yes -o ControlMaster=no -o ControlPath=none -o RequestTTY=no)
RUN=$(mktemp -d "$PRIVATE_PARENT/backup-7B.XXXXXXXX"); chmod 700 "$RUN"
# APPROVAL_FILE: cópia privada dos bytes selados em 8B; SHA por registro independente de Felippe.
: "${APPROVAL_FILE:?}" "${MANIFEST_SHA:?}" "${NUCLEO_SITE_ID:?}" "${SCHEMA:?}" "${UUID:?}"
[[ $MANIFEST_SHA =~ ^[0-9a-f]{64}$ && -f $APPROVAL_FILE && ! -L $APPROVAL_FILE ]]
(set -C; cat -- "$APPROVAL_FILE" >"$RUN/manifesto.json")
sum=$(shasum -a 256 < "$RUN/manifesto.json"); [[ ${sum%% *} == "$MANIFEST_SHA" ]]
jq -e --arg site "$NUCLEO_SITE_ID" --arg db "$SCHEMA" --arg uuid "$UUID" '
  .version==1 and .siteId==$site and .databaseName==$db and .serverUuid==$uuid and
  (.siteId|test("^[a-zA-Z0-9._-]+$")) and (.campaigns|length>=3) and
  ([.campaigns[].campaignSha256] | all(test("^[0-9a-f]{64}$")) and length==(unique|length))' "$RUN/manifesto.json" >/dev/null
PART=$RUN/snapshot.sql.gz.age.partial; FINAL=$RUN/snapshot.sql.gz.age
TABLES=(NewsletterBatch NewsletterMessages NewsletterErrors NewsletterNotifications NewsletterNotificationOrphan SystemMails)
```

**VM desligada da rede — conferir a chave antes da cópia** e anotar o resultado privadamente; usar identidade age nativa dedicada legível só pelo operador, nunca uma chave colocada no compartilhamento. Só o destinatário público é comparado. Antes de desligar a VM, colher o inventário de tmpfs e pacote abaixo; transferir somente as medidas privadas para o Mac. Medir a folga do Mac com a VM desligada, sem salvar estado. Se usar uma VM de calibração, não confundir suas medidas com as da VM limpa de destino.

```bash
set +x; set -euo pipefail; set +o history; unset HISTFILE; umask 077; ulimit -c 0
: "${IDENTITY:?meio protegido fora do compartilhamento}" "${RECIPIENT:?pin independente}"
[[ $(age-keygen -y "$IDENTITY" 2>/dev/null) == "$RECIPIENT" ]]
```

**Mac — margem de validade do manifesto.** Trabalhar com relógios UTC sincronizados e conferir a referência de tempo independente da janela; sem confiança na hora, parar. Registrar em segundos limites superiores realistas para: `PREP7_SEC` (liberação da janela, ensaio, estimativa e preparativos), `DUMP7_SEC` (extração, compressão, cifra e fechamento DBA), `RESTORE7_SEC` (importação, conferências e baixa da VM), `ACEITE7_SEC` (revisão e aceite de Felippe) e `DESPACHO7_SEC` (aprovação 8C, bilhete e entrada do worker em `apply`). Incluir a disponibilidade dos operadores. Além desses limites reservar **no mínimo 900 s de folga** (`FOLGA7_SEC`; aumentar se necessário). Sem orçamento confiável ou se a soma não couber estritamente nas 24 h, não iniciar o backup. Não reduzir os valores para fazer a guarda passar.

**VM limpa — inventário obrigatório antes do dump.** Rodar o bloco abaixo na VM descartável sem rede, no mesmo namespace de montagem do mysqld (conferir `/proc/<pid-do-mysqld>/ns/mnt` contra `/proc/self/ns/mnt`). Não o executar no N02. Fixar UUID, versão, caminhos canônicos esperados e identidade da montagem pelo inventário da VM. Guardar os resultados privadamente no Mac. Repetir na VM antes da importação; se ela reiniciar, revalidar configuração, caminhos e capacidade. O compartilhamento read-only da cifra **não** é um destino de escrita do MySQL.

```bash
set +x; set -euo pipefail; umask 077; export LC_ALL=C
: "${RESTORE_UUID:?}" "${LAB_SOCK:?}" "${DATA_DIR:?}" "${TEMP_DIR:?}" "${MYSQLD_PID:?}"
[[ $MYSQLD_PID =~ ^[1-9][0-9]*$ && -S $LAB_SOCK && $(wc -l < /proc/swaps) -eq 1 ]]
self_mnt=$(readlink /proc/self/ns/mnt); db_mnt=$(readlink "/proc/$MYSQLD_PID/ns/mnt"); [[ -n $self_mnt && $self_mnt == "$db_mnt" ]]
L=(/usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C HOME=/nonexistent MYSQL_TEST_LOGIN_FILE=/nonexistent/.mylogin.cnf /usr/bin/mysql --no-defaults --protocol=SOCKET "--socket=$LAB_SOCK" --user=root --batch --raw --skip-column-names --skip-reconnect --max-allowed-packet=16777216)
vmq(){ "${L[@]}" -e "$1"; }
[[ $(vmq 'SELECT @@server_uuid') == "$RESTORE_UUID" && $(vmq 'SELECT @@global.innodb_file_per_table') == 1 ]]
pidfile=$(vmq 'SELECT @@pid_file'); [[ $(cat -- "$pidfile") == "$MYSQLD_PID" ]]
VM_SERVER_PACKET=$(vmq 'SELECT @@session.max_allowed_packet'); VM_PAGE=$(vmq 'SELECT @@innodb_page_size')
mount_id=$(findmnt -rn -T "$DATA_DIR" -o ID); [[ -n $mount_id ]]
ram_path(){
  local p; p=$(realpath -e -- "$1") || return 1
  [[ $(findmnt -rn -T "$p" -o FSTYPE) == tmpfs && $(findmnt -rn -T "$p" -o ID) == "$mount_id" ]]
}
[[ $(realpath -e -- "$(vmq 'SELECT @@datadir')") == "$DATA_DIR" && $(vmq 'SELECT @@tmpdir') == "$TEMP_DIR" ]]
ram_path "$DATA_DIR"; ram_path "$TEMP_DIR"  # rota única de tmpdir; listas com vários destinos não passam
for var in innodb_temp_tablespaces_dir innodb_undo_directory; do
  p=$(vmq "SELECT @@global.$var"); [[ -n $p ]]; [[ $p == /* ]] || p=$DATA_DIR/$p; ram_path "$p"
done
# Escopo suportado: um único arquivo temporário global, já aberto pelo mysqld desta VM.
temp_global7(){
  local spec p base dir fd num mid server pf live found=0
  server=$(vmq 'SELECT @@server_uuid') || return 1; [[ $server == "$RESTORE_UUID" ]] || return 1
  pf=$(vmq 'SELECT @@pid_file') || return 1; live=$(cat -- "$pf") || return 1
  [[ $live == "$MYSQLD_PID" ]] || return 1
  [[ / -ef /proc/$MYSQLD_PID/root && -r /proc/$MYSQLD_PID/fd && -x /proc/$MYSQLD_PID/fd ]] || return 1
  spec=$(vmq 'SELECT @@global.innodb_temp_data_file_path') || return 1
  [[ $spec != *';'* && $spec == ?*:* ]] || return 1; p=${spec%%:*}
  if [[ $p != /* ]]; then
    # O padrão NULL/vazio de innodb_data_home_dir significa datadir; erro de consulta NÃO é fallback.
    base=$(vmq "SELECT COALESCE(NULLIF(@@global.innodb_data_home_dir,''),@@global.datadir)") || return 1
    [[ -n $base ]] || return 1
    if [[ $base != /* ]]; then
      dir=$(realpath -e -- "/proc/$MYSQLD_PID/cwd") || return 1
      [[ $dir == "$DATA_DIR" ]] || return 1; base=$dir/$base
    fi
    p=$base/$p
  fi
  GLOBAL_TEMP7=$(realpath -e -- "$p") || return 1
  [[ -f $GLOBAL_TEMP7 ]] && ram_path "$GLOBAL_TEMP7" || return 1
  for fd in /proc/"$MYSQLD_PID"/fd/[0-9]*; do
    [[ $fd -ef $GLOBAL_TEMP7 ]] || continue  # stat do descritor aberto: mesmo dispositivo e inode
    num=${fd##*/}; mid=$(awk '$1=="mnt_id:"{print $2}' "/proc/$MYSQLD_PID/fdinfo/$num") || return 1
    [[ $mid == "$mount_id" && $fd -ef $GLOBAL_TEMP7 ]] || return 1
    found=1; break
  done
  [[ $found == 1 ]]  # nome ou arquivo existente, sem descritor correspondente, não é prova
}
temp_global7 || { printf 'Sem prova do tablespace temporário global; parar.\n' >&2; exit 1; }
files=$(vmq "SELECT PATH FROM information_schema.innodb_datafiles UNION ALL SELECT PATH FROM information_schema.innodb_session_temp_tablespaces;"); [[ -n $files ]]
while IFS= read -r p; do [[ -n $p ]]; [[ $p == /* ]] || p=$DATA_DIR/$p; ram_path "$p"; done <<< "$files"
VM_FREE=$(df -B1 --output=avail "$DATA_DIR" | awk 'NR==2{print $1}'); VM_AVAIL_RAM=$(awk '$1=="MemAvailable:"{printf "%.0f\n",$2*1024}' /proc/meminfo)
inodes_livres7(){
  ram_path "$DATA_DIR" || return 1
  df --output=iavail -- "$DATA_DIR" | awk 'NR==2 && NF==1 && $1~/^[0-9]+$/ {v=$1;ok=1} END{if(NR!=2 || !ok) exit 1; print v}'
}
VM_IFREE=$(inodes_livres7) || exit 1
printf 'UUID=%s pacote=%s pagina=%s mount_id=%s tmpfs_livre=%s RAM_disponivel=%s\n' "$RESTORE_UUID" "$VM_SERVER_PACKET" "$VM_PAGE" "$mount_id" "$VM_FREE" "$VM_AVAIL_RAM"
printf 'tmp_global=%s inodes_livres=%s\n' "$GLOBAL_TEMP7" "$VM_IFREE"  # medidas privadas do inventário, não do recibo
```

Confrontar também **os arquivos efetivos** de sistema, redo, doublewrite e de **cada** undo (inclusive tablespaces adicionais), temporários de sessão e globais com configuração/`INFORMATION_SCHEMA.FILES`, inventário de arquivos abertos do PID e `ram_path` para cada caminho. Incluir diretórios configurados para arquivos ainda não criados e qualquer `innodb_tmpdir` alternativo (vazio herda `tmpdir`). Não aceitar arquivo de dados/temporário apagado mas ainda aberto fora da montagem, symlink para disco, configuração desconhecida ou listagem sem privilégios. Nada de reconfigurar o servidor para passar. Registrar versão, DDL, página e opções pertinentes ao cálculo abaixo; `/proc/swaps` vazio exceto cabeçalho continua obrigatório.

```bash
: "${PREP7_SEC:?}" "${DUMP7_SEC:?}" "${RESTORE7_SEC:?}" "${ACEITE7_SEC:?}" "${DESPACHO7_SEC:?}"
FOLGA7_SEC=${FOLGA7_SEC:-900}
readonly PREP7_SEC DUMP7_SEC RESTORE7_SEC ACEITE7_SEC DESPACHO7_SEC FOLGA7_SEC MANIFEST_SHA
prazo7b() {
  python3 -I - "$RUN/manifesto.json" "$MANIFEST_SHA" "$1" "$PREP7_SEC" "$DUMP7_SEC" "$RESTORE7_SEC" "$ACEITE7_SEC" "$DESPACHO7_SEC" "$FOLGA7_SEC" <<'PY'
import hashlib,json,re,sys
from datetime import datetime,timedelta,timezone
from pathlib import Path
path,pin,etapa,*orcamentos=sys.argv[1:]
def exigir(ok):
    if not ok: raise SystemExit('7B bloqueada: SHA, horário ou margem insuficiente; não abrir/iniciar dump.')
b=Path(path).read_bytes(); exigir(re.fullmatch('[0-9a-f]{64}',pin) and hashlib.sha256(b).hexdigest()==pin)
t=json.loads(b)['createdAtUtc']; exigir(isinstance(t,str) and re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z',t))
criado=datetime.strptime(t,'%Y-%m-%dT%H:%M:%S.%fZ').replace(tzinfo=timezone.utc)
exigir(etapa in ('abrir','dump') and len(orcamentos)==6 and all(re.fullmatch('[1-9][0-9]{0,4}',v) for v in orcamentos))
prep,dump,restauro,aceite,despacho,folga=map(int,orcamentos); exigir(folga>=900)
reserva=sum((prep if etapa=='abrir' else 0,dump,restauro,aceite,despacho,folga))
agora=datetime.now(timezone.utc); vence=criado+timedelta(days=1)
exigir(criado<=agora and agora+timedelta(seconds=reserva)<vence)
print(f'7B {etapa}: UTC={agora.isoformat()} vence={vence.isoformat()} reserva_s={reserva}',file=sys.stderr)
if etapa=='dump': print(int((vence-timedelta(seconds=reserva)).timestamp()))  # limite exclusivo UTC, arredondado para baixo
PY
}
# No próprio Mac, antes de abrir a janela: MAC_7B contém os blocos Bash do Mac completos
# desta revisão (inclusive SQL7, REMOTE, COUNT_FILTER e o pipeline), sem Markdown nem segredos.
# Conferir sua correspondência com o texto aprovado. Usar o /bin/bash nativo 3.2 do Mac,
# não o Bash do Linux/Homebrew. Qualquer erro bloqueia open_window. -n não executa o roteiro.
/bin/bash --version
/bin/bash --noprofile --norc -n "${MAC_7B:?arquivo local revisado}" || exit 1
# Ponto de decisão 1, imediatamente antes de liberar o DBA para abrir a janela.
prazo7b abrir || exit 1
```

**Só após esse OK, abrir a janela com aprovação própria.** Registrar em privado os orçamentos, a saída e o SHA conferido. Se a abertura não for imediata, repetir `prazo7b abrir` antes de `open_window`. Na segunda guarda (`prazo7b dump`), só a preparação já concluída sai do orçamento; preservar a mesma folga, o tempo do dump, da restauração, do aceite e do despacho.

- **DBA no N02:** obter os pins independentes de [DBA §§1–3](install-database.md), incluindo versão/fornecedor exatos, serviço, tarefa, imagem e digest. Manter rollout, DDL das seis tabelas e rota estáveis **só durante o dump**; a ingestão e o DML normal continuam. Não manter janela DBA nem congelamento até o `apply`. Confirmar saúde, orçamento de leitura/undo, janela máxima e critério de interrupção com o DBA. Não instalar nada. Não usar a conta limitada de retenção nem a credencial do proxy.
- **Autorização nova da rota da fase 3:** `ROUTE=option_file`, `ADMIN_SOURCE=temporary`, socket da tarefa fixada, principal `root@localhost`. Repetir **somente** os pins, ensaio, `open_window`, transmissão única pelo FIFO, `load_once`, conferências de opção/cliente e a guarda de identidade de §§1–3; **não** executar `require_absent`, provisionamento, DDL, testes de login da conta nova ou rollback da fase 3. No pedido incluir o hash de `cleanup.sh`, ensaio vazio, unidade transitória **apenas de limpeza**, prazos UTC, margem, controle exclusivo e risco residual do tmpfs/swap da credencial. Sem novo sim, sem ensaio bem-sucedido ou sem tempo para terminar antes do corte: parar. Nada de reaproveitar arquivo, FIFO, caminho de janela ou autorização antigos.
- **Felippe, no Mac:** usar o comando privado aprovado da fase 3: exportador do cofre → stdin de SSH pinado `-T` → `sudo -n` → FIFO **já existente** (sem criação no destino). Não copiar o option file para o Mac/N02 em disco nem revelar senha root em argv, ambiente, clipboard, prompt, histórico, transcript ou log. A única cópia operacional é `admin.cnf` da janela no tmpfs verificado. O DBA mantém aberta a sessão dona do trap e transmite **somente metadados não secretos** da janela para os blocos abaixo. A transmissão do cofre não é o canal do dump.

**Sem margem em qualquer uma das guardas:** não invocar `remote dump`. O corte UTC calculado pelo Mac também é conferido dentro do CID, imediatamente antes do cliente que exporta o snapshot, para que a negociação SSH não consuma a margem em silêncio. Se o lado remoto recusar por prazo, a cifra parcial do pipeline não é backup: não promover; confirmar que o cliente não foi executado e conciliar a tentativa. Se já abriu a janela, o DBA encerra por `admin_finish` e confere a limpeza de §2. Voltar à descoberta (8B), não atualizar `createdAtUtc`, não usar o SHA antigo nem aproveitar bilhete ou recibo. A rota usa nome fixo: encerrar a tentativa por 8D e preservar o manifesto antigo e seu registro; antes de nova 8A/8B, exigir que Felippe aprove o arquivamento privado do original com SHA conferido, sem sobrescrita, e a liberação do nome. Não apagar nem renomear por conta própria. Novo `discover`, nova revisão e aprovação do novo SHA; só então reconsiderar **o único** dump. Se um dump já começou, esta regra não autoriza repetir a cópia: reconciliar a tentativa e parar.

### 7B.2 — Vincular as leituras à janela e dimensionar

**Mac — gerar SQL somente em memória.** Em cada chamada, vincular os bytes e a ordem do manifesto ao SHA, site e banco aprovados. `plan` explica os caminhos; `estimate` mede a seleção e recusa colisões; `dump` repete as guardas no snapshot antes do DDL ou de qualquer linha de conteúdo. N e O seguem só o ID SES de M, com igualdade binária. O UUID local de E não estabelece vínculo SES. Se qualquer chave de M/E casar com S pela collation do índice, parar: nunca exportar linhas de S. O grupo S permanece no fluxo com zero para não mudar os formatos. Colisão entre M/E ou vínculo de N/O com M apenas pela collation, sem igualdade em bytes, também impede o dump.

```bash
# Fixar uma vez pelo inventário do schema. A migração 20260721120000 não cria o _idx se já
# existir o índice equivalente. Não criar/renomear índice nem retirar o FORCE INDEX para prosseguir.
readonly BATCH_SITE_INDEX7="${BATCH_SITE_INDEX7-NewsletterBatch_siteId}"
SQL7=''; IFS= read -r -d '' SQL7 <<'PY' || [[ $? == 1 && -n $SQL7 ]]
import hashlib,json,re,sys
from pathlib import Path
mode,path,pin,site,db,uuid,ver,vendor,plugin,cap,pkt,rowcap,batch_ix=sys.argv[1:]
def need(ok):
    if not ok: raise SystemExit(1)
def valid(p,s): return re.fullmatch(p,s,re.ASCII) is not None
raw=Path(path).read_bytes(); need(0<len(raw)<=1048576 and valid('[0-9a-f]{64}',pin) and hashlib.sha256(raw).hexdigest()==pin)
m=json.loads(raw); need(m['version']==1 and (m['siteId'],m['databaseName'],m['serverUuid'])==(site,db,uuid))
hs=[c['campaignSha256'] for c in m['campaigns']]; need(3<=len(hs)<=100 and len(hs)==len(set(hs)) and all(valid('[0-9a-f]{64}',h) for h in hs))
need(valid('[A-Za-z0-9._-]{1,191}',site) and valid('[A-Za-z0-9_-]{1,64}',db) and valid('[0-9A-Fa-f]{8}(-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}',uuid))
need(valid(r'8\.(0|4)\.[0-9]+([-+][A-Za-z0-9._+-]+)?',ver) and valid('MySQL [A-Za-z0-9 .()+_-]+',vendor) and valid('[a-z0-9_]+',plugin))
need(mode in ('packet','plan','estimate','dump') and valid('[0-9]{1,15}',cap) and (mode!='dump' or int(cap)>0))
need(valid('[0-9]{4,8}',pkt) and 4096<=int(pkt)<=16777216 and int(pkt)%1024==0 and valid('[0-9]{1,7}',rowcap))
T='NewsletterBatch NewsletterMessages NewsletterErrors NewsletterNotifications NewsletterNotificationOrphan SystemMails'.split()
F=[v.split() for v in ('id siteId fromEmail contents batchId created','id messageId toEmail newsletterBatchId created formatedContents recipientData','id toEmail error created newsletterBatchId messageId formatedContents recipientData','id type notificationId messageId rawEvent timestamp created','id notificationId messageId type timestamp rawEvent reason created reconciledAt','id messageId fromEmail toEmail subject contents created updated status')]
need(batch_ix in ('NewsletterBatch_siteId','NewsletterBatch_siteId_idx'))
ix=[batch_ix,'NewsletterMessages_newsletterBatchId_fkey','NewsletterErrors_newsletterBatchId_fkey','NewsletterNotifications_messageId_fkey','idx_newsletter_notification_orphans_message_reconciled_created','SystemMails_messageId_key']
nplan=0
def sql(s):
    global nplan
    if s.startswith('EXPLAIN '): nplan+=1
    print(s+';')
def guard(expr): # JSON inválido é erro no Oracle MySQL; não depender de divisão por zero, warning ou coluna truncada.
    sql("SET @ok=JSON_EXTRACT(IF(COALESCE(("+expr+"),0),'1','!'),'$')")
def source(i,a,index=None): return f'`{T[i]}` {a} FORCE INDEX (`{index or ix[i]}`)'
def join(i,a,l,r,index=None): return f' STRAIGHT_JOIN {source(i,a,index)} ON {l}={r}'
b=source(0,'b'); siteeq=f"b.siteId='{site}'"; base=f"{siteeq} AND BINARY b.siteId=BINARY '{site}'"
def stmt(proj,src,pred): return f'SELECT {proj} FROM {src} WHERE {pred}'
def probe(proj,src,pred,into=None):
    s=stmt(proj,src,pred)
    if mode=='plan': sql('EXPLAIN FORMAT=TRADITIONAL '+s)
    else: sql(s+' INTO '+into)
def check_empty(src,pred):
    probe('COUNT(*)',src,pred,'@bad'); guard('@bad=0') if mode!='plan' else None
sql("SET NAMES utf8mb4"); sql("SET SESSION time_zone='+00:00'")
sql("SET SESSION optimizer_switch='block_nested_loop=off,batched_key_access=off,subquery_to_derived=off'"); sql('SET SESSION sql_buffer_result=0, big_tables=0, max_join_size=10000000')
sql('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ'); sql('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY')
identity=f"BINARY VERSION()=BINARY '{ver}' AND BINARY @@version_comment=BINARY '{vendor}' AND BINARY DATABASE()=BINARY '{db}' AND LOWER(@@server_uuid)=LOWER('{uuid}') AND @@port=3306 AND BINARY CURRENT_USER()=BINARY 'root@localhost' AND @@global.log_raw=0 AND @@global.mandatory_roles='' AND @@lower_case_table_names=0 AND @@session.sql_quote_show_create=1 AND FIND_IN_SET('ANSI_QUOTES',@@session.sql_mode)=0 AND (SELECT plugin FROM mysql.user WHERE User='root' AND Host='localhost')='{plugin}'"
guard(identity)
if mode=='packet':
    sql('SELECT @@session.max_allowed_packet'); sql('COMMIT'); sys.exit(0)
guard(f'@@session.max_allowed_packet>={pkt}')
sql("SET @msg_coll=(SELECT COLLATION_NAME FROM information_schema.columns WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='NewsletterMessages' AND COLUMN_NAME='messageId'), @fk_coll=(SELECT COLLATION_NAME FROM information_schema.columns WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='NewsletterBatch' AND COLUMN_NAME='id')")
for i,t in enumerate(T):
    schema=f"TABLE_SCHEMA=DATABASE() AND TABLE_NAME='{t}' AND BINARY TABLE_SCHEMA=BINARY DATABASE() AND BINARY TABLE_NAME=BINARY '{t}'"
    if i==0:  # no plan, estimate e dump: nome sozinho não prova equivalência
        guard(f"(SELECT COUNT(*)=1 AND SUM(SEQ_IN_INDEX=1 AND BINARY COLUMN_NAME=BINARY 'siteId' AND SUB_PART IS NULL AND NON_UNIQUE=1 AND INDEX_TYPE='BTREE' AND COLLATION='A' AND IS_VISIBLE='YES')=1 FROM information_schema.statistics WHERE {schema} AND BINARY INDEX_NAME=BINARY '{batch_ix}')")
    guard(f"(SELECT COUNT(*) FROM information_schema.tables WHERE {schema} AND TABLE_TYPE='BASE TABLE' AND ENGINE='InnoDB')=1")
    names=','.join(repr(x) for x in F[i]); n=len(F[i])
    guard(f"(SELECT COUNT(*)={n} AND SUM(BINARY COLUMN_NAME IN ({names}) AND GENERATION_EXPRESSION='' AND EXTRA NOT LIKE '%GENERATED COLUMN%' AND EXTRA NOT LIKE '%INVISIBLE%' AND EXTRA NOT LIKE '%VIRTUAL GENERATED%' AND EXTRA NOT LIKE '%STORED GENERATED%')={n} FROM information_schema.columns WHERE {schema})")
    guard(f"(SELECT COUNT(*) FROM information_schema.columns WHERE {schema} AND CHARACTER_SET_NAME IS NOT NULL AND CHARACTER_SET_NAME<>'utf8mb4')=0")
    for key,coll in ([('id','@fk_coll')] if i==0 else [('messageId','@msg_coll')]+([('newsletterBatchId','@fk_coll')] if i in (1,2) else [])):
        guard(f"(SELECT COUNT(*) FROM information_schema.columns WHERE {schema} AND COLUMN_NAME='{key}' AND COLLATION_NAME={coll} AND IS_NULLABLE='NO')=1")
    # Uma UNIQUE composta, prefixada ou não-única não prova dono único da chave.
    for name,key in [('PRIMARY','id')]+([(t+'_messageId_key','messageId')] if i in (1,2,5) else []):
        guard(f"(SELECT COUNT(*)=1 AND SUM(SEQ_IN_INDEX=1 AND NON_UNIQUE=0 AND SUB_PART IS NULL AND BINARY COLUMN_NAME=BINARY '{key}')=1 FROM information_schema.statistics WHERE {schema} AND INDEX_NAME='{name}')")
    sql(f'SET @n{i}=0, @w{i}=0')
probe('COUNT(*)',b,siteeq,'@sites')
if mode!='plan': guard(f'@sites*{len(hs)}<=1000000')  # SHA2 é residual: limitar também a releitura do índice do site.
paths={}
for h in hs:
    scope=base+f" AND BINARY SHA2(b.batchId,256)=BINARY '{h}'"
    paths[h]=[[(b,scope,'b')],[],[],[],[],[]]
    for i in (1,2):
        x=join(i,'x','x.newsletterBatchId','b.id'); exact='BINARY x.newsletterBatchId=BINARY b.id'
        check_empty(b+x,scope+' AND NOT ('+exact+')'); pred=scope+' AND '+exact
        check_empty(b+x,pred+' AND OCTET_LENGTH(TRIM(x.messageId))=0'); paths[h][i].append((b+x,pred,'x'))
        # Índice UNIQUE por messageId nos dois lados: uma chave na outra classe já é ambígua, seja qual for o pai.
        other=3-i; cross=join(other,'z','z.messageId','x.messageId',T[other]+'_messageId_key')
        check_empty(b+x+cross,pred)
        # A igualdade pela collation do índice já é uma colisão, inclusive para E.
        check_empty(b+x+join(5,'z','z.messageId','x.messageId'),pred)
        for j in ((3,4) if i==1 else ()):
            y=join(j,'y','y.messageId','x.messageId'); same='BINARY y.messageId=BINARY x.messageId'
            check_empty(b+x+y,pred+' AND NOT ('+same+')'); paths[h][j].append((b+x+y,pred+' AND '+same,'y'))
    for i,branches in enumerate(paths[h]):
        for src,p,a in branches:
            cols=[f'{a}.`{c}`' for c in F[i]]
            weight='512+'+'+'.join(f'COALESCE(OCTET_LENGTH(CAST({c} AS BINARY)),0)+4' for c in cols)
            probe(f'COUNT(*),COALESCE(SUM({weight}),0),COALESCE(MAX({weight}),0)',src,p,'@n,@w,@peak')
            if mode!='plan':
                sql(f'SET @n{i}=@n{i}+@n, @w{i}=@w{i}+@w'); guard(f'2*@peak+1024<{pkt}')  # inclui hex, prefixos, nomes e framing
                if i==0: guard('@n>0')
    if mode!='plan': guard('+'.join(f'@n{i}' for i in range(6))+'<=1000000')
total='+'.join(f'@w{i}' for i in range(6))
if mode=='estimate':
    for i,t in enumerate(T): sql(f"SELECT '{t}',@n{i},@w{i}")
elif mode=='dump':
    guard(total+'<='+cap); guard('+'.join(f'@n{i}' for i in range(6))+'<='+rowcap); sql("SELECT 'BEGIN7B'")
    for t in T: sql(f'SHOW CREATE TABLE `{t}`')
if mode in ('plan','dump'):
    for h in hs:
        for i,branches in enumerate(paths[h]):
            tag=f"'{h}','{T[i]}'"; counts=[stmt('COUNT(*)',s,p) for s,p,_ in branches]
            if mode=='plan':
                for q in counts: sql('EXPLAIN FORMAT=TRADITIONAL '+q)
            elif i==5: sql("SELECT 'C',"+tag+',0')  # sem consulta de conteúdo a SystemMails
            else: sql(counts[0].replace('SELECT ',"SELECT 'C',"+tag+',',1))
            for s,p,a in branches:
                vals=','.join(f"IFNULL(HEX(CAST({a}.`{c}` AS BINARY)),'-')" for c in F[i]); q=stmt("'R',"+tag+','+vals,s,p)
                sql(('EXPLAIN FORMAT=TRADITIONAL ' if mode=='plan' else '')+q)
guard(identity); sql('COMMIT')
if mode=='dump': sql("SELECT 'END7B'")
if mode=='plan': sql(f"SELECT 'PLAN7B',{nplan}")
PY
```

**Rota fixa.** Transcrever `CID`, `W`, `CORTE` (epoch UTC) e `FILE_ID` (`dev:ino:uid:gid:modo:nlink` de `af_stat`) do recibo novo do DBA, não de uma busca por container. Confirmar `admin_state=owned`, `timed_step load_once`, `check_task`, opções e `q` de §3 nessa janela, sem disparo do watchdog. Os demais pins vêm do inventário independente. O stdin SSH só leva SQL gerado no Mac, direto à tarefa; stderr separado, sem captura. Não instalar script no N02.

```bash
for k in NODE SID SERVICE TASK IMAGE IMAGE_ID REPO_DIGEST CID W CORTE FILE_ID MYSQL_BIN SOCK SCHEMA UUID MYSQL_VERSION MYSQL_VENDOR ADMIN_PLUGIN; do
  [[ -n ${!k} ]]
done
REMOTE=''; IFS= read -r -d '' REMOTE <<'N02_BASH' || [[ $? == 1 && -n $REMOTE ]]
set +x; set -euo pipefail; umask 077; ulimit -c 0
unset HISTFILE; export LC_ALL=C
[[ $# == 22 ]]; mode=$1; before=$2; budget=$3; pkt=$4; shift 4
for k in NODE SID SERVICE TASK IMAGE IMAGE_ID REPO_DIGEST CID W CORTE FILE_ID MYSQL_BIN SOCK SCHEMA UUID MYSQL_VERSION MYSQL_VENDOR ADMIN_PLUGIN; do printf -v "$k" %s "$1"; shift; done
[[ $(id -u) == 0 && $SERVICE =~ ^[a-zA-Z0-9._-]+$ && -n $SID ]]  # par SERVICE/SID do inventário independente
[[ $CID =~ ^[0-9a-f]{64}$ && $W =~ ^/run/nucleo-dba\.([[:alnum:]]{8})$ ]]; suffix=${W##*.}
[[ $CORTE =~ ^[1-9][0-9]{0,9}$ && $FILE_ID =~ ^[0-9]+:[0-9]+:0:0:600:1$ ]]
[[ $SCHEMA =~ ^[A-Za-z0-9_-]{1,64}$ && $UUID =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]]
vendor_re='^MySQL [A-Za-z0-9 .()+_-]+$'
[[ $MYSQL_VERSION =~ ^8\.(0|4)\.[0-9]+([-+][A-Za-z0-9._+-]+)?$ && $MYSQL_VENDOR =~ $vendor_re && $ADMIN_PLUGIN =~ ^[a-z0-9_]+$ ]]
[[ $before =~ ^[1-9][0-9]{0,9}$ && $budget =~ ^[1-9][0-9]{0,4}$ && $mode =~ ^(packet|plan|estimate|dump)$ ]]
[[ $pkt =~ ^[1-9][0-9]{3,7}$ ]] && (( pkt >= 4096 && pkt <= 16777216 && pkt%1024 == 0 )) || exit 1
# Host SSH pinado, argumentos válidos, nenhum cliente iniciado. Conferir antes de tocar W:
# o watchdog pode ter fechado a janela enquanto o SSH conectava.
pre_time() {
  local now; now=$(/usr/bin/date -u +%s) || exit 1; [[ $now =~ ^[1-9][0-9]{0,9}$ ]] || exit 1
  if (( now >= before || now+5 >= CORTE )); then
    if [[ $mode == dump ]]; then printf '7B/1 REFUSED\n'; exit 78; fi; exit 1
  fi
}
pre_time
[[ $SOCK == /* && $MYSQL_BIN == /* && -d $W && ! -L $W ]]
exec 7<"$W/lock"; flock -n -x 7
[[ /proc/self/fd/7 -ef $W/lock ]]; mapfile -t pin <"$W/CID"
[[ ${#pin[@]} == 5 && ${pin[0]} == "$CID" && ${pin[1]} == "$TASK" && ${pin[2]} == "$SID" && ${pin[3]} == "$NODE" ]]
D=(/usr/bin/docker --host=unix:///var/run/docker.sock)
X=("${D[@]}" exec --user=0:0 "$CID" /usr/bin/env -i LC_ALL=C PATH=/usr/bin:/bin HOME=/nonexistent MYSQL_HISTFILE=/dev/null MYSQL_TEST_LOGIN_FILE=/nonexistent/.mylogin.cnf /bin/sh -c 'ulimit -c 0 && exec "$@"' sh)
cnf=/dev/shm/retention-admin.$suffix/admin.cnf
check() {
  [[ -d $W && /proc/self/fd/7 -ef $W/lock ]]
  systemctl is-active --quiet "nucleo-dba-clean-$suffix.timer"
  [[ $("${D[@]}" info -f '{{.Swarm.NodeID}} {{.Swarm.ControlAvailable}}') == "$NODE true" ]]
  [[ $("${D[@]}" service inspect -f '{{.ID}} {{.Spec.TaskTemplate.ContainerSpec.Image}}' "$SERVICE") == "$SID $IMAGE" ]]
  [[ $("${D[@]}" service ps --no-trunc --filter desired-state=running --format '{{.ID}}' "$SID") == "$TASK" ]]
  [[ $("${D[@]}" ps -q --no-trunc --filter "label=com.docker.swarm.service.id=$SID") == "$CID" ]]
  [[ $("${D[@]}" inspect -f '{{.State.Running}} {{index .Config.Labels "com.docker.swarm.service.name"}} {{index .Config.Labels "com.docker.swarm.task.id"}} {{.Config.Image}} {{.Image}}' "$CID") == "true $SERVICE $TASK $IMAGE $IMAGE_ID" ]]
  [[ $("${D[@]}" image inspect -f '{{.Id}}' "$IMAGE") == "$IMAGE_ID" ]]
  [[ $("${D[@]}" image inspect -f '{{len .RepoDigests}} {{range .RepoDigests}}{{.}}{{end}}' "$IMAGE_ID") == "1 $REPO_DIGEST" ]]
  "${X[@]}" /usr/bin/test ! -e /nonexistent
  "${X[@]}" /usr/bin/test ! -L "$cnf"; "${X[@]}" /usr/bin/test -f "$cnf"; "${X[@]}" /usr/bin/test -s "$cnf"
  [[ $("${X[@]}" stat -c '%d:%i:%u:%g:%a:%h' "$cnf") == "$FILE_ID" ]]
}
check
v=$("${X[@]}" /usr/bin/timeout --version); [[ $v == 'timeout (GNU coreutils)'* ]]
# Só este exec herda stdin SSH. Os checks sem -i não consomem SQL. Não usar --raw, -e, --force nem reconexão.
XI=("${D[@]}" exec -i --user=0:0 "$CID" /usr/bin/env -i LC_ALL=C PATH=/usr/bin:/bin HOME=/nonexistent MYSQL_HISTFILE=/dev/null MYSQL_TEST_LOGIN_FILE=/nonexistent/.mylogin.cnf)
opts=("--defaults-file=$cnf" --protocol=SOCKET "--socket=$SOCK" --user=root "--database=$SCHEMA" --default-character-set=utf8mb4 --batch --quick --skip-column-names --skip-reconnect --skip-force "--max-allowed-packet=$pkt")
pre_time
# Código estático; sem substituição de comando/here-doc no host N02 para construir/transportar SQL.
supervise='ulimit -c 0; before=$1; cut=$2; budget=$3; final=$4; mode=$5; shift 5
now=$(/usr/bin/date -u +%s); case $now in ""|*[!0-9]*) exit 70;; esac
left=$((cut-now-5)); soft=$((budget-2)); if [ "$left" -gt "$soft" ]; then left=$soft; fi
if [ "$now" -ge "$before" ] || [ "$left" -le 0 ]; then
  if [ "$mode" = dump ]; then printf "7B/1 REFUSED\n"; exit 78; fi; exit 1
fi
exec /usr/bin/timeout --kill-after=2s "${left}s" /bin/sh -eu -c "$final" sh "$before" "$cut" "$left" "$mode" "$@"'
final='before=$1; cut=$2; left=$3; mode=$4; shift 4
now=$(/usr/bin/date -u +%s); case $now in ""|*[!0-9]*) exit 70;; esac
if [ "$now" -ge "$before" ] || [ "$((now+left+2))" -ge "$cut" ]; then
  if [ "$mode" = dump ]; then printf "7B/1 REFUSED\n"; exit 78; fi; exit 1
fi
if [ "$mode" = dump ]; then printf "7B/1 STREAM\n"; fi; exec "$@"'
host_now=$(date -u +%s); wait_s=$(( CORTE-host_now ))
if (( wait_s<=0 )); then if [[ $mode == dump ]]; then printf '7B/1 REFUSED\n'; exit 78; fi; exit 1; fi
/usr/bin/timeout --kill-after=2s "${wait_s}s" "${XI[@]}" /bin/sh -eu -c "$supervise" sh \
  "$before" "$CORTE" "$budget" "$final" "$mode" "$MYSQL_BIN" "${opts[@]}"
[[ $(date -u +%s) -lt $CORTE ]]; check  # pós-cliente nunca emite REFUSED, nem após END7B
N02_BASH
remote() (
  set +e; set -o pipefail; local mode=$1 before=$CORTE budget=$PREP7_SEC cap=0 sql cmd; local -a rc
  if [[ $mode == dump ]]; then before=${DUMP_BEFORE:?}; budget=$DUMP7_SEC; cap=${SCOPE_MAX:?}; fi
  # Validar e finalizar a geração no Mac ANTES de invocar SSH; builtin printf, sem exec/ARG_MAX do SQL.
  sql=$(python3 -I -c "$SQL7" "$mode" "$RUN/manifesto.json" "$MANIFEST_SHA" "$NUCLEO_SITE_ID" "$SCHEMA" "$UUID" "$MYSQL_VERSION" "$MYSQL_VENDOR" "$ADMIN_PLUGIN" "$cap" "${PACKET7:?}" "${ROW_MAX:-0}" "$BATCH_SITE_INDEX7" 2>/dev/null) || return 1
  # argv remoto só com programa fixo e metadados não secretos; shlex.quote para o shell de login SSH.
  cmd=$(python3 -I -c 'import shlex,sys; print("sudo -n /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C /bin/bash --noprofile --norc -c "+" ".join(map(shlex.quote,sys.argv[1:])))' \
    "$REMOTE" bash "$mode" "$before" "$budget" "$PACKET7" "$NODE" "$SID" "$SERVICE" "$TASK" "$IMAGE" "$IMAGE_ID" "$REPO_DIGEST" "$CID" "$W" "$CORTE" "$FILE_ID" "$MYSQL_BIN" "$SOCK" "$SCHEMA" "$UUID" "$MYSQL_VERSION" "$MYSQL_VENDOR" "$ADMIN_PLUGIN") || return 1
  builtin printf '%s\n' "$sql" | "${SSH[@]}" "$N02" "$cmd" 2>/dev/null
  rc=("${PIPESTATUS[@]}"); (( rc[1]==0 )) || return "${rc[1]}"  # 78 do SSH prevalece sobre SIGPIPE; filtro exige REFUSED + EOF.
  (( rc[0]==0 )) || return 1
)
# EXPLAIN tradicional (12 campos); não persistir planos/refs/constantes. Sem scan, spool, hash join ou filesort.
# Ambos os clientes têm limite explícito de 16 MiB para a leitura escalar inicial; sem depender do default.
# VM_SERVER_PACKET vem do inventário da VM limpa em 7B.1. Usar o menor dos quatro limites em bytes.
PACKET7=16777216; SOURCE_SERVER_PACKET=$(remote packet) || exit 1
for lim in "$SOURCE_SERVER_PACKET" "${VM_SERVER_PACKET:?}"; do
  [[ $lim =~ ^[1-9][0-9]{3,9}$ ]] && (( lim >= 4096 && lim%1024 == 0 )) || exit 1
  if (( lim < PACKET7 )); then PACKET7=$lim; fi
done
readonly PACKET7  # registrar no Mac e entregar à VM por registro privado independente
remote plan | python3 -I -c 'import sys
n=0; done=False
for line in sys.stdin.buffer:
 f=line.rstrip(b"\n").split(b"\t")
 if done: sys.exit(1)
 if f==[b"PLAN7B",str(n).encode()] and n: done=True; continue
 if f[2:3]==[b"b"]: n+=1
 if len(f)!=12 or f[1]!=b"SIMPLE" or f[2] not in (b"b",b"x",b"y",b"z") or f[4] not in (b"const",b"eq_ref",b"ref",b"range") or f[6] in (b"NULL",b"") or not f[9].isdigit() or int(f[9])>1000000 or set(f[11].split(b"; "))-{b"NULL",b"",b"Using where",b"Using index",b"Using index condition"}: sys.exit(1)
if not done: sys.exit(1)' || exit 1
(set -C; remote estimate > "$RUN/alocacao.tsv") || exit 1
```

**Gate de espaço, antes de `remote dump`.** O peso é a soma dos comprimentos em bytes dos campos da seleção, mais 512 bytes por linha e quatro por campo; não usar a alocação total do banco. `3×peso+1 GiB` é **piso**, não prova de capacidade. A seleção do dump deve respeitar tanto o peso quanto a quantidade de linhas dimensionados. DDL, índices e configuração ficam estáveis durante a janela. Mantêm-se o orçamento DBA de tempo/undo e as proibições de spool/log; a exceção de swap é só a da 7B.1.

**Memória de cálculo privada (Mac/VM, antes do dump).** A partir de `alocacao.tsv`, usar `N` total de linhas e `W` peso total como envelope: o snapshot pode redistribuir linhas entre tabelas, portanto usar o pior DDL/índice das seis, ou provar limites equivalentes por tabela. Guardar DDL e índices revisados, `@@innodb_page_size`, formato de linha, unidade de extensão/crescimento, versão, configuração e plano da consulta exata de 7B.4. Preparar `plano-paginas.tsv` com uma linha `rubrica<TAB>páginas` para cada rubrica abaixo, em páginas físicas da VM, **crescimento adicional máximo** além do baseline limpo. Não contar espaço livre de um arquivo como se fosse livre no tmpfs.

- `dados`: para o clustered index, orçar folhas, níveis internos, páginas de overflow de TEXT/LONGTEXT, diretórios e arredondamento por extensão/arquivo. Começar com até uma folha por registro, mais páginas internas e arredondamento; para cada campo externalizável, incluir `ceil(bytes/carga_útil_por_página)` (se usar só W, somar uma página de arredondamento por campo por linha). Não usar `W/page_size` como número de páginas físicas.
- `indices`: para **cada** índice secundário/UNIQUE da definição efetiva, incluir entrada da chave mais a PK, splits, folhas e níveis internos. Um envelope pessimista é uma folha por entrada e até uma página interna por folha, além das raízes, extensões reservadas e alocação mínima das seis tabelas. Registrar contagem de índices e páginas separadamente; não orçar só os índices de junção.
- `undo_redo`: dimensionar para **um único COMMIT de N inserts**, não um commit por linha. Somar teto de undo por inserção/chave no DDL e versão fixados, cabeçalhos, crescimento por extensão, redo/doublewrite e dicionário. `innodb_max_undo_log_size` é gatilho de truncamento, não limite rígido. `temporarios`: somar temporários globais e de sessão, DDL, arquivos de sort e mmap; `tmp_table_size` isolado não limita o conjunto.
- `cobertura`: no plano revisado da VM, enumerar cada CTE materializada, join, agrupamento por PK, DISTINCT e ordenação. Para cada intermediário anotar cardinalidade máxima, largura máxima (PK binária, SHA, posições, contadores e overhead reais), índices e cópias/sort runs simultâneos. Arredondar em páginas/extensões e somar; incluir spill mesmo com a VM sem swap. `reserva`: arquivos de controle e demais crescimentos simultâneos; RAM de processo/cache **fora** do tmpfs entra separadamente em `VM_PROCESS_RAM`.

Para cada parcela, guardar os fatores, unidades e a origem do teto (layout/limite efetivo da versão), e confrontar com a ocupação máxima em ensaio sintético **na VM isolada do Mac**, mesmo DDL, índices, parâmetros, transação e consulta de cobertura. Uma medição média, um valor escolhido pelo operador ou só um ensaio menor não demonstram teto. A reserva deve cobrir o pior caso no envelope aceito, inclusive espaço já usado por outros arquivos do tmpfs exclusivo. Se não for possível justificar qualquer parcela ou caminho, **não autorizar o dump**. Estes cálculos e seu aceite não mudam o recibo da 8C.

```bash
: "${VM_PARENT:?}" "${CIPHER_MAX:?}" "${VM_DATA:?}" "${VM_RAM:?}" "${VM_DISK:?}" "${HOST_KEEP:?}" "${RAM_KEEP:?}"
: "${VM_PAGE:?}" "${VM_FREE:?}" "${VM_AVAIL_RAM:?}" "${VM_PROCESS_RAM:?}"
# Inodes, não páginas: anexar à memória de cálculo os tetos de NOVOS objetos simultâneos,
# além do baseline limpo da VM exclusiva. Os já abertos/ocupados não fazem parte de VM_IFREE.
# 6 .ibd (um por tabela, inclusive S vazia) + 1 diretório do schema. Nas parcelas abaixo:
# undo e redo: adicionais, rotação e coexistência do novo com o antigo; temporários: globais,
# de sessão e de DDL; trabalho: sort/spill da cobertura, mmap, arquivos de controle e subdiretórios.
# Justificar cada teto pela configuração e plano aprovados, inclusive arquivos apagados ainda
# abertos e qualquer zero. Sem teto demonstrado, parar; não trocar bytes por uma média de inodes.
VM_INODE_NEED=$(python3 -I -c 'import re,sys
v=sys.argv[1:]
if len(v)!=5 or not all(re.fullmatch(r"0|[1-9][0-9]{0,14}",x) for x in v): sys.exit("Orçamento de inodes inválido")
free,undo,redo,temp,work=map(int,v); base=6+1+undo+redo+temp+work
need=base+max(16,(base+3)//4)  # margem adicional: pelo menos 16 inodes e 25%, arredondados para cima
if free<need: sys.exit("Inodes insuficientes na montagem da VM; sem dump")
print(need)' "${VM_IFREE:?medição da VM em 7B.1}" "${I_UNDO:?}" "${I_REDO:?}" "${I_TEMP:?}" "${I_TRABALHO:?}") || exit 1
readonly VM_INODE_NEED  # entregar este mínimo e o caminho GLOBAL_TEMP7 por registro privado independente à VM
ROW_MAX=$(awk -F '\t' '{n+=$2} END{printf "%.0f\n",n}' "$RUN/alocacao.tsv"); readonly ROW_MAX
SCOPE_MAX=$(python3 -I - "$RUN" "$VM_PARENT" "$CIPHER_MAX" "$VM_DATA" "$VM_RAM" "$VM_DISK" "$HOST_KEEP" "$RAM_KEEP" "$VM_PAGE" "$VM_FREE" "$VM_AVAIL_RAM" "$VM_PROCESS_RAM" "$ROW_MAX" "${TABLES[@]}" <<'PY'
import os,re,subprocess,sys
from pathlib import Path
run,vm=sys.argv[1:3]; budgets=sys.argv[3:14]; tables=sys.argv[14:]
if not all(re.fullmatch(r'[1-9][0-9]*',x) for x in budgets): sys.exit('Orçamento inválido')
cipher,data,ram,disk,keep,rkeep,page,vmfree,available,process,n=map(int,budgets)
rows=[x.split('\t') for x in (Path(run)/'alocacao.tsv').read_text('ascii').splitlines()]
if [r[0] for r in rows]!=tables or not all(len(r)==3 and all(re.fullmatch(r'[0-9]+',s) for s in r[1:]) for r in rows): sys.exit('Estimativa incompleta')
weight=sum(int(r[2]) for r in rows); gib=1<<30
items=[x.split('\t') for x in (Path(run)/'plano-paginas.tsv').read_text('ascii').splitlines()]
if [x[0] for x in items]!=['dados','indices','undo_redo','temporarios','cobertura','reserva'] or not all(len(x)==2 and re.fullmatch('[1-9][0-9]*',x[1]) for x in items): sys.exit('Falta teto por rubrica')
if page not in (4096,8192,16384,32768,65536) or n!=sum(int(x[1]) for x in rows) or not 0<n<=1000000: sys.exit('Envelope divergente')
bound=page*sum(int(x[1]) for x in items); need=max(3*weight+gib,bound)
if not 0<weight<10**15 or cipher<4*weight+gib or data<need or vmfree<data or available<data+process or ram<data+max(2*gib,process): sys.exit('Não cabe no tmpfs/RAM da VM; sem dump')
def free(path):
    fs=os.statvfs(path); return fs.f_frsize*fs.f_bavail
if min(free(run),free(vm))<cipher+disk+keep: sys.exit('Espaço insuficiente no Mac/UTM')
s=subprocess.check_output(['/usr/bin/vm_stat'],text=True); page=re.search(r'page size of ([0-9]+) bytes',s)
def vs(k):
    m=re.search(r'^'+re.escape(k)+r':\s*([0-9]+)\.$',s,re.M); return int(m[1]) if m else None
v=[vs(k) for k in ('Pages free','Pages purgeable','Pages inactive','Pages speculative','File-backed pages')]
if not page or None in v: sys.exit('vm_stat incompleto; não iniciar o dump')
livre,purg,inat,espec,arq=v
if int(page[1])*(livre+purg+min(arq,inat+espec))<ram+rkeep: sys.exit('RAM livre insuficiente no Mac')
print('escopo_bytes=%d teto_cifra=%d tmpfs_vm=%d ram_vm=%d disco_vm=%d'%(weight,cipher,data,ram,disk),file=sys.stderr)
print(weight)
PY
) || exit 1
readonly SCOPE_MAX
```

### 7B.3 — Uma leitura, uma cifra, seis contagens do mesmo snapshot

O dump lógico usa o cliente `mysql` em uma conexão: `mysqldump --where` não fornece seis predicados distintos na mesma transação. Não fazer seis dumps, não criar views/tabelas no proxy e não exportar tabelas inteiras para depois filtrar no Mac. Só a projeção escopada da 7B.2 cruza o SSH. `C` é a contagem de origem na mesma transação das linhas `R`; o Mac exige ordem, quantidade, vínculos e rodapé após `COMMIT`. Uma quebra do fluxo não vira backup. O DDL é das seis tabelas, **os dados não**. O filtro só emite SQL para o pipe de gzip → age, nunca em disco, console ou relatório. Os TSV privados contêm contagens e compromissos, não chaves de linha ou conteúdo. O recibo compacto da 8C permanece no formato aprovado.

```bash
COUNT_FILTER=''; IFS= read -r -d '' COUNT_FILTER <<'PY' || [[ $? == 1 && -n $COUNT_FILTER ]]
import hashlib,json,os,re,sys
from pathlib import Path
pkt=int(sys.argv[3]); T=[t.encode('ascii') for t in sys.argv[4:]]
F=[v.encode().split() for v in ('id siteId fromEmail contents batchId created','id messageId toEmail newsletterBatchId created formatedContents recipientData','id toEmail error created newsletterBatchId messageId formatedContents recipientData','id type notificationId messageId rawEvent timestamp created','id notificationId messageId type timestamp rawEvent reason created reconciledAt','id messageId fromEmail toEmail subject contents created updated status')]
def need(ok):
    if not ok: raise ValueError()
def line(cap=None):
    cap=min(pkt-1,cap if cap is not None else pkt-1)
    b=sys.stdin.buffer.readline(cap+1); need(0<len(b)<=cap and b.endswith(b'\n')); return b[:-1]
out=sys.stdout.buffer.write
try:
    raw=Path(sys.argv[1]).read_bytes(); need(hashlib.sha256(raw).hexdigest()==sys.argv[2]); m=json.loads(raw)
    hs=[c['campaignSha256'].encode('ascii') for c in m['campaigns']]; site=m['siteId'].encode()
    need(3<=len(hs)<=100 and len(set(hs))==len(hs) and all(re.fullmatch(b'[0-9a-f]{64}',h) for h in hs))
    need(T==b'NewsletterBatch NewsletterMessages NewsletterErrors NewsletterNotifications NewsletterNotificationOrphan SystemMails'.split())
    header=line(64)
    if header==b'7B/1 REFUSED' and sys.stdin.buffer.read(1)==b'': sys.exit(79)
    need(header==b'7B/1 STREAM' and line(64)==b'BEGIN7B')
    out(b"SET NAMES utf8mb4;\nSET SESSION time_zone='+00:00';\nSET SESSION sql_mode='STRICT_ALL_TABLES,NO_ENGINE_SUBSTITUTION';\n")
    for t,cols in zip(T,F):
        name,enc=line(1<<20).split(b'\t'); need(name==t)
        # SHOW CREATE no modo batch escapa LF. Não aceitar comentários, escapes ou opções de storage externos.
        ddl=enc.replace(b'\\n',b'\n'); need(ddl.startswith(b'CREATE TABLE `'+t+b'` (\n') and not re.search(rb"[^A-Za-z0-9_` (),='\n]|\b(?:SELECT|DATA DIRECTORY|INDEX DIRECTORY|TABLESPACE|PARTITION|CONNECTION|COMMENT|AS)\b",ddl,re.I))
        need(re.fullmatch(rb'\) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4(?: COLLATE=utf8mb4_[a-z0-9_]+)?',ddl.splitlines()[-1]))
        decl=re.findall(rb'^  `([a-zA-Z0-9_]+)` ',ddl,re.M); need(len(decl)==len(cols) and set(decl)==set(cols))
        need(len(ddl)+16<pkt); out(ddl+b';\n')
    counts=[0]*6; matrix=[]; out(b'START TRANSACTION;\n')
    for h in hs:
        v=[]; parents=set(); mids=set(); eids=set()
        for k,(t,cols) in enumerate(zip(T,F)):
            tag=[h,t]; c=line(512).split(b'\t'); need(c[:3]==[b'C',*tag] and len(c)==4 and re.fullmatch(b'0|[1-9][0-9]{0,6}',c[3]))
            n=int(c[3]); need((k!=0 or n>0) and (k!=5 or n==0) and sum(counts)+n<=1000000); counts[k]+=n; v.append(n)
            prefix=b'INSERT INTO `'+t+b'` (`'+b'`,`'.join(cols)+b'`) VALUES ('
            for _ in range(n):
                parts=line().split(b'\t'); need(parts[:3]==[b'R',*tag] and len(parts)==3+len(cols)); vals=parts[3:]; d=dict(zip(cols,vals))
                need(all(x==b'-' or (len(x)%2==0 and re.fullmatch(b'[0-9A-F]*',x)) for x in vals))
                if k==0:
                    need(bytes.fromhex(d[b'siteId'].decode())==site and hashlib.sha256(bytes.fromhex(d[b'batchId'].decode())).hexdigest().encode()==h)
                    need(d[b'id'] not in parents); parents.add(d[b'id'])
                elif k in (1,2):
                    mid=d[b'messageId']; need(d[b'newsletterBatchId'] in parents and mid not in mids and mid not in eids); (mids if k==1 else eids).add(mid)
                else: need(k in (3,4) and d[b'messageId'] in mids)
                # Hex preserva valores, inclusive aspas, bytes de controle, vazio e NULL distinto; não interpretar dados como SQL.
                ins=prefix+b','.join(b'NULL' if x==b'-' else b"X'"+x+b"'" for x in vals)+b');\n'; need(len(ins)+16<pkt); out(ins)
        matrix.append((h,v))
    need(line(64)==b'END7B' and sys.stdin.buffer.read(1)==b''); out(b'COMMIT;\n'); sys.stdout.buffer.flush()
    with os.fdopen(3,'wb') as totals, os.fdopen(5,'wb') as compact, os.fdopen(6,'wb') as six:
        for t,n in zip(T,counts): totals.write(t+b'\t'+str(n).encode()+b'\n')
        for h,v in matrix:
            fields=[h,*[str(n).encode() for n in v]]; six.write(b'\t'.join(fields)+b'\n'); compact.write(b'\t'.join(fields[:5])+b'\n')
except Exception: sys.exit(1)  # sem amostras/diagnóstico bruto; falha impede promoção da cifra
PY
# Só bytes já cifrados chegam a este gravador; criação exclusiva, teto e fsync.
CIPHER_SINK='import hashlib,json,os,sys
p,n=sys.argv[1:]; left=int(n); h=hashlib.sha256()
with open(p,"xb") as f:
 while True:
  b=sys.stdin.buffer.read(1<<20)
  if not b: break
  if len(b)>left: sys.exit(1)
  f.write(b); h.update(b); left-=len(b)
 f.flush(); os.fsync(f.fileno()); s=os.fstat(f.fileno())
 with open(p+".id","x",encoding="ascii") as receipt:
  json.dump([s.st_dev,s.st_ino,s.st_ctime_ns,s.st_size,h.hexdigest()],receipt); receipt.flush(); os.fsync(receipt.fileno())
 d=os.open(os.path.dirname(p),os.O_RDONLY|os.O_DIRECTORY); os.fsync(d); os.close(d)'
START=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
set -C
# Ponto de decisão 2: nenhuma leitura de payload, criação de .partial ou pipeline antes deste OK.
DUMP_BEFORE=$(prazo7b dump) || { printf 'Sem dump: pedir fechamento DBA, confirmar limpeza e voltar a 8B.\n' >&2; exit 1; }
set +e
remote dump | python3 -I -c "$COUNT_FILTER" "$RUN/manifesto.json" "$MANIFEST_SHA" "$PACKET7" "${TABLES[@]}" 5>"$RUN/campanhas-dump.tsv" 3>"$RUN/snapshot-counts.tsv" 6>"$RUN/cobertura-seis.tsv" 2>/dev/null |
  gzip -c 2>/dev/null | age -r "$RECIPIENT" 2>/dev/null | python3 -I -c "$CIPHER_SINK" "$PART" "$CIPHER_MAX" 2>/dev/null
rc=("${PIPESTATUS[@]}"); set -e  # primeira instrução: SSH/remoto, filtro, gzip, age, gravador
[[ ${#rc[@]} == 5 ]] || exit 1
printf 'PIPESTATUS (remoto filtro gzip age gravador): %s\n' "${rc[*]}" >&2  # console privado, inclusive se o disco encher
result=inconclusivo
if [[ ${rc[0]} == 78 && ${rc[1]} == 79 ]]; then result=recusa_pre_dump
elif [[ ${rc[*]} == '0 0 0 0 0' && -s $PART && -s $RUN/snapshot-counts.tsv ]]; then result=fluxo_completo; fi
# Recibo exclusivo, 0600; nenhum byte do fluxo ou stderr. Guardar o digest no registro privado da janela.
python3 -I - "$RUN" "$MANIFEST_SHA" "$CID" "$DUMP_BEFORE" "$START" "$result" "${rc[@]}" <<'PY'
import datetime,hashlib,json,os,sys
from pathlib import Path
run,manifest,cid,cut,start,result,*rc=sys.argv[1:]; p=Path(run); st=p.stat()
row=dict(resultado=result,PIPESTATUS=list(map(int,rc)),manifesto=manifest,cid=cid,corte=int(cut),
         inicio=start,fim=datetime.datetime.now(datetime.timezone.utc).isoformat(),diretorio=[st.st_dev,st.st_ino])
if result=='recusa_pre_dump' and rc[-1]=='0':
    # Fixar no recibo o metadado gravado pelo próprio sink, não adotar um .id posterior.
    identity=p/'snapshot.sql.gz.age.partial.id'
    import stat
    row['id_parcial_sha256']=None  # preservar os status mesmo se faltar a prova necessária ao descarte
    try:
        with os.fdopen(os.open(identity,os.O_NOFOLLOW|os.O_RDONLY|os.O_NONBLOCK),'rb') as f:
            s=os.fstat(f.fileno())
            if stat.S_ISREG(s.st_mode) and s.st_uid==os.getuid() and stat.S_IMODE(s.st_mode)==0o600 and s.st_nlink==1 and 0<s.st_size<=1024:
                x=f.read(1025)
                if len(x)==s.st_size: row['id_parcial_sha256']=hashlib.sha256(x).hexdigest()
    except OSError: pass  # nunca promover nem liberar unlink com id nulo
b=(json.dumps(row,sort_keys=True)+'\n').encode('ascii')
with (p/'resultado-pipeline.json').open('xb') as f: f.write(b); f.flush(); os.fsync(f.fileno())
d=os.open(p,os.O_RDONLY|os.O_DIRECTORY); os.fsync(d); os.close(d)
print('7B:',result,'PIPESTATUS:',*rc,'sha256_recibo:',hashlib.sha256(b).hexdigest())
PY
case $result in
  recusa_pre_dump) printf 'Sem dump; fechar a janela DBA. Não promover; seguir o descarte conferido abaixo.\n' >&2; exit 78 ;;
  inconclusivo) printf 'Parar: falha ou ACK incerto; fechar a janela DBA, preservar os artefatos e reconciliar.\n' >&2; exit 1 ;;
esac
END=$(date -u '+%Y-%m-%dT%H:%M:%SZ'); BYTES=$(stat -f '%z' "$PART"); HASH=$(shasum -a 256 < "$PART"); HASH=${HASH%% *}
[[ $HASH =~ ^[0-9a-f]{64}$ && ! -e $FINAL && ! -L $FINAL ]]
ln "$PART" "$FINAL"; rm -- "$PART"  # promoção exclusiva do mesmo inode, sem copiar
printf 'arquivo=%s\ninicio_utc=%s\nfim_utc=%s\nbytes=%s\nsha256=%s\n' "$FINAL" "$START" "$END" "$BYTES" "$HASH" > "$RUN/recibo-privado.txt"
cat "$RUN/snapshot-counts.tsv" >> "$RUN/recibo-privado.txt"
```

**Encerrar já a janela no N02**, também em interrupção. O DBA confirma término do processo de leitura/transação no CID original por observação privada sem texto SQL; corte do SSH/remoção do arquivo **não** prova que o processo saiu. Executar `admin_finish` e verificar ausências pelo recibo de §2 (inclusive `W`, FIFO, `admin.cnf`, diretório e watchdog de limpeza; recolher `Result` se disparou). Não remover por glob nem procurar credencial substituta; limpeza incerta bloqueia a fase. O ensaio UTM não precisa nem deve manter a rota DBA aberta.

**Somente na recusa pré-dump confirmada.** O status operacional `78` exige **duas provas**: o `78` do remoto e o `79` exclusivo do filtro ao receber `7B/1 REFUSED` + LF + EOF, sem payload. `STREAM` nunca pode voltar a `REFUSED`. Um `78` do Docker, de um cliente já iniciado ou sem cabeçalho, timeout (`124`/sinal), falha SSH, pipeline interrompido ou recibo não gravado não comprovam recusa. Se não for possível persistir o recibo, arquivar privadamente os cinco status observados e parar para reconciliação, sem descarte nem nova descoberta. Gzip e age podem gerar um arquivo cifrado mesmo sem receber SQL. Nunca promovê-lo nem abri-lo para inspeção. A guarda local `prazo7b dump` que falha **antes** do pipeline não produz `PIPESTATUS` do dump nem deve criar `.partial`.

Depois de comprovados **no CID pinado** o fim do processo/transação e o fechamento DBA acima, Felippe retoma no Mac com os pins do registro privado da mesma tentativa. Usar `RUN` exato, nunca “o mais recente”; `RECIBO_SHA` é o hash ali registrado e `DBA_CLEAN` o resultado conferido do fechamento, não um default. O bloco só descarta o `.partial` que o gravador terminou e identificou **nesta** tentativa. Outro status a jusante, recibo/inode ausente ou ambíguo, arquivo substituído, final já presente ou falha de fsync: preservar e reconciliar, sem retry. O recibo de recusa e o `.id` são metadados privados; ficam guardados, não são backups.

```bash
set +x; set -euo pipefail; umask 077
[[ ${DBA_CLEAN:?} == confirmado && ${RECIBO_SHA:?} =~ ^[0-9a-f]{64}$ ]]
python3 -I - "${RUN:?}" "$RECIBO_SHA" "${MANIFEST_SHA:?}" "${CID:?}" <<'PY'
import hashlib,json,os,stat,sys
from pathlib import Path
p=Path(sys.argv[1]); pin,manifest,cid=sys.argv[2:]; name='snapshot.sql.gz.age.partial'
def need(ok):
    if not ok: raise SystemExit('Descarte não confirmado; reconciliar sem repetir.')
need(p.is_absolute() and p.resolve(strict=True)==p)
d=os.open(p,os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW); s=os.fstat(d)
need(s.st_uid==os.getuid() and stat.S_IMODE(s.st_mode)==0o700)
def opened(n):
    f=os.fdopen(os.open(n,os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK,dir_fd=d),'rb'); st=os.fstat(f.fileno())
    need(stat.S_ISREG(st.st_mode) and st.st_uid==os.getuid() and stat.S_IMODE(st.st_mode)==0o600 and st.st_nlink==1); return f
def absent(n):
    try: os.stat(n,dir_fd=d,follow_symlinks=False)
    except FileNotFoundError: return True
    return False
with opened('resultado-pipeline.json') as f: b=f.read()
need(hashlib.sha256(b).hexdigest()==pin); row=json.loads(b)
need(row['resultado']=='recusa_pre_dump' and row['PIPESTATUS']==[78,79,0,0,0] and row['diretorio']==[s.st_dev,s.st_ino] and row['manifesto']==manifest and row['cid']==cid)
need(absent('snapshot.sql.gz.age') and absent('descarte-confirmado.json'))
with opened(name+'.id') as f: id_bytes=f.read(1025)
need(0<len(id_bytes)<=1024 and hashlib.sha256(id_bytes).hexdigest()==row['id_parcial_sha256']); identity=json.loads(id_bytes)
with opened(name) as f:
    h=hashlib.sha256()
    for block in iter(lambda:f.read(1<<20),b''): h.update(block)
    st=os.fstat(f.fileno()); seen=os.stat(name,dir_fd=d,follow_symlinks=False)
    need(identity==[st.st_dev,st.st_ino,st.st_ctime_ns,st.st_size,h.hexdigest()] and os.path.samestat(st,seen) and seen.st_ctime_ns==st.st_ctime_ns)
    os.unlink(name,dir_fd=d)
os.fsync(d); need(absent(name) and absent('snapshot.sql.gz.age'))
fd=os.open('descarte-confirmado.json',os.O_CREAT|os.O_EXCL|os.O_WRONLY,0o600,dir_fd=d)
with os.fdopen(fd,'w') as f:
    json.dump(dict(recibo_sha256=pin,parcial_ausente=True,final_ausente=True,dba='confirmado'),f); f.flush(); os.fsync(f.fileno())
os.fsync(d); os.close(d)
PY
```

Só com o descarte e o fechamento comprovados, voltar a **8B (`discover`)** como em 7B.1, com novo aceite. Não refazer o dump do manifesto recusado. Se a retirada do parcial foi interrompida entre `unlink` e recibo, registrar a ausência observada e reconciliar em privado; não recriar o arquivo nem inventar confirmação.

### 7B.4 — Restaurar offline e conferir totais e cobertura por campanha

No console da VM limpa, repetir **na mesma sessão Bash do import** o bloco de inventário de 7B.1, com o PID atual. Se o tmpfs foi recriado, usar os descritores e a montagem atuais, não o número de inode do boot anterior. Receber `EXPECTED_GLOBAL_TEMP7` (caminho canônico conferido antes do dump) e `VM_INODE_NEED` (mínimo calculado em 7B.2) do registro privado do Mac. Não derivar esses pins da nova medição. O gate abaixo precede a criação do schema e a importação: prova ausente, caminho divergente ou inodes insuficientes impedem ambos.

**Somente VM descartável UTM do Mac de Felippe.** Prepará-la com MySQL local limpo da versão/distribuição pinadas, schema de ensaio novo **apenas na VM**, socket local independente com autenticação administrativa local **sem senha de produção**. Confirmar no console do hipervisor o UUID da VM, rede fisicamente desanexada, diretórios/montagens, memória configurada e ausência de snapshot/gravação. Não usar túnel SSH, socket Docker do host, nenhuma rota a N02/Ghost e nenhum executor. Antes da cópia e novamente antes do import, verificar o orçamento de tmpfs e a memória; abaixo pressupõe Linux com datadir e tmpdir no **mesmo tmpfs exclusivo**, sem outros consumidores. Um limite grande de tmpfs não cria RAM. Se o desenho difere, parar. `RESTORE_UUID` vem do inventário da VM limpa, distinto do `UUID` de produção. `DATA_DIR`, `TEMP_DIR` são os caminhos canônicos esperados do guest, sem barra final; `LAB` é diretório do único compartilhamento read-only. Receber `HASH`, `BYTES`, pins de versão e `VM_DATA` por registro privado independente da montagem, não calculá-los a partir dela.

```bash
set +x; set -euo pipefail; set +o history; unset HISTFILE; umask 077; ulimit -c 0; export LC_ALL=C
: "${LAB:?}" "${HASH:?}" "${BYTES:?}" "${IDENTITY:?}" "${RECIPIENT:?}" "${RESTORE_UUID:?}" "${UUID:?}" "${LAB_SOCK:?}" "${DATA_DIR:?}" "${TEMP_DIR:?}" "${VM_DATA:?}" "${MYSQL_VERSION:?}" "${MYSQL_VENDOR:?}"
[[ $RESTORE_UUID != "$UUID" && $LAB_SOCK == /* && -S $LAB_SOCK && ! -e /nonexistent && ! -L /nonexistent ]]
[[ $(ip -o link show | wc -l) -eq 1 ]]; ip link show lo >/dev/null
[[ $(wc -l < /proc/swaps) -eq 1 && $(ulimit -c) == 0 ]]
[[ $(findmnt -T "$DATA_DIR" -n -o FSTYPE) == tmpfs && $(findmnt -T "$TEMP_DIR" -n -o TARGET) == "$(findmnt -T "$DATA_DIR" -n -o TARGET)" ]]
[[ ,$(findmnt -T "$LAB" -n -o OPTIONS), == *,ro,* ]]
[[ $VM_DATA =~ ^[1-9][0-9]*$ ]]; mem=$(awk '$1=="MemAvailable:" {print $2}' /proc/meminfo)
space=$(df -B1 --output=avail "$DATA_DIR" | awk 'NR==2 {print $1}')
[[ ${VM_PROCESS_RAM:?do plano da VM} =~ ^[1-9][0-9]*$ ]]
(( mem*1024 >= VM_DATA+VM_PROCESS_RAM && space >= VM_DATA ))
[[ $(age-keygen -y "$IDENTITY" 2>/dev/null) == "$RECIPIENT" ]]
file=$LAB/snapshot.sql.gz.age
[[ -f $file && ! -L $file && $(stat -c '%s' "$file") == "$BYTES" ]]
sum=$(sha256sum < "$file"); [[ ${sum%% *} == "$HASH" ]]
[[ ${PACKET7:?pin do Mac} =~ ^[1-9][0-9]{3,7}$ ]] && (( PACKET7>=4096 && PACKET7<=16777216 && PACKET7%1024==0 )) || exit 1
M=(/usr/bin/env -i LC_ALL=C PATH=/usr/bin:/bin HOME=/nonexistent MYSQL_HISTFILE=/dev/null MYSQL_TEST_LOGIN_FILE=/nonexistent/.mylogin.cnf /usr/bin/mysql --no-defaults --protocol=SOCKET "--socket=$LAB_SOCK" --user=root --batch --raw --skip-column-names --skip-reconnect --local-infile=0 "--max-allowed-packet=$PACKET7")
query() { "${M[@]}" -e "$1" 2>/dev/null; }
v=$(query 'SELECT @@session.max_allowed_packet'); [[ $v =~ ^[1-9][0-9]+$ ]] && (( v>=PACKET7 )) || exit 1
actual=$(query 'SELECT @@server_uuid,VERSION(),@@version_comment,CURRENT_USER(),@@global.log_bin,@@global.general_log,@@global.slow_query_log,@@global.tmpdir,@@global.datadir;')
expected=$(printf '%s\t%s\t%s\troot@localhost\t0\t0\t0\t%s\t%s/' "$RESTORE_UUID" "$MYSQL_VERSION" "$MYSQL_VENDOR" "$TEMP_DIR" "$DATA_DIR")
[[ $actual == "$expected" ]]
[[ $(query "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name='retention_7b_test';") == 0 ]]
temp_global7 || exit 1
[[ $GLOBAL_TEMP7 == "${EXPECTED_GLOBAL_TEMP7:?pin de 7B.1}" ]] || exit 1
ifree=$(inodes_livres7) || exit 1
[[ ${VM_INODE_NEED:?pin de 7B.2} =~ ^[1-9][0-9]{0,14}$ && $ifree =~ ^(0|[1-9][0-9]{0,14})$ ]] || exit 1
(( ifree >= VM_INODE_NEED )) || { printf 'Inodes insuficientes; não importar.\n' >&2; exit 1; }
query 'CREATE DATABASE `retention_7b_test`;'
# binary-mode, sem --force; nada do SQL ou de erros contendo valores vai ao console/log.
age -d -i "$IDENTITY" "$file" 2>/dev/null | gzip -dc 2>/dev/null |
  "${M[@]}" --binary-mode --database=retention_7b_test >/dev/null 2>/dev/null
T=(NewsletterBatch NewsletterMessages NewsletterErrors NewsletterNotifications NewsletterNotificationOrphan SystemMails)
actual=$(query "SELECT TABLE_NAME FROM information_schema.tables WHERE BINARY TABLE_SCHEMA=BINARY 'retention_7b_test' AND TABLE_TYPE='BASE TABLE' AND ENGINE='InnoDB' ORDER BY BINARY TABLE_NAME;")
expected=$(printf '%s\n' "${T[@]}" | sort); [[ $actual == "$expected" ]]
[[ $(query "SELECT COUNT(*) FROM information_schema.tables WHERE BINARY TABLE_SCHEMA=BINARY 'retention_7b_test';") == 6 ]]
restored=$(for t in "${T[@]}"; do
  n=$(query "SELECT COUNT(*) FROM \`retention_7b_test\`.\`$t\`;") || exit 1
  [[ $n =~ ^(0|[1-9][0-9]*)$ ]] || exit 1; printf '%s\t%s\n' "$t" "$n"
done)
printf '%s\n' "$restored" | cmp -s - "$LAB/snapshot-counts.tsv"
# Ainda na mesma VM, ANTES de desligar. MANIFEST_SHA vem do aceite 8B, não do compartilhamento.
[[ ${MANIFEST_SHA:?} =~ ^[0-9a-f]{64}$ ]]; sum=$(sha256sum < "$LAB/manifesto.json"); [[ ${sum%% *} == "$MANIFEST_SHA" ]]
site=$(jq -er '.siteId' "$LAB/manifesto.json"); [[ $site =~ ^[A-Za-z0-9._-]{1,191}$ ]]
ids=$(jq -er '.campaigns[].campaignSha256' "$LAB/manifesto.json"); [[ -n $ids ]]
# A prova agrupa pela PK física: exigir PK simples id em cada uma das seis tabelas.
actual=$(query "SELECT TABLE_NAME,COLUMN_NAME FROM information_schema.key_column_usage WHERE BINARY TABLE_SCHEMA=BINARY 'retention_7b_test' AND CONSTRAINT_NAME='PRIMARY' ORDER BY BINARY TABLE_NAME,ORDINAL_POSITION;")
expected=$(printf '%s\tid\n' "${T[@]}" | sort); [[ $actual == "$expected" ]]
approved=''; pos=0
while IFS= read -r h; do
  [[ $h =~ ^[0-9a-f]{64}$ ]]; pos=$((pos+1))
  approved+="${approved:+ UNION ALL }SELECT $pos,'$h'"
done <<< "$ids"
[[ $(printf '%s\n' "$ids" | sort -u | wc -l) -eq $pos ]]
# Cada ramo começa na tabela física inteira; LEFT JOIN conserva inclusive a PK sem dono.
# S não pode conter linhas; O tem o mesmo vínculo SES de N, nunca por E.
seis=$(query "USE retention_7b_test; WITH a(pos,h) AS ($approved),
b AS (SELECT CAST(b0.id AS BINARY) pk,a.h FROM NewsletterBatch b0 LEFT JOIN a
      ON BINARY b0.siteId=BINARY '$site' AND BINARY SHA2(b0.batchId,256)=BINARY a.h),
m AS (SELECT CAST(m0.id AS BINARY) pk,CAST(m0.messageId AS BINARY) mid,b.h FROM NewsletterMessages m0
      LEFT JOIN b ON CAST(m0.newsletterBatchId AS BINARY)=b.pk),
e AS (SELECT CAST(e0.id AS BINARY) pk,CAST(e0.messageId AS BINARY) mid,b.h FROM NewsletterErrors e0
      LEFT JOIN b ON CAST(e0.newsletterBatchId AS BINARY)=b.pk),
physical7(t,pk,h) AS (
  SELECT 1,pk,h FROM b UNION ALL SELECT 2,pk,h FROM m UNION ALL SELECT 3,pk,h FROM e
  UNION ALL SELECT 4,CAST(n.id AS BINARY),m.h FROM NewsletterNotifications n LEFT JOIN m ON CAST(n.messageId AS BINARY)=m.mid
  UNION ALL SELECT 5,CAST(o.id AS BINARY),m.h FROM NewsletterNotificationOrphan o LEFT JOIN m ON CAST(o.messageId AS BINARY)=m.mid
  UNION ALL SELECT 6,CAST(s.id AS BINARY),NULL FROM SystemMails s),
own7 AS (SELECT t,pk,COUNT(DISTINCT h) donos,MIN(h) h FROM physical7 GROUP BY t,pk)
SELECT a.h,COUNT(CASE WHEN t=1 THEN 1 END),COUNT(CASE WHEN t=2 THEN 1 END),COUNT(CASE WHEN t=3 THEN 1 END),
       COUNT(CASE WHEN t=4 THEN 1 END),COUNT(CASE WHEN t=5 THEN 1 END),COUNT(CASE WHEN t=6 THEN 1 END)
FROM a LEFT JOIN own7 ON own7.h=a.h WHERE NOT EXISTS (SELECT 1 FROM own7 WHERE donos<>1)
  AND NOT EXISTS (SELECT 1 FROM NewsletterMessages m0 JOIN NewsletterErrors e0 ON e0.messageId=m0.messageId)
GROUP BY a.pos,a.h HAVING COUNT(CASE WHEN t=1 THEN 1 END)>0 ORDER BY a.pos;")
[[ -n $seis && $(printf '%s\n' "$seis" | cut -f1) == "$ids" ]]
printf '%s\n' "$seis" | cmp -s - "$LAB/cobertura-seis.tsv"
campanhas=$(printf '%s\n' "$seis" | cut -f1-5); printf '%s\n' "$campanhas" | cmp -s - "$LAB/campanhas-dump.tsv"
printf 'B/M/E/N/O/S por campanha (ordem do manifesto), somente no console privado:\n%s\n' "$seis"
printf 'Restauração 7B conferida (UTC %s)\n%s\n' "$(date -u '+%FT%TZ')" "$restored"
```

No registro privado do Mac, confrontar ainda **cada par** origem-do-stream/restaurada com os números no recibo, anotar UTC da prova, VM/versão, tamanho e SHA-256 relidos, resultado do fechamento DBA, identificadores não secretos de custódia, responsável pela cópia, retenção/prazo decidido por Felippe e resultado da limpeza da VM. Não recontar produção se houver divergência. Desligar **sem salvar estado**, desanexar chave e compartilhamento, descartar VM, RAM e discos de ensaio; conferir no UTM ausência de VM/discos/snapshots/estado salvo e no Mac presença de **um único** backup final cifrado, no caminho absoluto privado registrado, sem `.partial` nem SQL em claro. Guardar a identidade em custódia separada. Não transferir a cópia para N02, chat, PR ou outra nuvem.

**Mac — fechar o recibo**, somente após conferir no hipervisor a baixa da VM, das montagens e dos discos e receber o fechamento do DBA. Transcrever do console privado da VM `RESTORED_COUNTS` (seis totais), `RESTORED_SIX` (todas as linhas SHA + B/M/E/N/O/S, com TAB, na ordem aprovada) e `RESTORE_UTC`. Não preencher esses campos a partir dos TSV da origem. `RESTORE_UUID` é o UUID conferido na VM. Os TSV são metadados privados da mesma tentativa, não um segundo backup. Não escrever marca de sucesso se qualquer evidência faltar.

```bash
: "${RESTORED_COUNTS:?}" "${RESTORE_UTC:?}" "${DBA_CLEAN:?}" "${VM_CLEAN:?}"
[[ $DBA_CLEAN == confirmado && $VM_CLEAN == confirmado && $RESTORE_UTC =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]
[[ -f $FINAL && ! -L $FINAL && ! -e $PART && ! -L $PART ]]
[[ $(stat -f '%u:%Lp:%l:%z' "$FINAL") == "$(id -u):600:1:$BYTES" ]]
sum=$(shasum -a 256 < "$FINAL"); [[ ${sum%% *} == "$HASH" ]]
printf '%s\n' "$RESTORED_COUNTS" | cmp -s - "$RUN/snapshot-counts.tsv"
printf '%s\n' "${RESTORED_SIX:?}" | cmp -s - "$RUN/cobertura-seis.tsv"
RESTORED_CAMPAIGNS=$(printf '%s\n' "$RESTORED_SIX" | cut -f1-5)
printf '%s\n' "$RESTORED_CAMPAIGNS" | cmp -s - "$RUN/campanhas-dump.tsv"
six=$(shasum -a 256 < "$RUN/cobertura-seis.tsv"); six=${six%% *}; [[ $six =~ ^[0-9a-f]{64}$ ]]
sum=$(shasum -a 256 < "$RUN/manifesto.json"); [[ ${sum%% *} == "$MANIFEST_SHA" ]]
# Recibo compacto privado: uma linha JSON + LF. Guardar junto do recibo detalhado e do cifrado no Mac.
(set -C; jq -cen --arg manifest "$MANIFEST_SHA" --arg cipher "$HASH" --arg utc "$RESTORE_UTC" \
  --rawfile rows "$RUN/campanhas-dump.tsv" '{fase:"7B",restaurado:true,manifesto:$manifest,cifrado:$cipher,utc:$utc,
  campanhas:($rows|split("\n")|map(select(length>0)|split("\t")|{sha:.[0],bmen:(.[1:]|map(tonumber))}))}' >"$RUN/cobertura-7B.json")
rec=$(shasum -a 256 < "$RUN/cobertura-7B.json"); rec=${rec%% *}; [[ $rec =~ ^[0-9a-f]{64}$ ]]
# Relê também os números efetivamente serializados no compacto; ordenação e TAB são significativos.
jq -er '.campanhas[] | [.sha,.bmen[]] | @tsv' "$RUN/cobertura-7B.json" | cmp -s - "$RUN/campanhas-dump.tsv"
# Manter o formato do recibo privado e do compacto. As seis contagens por campanha ficam no TSV separado.
printf 'restore_utc=%s\nmysql=%s (%s)\nrestauradas:\n%s\nlimpeza_dba=%s\nlimpeza_vm=%s\n' \
  "$RESTORE_UTC" "$MYSQL_VERSION" "$MYSQL_VENDOR" "$RESTORED_COUNTS" "$DBA_CLEAN" "$VM_CLEAN" >> "$RUN/recibo-privado.txt"
printf 'manifesto_sha256=%s\ncifrado_sha256=%s\ncobertura_sha256=%s\nB/M/E/N por campanha:\n%s\n' \
  "$MANIFEST_SHA" "$HASH" "$rec" "$RESTORED_CAMPAIGNS" >> "$RUN/recibo-privado.txt"
printf 'SHA-256 do TSV de seis contagens (aceite privado, não enviar à 8C): %s\n' "$six"
printf 'SHA-256 do recibo compacto 7B: %s\n' "$rec"
```

**Falha ou interrupção em qualquer ponto:** parar antes de 8C. Não promover parcial, não anexar linhas nem diagnósticos literais, não gerar segunda cópia nem sobrescrever a primeira. Reconciliar a janela, o diretório novo e a chave; identificar os artefatos próprios da tentativa e, com o responsável, eliminar apenas o parcial cifrado/VM descartável identificados. Um arquivo completo cuja prova falhou fica isolado, não “validado”. Falta de espaço, chave indisponível, pin divergente, retorno ambíguo, restauração parcial, hash ou uma contagem diferente bloqueiam a liberação. Nova tentativa exige decisão e nova janela, nunca retry automático.

**Entrega a Felippe:** no tópico, somente estado da cópia, seis contagens agregadas origem/restauração, igualdade, integridade e limpeza (ou bloqueio concreto); caminhos, chaves, host pins, recibo detalhado e payload ficam privados. Felippe confere e registra, em canal privado independente do arquivo, o SHA-256 do recibo compacto, o SHA do manifesto, o digest da cifra e, só para custódia local/recuperação, o SHA-256 de `cobertura-seis.tsv`. Preservar o TSV e o recibo detalhado apenas no Mac; não são insumos da 8C. Não enviar a cifra, a chave ou o dump para o N02. Obter o aceite explícito da **7B** antes do pedido separado da **8C**. Este backup é uma salvaguarda pré-ativação: se um dia for preciso recuperar, restaurar offline e selecionar **somente a campanha explicitamente aprovada**, com chaves e vínculos revisados; nunca importar estas seis tabelas inteiras sobre produção. O aceite não autoriza recuperação, deleção, ativação ou agendamento.

## Fase 8 — retorno após o aceite da 7B

### 8C — aplicar só os bytes aprovados e conferir três resultados

**Novo sim privado de Felippe para três tentativas, uma execução.** O bilhete desse sim contém, nesta ordem, **SHA-256 do manifesto aprovado, SHA-256 dos bytes do recibo compacto 7B, digest SHA-256 da cifra**. A referência `apply.pins` vem do registro de aceite **separado, privado e autenticado** de Felippe (8B/7B); nunca do bilhete, do JSON ou de hashes calculados localmente. Do Mac vem apenas a linha JSON exata de 7B, incluindo o LF, para `coverage.json`: não reserializar; não transferir cifra, chave, credenciais nem dump. Ambos ficam fora do bind do worker. Sem essas três fontes ou fora da validade de 24 h, não criar o bilhete. `pins.env` permanece `simulate/10`; o override fixa `RETENTION_LIMIT=3` **no processo**, depois de carregar `EnvironmentFile`. Somente a ação posicional `apply` dessa unidade autoriza DML; nenhum `nightly` despacha a onda.

```bash
quiet8 || exit 1
[[ $W == /run/nucleo-retention-wave && $sealed == "$W/sealed/onda-manual.json" ]] || exit 1
# Fixar o dev:ino de W pelo OWN8 original, não adotar outro diretório com o mesmo nome.
wmeta=$(awk -F '\t' -v p="$W" '$1=="OWN8" && $2==p && $3=="d" {print $4}' "$R/objects.tsv")
[[ $wmeta =~ ^[0-9]+:[0-9]+:0:0:700$ && $wmeta == "$(stat -c '%d:%i:%u:%g:%a' -- "$W")" ]] || exit 1
put8() {
  python3 -I -c '
import os,stat,sys
w,name,meta=sys.argv[1:]; assert os.geteuid()==0 and name in ("apply.pins","coverage.json","apply.permit")
d=os.open(w,os.O_DIRECTORY|os.O_NOFOLLOW); s=os.fstat(d)
assert os.path.realpath(w)==w and f"{s.st_dev}:{s.st_ino}:{s.st_uid}:{s.st_gid}:{stat.S_IMODE(s.st_mode):o}"==meta
b=sys.stdin.buffer.read(1048577); assert 0<len(b)<=1048576
with os.fdopen(os.open(name,os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_WRONLY,0o600,dir_fd=d),"wb") as f:
    f.write(b); f.flush(); os.fsync(f.fileno()); s=os.fstat(f.fileno())
    assert stat.S_ISREG(s.st_mode) and (s.st_uid,s.st_gid,stat.S_IMODE(s.st_mode),s.st_nlink,s.st_size)==(0,0,0o600,1,len(b))
    assert os.path.samestat(s,os.stat(name,dir_fd=d,follow_symlinks=False))
os.fsync(d); os.close(d)' "$W" "$1" "$wmeta"
}
triple='^([0-9a-f]{64}) ([0-9a-f]{64}) ([0-9a-f]{64})$'
IFS= read -rs -p 'Do registro de aceite 8B/7B: manifesto recibo cifra: ' pins </dev/tty
[[ $pins =~ $triple ]] || exit 1
approved=${BASH_REMATCH[1]}; RECEIPT_SHA=${BASH_REMATCH[2]}; CIPHER_SHA=${BASH_REMATCH[3]}
IFS= read -rs -p 'Do novo sim 8C: manifesto recibo cifra: ' ticket </dev/tty
[[ $ticket == "$pins" ]] || exit 1
sum=$(sha256sum -- "$sealed"); [[ ${sum%% *} == "$approved" ]] || exit 1
sum=$(runuser -u nuclia -- sha256sum -- "$M"); [[ ${sum%% *} == "$approved" ]] || exit 1

IFS= read -rs -p 'Recibo compacto privado 7B (uma linha): ' proof </dev/tty
sum=$(printf '%s\n' "$proof" | sha256sum); [[ ${sum%% *} == "$RECEIPT_SHA" ]] || exit 1
printf '%s\n' "$proof" | jq -se --slurpfile m "$sealed" --arg h "$approved" --arg c "$CIPHER_SHA" '
  def n: type=="number" and .>=0 and floor==.;
  length==1 and (.[0] | .fase=="7B" and .restaurado==true and .manifesto==$h and .cifrado==$c and
    [.campanhas[].sha]==[$m[0].campaigns[].campaignSha256] and
    all(.campanhas[]; (.bmen|type=="array" and length==4 and all(.[];n) and .[0]>0)))' >/dev/null || exit 1
# Validade: a release também a verifica; não despachar manifesto vencido nem atualizar createdAtUtc.
created=$(jq -er '.createdAtUtc' "$sealed"); start=$(date -u -d "$created" +%s); now=$(date -u +%s)
(( start <= now && now-start < 86400 )) || exit 1
printf '%s\n' "$pins" | put8 apply.pins; log8 "$W/apply.pins"
printf '%s\n' "$proof" | put8 coverage.json; log8 "$W/coverage.json"
# Publicar o bilhete por último, sem substituição. Em parcial ou erro, parar para 8D.
printf '%s\n' "$ticket" | put8 apply.permit
log8 "$W/apply.permit"
unset proof pins ticket
wave_start apply || { printf 'PARAR e reconciliar; não reenviar nem rearmar.\n' >&2; exit 1; }
jq -Rsec --slurpfile m "$sealed" '
  split("\n")|map(fromjson?|objects|select(.mode=="apply"))|select(length==1)|.[0] as $s |
  select($s.status=="completed" and $s.reason==null and $s.limit==3 and $s.attempted==3 and $s.succeeded==3 and ($s.receipts|length)==3) |
  [range(3) as $i | $s.receipts[$i] as $r | $m[0].campaigns[$i] as $c |
     ($r.state=="committed_proxy_verified_ghost_pending" and $r.ghostVerified==true and $r.campaignSha256==$c.campaignSha256 and $r.counts==$c.counts)] | all' "$W/apply.journal" >/dev/null
```

**Critério de recusa antes de qualquer override:** bilhete antigo de um SHA, pin ausente/divergente, bytes do manifesto ou recibo alterados, fase/restauração/digest da cifra incorretos, campanha omitida, repetida ou fora de ordem (inclusive além das três), B/M/E/N sem quatro inteiros não negativos ou B zero. Os números são os da cópia restaurada, não uma promessa de igualdade com a descoberta anterior. Mesmo com um bilhete cujos hashes foram recalculados, prevalece o registro independente. Nada disso depende de o operador ter executado as checagens de shell; `stage.py` relê as evidências antes de `prepare` e antes de criar a configuração do worker.

Conferir a entrega do relatório da **mesma invocação** no tópico e o journal privado; confrontar os três resultados com o manifesto e o recibo do backup. O nome do recibo `...ghost_pending` sozinho não fecha: a mesma entrada deve trazer `ghostVerified=true`. Um pulo consome tentativa; não completar três com uma quarta campanha. Em `halted`, `locked`, `PAUSE`, commit incerto, leitura do proxy inconclusiva, `ghost_readback_failed`, relatório faltante ou limpeza incerta: manter o timer parado; identificar dono/escopo via recibos e releitura independente de proxy e Ghost; **não rearmar**, não apagar `RUNNING/BATCH`, não repetir `apply`. Não usar o nome do manifesto ou `Result=success` sozinho como prova de commit.

### 8D — retirar a rota local; rollback de dados é outra autorização

**Retirar a rota não desfaz um commit.** Janela exclusiva e autorização específica de Felippe para a retirada dos objetos identificados. Manter `simulate/10`, timer `disabled/inactive`, sem novos despachos nem outro escritor até o fim. Não parar/matar serviços, não desmontar o namespace, não limpar falhas, `PAUSE`, `RUNNING` ou `BATCH`. Se houver job, processo, lease, marcador, commit ou dono por esclarecer, preservar tudo e parar para reconciliação. Não repetir `start`, `discover` ou `apply` para obter um recibo.

| Até onde chegou | Prova e limite da retirada |
|---|---|
| 8A instalada, **sem despacho** | Conferir o registro da janela, journal do boot e ausência de starts, IDs, workers e manifesto novo. Normalmente só `W`, `stage.py`, `controller.expected` e `P`. Se um bilhete chegou a ser criado, só revogá-lo após verificar seu recibo de criação, não consumo, ausência de start pendente e autorização de retirada. |
| Apenas `discover` | Vincular o ID real ao controlador, worker, journal e objetos de **discover**. Conferir o manifesto e selagem se criada; preservar o original. Não exigir nem fabricar ID, journal, `.used` ou override de `apply`. |
| Manifesto/aprovação de `apply` expirou ou `apply` foi interrompido | Expiração não distingue “nunca despachado” de “despachado”. Conferir solicitação, consumo e journal pelos IDs; preservar o laudo de backup. Bilhete não consumido: revogar como acima. Consumido não prova execução da CLI nem commit. Se houve despacho, reconciliar **cada tentativa** com os recibos e releituras independentes proxy/Ghost antes de autorizar retirada. Se o estado de uma tentativa ou o fim do processo é incerto: preservar a cena, não renovar bilhete, não completar a onda. |
| Onda concluída | Arquivar prova das duas invocações, do manifesto aprovado, do backup e dos resultados/entrega de 8C; retirar ambos os conjuntos individuais, sem tocar no template nem no DNS da fase 5. |

**Preparar o recibo de retirada, antes do primeiro `unlink`.** Voltar ao **mesmo** host, boot, release e registro `R` de 8A; não escolher o diretório mais recente. Após perda de sessão, redefinir apenas as variáveis de caminho e a função `prop` de 8A; usar as guardas próprias de 8D e não repetir a instalação. Conferir `/root` e `R` reais não delegados, `R` de root `0700`, arquivos privados; revalidar o pin da release e os ancestrais protegidos de `W` e `P`. Conferir a tabela de montagens: nenhum objeto a retirar é ponto de montagem nem persiste um bind da selagem em namespace de processo. Não desmontar para fazer a guarda passar. Após reboot, não atribuir objetos novos a inodes do boot anterior; documentar a perda dos voláteis e reconciliar separadamente. Ausência após reboot não prova não despacho.

1. No registro privado, arquivar para **cada start solicitado** UTC, boot, modo, `Result`, `ExecMainStatus`, IDs e fim da execução. Confrontar journal do controlador (`journalctl -b -u "$n" --since "$started" -o export`), worker literal derivado do ID e recibos do executor. Se o cliente foi interrompido, recolher os registros já existentes, sem novo start; ausência de linhas não prova ausência de DML. Arquivar os journals necessários, cópia privada do manifesto revisado quando existir e seu digest; verificar cópias contra os originais antes de retirar. Manter o manifesto original `M`, registros persistentes, backup e recibos, inclusive em retirada parcial.
2. Para **cada tentativa** de retirada, criar uma vez `A=$(mktemp -d -- "$R/8D.XXXXXXXX")` na shell root privada, `umask 077`; `sync -f "$R"`. Registrar o caminho exato fora do host, nunca escolher o mais recente. Montar uma proposta privada com as linhas selecionadas. **Selar** a proposta no novo `"$A/remove.tsv"` pelo bloco abaixo (`O_EXCL`, `0600`, root, sem links), sem editor nem redireção para um inventário existente. Guardar também, em arquivo privado novo, as ausências justificadas e a referência a cada tentativa anterior. Nunca sobrescrever inventário ou log, nem continuar escrevendo no log de uma execução interrompida. Na retomada ler o `A` original **somente** para conferência. O inventário é a lista positiva da retirada. Copiar linhas `OWN8` de `R/objects.tsv` e mensagens `OWN8` do **processo do stage no controlador certo** (conferir campos confiáveis do journal: boot, unidade e `_SYSTEMD_INVOCATION_ID`, não aceitar uma linha homônima do worker). Cada linha tem cinco campos separados por tab: `OWN8`, caminho absoluto, `d`/`f`, `dev:ino:uid:gid:modo`, SHA-256 do arquivo ou `-` para diretório. Uma linha por **objeto presente**. Para `.used` exigir o mesmo inode/metadados e hash do recibo `.permit`, transição documentada e `.permit` ausente. Dois links, lacuna entre criação e recibo, selagem incompleta, recibo de criação ou journal de despacho truncado/ambíguo: parar **sem retirar evidência**. Não reconstruir o recibo com `stat` ou hash pós-falha.
3. Registrar à parte as ausências explicadas (não criado, `.permit` consumido ou retirada já comprovada por registro e releitura); falta inexplicada não conta como retirada. Fixar `DISCOVER_ID` e `APPLY_ID` pelo histórico do controlador, vazios somente para modos comprovadamente não invocados. Conferir os hashes `stage.py`/`P`/`controller.expected` contra os pins independentes de 8A, cada `.invocation` contra seu ID, cada `.expected` contra os bytes esperados de 8A para o modo e SHA, e cada `zz-wave.conf` contra o `.expected` daquela instância se criados. Para `sealed`, comparar com os bytes de revisão/descoberta e a aprovação se emitida. Submeter **inventário e ausências** a Felippe. Se houver queda durante a retirada, parar e refazer a conciliação da lista; nunca reaplicar às cegas.

4. `W/apply.pins` e `W/coverage.json` podem existir **antes** do bilhete ou ID de `apply`, inclusive só um dos dois. Para cada presente exigir `OWN8` da criação, inode/tipo/dono/modo e bytes conferidos separadamente: pins contra o registro externo de 8C; recibo contra o digest aceito e a cópia 7B do Mac. Arquivar as cópias privadas conferidas em `R` e preservar evidências externas. Ausência precisa corresponder ao ponto documentado de interrupção; criação sem recibo ou arquivo parcialmente escrito não autoriza completar, recriar ou apagar por nome.

   **Onda concluída:** antes de qualquer retirada, arquivar também `W/apply.journal`. Conferir seu `OWN8`, a invocação do worker e os três resultados de 8C; comparar com `R/apply.worker.journal`. Em janela sem outros escritores, usar os três SHA-256 de **arquivo completo** do registro privado aceito: `PINS_FILE_SHA` dos bytes de `apply.pins` (linha com os três pins e LF, não o SHA do manifesto), `COVERAGE_FILE_SHA` do compacto aceito em 7B e `JOURNAL_FILE_SHA` do `apply.journal` daquela invocação. Não calcular novos valores esperados a partir dos arquivos que se vai copiar. Falta de aceite ou divergência: parar com `W` intacto.

   ```bash
   # Shell root privada, R e W já identificados pelos itens 1–3. Só para onda concluída.
   ( set -eu; umask 077
     [[ $(id -u) == 0 && $W == /run/nucleo-retention-wave && $(realpath -e -- "$W") == "$W" ]] || exit 1
     [[ -d $R && $(realpath -e -- "$R") == "$R" && $(stat -c '%u:%g:%a' -- "$R") == 0:0:700 ]] || exit 1
     cmp -- "$W/apply.journal" "$R/apply.worker.journal" || exit 1
     for name in apply.pins coverage.json apply.journal; do
       case $name in
         apply.pins) pin=${PINS_FILE_SHA:?};; coverage.json) pin=${COVERAGE_FILE_SHA:?};; apply.journal) pin=${JOURNAL_FILE_SHA:?};;
       esac
       src=$W/$name; dst=$R/8D-$name
       [[ $pin =~ ^[0-9a-f]{64}$ && -f $src && ! -L $src && $(stat -c '%h' -- "$src") == 1 ]] || exit 1
       h=$(sha256sum < "$src") || exit 1; [[ ${h%% *} == "$pin" ]] || exit 1
       dd if="$src" of="$dst" conv=excl,fsync status=none || exit 1
       cmp -- "$src" "$dst" || exit 1
       h=$(sha256sum < "$dst") || exit 1; [[ ${h%% *} == "$pin" ]] || exit 1
     done
     sync -f "$R" || exit 1
   ) || { printf 'Arquivamento 8D incompleto; não retirar a rota.\n' >&2; exit 1; }
   ```

   Se algum destino já existir ou o bloco for interrompido, preservar os originais e as cópias, inclusive parciais. Não sobrescrever nem repetir o bloco às cegas; reconciliar as três cópias com os aceites antes de prosseguir. Os arquivos `R/8D-*` não entram no inventário de remoção.

5. Por padrão `PAUSE8=absent`. **Única exceção:** `postVerify` terminou com `ghost_readback_failed` e `ghostVerified=false` no recibo preservado de `apply`. Vincular boot, ID do controlador **e ID próprio do worker**, manifesto, campanha parada, resumo e cada tentativa (incluindo não despachadas). Reconciliar independentemente proxy por chaves e Ghost por estado; arquivar resultados, relatório ou sua falha e a prova de encerramento. Um recibo de commit não satisfaz o pós-check. Com janela sem outros escritores, provar ausência prévia de PAUSE e identificar o marcador observado nessa execução, seu dono e a razão; não deduzir autoria de um arquivo vazio. Só com aceite explícito para retirar a rota **mantendo esse mesmo PAUSE** registrar fora do host `PAUSE8=dev:ino:uid:gid:ctime_ns` (campos decimais de `lstat`); não recalcular o pin para passar a guarda. Falta, troca ou dúvida bloqueia. `PAUSE` nunca entra na lista positiva. Não alterar, mover, consumir nem apagar esse marcador; `RUNNING`, `RUNNING/BATCH`, `BATCH`, mounts ou leases não têm exceção.
6. Fixar fora do host o diretório `A`, host/boot/release, IDs, `PAUSE8`, o digest **aprovado** `PLAN_SHA` de `remove.tsv` e as identidades `PLAN_ID=dev:ino:ctime_ns` do próprio arquivo. Sincronizar o inventário e `A` antes de pedir o aceite; conservar o documento e os originais independentes mesmo se a retirada falhar. Uma mudança do recibo não é um novo pin.

Em `A` **recém-criado**, salvar as linhas positivas revisadas no arquivo privado novo `"$A/proposta.tsv"`. Selar uma vez; numa retomada **não** executar este bloco:

```bash
( set -eu; umask 077
  [[ $(realpath -e -- "$A") == "$A" && $(stat -c '%u:%g:%a' -- "$A") == 0:0:700 ]]
  [[ -f $A/proposta.tsv && ! -L $A/proposta.tsv && $(stat -c '%u:%g:%a:%h' -- "$A/proposta.tsv") == 0:0:600:1 ]]
  dd if="$A/proposta.tsv" of="$A/remove.tsv" conv=excl,fsync status=none
  sync -f "$A"; cmp -- "$A/proposta.tsv" "$A/remove.tsv"
)
```

**Conferir e retirar o plano inteiro.** Em Bash root privada, definir `R`, `BOOT8`, `N02_HOST`, `RELEASE_SHA`, `DISCOVER_ID` e `APPLY_ID` conforme os registros acima. A varredura de `UnitPath` serve para detectar sobras, **não** para fornecer nomes para exclusão. Incluir instâncias sem ID conhecido, templates e árvores de drop-ins de qualquer precedência. Examinar também aliases/dependências nas listagens completas e os links (inclusive indiretos) como em [unidades §3](install-units.md); referência imprevista à rota impede a retirada. Não executar o teste de acesso daquele anexo.

```bash
set +x; set -euo pipefail; umask 077; export LC_ALL=C SYSTEMD_COLORS=0
[[ $EUID == 0 && $(hostname -s) == "${N02_HOST:?}" && $(cat /proc/sys/kernel/random/boot_id) == "${BOOT8:?}" ]]
[[ $RELEASE_SHA =~ ^[0-9a-f]{40}$ && $(realpath -e /opt/nucleo-retention/release) == "/opt/nucleo-retention/releases/$RELEASE_SHA" ]]
[[ $(cat /opt/nucleo-retention/release/SOURCE_COMMIT) == "$RELEASE_SHA" ]]
[[ $R =~ ^/root/retention-wave\.[A-Za-z0-9]{8}$ && $(realpath -e -- "$R") == "$R" && $(stat -c '%u:%g:%a' -- "$R") == 0:0:700 ]]
: "${DISCOVER_ID?usar registro}" "${APPLY_ID?usar registro}"
[[ $S == /var/lib/nucleo-retention && $W == /run/nucleo-retention-wave && $P == /run/systemd/system/nucleo-retention-wave@.service ]]
[[ $E == /etc/systemd/system && $O == /opt/nucleo-retention/release/ops/retention ]]
[[ ${A%/*} == "$R" && ${A##*/} =~ ^8D\.[A-Za-z0-9]{8}$ && $(realpath -e -- "$A") == "$A" && $(stat -c '%u:%g:%a' -- "$A") == 0:0:700 ]]
[[ ${PLAN_SHA:?} =~ ^[0-9a-f]{64}$ && ${PLAN_ID:?} =~ ^[0-9]+:[0-9]+:[0-9]+$ ]]
: "${PAUSE8:?registro independente: absent ou identidade reconciliada}"
pause8d() {
  python3 -I - "$S" "$PAUSE8" "$APPLY_ID" "${APPLY_WORKER_ID-}" <<'PY'
import os,pwd,re,stat,sys
from pathlib import Path
s,pin,iid,wid=sys.argv[1:]; p=Path(s)/'PAUSE'; uid=pwd.getpwnam('nuclia').pw_uid
if p.parent.resolve(strict=False)!=p.parent: sys.exit(1)
try: parent=p.parent.lstat()
except FileNotFoundError: sys.exit(0 if pin=='absent' else 1)  # 8A sem despacho pode não ter StateDirectory
if not stat.S_ISDIR(parent.st_mode) or parent.st_uid!=uid or stat.S_IMODE(parent.st_mode)!=0o700: sys.exit(1)
try: st=p.lstat()
except FileNotFoundError: sys.exit(0 if pin=='absent' else 1)
sys.exit(0 if all((re.fullmatch('[a-f0-9]{32}',iid),re.fullmatch('[a-f0-9]{32}',wid),
    stat.S_ISREG(st.st_mode),stat.S_IMODE(st.st_mode)==0o600,st.st_uid==uid,st.st_size==0,st.st_nlink==1,
    pin==f'{st.st_dev}:{st.st_ino}:{st.st_uid}:{st.st_gid}:{st.st_ctime_ns}')) else 1)
PY
}
# show pode devolver 4 para not-found: só aceitar com a propriedade nomeada e explícita.
show8d() {
  local unit=$1 out rc=0; shift
  out=$(systemctl show --all -p LoadState "$@" -- "$unit") || rc=$?
  (( rc==0 )) || { (( rc==4 )) && grep -Fxq 'LoadState=not-found' <<< "$out"; } || return 1
  printf '%s\n' "$out"
}
idle8d() {
  local jobs units n state id x group workerid details; local -A ours=()
  for x in discover apply; do
    # Para worker failed, obter seu PRÓPRIO InvocationID da exportação reconciliada, não do seu nome.
    if [[ $x == discover ]]; then id=$DISCOVER_ID; workerid=${DISCOVER_WORKER_ID-}; else id=$APPLY_ID; workerid=${APPLY_WORKER_ID-}; fi
    if [[ $id =~ ^[0-9a-f]{32}$ ]]; then
      ours[nucleo-retention-wave@$x.service]=$id
      if [[ $workerid =~ ^[0-9a-f]{32}$ ]]; then ours[nucleo-retention-worker@$id-check.service]=$workerid; fi
    fi
  done
  [[ $(prop nucleo-retention.timer UnitFileState) == disabled && $(prop nucleo-retention.timer ActiveState) == inactive ]] || return 1
  pause8d || return 1
  for x in "$S/RUNNING" "$S/BATCH" /run/netns/nucleo-retention-proxy; do [[ ! -e $x && ! -L $x ]] || return 1; done
  # Sentinela preserva inclusive LF em $(...); só zero bytes e status zero. Nenhum filtro por nome/estado.
  jobs=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-jobs --full --no-legend --no-pager && printf '.') || return 1
  [[ $jobs == . ]] || return 1
  units=$(systemctl list-units --all --full --plain --no-legend --no-pager) || return 1
  while read -r n _ state _; do
    [[ $n == nucleo-retention*.service ]] || continue
    details=$(show8d "$n" -p InvocationID -p ActiveState -p MainPID -p ControlPID -p ControlGroup) || return 1
    grep -Fxq "ActiveState=$state" <<< "$details" || return 1
    if [[ $state != inactive ]]; then
      [[ $state == failed && -n ${ours[$n]-} ]] && grep -Fxq "InvocationID=${ours[$n]}" <<< "$details" || return 1
    fi
    grep -Fxq MainPID=0 <<< "$details" && grep -Fxq ControlPID=0 <<< "$details" || return 1
    group=$(grep '^ControlGroup=' <<< "$details") || return 1; group=${group#ControlGroup=}
    if [[ -n $group ]]; then
      [[ $group == /* && $group != *..* && -e /sys/fs/cgroup/cgroup.controllers ]] || return 1
      if [[ -e /sys/fs/cgroup$group ]]; then grep -Fxq 'populated 0' "/sys/fs/cgroup$group/cgroup.events" || return 1; fi
    fi
  done <<< "$units"
  # Também fora das unidades listadas: não imprimir argv (pode conter dados privados).
  python3 -I - <<'PY'
import os
from pathlib import Path
names={b'nucleo-retention-netns.py',b'run-unit.sh',b'retention-routine.mjs',b'newsletter-retention-single-campaign.ts',b'newsletter-retention-ghost-snapshot.mjs'}
for p in Path('/proc').iterdir():
    if not p.name.isdigit(): continue
    try: args=(p/'cmdline').read_bytes().split(b'\0'); cg=(p/'cgroup').read_bytes()
    except (FileNotFoundError,ProcessLookupError): continue  # processo extinto
    if b'nucleo-retention' in cg or b'/run/nucleo-retention-wave/stage.py' in args or any(os.path.basename(a) in names for a in args):
        raise SystemExit('PARAR: processo da rota ou identidade por esclarecer')
PY
}
idle8d || exit 1
leases=/run/netns/.nucleo-retention-state
leasecheck8() {
  if [[ -e $leases || -L $leases ]]; then
    [[ -d $leases && ! -L $leases && $(stat -c '%u:%g:%a' -- "$leases") == 0:0:700 ]] || return 1
    (unset GLOBIGNORE; shopt -s dotglob nullglob; items=("$leases"/*); (( ${#items[@]} == 0 ))) || return 1
  fi
}
leasecheck8 || exit 1
base8() {
  worker=nucleo-retention-worker@.service; base=$E/$worker; dns=$base.d/dns.conf
  cmp -- "$O/$worker" "$base" || return 1
  cmp -- "$dns" <(printf '%s\n' '[Unit]' 'AssertFileNotEmpty=/etc/resolv.conf' '' '[Service]' 'BindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf') || return 1
  cmp -- /etc/nucleo-retention/resolv.conf <(printf '%s\n' 'nameserver 127.0.0.11') || return 1
  local h; h=$(systemctl cat "$worker" | grep '^# /') || return 1; [[ $h == "# $base"$'\n'"# $dns" ]]
}
base8 || exit 1
withdraw8() {
  local paths; paths=$(systemctl show -p UnitPath --value) || return 1
  python3 -I - "$1" "$A" "$paths" "$PLAN_ID" "$PLAN_SHA" "$N02_HOST" "$BOOT8" "$RELEASE_SHA" "$PAUSE8" \
    "${DISCOVER_WORKER_ID-}" "${APPLY_WORKER_ID-}" "$DISCOVER_ID" "$APPLY_ID" <<'PY'
import hashlib, os, re, stat, sys
from pathlib import Path
phase,a,paths,pid,sha,host,boot,release,pause,dwid,awid,*ids=sys.argv[1:]; a=Path(a); receipt=a/'remove.tsv'; log=a/'retirada.log'
w=Path('/run/nucleo-retention-wave'); u=Path('/run/systemd/system'); p=u/'nucleo-retention-wave@.service'
def need(ok):
    if not ok: raise SystemExit('PARAR: inventário, log, identidade ou UnitPath divergente')
def present(q):
    try: q.lstat(); return True
    except FileNotFoundError: return False
def private(q):
    s=q.lstat(); need(q.resolve(strict=True)==q and stat.S_ISREG(s.st_mode) and s.st_uid==s.st_gid==0 and s.st_nlink==1 and stat.S_IMODE(s.st_mode)==0o600); return s
def plan():
    s=private(receipt); need(pid==f'{s.st_dev}:{s.st_ino}:{s.st_ctime_ns}'); data=receipt.read_bytes()
    need(hashlib.sha256(data).hexdigest()==sha and (not data or data.endswith(b'\n'))); return data
need(phase in ('inspect','withdraw','reconcile','absent') and Path('/proc/sys/kernel/random/boot_id').read_text().strip()==boot)
raw=plan(); header='\t'.join(('BEGIN',str(a),host,boot,release,pid,sha,pause,dwid,awid,*ids))
allowed={p,w,w/'stage.py',w/'controller.expected',w/'apply.pins',w/'coverage.json',w/'sealed',w/'sealed/onda-manual.json'}; drops=set()
need(len({i for i in ids if i})==sum(bool(i) for i in ids))
for mode,i in zip(('discover','apply'),ids):
    allowed.add(w/(mode+'.permit'))
    if not i: continue
    need(re.fullmatch('[a-f0-9]{32}',i)); d=u/('nucleo-retention-worker@'+i+'-check.service.d'); drops.add(d)
    allowed.update((d,d/'zz-wave.conf')); allowed.update(w/(mode+'.'+s) for s in ('used','expected','invocation','journal'))
need(paths.split() and all(re.fullmatch('/[a-zA-Z0-9._/@+-]+',x) for x in paths.split()))
for base in map(Path,paths.split()):
    if not present(base): continue
    for entry in base.iterdir():
        if entry.name.startswith('nucleo-retention-wave'): need(entry==p and phase!='absent')
        links=[entry]
        if entry.name.endswith(('.wants','.requires','.upholds')) and entry.is_dir():
            links.extend(entry.iterdir())
        for link in links:
            if link!=entry: need(not link.name.startswith('nucleo-retention-wave'))
            if link.is_symlink():
                need(not any(x.name.startswith('nucleo-retention-wave') for x in (Path(os.readlink(link)),link.resolve(strict=False))))
        if entry.name.endswith('.d') and entry.is_dir():
            for f in entry.iterdir():
                if f.name=='zz-wave.conf': need(entry in drops and phase!='absent')
        if entry.name.startswith('nucleo-retention-worker@') and entry.name.endswith('.service.d'):
            need(entry==Path('/etc/systemd/system/nucleo-retention-worker@.service.d') or (entry in drops and phase!='absent'))
rows={}
for line in raw.decode('ascii').splitlines():
    tag,path,k,meta,h=line.split('\t'); q=Path(path)
    need(tag=='OWN8' and str(q)==path and q in allowed and q not in rows); rows[q]=(k,meta,h)
found={q for q in allowed if present(q)}; order=sorted(rows,key=lambda x:(not x.name.endswith('.permit'),-len(x.parts),str(x)))
need(found<=rows.keys())
def check(q,remaining):
    k,meta,h=rows[q]; s=q.lstat(); need(q.resolve(strict=True)==q and meta==f'{s.st_dev}:{s.st_ino}:{s.st_uid}:{s.st_gid}:{stat.S_IMODE(s.st_mode):o}')
    if q in ({w,w/'sealed'}|drops):
        need(k=='d' and h=='-' and stat.S_ISDIR(s.st_mode) and set(q.iterdir())=={x for x in remaining if x.parent==q})
    else:
        need(k=='f' and stat.S_ISREG(s.st_mode) and s.st_nlink==1 and hashlib.sha256(q.read_bytes()).hexdigest()==h)
for q in found: check(q,found)
def parent_id(s): return f'{s.st_dev}:{s.st_ino}'
if phase in ('reconcile','absent'):
    # Não completar a cauda: só linhas terminadas em LF entram no histórico confirmado.
    private(log); data=log.read_bytes(); parts=data.split(b'\n'); tail=parts.pop()
    lines=[line.decode('ascii') for line in parts]
    need(lines and lines[0]==header); done=set(); pending=None
    for line in lines[1:]:
        verb,path,parent=line.split('\t'); need(len(done)<len(order)); q=order[len(done)]
        need(path==str(q) and re.fullmatch('[0-9]+:[0-9]+',parent))
        if pending is None: need(verb=='WILL'); pending=(q,parent)
        else: need(verb=='DONE' and pending==(q,parent)); done.add(q); pending=None
    need(not (found & done)); missing=set(rows)-found-done
    need(not missing or (pending and missing=={pending[0]}))
    if tail:  # ENOSPC no último DONE: nunca autoriza absent/withdraw nem vira DONE.
        need(phase=='reconcile' and pending is not None)
        q,parent=pending; expected=f'DONE\t{q}\t{parent}\n'.encode('ascii')
        need(0<len(tail)<len(expected) and expected.startswith(tail) and q not in found)
    if pending:
        q,parent=pending; need(q.parent.resolve(strict=True)==q.parent and parent==parent_id(q.parent.stat()))
        need(not tail or not present(q))  # releitura do caminho, sem seguir symlink
        if tail: print('DONE parcial compatível; original preservado, sem confirmação de autoria.')
        print(q, 'ainda presente e idêntico' if q in found else 'ausente agora; autoria do unlink NÃO comprovada')
    print('DONE ausentes:',len(done),'restantes conferidos:',len(found))
    if phase=='absent': need(not found and not pending and done==set(rows))
    sys.exit(0)
need(found==set(rows) and not present(log))  # tentativa nova, nunca retomar um log
if phase=='withdraw':
    dflags=os.O_RDONLY|os.O_DIRECTORY|os.O_NOFOLLOW
    with log.open('xb') as f:  # criação exclusiva, umask 077; sem append/reabertura
        def record(line): f.write((line+'\n').encode('ascii')); f.flush(); os.fsync(f.fileno())
        private(log); record(header); afd=os.open(a,dflags)
        try: os.fsync(afd)  # persistir nome do log antes de qualquer mutação da rota
        finally: os.close(afd)
        for q in order:
            need(raw==plan()); check(q,found); fd=os.open(q.parent,dflags)
            try:
                parent=parent_id(os.fstat(fd)); need(parent==parent_id(q.parent.stat()))
                suffix=f'\t{q}\t{parent}'; record('WILL'+suffix)
                check(q,found); need(os.path.samestat(q.lstat(),os.stat(q.name,dir_fd=fd,follow_symlinks=False)))
                (os.rmdir if rows[q][0]=='d' else os.unlink)(q.name,dir_fd=fd)
                os.fsync(fd); need(not present(q)); record('DONE'+suffix); found.remove(q)
            finally: os.close(fd)
PY
}
withdraw8 inspect  # somente leitura: confrontar com a lista e o sim específico, antes de prosseguir
```

```bash
idle8d || exit 1; leasecheck8 || exit 1
# Só em A novo e com aprovação para este PLAN_ID/PLAN_SHA. Erro: parar, não reexecutar.
withdraw8 withdraw || exit 1
idle8d || exit 1; leasecheck8 || exit 1
systemctl daemon-reload || exit 1
withdraw8 absent || exit 1  # journal completo E ausência física, inclusive todos os zz-wave.conf no UnitPath
files=$(systemctl list-unit-files --full --no-legend --no-pager) || exit 1
units=$(systemctl list-units --all --full --plain --no-legend --no-pager) || exit 1
awk '$1 ~ /^nucleo-retention-wave/ {bad=1} END{exit bad+0}' <<< "$files" || exit 1
# O manager pode reter o objeto failed para diagnóstico. Isso não é uma definição carregável.
awk '$1 ~ /^nucleo-retention-wave/ && $1 !~ /^nucleo-retention-wave@(discover|apply)\.service$/ {bad=1} END{exit bad+0}' <<< "$units" || exit 1
for mode in discover apply; do
  n=nucleo-retention-wave@$mode.service
  details=$(show8d "$n" -p FragmentPath -p DropInPaths -p NeedDaemonReload -p ExecStartPre -p ExecStart -p ExecStopPost) || exit 1
  for field in LoadState=not-found FragmentPath= DropInPaths= NeedDaemonReload=no; do
    grep -Fxq "$field" <<< "$details" || exit 1
  done
  # systemctl pode omitir arrays Exec* vazios; nenhum comando efetivo pode restar.
  awk '/^Exec(StartPre|Start|StopPost)=./ {bad=1} END{exit bad+0}' <<< "$details" || exit 1
done
base8 || exit 1
instances=(nucleo-retention-worker@8d-check.service)  # consulta sem start, mesmo sem despacho
for id in "$DISCOVER_ID" "$APPLY_ID"; do if [[ -n $id ]]; then instances+=("nucleo-retention-worker@$id-check.service"); fi; done
for n in "${instances[@]}"; do
  headers=$(systemctl cat "$n" | grep '^# /'); [[ $headers == "# $base"$'\n'"# $dns" ]]
  [[ $(prop "$n" FragmentPath) == "$base" && $(prop "$n" DropInPaths) == "$dns" && $(prop "$n" NeedDaemonReload) == no ]]
  cmd=$(prop "$n" ExecStart) || exit 1; binds=$(prop "$n" BindReadOnlyPaths) || exit 1
  [[ $cmd == *'/opt/nucleo-retention/release/ops/retention/run-unit.sh'* && $cmd != *retention-routine.mjs* && $binds != *"$W"* ]] || exit 1
done
idle8d || exit 1; leasecheck8 || exit 1  # inclusive PAUSE idêntico, se aprovado; não usar quiet8
```

**Interrupção entre intenção e confirmação.** Não repetir o bloco. No mesmo boot e janela novamente exclusiva, revalidar os pins, a ausência de jobs, processos e leases e o marcador. Com as funções acima e o `A` **da tentativa interrompida**, pular `inspect`/`withdraw`: rodar **somente** `withdraw8 reconcile` e arquivar sua saída fora do log original. Conferir ordem, inventário aprovado, metadados de criação, hash e releitura independente de todas as folhas e pais, inclusive de entradas ocultas.

- `DONE` e ausência concordantes são retirada registrada; `WILL` terminal e mesmo objeto presente são intenção não confirmada.
- `WILL` terminal e ausência com mesmo pai no mesmo boot só provam **intenção anterior e ausência atual**, não quem retirou o objeto. Arquivar essa lacuna sem inventar `DONE`.
- Somente `withdraw8 reconcile` admite uma cauda sem LF: depois de um `WILL` íntegro, os bytes devem ser um prefixo exato do `DONE` esperado (inclusive se faltar apenas o LF), com o mesmo pai e o objeto ausente. Essa linha não conta como `DONE`. Conservar o log original, não completar ou truncar; novo aceite antes de retirar qualquer objeto restante.
- Falta sem `WILL`, reaparição após `DONE`, substituição, qualquer outra truncagem, boot/dono/pin divergente ou histórico inexplicado: parar, sem remoção. Sem log, não presumir ação: exigir **todos** os objetos idênticos ao inventário e conciliação independente da interrupção anterior à mutação.

Preservar todos os registros. Só com a conclusão e **novo aceite explícito** do fato observado, da lacuna de autoria (se houver) e dos objetos ainda positivos, abrir outro `A`, outro inventário (pode ser vazio) e outro log exclusivo. A nova lista deve ser a projeção **literal** das linhas ainda presentes do plano original autenticado; comparar essas linhas e os recibos de criação com as cópias arquivadas, não substituí-los por `stat`/hash de agora. Recibo alterado, mesmo com pathname idêntico, bloqueia; nunca incluir um caminho ausente para tentar removê-lo de novo. Se já houve todos os `DONE`, não abrir outra tentativa só para repetir reload/provas: verificar `withdraw8 absent`, revalidar as guardas e retomar apenas a conferência faltante.

**Fecho:** registrar em privado inventário, logs, resultado do reload, definições efetivas por ID, estado terminal do manager e ausências verificadas. Uma entrada `failed` **identificada** sem job/PID/cgroup populado e sem definição manual efetiva não é uma rota: conservar a falha e seu journal. Se ainda houver definição efetiva ou o manager retiver dados que impeçam prová-la ausente, **8D pendente**. Não dar `reset-failed` como passo normal. Se for necessária baixa do estado retido, somente em janela e com autorização específica adicional de Felippe para **aquele nome literal e InvocationID**, após arquivar journal/resultado e comprovar ausência física, `idle8d`, `leasecheck8`, identidade e estado ainda `failed`. Nesse caso apenas `systemctl reset-failed -- "$n"` para a instância identificada (worker: seu próprio InvocationID, não o do controlador); nunca global, por padrão/glob, nem com start/stop/kill. Revalidar guardas, reload e **todas** as provas finais no disco e no manager; não reexecutar a retirada. Sem essa autorização ou se a falha não for identificável, preservar e parar.

**8D pode encerrar só a retirada da rota com `PAUSE` identificado e preservado. Fase 9 continua bloqueada** no caso `postVerify` falho, ainda que proxy/Ghost estejam agora conciliados: a pausa continua ativa e a onda não obteve os três commits com pós-verificação limpa. Retirada parcial, prova ausente ou ambiguidade também não liberam ativação. Nenhum passo desta retirada autoriza desfazer a pausa, recuperar dados, iniciar outra onda ou habilitar o timer.

**Recuperação de DADOS — por campanha, sem replay.** Não confundir a retirada de 8D com recuperação de dados. Manter a pausa e o timer parado. Se houve rollback antes do commit, não reinserir nada. Em commit incerto, primeiro reconciliar recibos e leituras independentes do proxy/Ghost; nem zero pais nem totais iguais provam quais linhas foram excluídas. Sem prova das linhas e de seus vínculos, registrar o limite e parar antes de DML.

1. Partir do recibo **daquela onda**. Conferir os quatro SHA-256 pelos pins do aceite privado: bytes do manifesto, cifra (também tamanho/custódia), compacto e `cobertura-seis.tsv`. Restaurar o único cifrado **offline** em nova VM isolada. Repetir 7B.4: exatamente um dono por PK de cada tabela, seis totais iguais aos do recibo privado e B/M/E/N/O/S de **todas** as campanhas iguais aos do TSV pinado no mesmo aceite; B/M/E/N também iguais aos do compacto. O só pode ter vínculo SES comprovado por M; S precisa estar vazia. Nenhuma das duas é fonte de linhas a reinserir na recuperação. Selecionar dentre as campanhas da onda somente a da recuperação aprovada, pelo tenant e compromisso, não por nome. Na VM usar parâmetros vinculados pelo cliente e o mesmo prefixo `WITH` em cada consulta:

   ```sql
   WITH pais AS (SELECT id FROM NewsletterBatch WHERE BINARY siteId=BINARY ? AND BINARY SHA2(batchId,256)=BINARY ?)
   SELECT b.* FROM NewsletterBatch b JOIN pais ON BINARY pais.id=BINARY b.id;
   -- Mesmo WITH acima, em consultas separadas:
   -- SELECT m.* FROM NewsletterMessages m JOIN pais ON BINARY pais.id=BINARY m.newsletterBatchId;
   -- SELECT e.* FROM NewsletterErrors e JOIN pais ON BINARY pais.id=BINARY e.newsletterBatchId;
   -- SELECT n.* FROM NewsletterNotifications n JOIN NewsletterMessages m ON BINARY m.messageId=BINARY n.messageId JOIN pais ON BINARY pais.id=BINARY m.newsletterBatchId;
   ```

2. Formar a **interseção** entre linhas presentes nessa cópia e linhas cuja exclusão naquela execução foi confirmada. Cruzar recibo da tentativa, escopo exato, PKs, `messageId`/`notificationId`, vínculos e releitura independente de chaves ausentes/presentes. Conferir o estado no Ghost sem usá-lo para gerar payload. Contagens iguais não são prova de identidade nem de conteúdo imediatamente anterior ao apply. Não se pressupõem hashes por linha pré-apply nem congelamento de escritores entre backup e exclusão. A cópia recupera **valores do instante do snapshot**: eventos SES tardios, linhas novas ou versões posteriores que não estejam nele não são recuperáveis por esta rota. Não inventar eventos, HTML ou detalhes de bounce a partir de Ghost, manifestos ou agregados. Se não for possível separar linhas comprovadas, faltar um pai, houver colisão, reuso de chave ou dúvida sobre a versão a recuperar, parar e explicitar a lacuna.
3. Antes de **qualquer escrita em produção**, apresentar a Felippe campanha/tenant, SHA do manifesto e da cifra, contagens propostas por tabela, vínculos e perdas/limitações. Exigir **nova aprovação explícita de recuperação** para essa seleção e esses valores históricos. Sem o sim, terminar na VM. Para a janela de recuperação aprovada, DBA revalida socket, schema/UUID, DDL, InnoDB e ausência de triggers com efeitos laterais; assegurar que não haja escritor concorrente no escopo **durante a recuperação**. Transferir somente a seleção confirmada em stream privado/autenticado, com parâmetros tipados, sem spool no N02. Nunca importar tabelas inteiras sobre produção. Numa transação por campanha conferir PKs, unicidade, referências e ausência de conflito inclusive com órfãs/transacional; não sobrescrever linhas atuais. Inserir com colunas explícitas e PKs originais em ordem **NewsletterBatch → NewsletterMessages → NewsletterErrors → NewsletterNotifications**. Não usar `IGNORE`, `REPLACE`, upsert, `DROP` ou desligar FKs. Zero DML em `SystemMails`, órfãs ou Ghost.
4. Antes de `COMMIT`, reler as chaves da seleção autorizada; exigir vínculos, contagens e valores de todas as colunas iguais **à seleção da VM** (comparação tipada, incluindo `NULL`/vazio, timestamps UTC e bytes de HTML/JSON). Em erro, chave extra ou divergência, `ROLLBACK` e parar. Depois de commit, repetir por **outra conexão**, conferir Ghost inalterado e registrar separadamente o que permaneceu irrecuperável. ACK perdido ou pós-leitura inconclusiva: reconciliar, não reenviar. Fechar a janela DBA e descartar VM/derivados conforme 7B; relatar só agregados. Nenhuma recuperação libera nova onda ou timer.
