# DBA no N02: credencial do proxy, sem tocar em campanhas

**Plano futuro, não um instalador.** Escopo: uma conta nova `newsletter_retention`@`127.0.0.1` no MySQL existente, sete grants e dois arquivos de retenção no N02 e, somente se a rota temporária for aprovada, o `ADMIN_CNF` e seu diretório efêmero dentro da tarefa. Não criar schema, publicar porta, reiniciar, alterar logs, instalar pacote, iniciar a rotina ou habilitar o timer de retenção. Não executar nada sem janela e autorização próprias. Os blocos são para o DBA (salvo os testes externos de T3), em sequência, numa sessão Bash root privada do N02; a transmissão do segredo é não interativa. No caso de `ADMIN_CNF` temporário, registrar em privado início e prazo final absolutos (UTC) **antes** da abertura e o fim efetivo depois. O arquivo só pode existir nessa janela: ela termina no primeiro destes eventos: sucesso do §7, conclusão da reconciliação do §8 ou prazo final. Em saída ou sinal tratável, limpar já; se a sessão morrer sem trap, o timer independente da sessão limpa antes do prazo. **Qualquer divergência: parar**, não adaptar aos dados observados.

**Pré-requisito desta versão:** concluir a [janela isolada do journal](journal-promotion.md) antes de conceder os grants. Conta já existente: usar somente o delta autorizado naquele roteiro, não repetir CREATE.

1. **Obter os pins antes de consultar o alvo.** Do inventário aprovado/DBA (canal independente), obter: ID de nó Swarm do N02 (`NODE`), nome e ID exatos do serviço (`SERVICE`, `SID`), ID da única tarefa atual (`TASK`), referência exata da spec (`IMAGE`, por digest ou pela exceção de tag abaixo) e ID local esperado da imagem dessa plataforma (`IMAGE_ID`, mesmo pin de `proxy-image-id` da unidade; não confundir com digest do manifesto), schema existente e UUID (`SCHEMA`, `UUID`), SHA-256 em hex minúsculo do **DER SubjectPublicKeyInfo da chave RSA pública de autenticação** (`RSA_SHA`). Não é o certificado TLS. O par schema/UUID precisa coincidir com os pins independentes do proxy aprovados na fase 1, não com os do Ghost; `pins.env` só será criado na fase 5. Não descobrir o valor “esperado” consultando o mesmo endpoint. O N02 precisa ser manager do Swarm: `check_task` consulta o serviço pelo socket local. Confirmar com `docker info` (`Swarm.ControlAvailable` verdadeiro e `Swarm.NodeID` pinado; guarda do §2); se não for manager, parar sem trocar de daemon. No manager autorizado, conferir só os campos necessários: `docker service inspect --format '{{.ID}} {{.Spec.Name}} {{.Spec.TaskTemplate.ContainerSpec.Image}}' "$SERVICE"` e `docker service ps --no-trunc --filter desired-state=running --format '{{.ID}} {{.Node}} {{.CurrentState}}' "$SERVICE"`. Exigir uma única tarefa Running, no N02, sem rollout. Confirmar que nenhum mount substitui os binários.

   **Imagem por tag (opção A).** Antes do DDL, um revisor consulta o registro por canal independente da tarefa e do cache do N02. Registrar em privado a tag, o repositório, o instante e a referência `repositório@sha256:…` publicada para a tag (`REPO_DIGEST`). Não confundir digest do índice multi-plataforma, do manifesto da plataforma e ID local de configuração: exigir correspondência no mesmo nível, não substituir um pelo outro. A referência da spec deve ser literalmente `IMAGE`, a tag local e a tarefa devem apontar para o `IMAGE_ID` da fase 1, e `RepoDigests` da imagem local deve conter **exatamente uma entrada no total**, literalmente igual a `REPO_DIGEST` na grafia aprovada. Uma segunda entrada, mesmo de outro repositório ou duplicada, bloqueia a janela. Fixar **`IMAGE_ID` + `REPO_DIGEST`**, nunca a tag sozinha. Revalidar a evidência do registro na janela antes do DDL; em mudança, falta de evidência ou ambiguidade, parar, sem pull/retag. Para `IMAGE` já pinada por digest, o próprio digest aprovado é a referência esperada.

   **Fonte de `RSA_SHA`.** Aceita-se a cópia da chave pública previamente fixada em `cachingRsaPublicKey` na configuração de conexão do proxy em produção. Se a opção aponta para arquivo, usar os bytes desse arquivo aprovado, não o nome do caminho. Por canal privado, processar **só a chave pública** com `openssl pkey -pubin -outform DER | sha256sum` (exigir sucesso de ambos com `pipefail`) e registrar o SHA-256 do DER SPKI. Não imprimir a URL, configuração ou credencial do proxy, nem usar essa credencial. Chave obtida dinamicamente ou ausente não é pin. O status de `performance_schema` do alvo serve apenas à comparação posterior (§5), nunca para formar a expectativa.

   Para a publicação existente usada pelo proxy no N01, exigir **todas** as evidências abaixo antes do DDL; não criar nem reconfigurar portas ou firewall nesta janela:

   - **Publicação única.** Comparar a configuração declarada e a efetiva do serviço (`.Spec.EndpointSpec.Ports` e `.Endpoint.Ports`) com o pin aprovado: uma única entrada TCP, porta publicada 1306 → alvo 3306, `PublishMode=host`. Conferir a publicação da tarefa e os listeners no N02; parar se houver porta adicional, modo ingress ou caminho alternativo não controlado.
   - **Internet bloqueada.** Registrar em privado a regra efetiva do firewall do provedor, atestada por Felippe para o N02, e o resultado negativo de um teste TCP à porta publicada no endereço público, de fora da infraestrutura e sem VPN. Cobrir IPv6 também se houver endereço público roteável. Um timeout isolado não comprova a política.
   - **Ingresso externo na porta publicada: só o N01 pela WireGuard.** Exigir o filtro local na tabela `raw`, em `PREROUTING`, antes do DNAT do Docker. `DOCKER-USER` sozinho não basta: a `ts-forward` do Tailscale aceita `tailscale0` em `FORWARD` antes dele. Para a porta publicada, admitir apenas ingresso pela interface WireGuard com a origem de túnel exclusiva do N01; descartar todo o restante do TCP/1306 em IPv4 e IPv6 (sem origem autorizada numa família, descartar tudo nessa família). Não liberar a sub-rede inteira.
   - **Filtro ativo na janela; boot deliberadamente sem dependência obrigatória (D1).** A unidade é defesa em profundidade: `Before=` e `WantedBy=` do Docker, **não** `Requires=`/`RequiredBy=` nessa relação. Por decisão de Felippe, a unidade não aguarda a rede; se ela falhar no boot o Docker ainda sobe (torná-lo dependente do sucesso do filtro derrubaria todos os contêineres do N02); sem o filtro a publicação volta à exposição anterior aos peers WireGuard e Tailscale, com autenticação MySQL e internet barrada pelo provedor. A restrição do principal ao loopback não depende desse filtro. **Na janela a política é diferente:** sem filtro carregado, ativo, bem-sucedido e com regras efetivas, parar. Verificações no §1b; não alterar firewall nem serviços.
   - **Peer e limites da filtragem (D3).** Confirmar no registro privado que o endereço de túnel do N01 pertence aos `AllowedIPs` de um único peer e que seu endpoint é o público do N01. Os dois caminhos preexistentes aceitos **não** são ingresso externo na porta publicada: processos do N02 para endereços não-loopback do host passam pelo DNAT local, sem o `PREROUTING` de ingresso; o backend vê o gateway de `docker_gwbridge` (também no encaminhamento por docker-proxy). Contêineres nas overlays da tarefa chegam diretamente à porta do banco com a origem da overlay. Nenhuma dessas origens é loopback. Na topologia aprovada só processos no próprio netns da tarefa aparecem ao banco como loopback; a guarda local compara **todas** as redes anexadas com o inventário e verifica `route_localnet` em `all` e em cada interface. Loopback do host não é loopback da tarefa. Não presumir que todo pacote local evita o filtro: o caminho via `lo` pode passar por `PREROUTING`.
   - **Prova de origem antes de qualquer DDL.** Em conexões TCP **novas**, usar somente um nome de usuário comprovadamente inexistente, sem senha, sem credenciais implícitas, arquivos de opções ou login paths. Do N01, testar a publicação via WireGuard; do N02, testar a porta publicada em cada endereço local aplicável (WireGuard, público, Tailscale, gateway da bridge e loopback), em IPv4 e IPv6 quando ativos. Para cada destino, anotar privadamente se não conectou ou, se o MySQL respondeu `Access denied`, **apenas a origem** que ele informou. Não reutilizar sessão da aplicação. Recusa de rede não prova origem; sucesso de login, erro inconclusivo, origem ausente, inesperada ou que represente loopback IPv4/IPv6 impedem o DDL. Não usar a senha de retenção nem propor login real pela publicação.
   - **Referência da janela de preparação (não substitui a prova):** o MySQL viu a origem de túnel do N01 na conexão permitida; nos destinos locais alcançáveis do N02 viu o gateway de `docker_gwbridge` após DNAT. Loopback nas duas famílias e o IPv6 global testado não conectaram. Exigir evidência coerente em todos os caminhos antes de prosseguir; se algum caminho fizer a publicação chegar ao banco como loopback, parar. Exigir ausência prévia do nome em qualquer host (§3), depois uma única entrada desse nome, exclusivamente no loopback, e `CURRENT_USER()` exato no primeiro login local (§7). Se a publicação puder selecionar o principal local, ou se isso não puder ser demonstrado, parar.

   Guardar regras, origens e resultados no registro privado da janela; não publicar endereços ou credenciais no PR. Congelar troca de tarefa, administração concorrente da conta e ativação da rotina até o fim (incluindo recuperação). Não imprimir `docker inspect` bruto, `Config.Env`, listas de processos com argumentos, arquivos de configuração ou logs de autenticação.

   Este roteiro suporta **Oracle MySQL 8.0 ou 8.4**, com cliente `mysql` da imagem revisada e `caching_sha2_password`. Antes de acessar o alvo, obter do inventário independente da imagem aprovada **duas strings literais do servidor**: `MYSQL_VERSION` (`VERSION()` completa, inclusive patch/sufixo) e `MYSQL_VENDOR` (`@@version_comment` completo da distribuição Oracle aprovada). Família 8.x, versão do cliente ou valores aprendidos da tarefa não servem como pins. O operador deve identificar o caminho absoluto do cliente (`MYSQL_BIN`), socket (`SOCK`) e uma rota DBA **já provisionada** para `root@localhost`: `ROUTE=auth_socket` (UID 0 por socket), ou `ROUTE=option_file` com `ADMIN_CNF` já protegido na tarefa (somente seção `[client]` com credencial; sem `!include`, debug, saída ou opções de execução). No segundo caso informar também `ADMIN_PLUGIN`, plugin já conhecido da conta. Nenhum segredo é uma variável deste roteiro. **Imagem, versão, localização do socket ou rota administrativa desconhecida: obter do operador os pins de imagem acima e a rota de socket suportada; não tentar logins ou senhas para descobrir.** MariaDB, múltiplas tarefas, somente TCP ou a ausência de rota DBA provisionada bloqueiam a execução. A proposta a seguir não remove esse bloqueio sem aprovação. Não recorrer à senha do proxy, `MYSQL_PWD`, `docker exec ... env`, `--password=...` ou prompt de senha.

   **`ROUTE=option_file`, `ADMIN_SOURCE=temporary`: execução PENDENTE do sim específico de Felippe na fase 3.** A ação humana painel → cofre continua de Felippe, sem leitura de env do app/tarefa. O cofre e seu exportador ficam na estação do operador (Mac), nunca no N02. Comando exato no registro privado: exportador do Mac → stdin de `ssh -T` → `sudo -n` no N02 → FIFO único da janela. Abrir o FIFO existente só para escrita, **sem criar arquivo** se a janela já fechou; não usar redirecionador que crie um arquivo regular. Sem TTY, clipboard, colagem, tmux/screen, spool, echo, segredo em argv/env ou captura de stdin. Nenhuma credencial de acesso ao cofre vai ao N02. A entrada é exclusivamente o option file de três linhas: `[client]`, `user=root`, `password="<valor>"`; valor não vazio, sem aspas duplas, barra invertida, CR ou quebra de linha. Nunca usar valores reais em ensaio. Para a rota já provisionada declarar `ADMIN_SOURCE=existing`; não a remover.

   **Gates de limpeza e memória (antes de criar).** D2: o N02 usa swap em disco sem criptografia. Páginas do tmpfs contendo o `ADMIN_CNF` podem ficar no swap mesmo depois de `rm`; Felippe aceitou esse risco residual. Registrar `swapon --show` do N02 somente na evidência privada. Confirmar que `/dev/shm` é montagem tmpfs exclusiva daquela tarefa (modo IPC, mounts efetivos e ausência de compartilhamento/bind, snapshot ou backup); tmpfs, sozinho, não prova exclusividade nem impede swap. Não alterar mounts/spec. Exigir controle exclusivo de mutações sob o diretório novo (inclusive outros processos da tarefa), pai real root com sticky bit e sem ACL delegando a terceiros controle dos objetos de root.

   O trap da sessão e o timer transitório chamam o mesmo `cleanup.sh` do §2. O timer é exclusivo da limpeza DBA: não é o timer da retenção. Ambos ficam armados **antes** de criar o diretório na tarefa. O estado no host fica em `/run` e não é instalado nem sobrevive a reboot.

2. **Fixar a tarefa.** Usar a release imutável, verificada e não gravável por `nuclia`. Em terminal root privado e confiável, iniciar **primeiro**, como comando isolado, `exec /usr/bin/env -i PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C HISTFILE=/dev/null /bin/bash --noprofile --norc -i`. Aguardar o novo prompt: não anexar os blocos ao comando de abertura. Nessa Bash limpa, desabilitar histórico e sua expansão (`set +o history; set +H`) e repopular manualmente **somente** os pins e parâmetros não secretos do registro independente (§1), inclusive rota e caminhos aplicáveis. Não herdar variáveis, funções ou opções da sessão anterior nem usar `source`. Nada de xtrace, core dumps, debug do Docker/driver ou gravação da sessão/stdin. Confirmar localmente que o daemon/API e o canal DBA não capturam o stdin de exec. Não habilitar instalação para obter ferramenta ausente.

   ```bash
   {
   set +x; set -euo pipefail; unset HISTFILE; ulimit -c 0; umask 077
   export LC_ALL=C
   cd /opt/nucleo-retention/release
   OPS=$PWD/ops/retention
   uid=$(id -u) || exit 1; gid=$(id -g) || exit 1
   [[ $uid:$gid == 0:0 ]]
   # Canonicalizar só a identidade do repositório, nunca o pin literal da spec.
   canon_repo() {
     local r=$1 first=${1%%/*}
     if [[ $r != */* || ( $first != *.* && $first != *:* && $first != localhost ) ]]; then r=docker.io/$r; fi
     r=${r/#index.docker.io\//docker.io/}
     if [[ $r == docker.io/* && ${r#docker.io/} != */* ]]; then r=docker.io/library/${r#docker.io/}; fi
     printf '%s\n' "$r"
   }
   base=${IMAGE%%@*}; repo=$base
   if [[ ${base##*/} == *:* ]]; then repo=${base%:*}; fi
   [[ -n $repo ]]; repo=$(canon_repo "$repo") || exit 1
   # Ambos os modos exigem o REPO_DIGEST literal aprovado (§1), nunca de inspect.
   [[ ${REPO_DIGEST:?} =~ ^[^@]+@sha256:[0-9a-f]{64}$ ]] || exit 1
   pin_repo=$(canon_repo "${REPO_DIGEST%@*}") || exit 1
   [[ $pin_repo == "$repo" ]] || exit 1
   if [[ $IMAGE =~ ^[^@]+@sha256:[0-9a-f]{64}$ ]]; then
     [[ ${IMAGE##*@} == "${REPO_DIGEST##*@}" ]] || exit 1
   else
     [[ $IMAGE != *@* && ${IMAGE##*/} =~ ^[^:]+:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || exit 1
   fi
   [[ $SERVICE == srv-captain--nucleo-ses-proxy-db && $IMAGE_ID =~ ^sha256:[0-9a-f]{64}$ ]]
   [[ $SID =~ ^[a-z0-9]{25}$ && $TASK =~ ^[a-z0-9]{25}$ && $NODE =~ ^[a-z0-9]{25}$ ]]
   [[ $SCHEMA =~ ^[A-Za-z0-9_-]{1,64}$ && $UUID =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]]
   [[ $RSA_SHA =~ ^[0-9a-f]{64}$ && $SOCK == /* && $MYSQL_BIN == /* ]]
   D=(/usr/bin/docker --host=unix:///var/run/docker.sock)
   local_id() { "${D[@]}" ps --no-trunc --quiet --filter "label=com.docker.swarm.service.id=$SID"; }
   CID=$(local_id) || exit 1; [[ $CID =~ ^[0-9a-f]{64}$ ]] # zero ou múltiplos falham
   check_task() {
     local cid_now swarm meta imgid spec refs
     cid_now=$(local_id) || return 1
     swarm=$("${D[@]}" info -f '{{.Swarm.NodeID}} {{.Swarm.ControlAvailable}}') || return 1
     [[ $cid_now == "$CID" && $swarm == "$NODE true" ]] || return 1
     spec=$("${D[@]}" service inspect -f '{{.ID}} {{.Spec.TaskTemplate.ContainerSpec.Image}}' "$SERVICE") || return 1
     [[ $spec == "$SID $IMAGE" ]] || return 1
     meta=$("${D[@]}" inspect -f '{{.State.Running}} {{index .Config.Labels "com.docker.swarm.service.name"}} {{index .Config.Labels "com.docker.swarm.task.id"}} {{.Config.Image}} {{.Image}}' "$CID") || return 1
     imgid=$("${D[@]}" image inspect -f '{{.Id}}' "$IMAGE") || return 1
     [[ $imgid == "$IMAGE_ID" && $meta == "true $SERVICE $TASK $IMAGE $IMAGE_ID" ]] || return 1
     refs=$("${D[@]}" image inspect -f '{{len .RepoDigests}} {{range .RepoDigests}}{{.}}{{end}}' "$IMAGE_ID") || return 1
     [[ $refs == "1 $REPO_DIGEST" ]]
   }
   check_task
   X=("${D[@]}" exec -i --user=0:0 "$CID" /usr/bin/env -i LC_ALL=C PATH=/usr/bin:/bin HOME=/nonexistent MYSQL_HISTFILE=/dev/null MYSQL_TEST_LOGIN_FILE=/nonexistent/.mylogin.cnf /bin/sh -c 'ulimit -c 0 && exec "$@"' sh)
   # O cliente lê login paths mesmo com --no-defaults; verificar a ausência no container.
   "${X[@]}" /usr/bin/test ! -e /nonexistent
   "${X[@]}" "$MYSQL_BIN" --no-defaults --version
   }
   ```

   **Controle da janela temporária.** Na Bash limpa, preencher do registro privado `PRAZO` (fim UTC em segundos Unix), `MARGEM` (segundos reservados para a espera de até 60 s e a remoção), `ENSAIO_CORTE` (disparo UTC curto na mesma janela) e `CLEAN_SHA` (sha256 dos bytes do heredoc `CLEANUP`, sem a indentação Markdown). Registrar o início, nomes/caminhos efetivos e o fim. O sim da fase 3 abrange o ensaio e a transmissão privada do Mac. Só a limpeza usa o timer transitório. Sem timer ativo, não criar nada na tarefa. Se a sessão morrer durante o preparo no host, antes mesmo de armar o timer, não existe intenção nem objeto na tarefa. No encerramento, conferir o `$W` registrado, ausência do recibo e da unidade armada; remover somente auxiliares identificados e o diretório vazio, sem executar uma cópia incompleta do script. Ao copiar o bloco de uma lista Markdown, usar o conteúdo renderizado do bloco, não os três espaços da lista nos heredocs.

   O `new` grava primeiro a intenção no host e só acrescenta os dois `stat` depois da criação. Não há seleção por glob nem adoção de nomes. No estado parcial a exclusividade de mutações do §1 vale desde a primeira conferência de ausência. O helper é o mesmo no trap, no encerramento e no timer. Se expirar a espera do lock, remove mesmo assim: o cliente MySQL já iniciado lê o arquivo na abertura; a remoção **não cancela DDL em curso**. A barreira de reconciliação do §8 permanece obrigatória.

   ```bash
   {
   admin_state=none; W=; unit=
   window_time() { local now; now=$(date -u +%s) || return 1; (( now < CORTE )); }
   timed_step() (
     if [[ $ROUTE == option_file && ${ADMIN_SOURCE:-} == temporary ]]; then
       [[ -n $W && -d $W && ! -L $W ]] || exit 1
       exec 7<"$W/lock" || exit 1; flock -x 7 || exit 1
       [[ -d $W && ! -L $W && /proc/self/fd/7 -ef $W/lock ]] || exit 1
       window_time || exit 1
     fi
     "$@"
   )
   # A unidade fica consultável após disparo. Colher o Result FINAL antes de liberar o serviço.
   timer_result() {
     local required=$1 ls state result started now
     ls=$(systemctl show "$unit.service" -p LoadState --value) || [[ $ls == not-found ]] || return 1
     if [[ $ls == not-found ]]; then [[ $required == no ]]; return; fi
     while :; do
       state=$(systemctl show "$unit.service" -p SubState --value) || return 1
       case $state in exited|failed|dead) break;; esac
       now=$(date -u +%s) || return 1; (( now < PRAZO )) || return 1; sleep 1
     done
     started=$(systemctl show "$unit.service" -p ExecMainStartTimestampMonotonic --value) || return 1
     if [[ $started == 0 && $state == dead ]]; then [[ $required == no ]]; return; fi
     result=$(systemctl show "$unit.service" -p Result --value) || return 1
     printf 'Result=%s\n' "$result"  # registro privado, inclusive se falhou
     [[ $state == exited && $result == success ]] || return 1
     systemctl stop "$unit.service"
   }
   admin_finish() {
     local fired=no
     [[ -n ${W:-} ]] || return 0
     if [[ $admin_state == preparing ]]; then
       # Só no host: timer ainda não solicitado, nenhum recibo nem objeto na tarefa.
       [[ $W =~ ^/run/nucleo-dba\.[[:alnum:]]{8}$ && -d $W && ! -L $W && ! -e $W/receipt && ! -L $W/receipt ]] || return 1
       rm -f -- "$W/CID" "$W/lock" "$W/cleanup.sh" && rmdir -- "$W" || return 1
       [[ ! -e $W && ! -L $W ]] || return 1; W=; admin_state=none; return 0
     fi
     if [[ -d $W && ! -L $W ]]; then /bin/bash "$W/cleanup.sh" || return 1; else fired=yes; fi
     [[ ! -e $W && ! -L $W ]] || return 1
     timer_result "$fired" || return 1; W=; admin_state=none
   }
   admin_exit() { local rc=$?; trap - EXIT; trap '' HUP INT TERM; admin_finish || rc=1; exit "$rc"; }
   new_objects() {
     local got
     check_task || return 1
     # Evitar reivindicar um homônimo preexistente. A exclusividade do §1 permanece.
     "${X[@]}" /bin/bash -c 'p=$1; [[ ! -e $p && ! -L $p ]]' -- "$ad" </dev/null || return 1
     ( umask 077; set -C; printf '%s\n' "$ad" >"$W/receipt" ) || return 1
     got=$(stat -c '%u:%g:%a:%h' "$W/receipt") || return 1; [[ $got == 0:0:600:1 ]] || return 1
     window_time || return 1
     "${X[@]}" /bin/bash -c 'set -euo pipefail; umask 077; set -C
       p=$1; cutoff=$2; shm=$3
       n=0; while read -r -a f; do [[ ${f[4]-} == /dev/shm ]] || continue; i=6
         while [[ ${f[i]-} != - ]]; do i=$((i+1)); ((i < ${#f[@]})) || exit 1; done
         [[ ${f[i+1]-} == tmpfs ]] || exit 1; n=$((n+1)); done </proc/self/mountinfo; ((n == 1)); mt="/dev/shm tmpfs"
       sm=$(stat -c "%d:%i:%u:%g:%a" /dev/shm)
       [[ ! -L /dev/shm && $mt == "/dev/shm tmpfs" && $sm == "$shm" ]]
       now=$(date -u +%s); (( now < cutoff ))
       if [[ ! -e $p && ! -L $p ]] && mkdir -m 0700 -- "$p"; then :; else
         printf "CONFLITO\n"; exit 1   # impede limpeza por nome em caso de colisão
       fi
       cd -P -- "$p"; [[ $PWD == "$p" && . -ef $p ]]; : >admin.cnf
       fmt="%d:%i:%u:%g:%a:%h:%F:%s"; ds=$(stat -c "$fmt" .); fs=$(stat -c "$fmt" admin.cnf)
       printf "%s\t%s\n" "$ds" "$fs"' -- "$ad" "$CORTE" "$shm_id" </dev/null >>"$W/receipt" || return 1
   }
   open_window() {
     CORTE=$1; check_task; window_time
     admin_state=preparing
     trap admin_exit EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
     W=$(mktemp -d /run/nucleo-dba.XXXXXXXX); [[ ! -L $W && $(stat -c '%u:%g:%a' "$W") == 0:0:700 ]]
     suffix=${W##*.}; unit=nucleo-dba-clean-$suffix; ad=/dev/shm/retention-admin.$suffix
     printf 'controle=%s unidade=%s corte=%s\n' "$W" "$unit" "$CORTE"  # registro privado
     shm_id=$("${X[@]}" stat -c '%d:%i:%u:%g:%a' /dev/shm); [[ $shm_id =~ ^[0-9]+:[0-9]+:0:0:1777$ ]]
     ( umask 077; set -C; printf '%s\n' "$CID" "$TASK" "$SID" "$NODE" "$shm_id" >"$W/CID"; : >"$W/lock" )
     cat >"$W/cleanup.sh" <<'CLEANUP'
   #!/bin/bash
   set +x; set -euo pipefail; umask 077; ulimit -c 0
   export LC_ALL=C PATH=/usr/sbin:/usr/bin:/sbin:/bin
   W=${0%/*}; [[ $W =~ ^/run/nucleo-dba\.([[:alnum:]]{8})$ ]]; suffix=${BASH_REMATCH[1]}
   unit=nucleo-dba-clean-$suffix; p=/dev/shm/retention-admin.$suffix
   absent() { [[ ! -e $1 && ! -L $1 ]]; }
   stop_bad() { printf '%s\n' 'Limpeza inconclusiva: preservar, parar e escalar.' >&2; exit 1; }
   [[ ! -L $W && -d $W && $(stat -c '%u:%g:%a' -- "$W") == 0:0:700 ]] || stop_bad
   exec 8<"$W/lock"  # o mesmo inode da sessão; não recriar o lock
   rc=0; flock -x -w 60 -E 75 8 || rc=$?
   case $rc in 0) :;; 75) printf '%s\n' 'Lock ocupado por 60 s: limpar a cópia identificada.';; *) stop_bad;; esac
   # Outro chamador pode ter terminado enquanto esperávamos pelo mesmo lock.
   if absent "$W"; then printf '%s\n' 'Janela já removida.'; exit 0; fi
   mapfile -t pin <"$W/CID"; [[ ${#pin[@]} == 5 ]] || stop_bad
   cid=${pin[0]}; task=${pin[1]}; sid=${pin[2]}; node=${pin[3]}; shm=${pin[4]}
   [[ $cid =~ ^[0-9a-f]{64}$ && $task =~ ^[a-z0-9]{25}$ && $sid =~ ^[a-z0-9]{25}$ && $node =~ ^[a-z0-9]{25}$ && $shm =~ ^[0-9]+:[0-9]+:0:0:1777$ ]] || stop_bad
   D=(/usr/bin/docker --host=unix:///var/run/docker.sock)
   rows=(); if ! absent "$W/receipt"; then
     [[ ! -L $W/receipt && -f $W/receipt && $(stat -c '%u:%g:%a:%h' "$W/receipt") == 0:0:600:1 ]] || stop_bad
     mapfile -t rows <"$W/receipt"
   fi
   if ((${#rows[@]} == 0)); then
     printf '%s\n' 'Sem intenção gravada: nada criado na tarefa.'
   else
     [[ ${rows[0]} == "$p" && ${#rows[@]} -le 2 ]] || stop_bad
     ds= fs=
     if ((${#rows[@]} == 2)); then
       IFS=$'\t' read -r ds fs <<< "${rows[1]}"
       [[ $ds =~ ^[0-9]+:[0-9]+:0:0:700:2:directory:[0-9]+$ && $fs =~ ^[0-9]+:[0-9]+:0:0:600:1:regular\ empty\ file:0$ && ${rows[1]} == "$ds"$'\t'"$fs" ]] || stop_bad
     fi
     ids=$("${D[@]}" ps -aq --no-trunc) || stop_bad
     if ! grep -Fxq -- "$cid" <<< "$ids"; then
       manager=$("${D[@]}" info -f '{{.Swarm.NodeID}} {{.Swarm.ControlAvailable}}') || stop_bad
       [[ $manager == "$node true" ]] || stop_bad
       running=$("${D[@]}" service ps --no-trunc --filter desired-state=running --format '{{.ID}}' "$sid") || stop_bad
       if grep -Fxq -- "$task" <<< "$running"; then stop_bad; fi
       ids=$("${D[@]}" ps -aq --no-trunc) || stop_bad
       if grep -Fxq -- "$cid" <<< "$ids"; then stop_bad; fi
       printf '%s\n' 'Tarefa baixada e container ausente, inclusive entre parados: tmpfs exclusivo perdido.'
     else
       got=$("${D[@]}" inspect -f '{{index .Config.Labels "com.docker.swarm.task.id"}}' "$cid") || stop_bad
       [[ $got == "$task" ]] || stop_bad
       "${D[@]}" exec -i --user=0:0 "$cid" /usr/bin/env -i PATH=/usr/bin:/bin LC_ALL=C /bin/bash -s -- "$p" "$shm" "$ds" "$fs" <<'IN_TASK' || stop_bad
   ulimit -c 0 || exit 1; set -euo pipefail
   p=$1; shm=$2; ds=$3; fs=$4
   [[ $p =~ ^/dev/shm/retention-admin\.[[:alnum:]]{8}$ && ! -L /dev/shm ]]
   n=0; while read -r -a f; do [[ ${f[4]-} == /dev/shm ]] || continue; i=6
     while [[ ${f[i]-} != - ]]; do i=$((i+1)); ((i < ${#f[@]})) || exit 1; done
     [[ ${f[i+1]-} == tmpfs ]] || exit 1; n=$((n+1)); done </proc/self/mountinfo; ((n == 1)); mt="/dev/shm tmpfs"
   sm=$(stat -c '%d:%i:%u:%g:%a' /dev/shm)
   [[ $mt == '/dev/shm tmpfs' && $sm == "$shm" ]]
   absent() { [[ ! -e $1 && ! -L $1 ]]; }
   if absent "$p"; then absent "$p/admin.cnf"; printf '%s\n' 'Caminho ausente: nada a remover.'; exit 0; fi
   [[ -d $p && ! -L $p ]]; cd -P -- "$p"; [[ $PWD == "$p" && . -ef $p ]]
   dmeta=$(stat -c '%d:%i:%u:%g:%a:%h:%F' .); dm=$(stat -c '%d:%u:%g:%a' .)
   [[ $dm == "${shm%%:*}:0:0:700" ]]; if [[ -n $ds ]]; then [[ $dmeta == "${ds%:*}" ]]; fi
   shopt -s dotglob nullglob; entries=(*); ((${#entries[@]} <= 1))
   if ((${#entries[@]})); then
     [[ ${entries[0]} == admin.cnf && -f admin.cnf && ! -L admin.cnf ]]
     fm=$(stat -c '%d:%i:%u:%g:%a:%h' admin.cnf)
     if [[ -n $fs ]]; then [[ $fm == "${fs%:*:*}" ]]; else
       [[ ! -s admin.cnf && $fm =~ ^[0-9]+:[0-9]+:0:0:600:1$ && ${fm%%:*} == "${shm%%:*}" ]]
     fi
     rm -- admin.cnf
   fi
   absent admin.cnf; [[ ! -L $p && . -ef $p ]]; cd /dev/shm
   now=$(stat -c '%d:%i:%u:%g:%a:%h:%F' -- "$p"); [[ $now == "$dmeta" ]]
   rmdir -- "$p"; absent "$p"; absent "$p/admin.cnf"
   IN_TASK
     fi
   fi
   # Somente DEPOIS da ausência: se a unidade nunca chegou a carregar, não há o que parar.
   load=$(systemctl show "$unit.timer" -p LoadState --value) || [[ $load == not-found ]]
   if [[ $load != not-found ]]; then systemctl stop "$unit.timer"; fi
   active=$(systemctl show "$unit.timer" -p ActiveState --value) || [[ $active == inactive ]]
   [[ $active == inactive ]]
   rm -f -- "$W/vault.fifo" "$W/receipt" "$W/CID" "$W/lock" "$W/cleanup.sh"
   rmdir -- "$W"; absent "$W"; printf '%s\n' 'Ausências conferidas; controle da janela removido.'
   CLEANUP
     chmod 0700 -- "$W/cleanup.sh"
     digest=$(sha256sum -- "$W/cleanup.sh"); [[ ${digest%% *} == "${CLEAN_SHA:?}" ]]
     printf 'cleanup.sh sha256=%s\n' "${digest%% *}"   # somente no registro privado
     trap admin_exit EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
     # Não parar/adotar unidade alheia se um sufixo antigo ainda estiver carregado.
     for kind in timer service; do
       ls=$(systemctl show "$unit.$kind" -p LoadState --value) || [[ $ls == not-found ]]
       [[ $ls == not-found ]] || exit 1
     done
     admin_state=guarded
     when=$(date -u -d "@$CORTE" '+%F %T UTC'); window_time
     systemd-run --unit="$unit" --on-calendar="$when" --timer-property=AccuracySec=1s \
       --property=RemainAfterExit=yes /bin/bash "$W/cleanup.sh" || exit 1
     systemctl is-active --quiet "$unit.timer" || exit 1
     next=$(TZ=UTC systemctl show "$unit.timer" -p NextElapseUSecRealtime --value) || exit 1
     next_epoch=$(date -u -d "$next" +%s) || exit 1; [[ $next_epoch == "$CORTE" ]] || exit 1
     timed_step new_objects || exit 1
     { IFS= read -r path && IFS=$'\t' read -r ad_stat af_stat; } <"$W/receipt" || exit 1
     [[ $path == "$ad" && $ad_stat =~ ^[0-9]+:[0-9]+:0:0:700:2:directory:[0-9]+$ && $af_stat =~ ^[0-9]+:[0-9]+:0:0:600:1:regular\ empty\ file:0$ ]]
     ADMIN_CNF=$ad/admin.cnf
   }
   if [[ $ROUTE == option_file && ${ADMIN_SOURCE:?} == temporary ]]; then
     [[ $PRAZO =~ ^[1-9][0-9]{0,9}$ && $MARGEM =~ ^[1-9][0-9]{0,9}$ && $ENSAIO_CORTE =~ ^[1-9][0-9]{0,9}$ ]]
     (( MARGEM > 60 && ENSAIO_CORTE < PRAZO - MARGEM )); [[ $CLEAN_SHA =~ ^[0-9a-f]{64}$ ]]
     # Primeiro, ensaio da própria janela: arquivo vazio, sem FIFO alimentado, sem chamar load.
     open_window "$ENSAIO_CORTE"
     while [[ -d $W ]]; do
       st=$(systemctl show "$unit.service" -p ActiveState --value); [[ $st != failed ]]
       now=$(date -u +%s); (( now < PRAZO - MARGEM )); sleep 1
     done
     [[ ! -e $W && ! -L $W ]]; timer_result yes || exit 1
     "${X[@]}" /bin/bash -c '[[ ! -e $1 && ! -L $1 && ! -e $1/admin.cnf && ! -L $1/admin.cnf ]]' -- "$ad" </dev/null
     W=; admin_state=none
     # Só após prova do disparo/Result e da ausência: recibo, unidade e FIFO novos.
     open_window "$(( PRAZO - MARGEM ))"
     mkfifo -m 0600 "$W/vault.fifo"
     [[ -p $W/vault.fifo && ! -L $W/vault.fifo && $(stat -c '%u:%g:%a:%h' "$W/vault.fifo") == 0:0:600:1 ]]
     VAULT_EXPORT=(/usr/bin/timeout 300 /usr/bin/cat -- "$W/vault.fifo")
     load_op=$(cat <<'LOAD'
   set +x; set -euo pipefail
   p=$1; ds=$2; fs=$3
   [[ ! -L $p && -d $p && ! -L $p/admin.cnf && -f $p/admin.cnf ]]
   cd -P -- "$p"; [[ $PWD == "$p" && . -ef $p ]]
   fmt='%d:%i:%u:%g:%a:%h:%F:%s'; dm=$(stat -c "$fmt" .); [[ $dm == "$ds" ]]
   exec 8<admin.cnf; fm=$(stat -Lc "$fmt" /proc/self/fd/8); [[ $fm == "$fs" ]]
   exec 9>>/proc/self/fd/8; fm=$(stat -Lc "$fmt" /proc/self/fd/9); [[ $fm == "$fs" ]]
   cat >&9
   # Só builtins a partir daqui; read -d vazio detecta NUL (read por linha o ignoraria).
   if IFS= read -r -d '' bytes <&8; then exit 1; fi
   prefix=$'[client]\nuser=root\npassword="'; bytes=${bytes%$'\n'}
   [[ $bytes == "$prefix"*'"' ]]; value=${bytes#"$prefix"}; value=${value%\"}
   [[ -n $value && $value != *'"'* && $value != *'\'* && $value != *$'\r'* && $value != *$'\n'* ]]
   unset bytes value
   LOAD
     )
     load_once() {
       local now; now=$(date -u +%s) || return 1
       (( now + 300 < CORTE )) || return 1  # não iniciar com a leitura do FIFO pendente no disparo
       "${VAULT_EXPORT[@]}" | "${X[@]}" /bin/bash -c "$load_op" -- "$ad" "$ad_stat" "$af_stat" 2>/dev/null || return 1
       rm -- "$W/vault.fifo" || return 1; [[ ! -e $W/vault.fifo && ! -L $W/vault.fifo ]]
     }
     # O operador do Mac usa o comando privado aprovado; não há exportador do cofre no N02.
     check_task; timed_step load_once || exit 1; admin_state=owned
   fi
   case "$ROUTE" in
     auth_socket) opts=(--no-defaults); ADMIN_PLUGIN=auth_socket ;;
     option_file)
       [[ $ADMIN_CNF == /* && $ADMIN_PLUGIN =~ ^[a-z0-9_]+$ ]]
       "${X[@]}" /usr/bin/test ! -L "$ADMIN_CNF"
       cnf_stat=$("${X[@]}" /usr/bin/stat -c '%u:%g:%a:%F:%h' "$ADMIN_CNF") || exit 1
       case "$ADMIN_SOURCE" in
         existing) [[ $cnf_stat == '0:0:600:regular file:1' ]] ;;
         temporary) [[ $admin_state == owned && $cnf_stat == '0:0:600:regular file:1' ]] ;;
         *) exit 1 ;;
       esac
       opts=("--defaults-file=$ADMIN_CNF") ;;
     *) exit 1 ;;
   esac
   client=("${X[@]}" "$MYSQL_BIN" "${opts[@]}" --protocol=SOCKET "--socket=$SOCK" --user=root "--database=$SCHEMA" --batch --raw --skip-column-names --skip-reconnect)
   }
   ```

   **Encerramento único:** ao sucesso do §7, conclusão do §8 ou fim do prazo (o primeiro), usar `admin_finish`; na saída/sinais, o trap chama o mesmo script, e na perda abrupta da sessão o timer faz a limpeza. O script parte do CID e do recibo em `$W`: ausente/vazio → nada criado; só caminho → verificar ausência ou remover somente diretório root 0700 e arquivo regular root ainda vazio; completo → conferir identidades antes de remover. Em conflito, conteúdo inesperado ou prova incompleta, registrar e escalar sem apagar por nome nem declarar sucesso. Só após ausência dos dois caminhos na tarefa (ou baixa confirmada do container original e de seu tmpfs exclusivo) parar o timer, remover os objetos conhecidos de `$W` e confirmar que `$W` também não existe, nem como symlink. Colher em privado `Result` do serviço transitório se disparou; se a sessão caiu, o operador recolhe esse estado pelo nome anotado e libera o serviço após a leitura, sem reexecutá-lo. Recriação na mesma janela válida usa novo `$W`, recibo, FIFO e nova transmissão já coberta; outra janela exige nova aprovação.

   Conferir a versão do cliente e a confiança dos ancestrais. No temporário, exigir sucesso do verificador de três linhas no `load` antes de usar o cliente; não substituir por atestado, inspeção visual nem `--print-defaults`. Não exibir diagnósticos literais. A rota preexistente mantém as verificações de §1.

3. **Validar o banco e a política de logs antes de gerar segredo.** Conectar ao schema existente (sem `CREATE DATABASE`). A guarda abaixo roda **na mesma conexão** antes de cada lote. Com divergência, a subconsulta devolve duas linhas, erro fatal em batch; nunca usar `--force`. Versão/fornecedor devem corresponder à imagem aprovada. Além de `log_raw=OFF`, o DBA deve confirmar para essa configuração que CREATE USER reconhecido é mascarado no general/slow/binlog/relay e nos destinos de auditoria, performance/statement tracing, APM, captura de tráfego, gravação de comandos/erros e backups; logs de verificador permanecem protegidos. Não confiar só em stderr suprimido, nem desligar auditoria para contornar o requisito. Se a política de qualquer coletor for desconhecida, **não enviar CREATE**. [MySQL: Passwords and Logging](https://dev.mysql.com/doc/refman/8.0/en/password-logging.html).

   ```bash
   {
   # Só caracteres seguros nos dois literais; não abreviar o pin para fazê-lo passar.
   vendor_re='^MySQL [A-Za-z0-9 .()+_-]+$'
   [[ $MYSQL_VERSION =~ ^8\.(0|4)\.[0-9]+([-+][A-Za-z0-9._+-]+)?$ && $MYSQL_VENDOR =~ $vendor_re ]] || exit 1
   guard="SET @retention_guard = (SELECT n FROM (SELECT 1 AS n UNION ALL SELECT 2) z WHERE n=1 OR NOT COALESCE((BINARY VERSION()=BINARY '$MYSQL_VERSION' AND BINARY @@version_comment=BINARY '$MYSQL_VENDOR' AND BINARY DATABASE()=BINARY '$SCHEMA' AND LOWER(@@server_uuid)=LOWER('$UUID') AND @@port=3306 AND BINARY CURRENT_USER()=BINARY 'root@localhost' AND @@global.log_raw=0 AND @@global.mandatory_roles='' AND @@lower_case_table_names=0 AND @@session.sql_quote_show_create=1 AND FIND_IN_SET('ANSI_QUOTES',@@session.sql_mode)=0 AND (SELECT plugin FROM mysql.user WHERE User='root' AND Host='localhost')='$ADMIN_PLUGIN'),0));"
   q() { printf '%s\n' "$guard" "$1" | "${client[@]}" 2>/dev/null; }
   q 'SELECT @@global.log_raw, @@global.general_log, @@global.slow_query_log, @@global.log_bin;' || exit 1
   expected_tables=$(printf '%s\tBASE TABLE\n' NewsletterBatch NewsletterErrors NewsletterMessages NewsletterNotificationOrphan NewsletterNotifications NewsletterRetentionLargeJournal SystemMails) || exit 1
   actual_tables=$(q "SELECT TABLE_NAME,TABLE_TYPE FROM information_schema.tables WHERE BINARY TABLE_SCHEMA=BINARY DATABASE() AND BINARY TABLE_NAME IN ('NewsletterBatch','NewsletterErrors','NewsletterMessages','NewsletterNotificationOrphan','NewsletterNotifications','NewsletterRetentionLargeJournal','SystemMails') ORDER BY BINARY TABLE_NAME;") || exit 1
   [[ $actual_tables == "$expected_tables" ]] || exit 1
   absent="SELECT COUNT(*) FROM mysql.user WHERE User='newsletter_retention';"
   require_absent() {
     local count
     count=$(q "$absent") || return 1
     [[ $count == 0 ]]
   }
   }
   ```

   **Somente para provisionamento novo** (na recuperação, saltar este bloco e seguir o §8):

   ```bash
   {
   require_absent || exit 1
   }
   ```

   Conferir exatamente os sete nomes/case e `BASE TABLE`, sem acessar linhas de campanhas. Ausência de qualquer tabela ou nome já usado em **qualquer host** é impeditivo. Não adotar, alterar, remover nem testar login de conta preexistente.

### §1b · Aceitação da rede na janela, depois do §3 e antes de qualquer DDL

Usar apenas os destinos numéricos, interfaces, porta, origens esperadas e redes da tarefa do inventário privado independente. Não descobrir novos alvos nem publicar saídas. Nova conexão por teste; nunca usar conta existente, senha, credencial do proxy ou arquivo de opções. T3 e DBA mantêm a matriz da janela (origem, rota, destino, família ativa, resultado, horário e peer visto) em privado. A sonda não substitui a regra do provedor nem a verificação de saúde do proxy. Na recuperação, o §8 permite reconciliar por socket sem repetir o provisionamento; qualquer DDL autorizado requer novamente as travas aplicáveis, inclusive §1b.

**DBA, no N02 — regra e topologia.** Obter do inventário `FILTER_UNIT`, `WG_IF`, `WG_EXTRA_CONFIGS` (array dos caminhos fora do padrão, inclusive array vazio quando não houver), `WG_ACTIVE_UNITS` (array dos nomes completos de todas as instâncias wg-quick ativas esperadas) e `EXPECTED_NETWORK_IDS` (lista exata de IDs das redes efetivamente anexadas à tarefa, uma linha por rede, inclusive redes auxiliares aprovadas). No registro privado conferir, com `wg show "$WG_IF" allowed-ips` e `wg show "$WG_IF" endpoints`, unicidade da associação e endpoint do mesmo peer, sem copiar chaves para o tópico. Revisar a ordem efetiva dos hooks e regras nas duas famílias; colher os contadores **depois da pré-seleção**, imediatamente antes da matriz, e novamente depois da matriz. Uma tentativa bloqueada no provedor não precisa atingir os contadores locais. Manter a configuração congelada até o fim da janela.

```bash
{
check_task || exit 1
prop() { systemctl show "$1" --property="$2" --value; }
need() { local v; v=$(prop "$1" "$2") || return 1; [[ $v == "$3" ]]; }
member() { local v; v=$(prop "$1" "$2") || return 2; [[ " $v " == *" $3 "* ]]; }
need "$FILTER_UNIT" LoadState loaded && need "$FILTER_UNIT" ActiveState active &&
  need "$FILTER_UNIT" Type oneshot && need "$FILTER_UNIT" RemainAfterExit yes &&
  need "$FILTER_UNIT" Result success || exit 1
member "$FILTER_UNIT" Before docker.service && member "$FILTER_UNIT" WantedBy docker.service &&
  member "$FILTER_UNIT" WantedBy multi-user.target && member docker.service Wants "$FILTER_UNIT" &&
  member docker.service After "$FILTER_UNIT" || exit 1
for pair in "$FILTER_UNIT RequiredBy docker.service" "docker.service Requires $FILTER_UNIT"; do
  read -r unit property target <<< "$pair"; values=$(prop "$unit" "$property") || exit 1
  [[ " $values " != *" $target "* ]] || exit 1
done
for property in After Requires Wants; do
  deps=$(prop "$FILTER_UNIT" "$property") || exit 1
  for target in network.target network-online.target; do [[ " $deps " != *" $target "* ]] || exit 1; done
done
for u in netfilter-persistent iptables-persistent firewalld nftables; do
  rc=0; state=$(systemctl show "$u.service" -p LoadState -p ActiveState) || rc=$?
  grep -Fxq 'ActiveState=inactive' <<< "$state" || exit 1
  if grep -Fxq 'LoadState=not-found' <<< "$state"; then [[ $rc == 0 || $rc == 4 ]] || exit 1
  else [[ $rc == 0 ]] && grep -Eq '^LoadState=(loaded|masked)$' <<< "$state" || exit 1; fi
done
# Nenhum outro escritor da tabela raw: revisar também unidades locais/drop-ins e automação.
# iptables-persistent pode ser plugin do netfilter-persistent, não um serviço próprio.
[[ -r /etc/ufw/ufw.conf ]] && awk -F= '/^[[:space:]]*ENABLED[[:space:]]*=/ {n++; if ($2 !~ /^[[:space:]]*no[[:space:]]*$/) bad=1} END{exit !(n==1 && !bad)}' /etc/ufw/ufw.conf || exit 1
# Não imprimir perfis WireGuard: podem conter chaves. Incluir caminhos externos usados
# por qualquer wg-quick ativo, além dos perfis padrão; origem desconhecida bloqueia.
declare -p WG_EXTRA_CONFIGS WG_ACTIVE_UNITS >/dev/null || exit 1
wg_rows=$(systemctl list-units 'wg-quick@*' --state=active --plain --no-legend --no-pager) || exit 1
wg_actual=$(awk 'NF {print $1}' <<< "$wg_rows" | LC_ALL=C sort) || exit 1
wg_expected=$(printf '%s\n' "${WG_ACTIVE_UNITS[@]}" | LC_ALL=C sort) || exit 1
[[ $wg_actual == "$wg_expected" ]] || exit 1
shopt -s nullglob
for conf in /etc/wireguard/*.conf "${WG_EXTRA_CONFIGS[@]}"; do
  [[ -f $conf && -r $conf ]] || exit 1
  if grep -Eiq '^[[:space:]]*(PreUp|PostUp|PreDown|PostDown)[[:space:]]*=' -- "$conf"; then exit 1; else [[ $? == 1 ]] || exit 1; fi
done
shopt -u nullglob
# Conferir em privado interface/origem, porta, descarte restante e ordem, antes das conexões.
iptables -t raw -S
ip6tables -t raw -S
actual=$("${D[@]}" inspect --format '{{range .NetworkSettings.Networks}}{{println .NetworkID}}{{end}}' "$CID") || exit 1
actual=$(printf '%s\n' "$actual" | LC_ALL=C sort) || exit 1
expected=$(printf '%s\n' "${EXPECTED_NETWORK_IDS:?}" | LC_ALL=C sort) || exit 1
[[ -n $actual && $actual == "$expected" ]] || exit 1
"${X[@]}" /bin/sh -ec 'cd /proc/sys/net/ipv4/conf; for f in all/route_localnet */route_localnet; do v=$(cat "$f") || exit 1; [ "$v" = 0 ] || exit 1; done'
PROBE_USER="probe_$(openssl rand -hex 8)" || exit 1
[[ $PROBE_USER =~ ^probe_[0-9a-f]{16}$ ]] || exit 1
n=$(q "SELECT COUNT(*) FROM mysql.user WHERE User='$PROBE_USER';") || exit 1
[[ $n == 0 ]] || exit 1
}
```

**Sonda revisada.** Operadores salvam este bloco, sem alteração, como `probe.py` em local privado de trabalho nas estações de teste, não na release. Uso: `python3 -I probe.py USUARIO ROTULO HOST PORTA [ROTULO HOST PORTA ...]`. Cada estação recebe o mesmo `PROBE_USER` conferido acima e os pins privados por canal autenticado. Timeout sozinho não comprova o bloqueio se o ponto de observação não estiver na rota prevista.

```python
import socket,struct,sys
def rd(s):
    h=b''
    while len(h)<4:
        c=s.recv(4-len(h))
        if not c: raise EOFError
        h+=c
    n=h[0]|h[1]<<8|h[2]<<16; b=b''
    while len(b)<n:
        c=s.recv(n-len(b))
        if not c: raise EOFError
        b+=c
    return h[3],b
def wr(s,q,b): s.sendall(struct.pack('<I',len(b))[:3]+bytes([q&255])+b)
def probe(u,host,port):
    s=socket.socket(socket.AF_INET6 if ':' in host else socket.AF_INET); s.settimeout(5)
    try: s.connect((host,port))
    except OSError: return 'NOCONNECT'
    try:
        q,b=rd(s)
        if b[:1]==b'\xff': return 'INCONCLUSIVE codigo='+str(struct.unpack('<H',b[1:3])[0])
        wr(s,q+1,struct.pack('<IIB',0x88200,1<<24,45)+bytes(23)+u+b'\0\0caching_sha2_password\0')
        for _ in range(4):
            q,b=rd(s)
            if b[:1]==b'\0': return 'ACCEPTED'
            if b[:1]==b'\xff':
                m=b[3:].decode('utf-8','replace'); m=m[6:] if m.startswith('#') else m
                p="Access denied for user '"+u.decode()+"'@'"
                code=struct.unpack('<H',b[1:3])[0]
                if code==1045 and m.startswith(p) and "'" in m[len(p):]:
                    return 'DENIED origem='+m[len(p):].split("'")[0]
                return 'INCONCLUSIVE codigo='+str(code)
            wr(s,q+1,b'')
        return 'INCONCLUSIVE'
    except Exception: return 'INCONCLUSIVE'
    finally: s.close()
u=sys.argv[1].encode(); a=sys.argv[2:]
for i in range(0,len(a),3): print(a[i],probe(u,a[i+1],int(a[i+2])))
```

**Pré-seleção do nome (não é prova da matriz).** No MySQL 8.4, a autenticação simulada de um usuário inexistente pode escolher `mysql_native_password` em função do nome. Com o plugin desativado, o servidor devolve 1524 sem informar a origem; repetir o mesmo nome não resolve.

1. Após o sorteio e a conferência de ausência em `mysql.user` acima, usar o **mesmo** `PROBE_USER` em duas conexões novas. O DBA no N02 usa um destino local pinado que alcança a publicação: `python3 -I "$PROBE_FILE" "$PROBE_USER" pre_local "$DESTINO_LOCAL" "$PUBLISHED_PORT"`. T3 no N01, pela WireGuard, usa `python3 -I "$PROBE_FILE" "$PROBE_USER" pre_wg "$N02_WG" "$PUBLISHED_PORT"`. Conferir cada linha em privado.
2. Selecionar o nome **somente com dois 1045** (`DENIED origem=...`): origem numérica igual ao gateway pinado da `docker_gwbridge` no teste local e ao IP WireGuard pinado do N01 no outro; nunca loopback. `ACCEPTED`, `NOCONNECT`, origem inesperada, saída ausente ou qualquer outro inconclusivo interrompe a janela, mesmo se o outro lado devolver 1524.
3. Se houver `INCONCLUSIVE codigo=1524` e nenhum resultado impeditivo do passo 2, descartar o nome. Repetir **as mesmas quatro linhas** do §1b (gerar `PROBE_USER`, validar o formato, consultar a ausência e exigir contagem zero), comunicar o novo nome a T3 e repetir os dois caminhos. Limite de dez nomes, incluindo o primeiro; sem um par válido, parar. **1524 nunca conta como prova**, nem autoriza novo sorteio durante a matriz.

**Contadores antes da matriz (DBA no N02).** Só depois de selecionar o nome, registrar em privado as duas leituras abaixo. Manter esse nome para toda a matriz e repetir as leituras ao final; comparar os deltas dos contadores exatos regra a regra, sem incluir as conexões da pré-seleção.

```bash
{
iptables -t raw -nvxL --line-numbers || exit 1
ip6tables -t raw -nvxL --line-numbers || exit 1
}
```

**Oráculo da matriz, em cada estação.** Usar o wrapper abaixo na Bash privada; `PROBE_FILE` designa a cópia revisada e `PUBLISHED_PORT` a porta pinada. Só uma classificação e uma linha por chamada. Para resultados DENIED aceitar exclusivamente a origem numérica do inventário (comparação canônica); bloquear nomes, loopback inclusive mapeado, ACCEPTED, INCONCLUSIVE e tudo o que não for esperado. Para NOCONNECT validar antes o IP literal e o caminho de rede ativo: o cliente trata todo erro de conexão como NOCONNECT.

```bash
{
one() {
  local mode=$1 label=$2 host=$3 pin=${4-} answer
  [[ ${PROBE_USER:?} =~ ^probe_[0-9a-f]{16}$ && ${PUBLISHED_PORT:?} == 1306 && $label =~ ^[a-z0-9_-]+$ ]] || return 1
  python3 -I -c 'import ipaddress,sys;ipaddress.ip_address(sys.argv[1])' "$host" || return 1
  answer=$(python3 -I "${PROBE_FILE:?}" "$PROBE_USER" "$label" "$host" "$PUBLISHED_PORT") || return 1
  python3 -I - "$mode" "$label" "$answer" "$pin" <<'PY' || return 1
import ipaddress,sys
mode,label,line,pin=sys.argv[1:]; prefix=label+' '
if not line.startswith(prefix): sys.exit(1)
result=line[len(prefix):]
if result=='NOCONNECT': sys.exit(0 if mode in ('closed','local') else 1)
if mode not in ('allowed','local') or not result.startswith('DENIED origem='): sys.exit(1)
try:
    seen=ipaddress.ip_address(result[len('DENIED origem='):]); expected=ipaddress.ip_address(pin)
except ValueError: sys.exit(1)
if seen.is_loopback or getattr(seen,'ipv4_mapped',None) and seen.ipv4_mapped.is_loopback: sys.exit(1)
sys.exit(0 if seen==expected else 1)
PY
  printf '%s\n' "$answer"  # recibo privado, não postar
}
}
```

**Distribuição (D4).** Felippe deve aprovar expressamente na mensagem da fase 3 os testes de T3, inclusive suas origens. As variáveis abaixo são rótulos simbólicos de entradas privadas. Nos casos com múltiplos endereços repetir cada linha para **todos** os endereços/famílias ativos da categoria; documentar não aplicável com evidência, nunca omitir silenciosamente uma família. Usar o modo `closed` prioritariamente para loopback e IPv6 global, mesmo quando também forem endereços locais. Não usar o host N02 para simular testes externos.

- **T3 no N01, via WireGuard:** `one allowed n01_wg "$N02_WG" "$N01_WG" || exit 1`; exigir DENIED com a origem do N01 e saúde do proxy pela mesma rota.
- **DBA no N02, destinos locais:** `one local n02_local "$DESTINO_LOCAL" "$BRIDGE_GATEWAY" || exit 1` para cada endereço WG, público, Tailscale e gateway da bridge: NOCONNECT ou DENIED com a origem do gateway pinado. Para loopbacks das duas famílias e cada IPv6 global: `one closed n02_fechado "$DESTINO_FECHADO" || exit 1`.
- **T3 no Mac, três contextos separados e comprovados:** de outro peer WireGuard `one closed outro_wg "$N02_WG" || exit 1`; pelo Tailscale `one closed tailscale "$N02_TS" || exit 1`; pela internet sem túnel `one closed internet "$N02_PUBLICO" || exit 1`. Exigir NOCONNECT em cada um.

O DBA só aceita recibos da mesma janela, tarefa e usuário de prova; confere matriz completa, regras e contadores finais, redes, saúde e rota dos testes. Na ausência de qualquer prova, interromper aqui. Com matriz conferida, registrar privadamente o aceite e definir `NETWORK_PROOF_TASK=$TASK` na sessão DBA. Invalidar o aceite em troca de tarefa, rede, filtro ou janela. Nenhuma senha, endereço, usuário de prova ou identificador vai ao relatório público.

4. **Preparar somente os diretórios locais.** O pai `/etc/nucleo-retention` precisa ser atravessável pelo usuário da unidade para ler a chave pública; **somente** o subdiretório `secrets/` é 0700. Nunca aplicar `chmod`/`chown` a destino preexistente. Validar `/` e `/etc` reais, root:root, não graváveis por grupo/outros e sem ACL delegando escrita. Reutilizar diretórios somente se já atendem à política (incluindo ACL). Registrar privadamente quais foram criados agora e seu `dev:ino`.

   ```bash
   {
   base=/etc/nucleo-retention
   for spec in "$base:755" "$base/secrets:700"; do
     p=${spec%:*}; m=${spec##*:}
     if [[ ! -e $p && ! -L $p ]]; then mkdir -m "$m" -- "$p"; stat -c 'NEW %n %d:%i' -- "$p"; fi
     dir_meta=$(stat -c '%u:%g:%a' -- "$p") || exit 1
     [[ -d $p && ! -L $p && $dir_meta == "0:0:$m" ]]
   done
   key=$base/proxy-rsa-public.pem; pw=$base/secrets/proxy-password
   for p in "$key" "$pw"; do [[ ! -e $p && ! -L $p ]]; done
   }
   ```

5. **Exportar e conferir só a chave pública ativa.** Obter do status de `caching_sha2_password` pela sessão socket já autenticada; `HEX` preserva quebras do PEM. Não abrir chave privada, copiar o datadir nem aceitar recuperação automática pelo cliente TCP. O helper valida RSA pública, compara SHA-256 do SPKI DER com o pin independente, cria sem substituição (`O_EXCL|O_NOFOLLOW`, root:root 0644) e repete a validação do arquivo gravado. Registrar `NEW` (caminho e inode) no controle privado.

   ```bash
   {
   check_task
   q "SELECT HEX(VARIABLE_VALUE) FROM performance_schema.global_status WHERE VARIABLE_NAME='Caching_sha2_password_rsa_public_key';" |
     python3 -I "$OPS/provision-db.py" pin "$RSA_SHA"
   key_meta=$(stat -c '%u:%g:%a:%h' -- "$key") || exit 1
   [[ $key_meta == 0:0:644:1 ]]
   }
   ```

<a id="criar-conta"></a>

6. **Criar a conta nova; depois conceder os sete grants.** Revisar [`mysql-user.sql`](mysql-user.sql) e [`provision-db.py`](provision-db.py) na release aprovada. O helper verifica o SHA do template, usa **somente** a linha CREATE, fixa `127.0.0.1` e explicita `IDENTIFIED WITH caching_sha2_password BY` (mesmo segredo literal previsto no template). Gera localmente no N02 32 bytes por CSPRNG, grava 64 hex diretamente no arquivo final, exclusivo, root 0600, e envia a instrução em memória apenas ao stdin privado do cliente. Não existe SQL renderizado em disco, senha no shell/argv/env, eco do cliente ou fallback. Não redirecionar ou depurar o helper. Anotar `NEW`, `CREATE submitting` e `CREATE acknowledged` separadamente: criação de arquivo **não** prova criação da conta.

   ```bash
   {
   check_task || exit 1; [[ ${NETWORK_PROOF_TASK:?} == "$TASK" ]] || exit 1; require_absent || exit 1
   timed_step python3 -I "$OPS/provision-db.py" create "$RSA_SHA" "$guard" "${client[@]}"
   pw_meta=$(stat -c '%u:%g:%a:%s:%h' -- "$pw") || exit 1
   [[ $pw_meta == 0:0:600:64:1 ]]
   principal="'newsletter_retention'@'127.0.0.1'"
   account="SELECT Host,plugin,account_locked FROM mysql.user WHERE User='newsletter_retention';"
   require_account() {
     local account_row
     account_row=$(q "$account") || return 1
     [[ $account_row == $'127.0.0.1\tcaching_sha2_password\tN' ]]
   }
   require_account || exit 1
   check_task || exit 1
   template=$OPS/mysql-user.sql
   template_sum=$(sha256sum -- "$template") || exit 1
   [[ ${template_sum%% *} == 78436da504b4347f8763e6b9c91749133d4e834886d27d57181f76e4628db65b ]] || exit 1
   grants=$(sed -n '/^-- GRANT /{s/^-- //;s/SOURCE_IP/127.0.0.1/g;s/PROXY_SCHEMA/'"$SCHEMA"'/g;p;}' "$template") || exit 1
   grant_count=$(printf '%s\n' "$grants" | wc -l) || exit 1
   [[ $grant_count -eq 7 ]] || exit 1
   # SHOW GRANTS do MySQL usa crases, não aspas simples, e não inclui ponto e vírgula.
   grantee=${principal//\'/\`}; dbq="\`$SCHEMA\`"
   expected_rows=("GRANT USAGE ON *.* TO $grantee")
   for t in NewsletterBatch NewsletterErrors NewsletterMessages NewsletterNotifications; do
     expected_rows+=("GRANT SELECT, DELETE ON $dbq.\`$t\` TO $grantee")
   done
   expected_rows+=("GRANT SELECT, INSERT, UPDATE ON $dbq.\`NewsletterRetentionLargeJournal\` TO $grantee"
                   "GRANT SELECT ON $dbq.\`NewsletterNotificationOrphan\` TO $grantee"
                   "GRANT SELECT (\`id\`, \`messageId\`) ON $dbq.\`SystemMails\` TO $grantee")
   expected_grants=$(printf '%s\n' "${expected_rows[@]}" | LC_ALL=C sort) || exit 1
   require_grants() {
     local rows ordered
     rows=$(q "SHOW GRANTS FOR $principal;") || return 1
     ordered=$(printf '%s\n' "$rows" | LC_ALL=C sort) || return 1
     [[ $ordered == "$expected_grants" ]]
   }
   timed_step q "$grants" || exit 1
   require_grants || exit 1
   }
   ```

   Exigir **somente** USAGE em `*.*` (sem privilégio real), SELECT + DELETE em `NewsletterBatch`, `NewsletterMessages`, `NewsletterErrors`, `NewsletterNotifications`; apenas SELECT, INSERT e UPDATE (nunca DELETE ou DDL) em `NewsletterRetentionLargeJournal`; só SELECT em `NewsletterNotificationOrphan`; só SELECT das colunas `id`, `messageId` em `SystemMails`, sempre no schema pinado e para o principal exato. Rejeitar grants globais, de schema, extras de coluna/tabela, roles, `PROXY`, `WITH GRANT OPTION` ou divergência. Não usar DML como teste, `FLUSH PRIVILEGES`, `CREATE IF NOT EXISTS` ou conceder privilégios para consertar falha.

7. **Primeiro login (cache frio) no loopback correto.** Antes de qualquer outro login da conta nova: usar só o namespace de rede do CID validado, não o loopback do host. O processo Node/driver da release roda como `nuclia`, recebe o arquivo por FD já aberto por root, sem conceder ao usuário acesso a `secrets/`. O RSA protege a troca da senha, não cifra a sessão inteira; este teste é apenas para loopback da tarefa. Não usar URL, TLS oportunista, fetch de chave nem desabilitar verificação para fazê-lo passar.

   ```bash
   {
   check_task
   pid=$("${D[@]}" inspect -f '{{.State.Pid}}' "$CID") || exit 1; [[ $pid =~ ^[1-9][0-9]*$ ]] || exit 1
   exec {netfd}</proc/"$pid"/ns/net
   check_task
   pid_now=$("${D[@]}" inspect -f '{{.State.Pid}}' "$CID") || exit 1
   [[ $pid_now == "$pid" ]]
   [[ /proc/$$/fd/$netfd -ef /proc/$pid/ns/net && ! /proc/$$/fd/$netfd -ef /proc/1/ns/net ]]
   # Quando o namespace da unidade já existir, o inode também deve coincidir.
   if [[ -e /run/netns/nucleo-retention-proxy ]]; then [[ /proc/$$/fd/$netfd -ef /run/netns/nucleo-retention-proxy ]]; fi
   service_gid=$(id -g nuclia) || exit 1
   [[ $service_gid =~ ^[1-9][0-9]*$ ]] || exit 1
   nsenter --net="/proc/$$/fd/$netfd" -- setpriv --reuid=nuclia --regid="$service_gid" --clear-groups --no-new-privs \
     /usr/bin/env -i /opt/nucleo-retention/bin/node --input-type=module - "$SCHEMA" "$UUID" 3<"$pw" <<'JS' || exit 1
   import fs from 'node:fs';
   import mysql from 'mariadb';
   let c;
   try {
     const [database, uuid] = process.argv.slice(2);
     const password = fs.readFileSync(3, 'ascii'); fs.closeSync(3);
     if (!/^[a-f0-9]{64}$/.test(password)) throw Error();
     c = await mysql.createConnection({host:'127.0.0.1', port:3306, user:'newsletter_retention', database, password,
       ssl:false, allowPublicKeyRetrieval:false, cachingRsaPublicKey:'/etc/nucleo-retention/proxy-rsa-public.pem',
       connectTimeout:5000, socketTimeout:10000, multipleStatements:false});
     const [r] = await c.query('SELECT CURRENT_USER() AS a, DATABASE() AS d, @@server_uuid AS u, CURRENT_ROLE() AS roles');
     if (r.a !== 'newsletter_retention@127.0.0.1' || r.d !== database || r.u.toLowerCase() !== uuid.toLowerCase() || r.roles !== 'NONE') throw Error();
   } catch { process.exitCode=1; console.error('first_login_failed'); }
   finally { if (c) await c.end().catch(() => {process.exitCode=1;}); }
   JS
   exec {netfd}<&-
   check_task || exit 1; require_account || exit 1; require_grants || exit 1
   admin_finish || exit 1
   printf '%s\n' first_login_ok
   }
   ```

   Só aceitar com saída zero e a conta/grants ainda exatos em leitura administrativa independente. Não aquecer o cache para esconder falha de pin. Entregar a localização dos arquivos pelo canal privado; no relato, somente o resultado das comparações, sem imprimir UUID, schema, identificadores ou grants. `LoadCredential=proxy-password:` da unidade é o mecanismo normal de consumo; não alterar owner da senha. Se a tarefa ou chave mudar, parar e revalidar fora desta janela; não substituir o PEM automaticamente.

8. **Falha parcial: conter e reconciliar, sem replay.** DDL de conta e GRANT têm commits próprios. Manter rotina/timer inativos e a janela exclusiva. Recuperar os pins, a rota DBA e as guardas dos §§1–3 numa sessão nova no mesmo alvo, **sem executar a exigência de ausência nem DDL**. Impedir novos envios e confirmar com o operador que os produtores da janela anterior terminaram e não podem iniciar outro `docker exec` (inclusive um envio já enfileirado). Um timeout ou a saída do cliente local não provam que o cliente na tarefa ou o DDL no servidor terminaram.

   **Barreira antes de ler o estado da conta.** Na tarefa pinada, exigir `ExecIDs` vazio antes e depois da observação SQL (nem sequer tolerar exec de terceiros). Na sessão DBA nova exigir visibilidade completa da processlist e nenhuma outra conexão root, inclusive ociosa, bloqueada ou encerrando: não basta procurar uma palavra de DDL. Ler somente a capacidade `PROCESS` e contagens; nunca `INFO`, texto SQL, argumentos, IDs ou senhas. Exigir que a API aprovada exponha `ExecIDs`; ausência de suporte não é zero.

   ```bash
   {
   no_exec() {
     local n
     n=$("${D[@]}" container inspect --format '{{json .ExecIDs}}' "$CID" 2>/dev/null) || return 1
     # A API revisada devolve null ou [] quando não há exec; campo desconhecido é erro.
     [[ $n == null || $n == '[]' ]]
   }
   check_task || exit 1; no_exec || exit 1
   # PROCESS direto e a própria conexão visível; contar root em todos os hosts e estados.
   quiet=$(q "SELECT (SELECT Process_priv FROM mysql.user WHERE User='root' AND Host='localhost'), COUNT(*), COALESCE(SUM(ID=CONNECTION_ID()),0) FROM information_schema.processlist WHERE BINARY USER=BINARY 'root';") || exit 1
   [[ $quiet == $'Y\t1\t1' ]] || exit 1
   no_exec || exit 1; check_task || exit 1
   }
   ```

   Em contagem inesperada, erro de leitura ou visibilidade incerta, **parar sem reconciliar nem desfazer**; aguardar a conclusão comprovada e repetir a barreira inteira sob exclusividade. Não matar sessões nem reexecutar DDL para resolver a dúvida. Somente após a barreira, ler em privado `Host,plugin,account_locked` e, se existir a conta exata, seus grants. Nunca consultar ou registrar `authentication_string`/`SHOW CREATE USER`. Sem `CREATE acknowledged`, perda de transporte, alvo trocado, acesso concorrente, estado incompatível ou origem incerta: **não remover a conta nem os arquivos de retenção**, não repetir; entregar evidência mínima ao DBA para reconciliar. A preservação dos arquivos de retenção, mesmo após ACK incerto, **não suspende a limpeza de `ADMIN_CNF` temporário**. Aplicar o encerramento único do §2, inclusive para recriação e prazo; o arquivo preexistente fica intocado. Se a conta já existia antes da tentativa, não é desta mudança.

   A aprovação dos §§1–7 não cobre DROP; só quando houver prova de ausência anterior, ACK do CREATE **desta** janela, ausência de recriação/transferência e confirmação do alvo, o DBA autorizado à reversão pode remover a conta nova (mesmo com grants parciais): `check_task || exit 1; timed_step q "DROP USER 'newsletter_retention'@'127.0.0.1';" || exit 1` e, em nova conexão, `require_absent || exit 1`. Não usar `IF EXISTS`, wildcard ou DROP automático. Se a requisição CREATE comprovadamente nunca foi enviada, basta confirmar a ausência. Com a ausência **confirmada** e sem consumidor, remover individualmente apenas arquivos `NEW` desta tentativa sob o diretório confiável, depois de conferir `! -L`, tipo regular, root:root, link count 1 e `stat -c '%d:%i'` idêntico ao registro. Confirmar que cada nome deixou de existir (inclusive symlinks pendentes). `rmdir` somente em diretórios vazios, do mesmo inode e comprovadamente criados nesta janela; nunca `rm -rf`, `mv -f`, remover credenciais de terceiros ou sobrescrever para “recomeçar”. Ao concluir a reconciliação, executar `admin_finish || exit 1` (§2), registrar o fim e não deixar arquivo nem diretório temporários. Na dúvida sobre arquivos de retenção, preservar sob proteção root e escalar. Não publicar senhas, PEM, SQL renderizado ou diagnósticos brutos.
