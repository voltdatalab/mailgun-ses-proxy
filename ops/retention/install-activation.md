# Ativação da retenção — roteiro para janelas futuras

**Revisão documental. Não executar hoje.** Este anexo de [INSTALL.md](INSTALL.md) não dá autorização de operação. Em cada fase, apresentar a Felippe o host, o operador, o SHA da release, a revisão deste roteiro, os blocos e o critério de parada; aguardar o sim específico. Não fazer deploy, consultar produção, abrir o cofre, acionar unidade/timer da rotina nem executar `apply` por ocasião da revisão.

## Fase 7B — backup único pré-ativação e prova de restauração no Mac

**Gate obrigatório antes da fase 8.** Felippe autoriza uma única fotografia lógica das seis tabelas inteiras do **proxy**, não do Ghost: `NewsletterBatch`, `NewsletterMessages`, `NewsletterErrors`, `NewsletterNotifications`, `NewsletterNotificationOrphan`, `SystemMails`. Incluir a transacional e os órfãos na **cópia**, nunca por isso na seleção de exclusão. Não copiar outros schemas, tabelas, contas, grants, filas ou configurações. Não é uma política recorrente nem um backup por campanha. Um arquivo cifrado sem restauração conferida não libera a fase 8.

### 7B.1 — Autorizar a rota e preparar o destino

- **DBA no N02:** obter os pins independentes de [DBA §§1–3](install-database.md), incluindo versão/fornecedor exatos, serviço, tarefa, imagem e digest. Congelar rollout, DDL sobre as seis tabelas e mudanças de rota até o fim; DML normal é compatível com o snapshot InnoDB. Confirmar saúde, orçamento de leitura/undo, janela máxima e critério de interrupção com o DBA. Não instalar nada. Não usar a conta limitada de retenção nem a credencial do proxy.
- **Autorização nova da rota da fase 3:** `ROUTE=option_file`, `ADMIN_SOURCE=temporary`, socket da tarefa fixada, principal `root@localhost`. Repetir **somente** os pins, ensaio, `open_window`, transmissão única pelo FIFO, `load_once`, conferências de opção/cliente e a guarda de identidade de §§1–3; **não** executar `require_absent`, provisionamento, DDL, testes de login da conta nova ou rollback da fase 3. No pedido incluir o hash de `cleanup.sh`, ensaio vazio, unidade transitória **apenas de limpeza**, prazos UTC, margem, controle exclusivo e risco residual do tmpfs/swap da credencial. Sem novo sim, sem ensaio bem-sucedido ou sem tempo para terminar antes do corte: parar. Nada de reaproveitar arquivo, FIFO, caminho de janela ou autorização antigos.
- **Felippe, no Mac:** usar o comando privado aprovado da fase 3: exportador do cofre → stdin de SSH pinado `-T` → `sudo -n` → FIFO **já existente** (sem criação no destino). Não copiar o option file para o Mac/N02 em disco nem revelar senha root em argv, ambiente, clipboard, prompt, histórico, transcript ou log. A única cópia operacional é `admin.cnf` da janela no tmpfs verificado. O DBA mantém aberta a sessão dona do trap e transmite **somente metadados não secretos** da janela para os blocos abaixo. A transmissão do cofre não é o canal do dump.
- **Mac de Felippe e UTM:** fixar, por canal independente, a chave de host SSH do N02, a identidade SSH designada e o destinatário público **age X25519** (`age1…`). Reservar custódia da identidade correspondente fora do diretório do backup e meio privado de desbloqueio para a VM. Verificar a chave na VM antes de acessar o N02 (bloco abaixo). Preparar VM UTM Linux descartável no Mac, sem placa de rede, VPN, Docker remoto, integração de clipboard, snapshot/suspensão, sincronização ou backup do hipervisor. Imagem Oracle MySQL da **mesma versão completa e distribuição**, cliente e ferramentas aprovados já disponíveis offline. Só um compartilhamento **somente leitura**, limitado ao diretório novo desta tentativa, e a identidade por meio separado protegido e somente leitura. Nunca expor o HOME/cofre nem entregar a chave ao N02.
- **Sem spool:** código de shell e contadores não são o payload. Nos dois hosts, confirmar pipes em memória, sem core dump, swap de buffers de payload em disco, gravação de sessão, sudo I/O logging, tracers, captura de stdout/stderr pelo SSH/Docker/API ou logs com linhas/valores. `2>/dev/null` não desativa coletores externos. Na VM, datadir, tmpdir, redo/undo e todos os temporários da restauração em RAM sem swap, sem binlog, logs de consultas, auditoria, captura de console, core ou gravação de memória da VM. O único arquivo persistente que recebe o conteúdo é o **já cifrado** no Mac. Sem como garantir, **parar**, não mudar a produção para fazer passar.

**Mac — Bash dedicado** (não zsh; blocos Mac na mesma sessão, sem `tee`, `set -x` nem transcript). Preencher as variáveis exigidas com valores aprovados, não com o resultado de uma sondagem. `PRIVATE_PARENT` é um diretório real, local em volume privado cifrado, sem ACL delegada, indexação, sync, Time Machine ou snapshots; usar caminho absoluto canônico sem quebra de linha. `KH` é arquivo confiável com **apenas** o pin independente para `N02_ALIAS` (não `ssh-keyscan` em tempo de uso). `N02` é o destino SSH literal aprovado `usuario@host`; `SSH_ID` é a identidade privada já provisionada. Usar ferramentas locais de procedência conferida.

```bash
set +x; set -euo pipefail; set +o history; unset HISTFILE; ulimit -c 0; umask 077
export LC_ALL=C
: "${N02:?}" "${N02_ALIAS:?}" "${KH:?}" "${SSH_ID:?}" "${PRIVATE_PARENT:?}" "${RECIPIENT:?}"
[[ $N02 != -* && $KH == /* && $SSH_ID == /* && $PRIVATE_PARENT == /* && -d $PRIVATE_PARENT ]]
[[ $(cd -P -- "$PRIVATE_PARENT" && pwd -P) == "$PRIVATE_PARENT" && $(stat -f '%u:%Lp' "$PRIVATE_PARENT") == "$(id -u):700" ]]
[[ $RECIPIENT =~ ^age1[023456789acdefghjklmnpqrstuvwxyz]{58}$ ]]
for bin in ssh gzip age python3 shasum; do command -v "$bin" >/dev/null; done
SSH=(/usr/bin/ssh -F /dev/null -T -o BatchMode=yes -o StrictHostKeyChecking=yes
     -o "UserKnownHostsFile=$KH" -o GlobalKnownHostsFile=/dev/null -o "HostKeyAlias=$N02_ALIAS"
     -o UpdateHostKeys=no -o IdentitiesOnly=yes -i "$SSH_ID" -o ForwardAgent=no
     -o ClearAllForwardings=yes -o ControlMaster=no -o ControlPath=none -o RequestTTY=no)
RUN=$(mktemp -d "$PRIVATE_PARENT/backup-7B.XXXXXXXX"); chmod 700 "$RUN"
PART=$RUN/snapshot.sql.gz.age.partial; FINAL=$RUN/snapshot.sql.gz.age
TABLES=(NewsletterBatch NewsletterMessages NewsletterErrors NewsletterNotifications NewsletterNotificationOrphan SystemMails)
```

**VM desligada da rede — conferir a chave antes da cópia** e anotar o resultado privadamente; usar identidade age nativa dedicada legível só pelo operador, nunca uma chave colocada no compartilhamento. Só o destinatário público é comparado. Verificar também a VM e os recursos de 7B.4 antes de autorizar o dump; desligar a VM (sem salvar estado) para medir a folga do Mac.

```bash
set +x; set -euo pipefail; set +o history; unset HISTFILE; umask 077; ulimit -c 0
: "${IDENTITY:?meio protegido fora do compartilhamento}" "${RECIPIENT:?pin independente}"
[[ $(age-keygen -y "$IDENTITY" 2>/dev/null) == "$RECIPIENT" ]]
```

### 7B.2 — Vincular as leituras à janela e dimensionar

**Mac.** Transcrever do inventário privado os pins e caminhos literais. Do **recibo novo conferido** do DBA obter `CID` original, `W`, `CORTE` (epoch UTC), `FILE_ID` (prefixo `dev:ino:uid:gid:modo:nlink` de `af_stat`, sem tipo/tamanho). O DBA confirma ancestral, inode, `admin_state=owned`, `timed_step load_once`, `check_task`, opções e `q` de §3 nessa janela, e que o watchdog não disparou. `DUMP_BIN` é o caminho absoluto do `mysqldump` Oracle da **mesma imagem**, revisado e sem mount substituindo binários. Não buscar outro container se o CID sumir. Não há script instalado no N02: o stdin SSH leva só o texto público do comando e seus pins, nunca dados MySQL. Stdout remoto é reservado ao resultado do modo selecionado (estimativa **ou** dump); não mesclar stderr.

```bash
for k in NODE SID SERVICE TASK IMAGE IMAGE_ID REPO_DIGEST CID W CORTE FILE_ID MYSQL_BIN DUMP_BIN SOCK SCHEMA UUID MYSQL_VERSION MYSQL_VENDOR ADMIN_PLUGIN; do
  [[ -n ${!k} ]]
done
REMOTE=$(cat <<'N02_BASH'
set +x; set -euo pipefail; umask 077; ulimit -c 0
unset HISTFILE; export LC_ALL=C
[[ $(id -u) == 0 && $SERVICE =~ ^[a-zA-Z0-9._-]+$ && -n $SID ]]  # par SERVICE/SID do inventário independente
[[ $CID =~ ^[0-9a-f]{64}$ && $W =~ ^/run/nucleo-dba\.([[:alnum:]]{8})$ ]]; suffix=${W##*.}
[[ $CORTE =~ ^[1-9][0-9]{0,9}$ && $FILE_ID =~ ^[0-9]+:[0-9]+:0:0:600:1$ ]]
[[ $SCHEMA =~ ^[A-Za-z0-9_-]{1,64}$ && $UUID =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]]
vendor_re='^MySQL [A-Za-z0-9 .()+_-]+$'
[[ $MYSQL_VERSION =~ ^8\.(0|4)\.[0-9]+([-+][A-Za-z0-9._+-]+)?$ && $MYSQL_VENDOR =~ $vendor_re && $ADMIN_PLUGIN =~ ^[a-z0-9_]+$ ]]
[[ $SOCK == /* && $MYSQL_BIN == /* && $DUMP_BIN == /* && -d $W && ! -L $W ]]
exec 7<"$W/lock"; flock -n -x 7
[[ /proc/self/fd/7 -ef $W/lock ]]; mapfile -t pin <"$W/CID"
[[ ${#pin[@]} == 5 && ${pin[0]} == "$CID" && ${pin[1]} == "$TASK" && ${pin[2]} == "$SID" && ${pin[3]} == "$NODE" ]]
D=(/usr/bin/docker --host=unix:///var/run/docker.sock)
X=("${D[@]}" exec --user=0:0 "$CID" /usr/bin/env -i LC_ALL=C PATH=/usr/bin:/bin HOME=/nonexistent MYSQL_HISTFILE=/dev/null MYSQL_TEST_LOGIN_FILE=/nonexistent/.mylogin.cnf /bin/sh -c 'ulimit -c 0 && exec "$@"' sh)
cnf=/dev/shm/retention-admin.$suffix/admin.cnf
check() {
  [[ $(date -u +%s) -lt $CORTE && -d $W && /proc/self/fd/7 -ef $W/lock ]]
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
opts=("--defaults-file=$cnf" --protocol=SOCKET "--socket=$SOCK" --user=root)
client=("${X[@]}" "$MYSQL_BIN" "${opts[@]}" "--database=$SCHEMA" --batch --raw --skip-column-names --skip-reconnect)
g="SET @retention_guard=(SELECT n FROM (SELECT 1 n UNION ALL SELECT 2) z WHERE n=1 OR NOT COALESCE((BINARY VERSION()=BINARY '$MYSQL_VERSION' AND BINARY @@version_comment=BINARY '$MYSQL_VENDOR' AND BINARY DATABASE()=BINARY '$SCHEMA' AND LOWER(@@server_uuid)=LOWER('$UUID') AND @@port=3306 AND BINARY CURRENT_USER()=BINARY 'root@localhost' AND @@global.log_raw=0 AND @@global.mandatory_roles='' AND @@lower_case_table_names=0 AND @@session.sql_quote_show_create=1 AND FIND_IN_SET('ANSI_QUOTES',@@session.sql_mode)=0 AND (SELECT plugin FROM mysql.user WHERE User='root' AND Host='localhost')='$ADMIN_PLUGIN'),0));"
t=(NewsletterBatch NewsletterMessages NewsletterErrors NewsletterNotifications NewsletterNotificationOrphan SystemMails)
meta="SELECT TABLE_NAME,DATA_LENGTH,INDEX_LENGTH FROM information_schema.tables WHERE BINARY TABLE_SCHEMA=BINARY DATABASE() AND TABLE_TYPE='BASE TABLE' AND ENGINE='InnoDB' AND BINARY TABLE_NAME IN ('NewsletterBatch','NewsletterMessages','NewsletterErrors','NewsletterNotifications','NewsletterNotificationOrphan','SystemMails') ORDER BY BINARY TABLE_NAME;"
check
rows=$("${client[@]}" -e "$g $meta")
expected=$(printf '%s\n' "${t[@]}" | sort); actual=$(printf '%s\n' "$rows" | cut -f1)
[[ $expected == "$actual" ]]
case $mode in
  estimate) printf '%s\n' "$rows" ;;
  dump) # Cliente distinto de q: mesmos pins, socket, option_file e CID; guardas antes e depois.
    left=$(( CORTE - $(date -u +%s) - 5 )); (( left > 0 ))
    /usr/bin/timeout --kill-after=2s "${left}s" "${X[@]}" "$DUMP_BIN" "${opts[@]}" \
      --single-transaction --quick --skip-lock-tables --no-tablespaces --set-gtid-purged=OFF \
      --column-statistics=0 --hex-blob --default-character-set=utf8mb4 --quote-names \
      --skip-extended-insert --skip-add-locks --skip-disable-keys --skip-add-drop-table \
      --skip-triggers --skip-events --skip-routines --comments --dump-date -- "$SCHEMA" "${t[@]}"
    [[ $("${client[@]}" -e "$g SELECT 1;") == 1 ]] ;;
  *) exit 1 ;;
esac
check
N02_BASH
)
remote() {
  { printf '%s\n' 'set -euo pipefail'; printf 'mode=%q\n' "$1"
    for k in NODE SID SERVICE TASK IMAGE IMAGE_ID REPO_DIGEST CID W CORTE FILE_ID MYSQL_BIN DUMP_BIN SOCK SCHEMA UUID MYSQL_VERSION MYSQL_VENDOR ADMIN_PLUGIN; do
      printf '%s=%q\n' "$k" "${!k}"
    done
    printf '%s\n' "$REMOTE"
  } | "${SSH[@]}" "$N02" 'sudo -n /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C /bin/bash --noprofile --norc -s' 2>/dev/null
}
remote estimate > "$RUN/alocacao.tsv"
```

**Gate de espaço, antes de `remote dump`.** `DATA_LENGTH + INDEX_LENGTH` é estimativa de alocação, **não** contagem, tamanho máximo do SQL ou promessa de compressão. Dimensionar em bytes, inclusive escapes, hex, um cabeçalho INSERT por linha, pior linha em RAM, índices reconstruídos, InnoDB, temporários e sistema da VM. Registrar orçamentos independentes: `CIPHER_MAX` para a saída cifrada sem depender de ganho gzip, `VM_DATA` para datadir/tmpfs e temporários, `VM_RAM` para toda a VM, `VM_DISK` para crescimento do volume UTM (sem payload), `HOST_KEEP` e `RAM_KEEP` como reservas positivas do Mac. Com VM desligada, `VM_PARENT` no volume real do bundle. Abaixo, pisos conservadores, não substitutos da avaliação do DBA; aumentar se necessário. Sem RAM/armazenamento verificáveis para a restauração, não iniciar a exportação.

```bash
: "${VM_PARENT:?}" "${CIPHER_MAX:?}" "${VM_DATA:?}" "${VM_RAM:?}" "${VM_DISK:?}" "${HOST_KEEP:?}" "${RAM_KEEP:?}"
python3 -I - "$RUN" "$VM_PARENT" "$CIPHER_MAX" "$VM_DATA" "$VM_RAM" "$VM_DISK" "$HOST_KEEP" "$RAM_KEEP" "${TABLES[@]}" <<'PY'
import os,re,subprocess,sys
from pathlib import Path
run,vm=sys.argv[1:3]; budgets=sys.argv[3:9]; tables=sys.argv[9:]
if not all(re.fullmatch(r'[1-9][0-9]*',x) for x in budgets): sys.exit('Orçamento inválido')
cipher,data,ram,disk,keep,rkeep=map(int,budgets)
rows=[x.split('\t') for x in (Path(run)/'alocacao.tsv').read_text('ascii').splitlines()]
if sorted(tables)!=[r[0] for r in rows] or not all(len(r)==3 and all(re.fullmatch(r'[0-9]+',s) for s in r[1:]) for r in rows): sys.exit('Estimativa incompleta')
allocated=sum(int(r[1])+int(r[2]) for r in rows); gib=1<<30
if cipher<4*allocated+gib or data<3*allocated+gib or ram<data+2*gib: sys.exit('Orçamento insuficiente')
def free(path):
    fs=os.statvfs(path); return fs.f_frsize*fs.f_bavail
same=os.stat(run).st_dev==os.stat(vm).st_dev
# APFS pode compartilhar o mesmo pool entre volumes com st_dev distintos: reservar a soma em ambos.
if min(free(run),free(vm))<cipher+disk+keep: sys.exit('Espaço insuficiente no Mac/UTM')
s=subprocess.check_output(['/usr/bin/vm_stat'],text=True); page=re.search(r'page size of ([0-9]+) bytes',s); pages=re.search(r'^Pages free:\s*([0-9]+)\.$',s,re.M)
if not page or not pages or int(page[1])*int(pages[1])<ram+rkeep: sys.exit('RAM livre insuficiente no Mac')
print('alocacao_bytes=%d teto_cifra=%d tmpfs_vm=%d ram_vm=%d disco_vm=%d mesmo_volume=%s'%(allocated,cipher,data,ram,disk,same))
PY
```

### 7B.3 — Uma leitura, uma cifra, seis contagens do mesmo snapshot

Um só `mysqldump`, **uma transação consistente** para as seis tabelas. A exatidão vem dos INSERTs emitidos por essa transação, não de `TABLE_ROWS`, de `COUNT(*)` separado na origem ou de seis invocações de dump. Acompanhar a progressão estrutura → dados de cada tabela (inclusive vazia) → rodapé final. Contar somente linhas integrais `INSERT INTO \`tabela\` VALUES (…);` com **uma** tupla: o analisador reconhece valores entre aspas e escapes, não divide em `),(` dentro de um campo. Formato novo, linha excessiva, alvo estranho ou final incompleto: falha fechada. O filtro passa os bytes originais sem imprimir amostras. Nenhum SQL/arquivo gzip no N02 ou Mac. No Mac, gzip **em pipe**, depois age para um único destinatário pinado; só então gravar o `.partial` cifrado.

```bash
COUNT_FILTER=$(cat <<'PY'
import os,re,sys
T=[t.encode('ascii') for t in sys.argv[1:]]; counts=dict.fromkeys(T,0)
structure=re.compile(rb'-- Table structure for table `([^`]+)`\n'); data=re.compile(rb'-- Dumping data for table `([^`]+)`\n')
insert=re.compile(rb'INSERT INTO `([^`]+)` VALUES \(')
scalar=re.compile(rb"(?:NULL|0x[0-9A-Fa-f]*|[-+]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][-+]?[0-9]+)?)")
chunk=re.compile(rb"[^'\\\r\n]+")
def parse_values(b,i):
    while True:
        if b[i:i+1]==b"'":
            i+=1
            while True:
                m=chunk.match(b,i)
                if m: i=m.end()
                if b[i:i+1]==b'\\' and i+1<len(b) and b[i+1] not in (10,13): i+=2
                elif b[i:i+2]==b"''": i+=2
                elif b[i:i+1]==b"'": i+=1; break
                else: raise ValueError()
        else:
            m=scalar.match(b,i)
            if not m: raise ValueError()
            i=m.end()
        if b[i:i+1]==b',': i+=1; continue
        if b[i:]!=b');\n': raise ValueError()
        break
seen=set(); current=None; phase='start'; done=False; limit=64<<20
try:
    while True:
        b=sys.stdin.buffer.readline(limit+1)
        if not b: break
        if len(b)>limit or not b.endswith(b'\n') or done: raise ValueError()
        if b.startswith(b'-- Table structure for table'):
            m=structure.fullmatch(b)
            if not m or phase not in ('start','data') or m[1] not in counts or m[1] in seen: raise ValueError()
            current=m[1]; seen.add(current); phase='structure'
        elif b.startswith(b'-- Dumping data for table'):
            m=data.fullmatch(b)
            if not m or m[1]!=current or phase!='structure': raise ValueError()
            phase='data'
            os.write(4,b'dados\t'+current+b'\n')  # progresso privado: só enum validado
        elif re.match(rb'(?i)\s*(?:INSERT|REPLACE)\b',b):
            m=insert.match(b)
            if not m or m[1]!=current or phase!='data': raise ValueError()
            parse_values(b,m.end()); counts[current]+=1
        elif b.startswith(b'-- Dump completed'):
            if not re.fullmatch(rb'-- Dump completed on [0-9-]+\s+[0-9:]+\n',b) or phase!='data' or seen!=set(T): raise ValueError()
            done=True
        sys.stdout.buffer.write(b)
    if not done: raise ValueError()
    sys.stdout.buffer.flush()
    with os.fdopen(3,'wb') as f:
        for t in T: f.write(t+b'\t'+str(counts[t]).encode()+b'\n')
except Exception: sys.exit(1)  # jamais formatar a exceção/linha SQL
PY
)
# Só bytes já cifrados chegam a este gravador; criação exclusiva, teto e fsync.
CIPHER_SINK='import os,sys
p,n=sys.argv[1:]; left=int(n)
with open(p,"xb") as f:
 while True:
  b=sys.stdin.buffer.read(1<<20)
  if not b: break
  if len(b)>left: sys.exit(1)
  f.write(b); left-=len(b)
 f.flush(); os.fsync(f.fileno())'
START=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
set -C
set +e
remote dump | python3 -I -c "$COUNT_FILTER" "${TABLES[@]}" 3>"$RUN/snapshot-counts.tsv" 4>"$RUN/progresso.tsv" 2>/dev/null |
  gzip -c 2>/dev/null | age -r "$RECIPIENT" 2>/dev/null | python3 -I -c "$CIPHER_SINK" "$PART" "$CIPHER_MAX" 2>/dev/null
rc=("${PIPESTATUS[@]}"); set -e
[[ ${rc[*]} == '0 0 0 0 0' && -s $PART && -s $RUN/snapshot-counts.tsv ]] || { printf '%s\n' '7B bloqueada: fluxo parcial; encerrar a janela DBA.' >&2; exit 1; }
END=$(date -u '+%Y-%m-%dT%H:%M:%SZ'); BYTES=$(stat -f '%z' "$PART"); HASH=$(shasum -a 256 < "$PART"); HASH=${HASH%% *}
[[ $HASH =~ ^[0-9a-f]{64}$ && ! -e $FINAL && ! -L $FINAL ]]
ln "$PART" "$FINAL"; rm -- "$PART"  # promoção exclusiva do mesmo inode, sem copiar
printf 'arquivo=%s\ninicio_utc=%s\nfim_utc=%s\nbytes=%s\nsha256=%s\n' "$FINAL" "$START" "$END" "$BYTES" "$HASH" > "$RUN/recibo-privado.txt"
cat "$RUN/snapshot-counts.tsv" >> "$RUN/recibo-privado.txt"
```

**Encerrar já a janela no N02**, também em interrupção. O DBA confirma término do processo de leitura/transação no CID original por observação privada sem texto SQL; corte do SSH/remoção do arquivo **não** prova que o processo saiu. Executar `admin_finish` e verificar ausências pelo recibo de §2 (inclusive `W`, FIFO, `admin.cnf`, diretório e watchdog de limpeza; recolher `Result` se disparou). Não remover por glob nem procurar credencial substituta; limpeza incerta bloqueia a fase. O ensaio UTM não precisa nem deve manter a rota DBA aberta.

### 7B.4 — Restaurar offline e provar as seis igualdades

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
(( mem*1024 >= VM_DATA && space >= VM_DATA ))
[[ $(age-keygen -y "$IDENTITY" 2>/dev/null) == "$RECIPIENT" ]]
file=$LAB/snapshot.sql.gz.age
[[ -f $file && ! -L $file && $(stat -c '%s' "$file") == "$BYTES" ]]
sum=$(sha256sum < "$file"); [[ ${sum%% *} == "$HASH" ]]
M=(/usr/bin/env -i LC_ALL=C PATH=/usr/bin:/bin HOME=/nonexistent MYSQL_HISTFILE=/dev/null MYSQL_TEST_LOGIN_FILE=/nonexistent/.mylogin.cnf /usr/bin/mysql --no-defaults --protocol=SOCKET "--socket=$LAB_SOCK" --user=root --batch --raw --skip-column-names --skip-reconnect --local-infile=0)
query() { "${M[@]}" -e "$1" 2>/dev/null; }
actual=$(query 'SELECT @@server_uuid,VERSION(),@@version_comment,CURRENT_USER(),@@global.log_bin,@@global.general_log,@@global.slow_query_log,@@global.tmpdir,@@global.datadir;')
expected=$(printf '%s\t%s\t%s\troot@localhost\t0\t0\t0\t%s\t%s/' "$RESTORE_UUID" "$MYSQL_VERSION" "$MYSQL_VENDOR" "$TEMP_DIR" "$DATA_DIR")
[[ $actual == "$expected" ]]
[[ $(query "SELECT COUNT(*) FROM information_schema.schemata WHERE schema_name='retention_7b_test';") == 0 ]]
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
printf 'Restauração 7B conferida (UTC %s)\n%s\n' "$(date -u '+%FT%TZ')" "$restored"
```

No registro privado do Mac, confrontar ainda **cada par** origem-do-stream/restaurada com os números no recibo, anotar UTC da prova, VM/versão, tamanho e SHA-256 relidos, resultado do fechamento DBA, identificadores não secretos de custódia, responsável pela cópia, retenção/prazo decidido por Felippe e resultado da limpeza da VM. Não recontar produção se houver divergência. Desligar **sem salvar estado**, desanexar chave e compartilhamento, descartar VM, RAM e discos de ensaio; conferir no UTM ausência de VM/discos/snapshots/estado salvo e no Mac presença de **um único** backup final cifrado, no caminho absoluto privado registrado, sem `.partial` nem SQL em claro. Guardar a identidade em custódia separada. Não transferir a cópia para N02, chat, PR ou outra nuvem.

**Mac — fechar o recibo**, somente após conferir no hipervisor a baixa da VM, das montagens e dos discos e receber o fechamento do DBA. Informar `RESTORED_COUNTS` com exatamente as seis linhas de agregados mostradas na VM (sem o cabeçalho; nunca SQL). `RESTORE_UTC` é o horário observado **na VM**, não um horário inventado. Não escrever marca de sucesso se qualquer uma dessas evidências faltar.

```bash
: "${RESTORED_COUNTS:?}" "${RESTORE_UTC:?}" "${DBA_CLEAN:?}" "${VM_CLEAN:?}"
[[ $DBA_CLEAN == confirmado && $VM_CLEAN == confirmado && $RESTORE_UTC =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]]
[[ -f $FINAL && ! -L $FINAL && ! -e $PART && ! -L $PART ]]
[[ $(stat -f '%u:%Lp:%l:%z' "$FINAL") == "$(id -u):600:1:$BYTES" ]]
sum=$(shasum -a 256 < "$FINAL"); [[ ${sum%% *} == "$HASH" ]]
printf '%s\n' "$RESTORED_COUNTS" | cmp -s - "$RUN/snapshot-counts.tsv"
printf 'restore_utc=%s\nmysql=%s (%s)\nrestauradas:\n%s\nlimpeza_dba=%s\nlimpeza_vm=%s\n' \
  "$RESTORE_UTC" "$MYSQL_VERSION" "$MYSQL_VENDOR" "$RESTORED_COUNTS" "$DBA_CLEAN" "$VM_CLEAN" >> "$RUN/recibo-privado.txt"
```

**Falha ou interrupção em qualquer ponto:** parar sem fase 8. Não promover parcial, não anexar linhas nem diagnósticos literais, não gerar segunda cópia nem sobrescrever a primeira. Reconciliar a janela, o diretório novo e a chave; identificar os artefatos próprios da tentativa e, com o responsável, eliminar apenas o parcial cifrado/VM descartável identificados. Um arquivo completo cuja prova falhou fica isolado, não “validado”. Falta de espaço, chave indisponível, pin divergente, retorno ambíguo, restauração parcial, hash ou uma contagem diferente bloqueiam a liberação. Nova tentativa exige decisão e nova janela, nunca retry automático.

**Entrega a Felippe:** no tópico, somente estado da cópia, seis contagens agregadas origem/restauração, igualdade, integridade e limpeza (ou bloqueio concreto); caminhos, chaves, host pins, recibo detalhado e payload ficam privados. Obter o aceite explícito da **7B** antes do pedido separado da **8**. Este backup é uma salvaguarda pré-ativação: se um dia for preciso recuperar, restaurar offline e selecionar **somente a campanha explicitamente aprovada**, com chaves e vínculos revisados; nunca importar estas seis tabelas inteiras sobre produção. O aceite não autoriza recuperação, deleção, ativação ou agendamento.

## Fase 8 — onda manual com manifesto aprovado

**Três paradas distintas:** (8A) aprovar, instalar e conferir a rota local; (8B) autorizar somente a descoberta e parar; (8C) Felippe aprova os **bytes e as três primeiras campanhas** antes da exclusão. Exigir o aceite da fase 7 e da restauração 7B. As janelas são exclusivas, timer `disabled/inactive`, mesmos pins, release, DNS e credenciais das fases 3–6. Conferir os destinatários do relatório pela leitura local da fase 6. Não iniciar a rotina como root, por shell de login, por `nsenter`, por `nightly` nem por uma unidade transitória com isolamento diferente. Não transmitir ao tópico o manifesto, nomes de campanhas, payload ou credenciais.

### 8A — instalar a rota volátil (aprovação própria, sem despacho)

Na release instalada o hook só reconhece três modos. Usamos **`check` apenas como etiqueta interna do lease**, não como comando de aplicação: um controlador local em `/run/systemd/system/nucleo-retention-wave@.service` chama os **mesmos** `prepare/run/clean` da release. Um `ExecStartPre` adicional monta a configuração **daquela invocação** antes de `run`: o único override `zz-wave.conf` é de um worker com ID exato, nunca do template ou do `@check` habitual. O helper original ainda confere a montagem e controla o ciclo de vida do worker. O DNS, `User`, `StateDirectory`, `LoadCredential`, namespace e hardening vêm do worker da fase 5. Um restart não reutiliza a autorização de execução. Nenhuma unidade tem `[Install]` novo e não se cria dependência de boot.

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
  j=$(systemctl list-jobs --full --no-legend --no-pager) || return 1
  awk '$2 ~ /^nucleo-retention/ {bad=1} END{exit bad+0}' <<< "$j" || return 1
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
mkdir -m 0700 -- "$W"; stat -c '%n %d:%i %u:%g %a' "$W"
set -C
cat >"$W/stage.py" <<'PY'
# Executado por python3 -I, só no ExecStartPre root do controlador manual.
import hashlib, os, re, stat, subprocess, sys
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
    st=p.lstat(); print(str(p),st.st_dev,st.st_ino,st.st_size,flush=True)
mode,=sys.argv[1:]; iid=os.environ['INVOCATION_ID']; need(os.geteuid()==0 and mode in ('discover','apply') and re.fullmatch('[a-f0-9]{32}',iid))
need(w.resolve(strict=True)==w and w.stat().st_uid==0 and stat.S_IMODE(w.stat().st_mode)==0o700)
need(val('nucleo-retention.timer','UnitFileState')=='disabled' and val('nucleo-retention.timer','ActiveState')=='inactive')
need(all(not os.path.lexists(state/k) for k in ('PAUSE','RUNNING','BATCH')))
worker='nucleo-retention-worker@'+iid+'-check.service'; template='nucleo-retention-worker@.service'
lease=Path('/run/netns/.nucleo-retention-state')/(iid+'-check'); need((lease/'ready').is_file())
base=e/template; dns=e/(template+'.d')/'dns.conf'
need(base.read_bytes()==(o/template).read_bytes() and headers(worker)==[str(base),str(dns)])
need(dns.read_text()=='[Unit]\nAssertFileNotEmpty=/etc/resolv.conf\n\n[Service]\nBindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf\n')
need(Path('/etc/nucleo-retention/resolv.conf').read_bytes()==b'nameserver 127.0.0.11\n')
# Consumir um bilhete root exclusivo; mesmo outro start com outro ID não pode reutilizá-lo.
ticket=w/(mode+'.permit'); consumed=w/(mode+'.used'); need(not os.path.lexists(consumed))
os.link(ticket,consumed,follow_symlinks=False); ticket.unlink(); st=consumed.lstat()
need(stat.S_ISREG(st.st_mode) and st.st_uid==0 and stat.S_IMODE(st.st_mode)==0o600 and st.st_nlink==1)
permit=consumed.read_text('ascii').strip(); extra=''; guard=''
if mode=='discover':
    need(permit=='discover' and not os.path.lexists(file))
else:
    need(re.fullmatch('[0-9a-f]{64}',permit) and hashlib.sha256((w/'sealed'/file.name).read_bytes()).hexdigest()==permit)
    # Laudo de Felippe prende bytes, não um pathname gravável pelo usuário do serviço.
    extra='BindReadOnlyPaths='+str(w/'sealed')+':'+str(file.parent)+'\n'
    guard='test "$$(/usr/bin/findmnt -rn -M '+str(file.parent)+' -o VFS-OPTIONS | /usr/bin/cut -d, -f1)" = ro; test "$$(/usr/bin/sha256sum '+str(file)+')" = "'+permit+'  '+str(file)+'"; '
frag=('[Service]\n'+extra+'ExecStart=\nExecStart=/bin/sh -euc \'test /proc/self/ns/net -ef /run/netns/nucleo-retention-proxy; '
      +'export AWS_SHARED_CREDENTIALS_FILE="$${CREDENTIALS_DIRECTORY:?}/aws-credentials" RETENTION_LIMIT=3; '
      +guard+'exec /opt/nucleo-retention/bin/node /opt/nucleo-retention/release/scripts/retention-routine.mjs '+mode+' '+str(file)+"'\n").encode()
folder=u/(worker+'.d'); f=folder/'zz-wave.conf'; create(w/(mode+'.invocation'),(iid+'\n').encode(),0o600)
create(w/(mode+'.expected'),frag,0o600); folder.mkdir(mode=0o755); folder.chmod(0o755); record(folder)
create(f,frag,0o644); record(f)
subprocess.run(['/usr/bin/systemd-analyze','verify',worker],check=True)
ctl('daemon-reload'); need(headers(worker)==[str(base),str(dns),str(f)] and f.read_bytes()==frag)
need(val(worker,'NeedDaemonReload')=='no' and val(worker,'User')=='nuclia' and val(worker,'NetworkNamespacePath')=='/run/netns/nucleo-retention-proxy')
print('Definição efetiva do worker verificada; modo manual:',mode,flush=True)
PY
# Bytes exatos do controlador: só estas substituições no template verificado da release.
python3 -I - "$O/nucleo-retention@.service" "$W/controller.expected" <<'PY'
import pathlib,sys
p,out=map(pathlib.Path,sys.argv[1:]); t=p.read_bytes()
for action in (b'prepare',b'run',b'clean'):
    old=b'nucleo-retention-netns.py '+action+b' %i'; assert t.count(old)==1
    t=t.replace(old,b'nucleo-retention-netns.py '+action+b' check')
mark=b'ExecStart=+'; assert t.count(mark)==1
t=t.replace(mark,b'ExecStartPre=+/usr/bin/python3 -I /run/nucleo-retention-wave/stage.py %i\n'+mark)
with out.open('xb') as f: f.write(t)
PY
cat "$W/controller.expected" >"$P"; chmod 0644 "$P"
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
  systemctl start "$n" || rc=$?
  systemctl show "$n" -p Result -p ExecMainStatus || post=1
  journalctl --since "$started" -u "$n" -o cat --no-pager || post=1
  id=$(cat -- "$W/$mode.invocation") || return 1
  [[ $id =~ ^[0-9a-f]{32}$ ]] || return 1
  worker=nucleo-retention-worker@$id-check.service
  journalctl --since "$started" -u "$worker" -o cat --no-pager >"$W/$mode.journal" || return 1
  result=$(prop "$n" Result) || return 1; [[ $result == success ]] || post=1
  [[ ! -e /run/netns/nucleo-retention-proxy && ! -L /run/netns/nucleo-retention-proxy ]] || post=1
  [[ ! -e /run/netns/.nucleo-retention-state/$id-check && ! -L /run/netns/.nucleo-retention-state/$id-check ]] || post=1
  (( rc == 0 && post == 0 )) || return 1
  quiet8 || return 1
}
quiet8 || exit 1
( umask 077; set -C; printf 'discover\n' >"$W/discover.permit" )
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
sha256sum -- "$sealed"; stat -c '%n %d:%i %u:%g %a %s' "$W/sealed" "$sealed"
jq -e '.campaigns|length>=3' "$sealed" >/dev/null
jq '{createdAtUtc,cutoffUtc,skips,lista:.campaigns,primeiras_tres:.campaigns[:3]}' "$sealed"  # privado
```

Felippe revisa o arquivo completo, os pins, validade de 24 h, motivos de pulo e as três primeiras na ordem da própria release (mensagens+erros, depois notificações, depois compromisso). Para cada uma identificar **B/M/E/N e as quatro contagens Ghost**. Na VM restaurada da 7B, localizar os pais por `BINARY siteId` e `SHA2(batchId,256)` e os filhos pelos vínculos descritos na reversão abaixo; exigir iguais contagens, conjuntos de chaves e conteúdo ao pré-apply mediante leitura DBA privada. Sem cobertura comprovada daquelas três campanhas, inclusive alterações tardias, **não autorizar a onda**. Congelar alterações concorrentes nesse escopo durante conferência e aplicação; não interromper o proxy nem ampliar a cópia para contornar divergência. Vincular em privado o SHA-256 completo, as três selecionadas, recibo da 7B e validade. Uma descoberta nova exige novo arquivo, revisão e aprovação; nunca editar a lista para fazê-la passar.

### 8C — aplicar só os bytes aprovados e conferir três resultados

**Novo sim de Felippe** especificando o SHA que ele revisou, três tentativas e uma única execução. Ler o SHA do registro independente, não de uma substituição de comando no arquivo local. `pins.env` permanece `simulate/10`; o override fixa `RETENTION_LIMIT=3` **no processo**, depois de carregar `EnvironmentFile`. Somente a ação posicional `apply` dessa unidade autoriza DML; nenhum `nightly` (nem em modo simulate) despacha a onda.

```bash
quiet8 || exit 1
IFS= read -rp 'SHA-256 do manifesto aprovado por Felippe: ' approved </dev/tty
[[ $approved =~ ^[0-9a-f]{64}$ ]] || exit 1
sum=$(sha256sum -- "$sealed"); [[ ${sum%% *} == "$approved" ]] || exit 1
sum=$(runuser -u nuclia -- sha256sum -- "$M"); [[ ${sum%% *} == "$approved" ]] || exit 1
( umask 077; set -C; printf '%s\n' "$approved" >"$W/apply.permit" )
wave_start apply || { printf 'PARAR e reconciliar; não reenviar nem rearmar.\n' >&2; exit 1; }
jq -Rsec --slurpfile m "$sealed" '
  split("\n")|map(fromjson?|objects|select(.mode=="apply"))|select(length==1)|.[0] as $s |
  select($s.status=="completed" and $s.reason==null and $s.limit==3 and $s.attempted==3 and $s.succeeded==3 and ($s.receipts|length)==3) |
  [range(3) as $i | $s.receipts[$i] as $r | $m[0].campaigns[$i] as $c |
     ($r.state=="committed_proxy_verified_ghost_pending" and $r.ghostVerified==true and $r.campaignSha256==$c.campaignSha256 and $r.counts==$c.counts)] | all' "$W/apply.journal" >/dev/null
```

Conferir a entrega do relatório da **mesma invocação** no tópico e o journal privado; confrontar os três resultados com o manifesto e o recibo do backup. O nome do recibo `...ghost_pending` sozinho não fecha: a mesma entrada deve trazer `ghostVerified=true`. Um pulo consome tentativa; não completar três com uma quarta campanha. Em `halted`, `locked`, `PAUSE`, commit incerto, leitura do proxy inconclusiva, `ghost_readback_failed`, relatório faltante ou limpeza incerta: manter o timer parado; identificar dono/escopo via recibos e releitura independente de proxy e Ghost; **não rearmar**, não apagar `RUNNING/BATCH`, não repetir `apply`. Não usar o nome do manifesto ou `Result=success` sozinho como prova de commit.

### 8D — retirar a rota local; rollback de dados é outra autorização

Ao terminar, arquivar no registro privado os recibos de criação (incluindo os do journal do controlador), listas/identidades, hashes e as duas saídas agregadas. O manifesto original continua no diretório de manifestos. Para desfazer a rota após uma **onda limpa**, obter autorização para remover só os objetos comprovadamente criados. Antes de **qualquer** remoção comparar tipos reais, `dev:ino`, donos, bytes/hash e listas de entradas (inclusive ocultas) com os recibos da instalação e das duas invocações; conferir ausência de `*.permit`, apenas `*.used` consumidos e ausência de jobs/leases. Em falha parcial, revogar bilhete não consumido apenas com seu dono e identidade confirmados e nenhum start pendente; não usar o bloco de caminho feliz para apagar evidência. Este rollback local não restaura campanha.

```bash
quiet8 || exit 1
cmp -- "$W/controller.expected" "$P"
for mode in discover apply; do
  id=$(cat "$W/$mode.invocation"); [[ $id =~ ^[0-9a-f]{32}$ ]]
  dir=$U/nucleo-retention-worker@$id-check.service.d
  cmp -- "$W/$mode.expected" "$dir/zz-wave.conf"
  ( unset GLOBIGNORE; shopt -s dotglob nullglob; entries=("$dir"/*); [[ ${#entries[@]} == 1 && ${entries[0]} == "$dir/zz-wave.conf" ]] )
  [[ ! -e $W/$mode.permit && ! -L $W/$mode.permit ]]
done
for mode in discover apply; do
  id=$(cat "$W/$mode.invocation"); dir=$U/nucleo-retention-worker@$id-check.service.d
  unlink "$dir/zz-wave.conf"; rmdir -- "$dir"
done
unlink "$P"; systemctl daemon-reload
for mode in discover apply; do
  n=nucleo-retention-wave@$mode.service
  load=$(prop "$n" LoadState) || [[ $load == not-found ]]; [[ $load == not-found ]]
  for suffix in journal used invocation expected; do unlink "$W/$mode.$suffix"; done
done
unlink "$sealed"; rmdir -- "$W/sealed"; unlink "$W/controller.expected"; unlink "$W/stage.py"; rmdir -- "$W"
[[ ! -e $W && ! -L $W && ! -e $P && ! -L $P ]]; quiet8 || exit 1
```

**Recuperar uma exclusão confirmada (por campanha, nunca replay).** Manter pausa e timer parado. Se o commit é incerto, a primeira ação é leitura independente, não `INSERT`: confrontar todas as PKs e `messageId`/`notificationId` da campanha, escopo do tenant, recibo e estado Ghost; nem zero pais nem totais iguais bastam. Sem certeza do que foi excluído, não restaurar. Se houver apenas rollback anterior ao commit, não há dados a reinserir.

1. Revalidar hash/tamanho/custódia da cópia 7B; restaurar **o mesmo cifrado** em nova VM isolada como em 7B.4 e repetir as seis contagens. Para o SHA da campanha autorizado, selecionar na VM e na leitura pré-apply os mesmos pais e seus filhos (parâmetros vinculados pelo cliente, nunca valores literais no PR). Usar em cada `SELECT` o mesmo prefixo `WITH`:

   ```sql
   WITH pais AS (SELECT id FROM NewsletterBatch WHERE BINARY siteId=BINARY ? AND SHA2(batchId,256)=?)
   SELECT b.* FROM NewsletterBatch b JOIN pais ON pais.id=b.id;
   -- Mesmo WITH acima, em consultas separadas:
   -- SELECT m.* FROM NewsletterMessages m JOIN pais ON pais.id=m.newsletterBatchId;
   -- SELECT e.* FROM NewsletterErrors e JOIN pais ON pais.id=e.newsletterBatchId;
   -- SELECT n.* FROM NewsletterNotifications n JOIN NewsletterMessages m ON m.messageId=n.messageId JOIN pais ON pais.id=m.newsletterBatchId;
   ```

2. Conferir B/M/E/N, PKs, vínculos e digest por linha **de todas as colunas**, na ordem do DDL (valores tipados, `NULL` distinto de vazio, timestamps em UTC, sem normalizar HTML ou JSON). Guardar na estação privada chaves e digests pré-apply vinculados ao SHA do manifesto; não no tópico. Mudança desde a cópia única, dados ausentes, origem incerta ou chave em uso impedem restauração automática. Não inferir linhas do Ghost, não recompor eventos brutos.
3. Sob **aprovação específica de Felippe para recuperação**, DBA abre nova janela por socket pinado; schema/UUID, DDL, InnoDB e ausência de triggers com efeitos laterais conferidos. Com escritores do escopo impedidos, preparar na VM apenas as linhas cuja exclusão ficou comprovada. Transferi-las em stream privado/autenticado, com parâmetros tipados, nunca um dump das seis tabelas sobre produção. Não deixar spool no N02. Numa única conexão/transação por campanha: verificar ausência por **todas** as PKs, chaves únicas e referências inclusive de órfãs/transacional; inserir com listas explícitas de colunas e PKs originais, na ordem **NewsletterBatch → NewsletterMessages → NewsletterErrors → NewsletterNotifications**. Não usar `IGNORE`, `REPLACE`, upsert, `DROP` ou desligar FKs. Zero DML em `SystemMails`, órfãs ou Ghost.
4. Antes de `COMMIT`, reler por chave: mesmas contagens e mesmos digests da VM e do registro pré-apply. Em erro/colisão/linha extra, `ROLLBACK` e parar. Depois de commit, repetir por **outra conexão** e conferir Ghost inalterado; ACK perdido ou pós-leitura divergente exige reconciliação, não reenvio. Fechar a janela DBA, descartar os derivados/VM conforme 7B. Relatar só agregados. O retorno de dados não autoriza próxima onda nem timer.
