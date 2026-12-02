# DBA no N02: credencial do proxy, sem tocar em campanhas

**Plano futuro, não um instalador.** Escopo: uma conta nova `newsletter_retention`@`127.0.0.1` no MySQL existente, seis grants e dois arquivos de retenção no N02 e, somente se a rota temporária for aprovada, o `ADMIN_CNF` e seu diretório efêmero dentro da tarefa. Não criar schema, publicar porta, reiniciar, alterar logs, instalar pacote, iniciar a rotina ou habilitar timer. Não executar nada sem janela e autorização próprias. Os blocos são para o DBA (salvo os testes externos de T3), em sequência, numa sessão Bash root privada do N02; a transmissão do segredo é não interativa. No caso de `ADMIN_CNF` temporário, registrar em privado início e prazo final absolutos (UTC) **antes** da abertura e o fim efetivo depois. O arquivo só pode existir nessa janela: ela termina no primeiro destes eventos: sucesso do §7, conclusão da reconciliação do §8 ou prazo final. Desconectar ou abortar exige limpeza imediata, sem esperar o prazo. **Qualquer divergência: parar**, não adaptar aos dados observados.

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

   **Rota temporária (`ROUTE=option_file`, `ADMIN_SOURCE=temporary`): PENDENTE da aprovação específica de Felippe; não executar.** Somente Felippe transfere, por ação humana, a credencial administrativa do painel ao cofre privado; não ler o ambiente do app ou da tarefa. Somente o operador autorizado usa o exportador real do cofre. Antes de abrir a janela, aprovar e testar sem segredo a interface não interativa que entrega em stdout exclusivamente o arquivo `[client]` válido, com `user` e `password` corretamente representados, sem includes nem outras opções. A seleção do item/campos e o comando ficam no registro privado; não inferi-los aqui. Nada de clipboard, colar/digitar senha, TTY, `tmux`/`screen`, spool, captura de stdin/stdout ou credencial em argv/env/log. Se faltarem comando, acesso não interativo, `ADMIN_PLUGIN` atestado ou aprovação, encerrar sem aguardar prompt. Para `option_file` já provisionado, declarar explicitamente `ADMIN_SOURCE=existing`; nunca limpá-lo.

   **Gates de limpeza e memória (antes de criar).** D2: o N02 usa swap em disco sem criptografia. Páginas do tmpfs contendo o `ADMIN_CNF` podem ficar no swap mesmo depois de `rm`; Felippe aceitou esse risco residual. Registrar `swapon --show` do N02 somente na evidência privada. Confirmar que `/dev/shm` é montagem tmpfs exclusiva daquela tarefa (modo IPC, mounts efetivos e ausência de compartilhamento/bind, snapshot ou backup); tmpfs, sozinho, não prova exclusividade nem impede swap. Não alterar mounts/spec. Exigir controle exclusivo de mutações sob o diretório novo (inclusive outros processos da tarefa), pai real root com sticky bit e sem ACL delegando a terceiros controle dos objetos de root.

   Antes da criação, exigir **supervisor independente já aprovado e armado no N02** para a sessão e o prazo UTC. Ele deve detectar perda de conexão sem depender de um shell receber HUP, impedir novas operações, interromper e aguardar toda a árvore de exportação/exec/clientes da janela (não usar PID solto), e disparar a limpeza identificada do §2 também no prazo, inclusive após queda do operador. Reservar tempo para concluir a limpeza antes do limite. Serializar criação, escrita, uso e limpeza com o supervisor; guardar recibo privado de criação, inclusive se a sessão cair durante a preparação. Exigir confirmação privada de inscrição da janela antes de criar e de recebimento das identidades antes do segredo. Sem mecanismo ativo, testado e capaz de recuperar o recibo sem a sessão, **não criar**. Um `trap`, `sleep` em background ou promessa de retorno do operador não atende. Este documento não instala timer/watchdog.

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

   **Só para o temporário:** o operador fornece `VAULT_EXPORT` como array do comando real aprovado (executável absoluto e argumentos **não secretos**). A integração privada já revisada deve fornecer três funções Bash: `admin_arm` confirma autorização, alvo, exclusão, desconexão e deadline; `admin_receipt` persiste e confirma o recibo original para o supervisor; `admin_closed` registra a ausência verificada e o UTC efetivo antes de desarmar. Não são comandos fornecidos pela release. Não substituir por `true`, confirmação manual posterior ou um timer da rotina. O supervisor precisa guardar a saída de metadados da preparação mesmo se o shell morrer antes de `admin_receipt`. Confirmar previamente os caminhos e utilitários da imagem. O `ulimit` de `X` roda **dentro** de cada exec, antes do comando; o limite do cliente Docker no host não se propaga.

   ```bash
   {
   admin_state=none
   # Dentro do CID literal; sem PID, glob de remoção, descoberta de substituto ou sudo.
   admin_op='set -euo pipefail; umask 077; set -C
   op=$1; shm=$2; d=$3; ds=$4; fs=$5
   fmt="%d:%i:%u:%g:%a:%h:%F:%s"
   snap() { stat -c "$fmt" -- "$1"; }
   absent_path() { [[ ! -e $1 && ! -L $1 ]]; }
   mount_type=$(findmnt -rn -M /dev/shm -o TARGET,FSTYPE) || exit 1
   [[ ! -L /dev/shm && $mount_type == "/dev/shm tmpfs" ]]
   [[ $(stat -c "%d:%i:%u:%g:%a" -- /dev/shm) == "$shm" ]]
   if [[ $op == new ]]; then
     d=$(mktemp -d -- /dev/shm/retention-admin.XXXXXXXXXX)
     cd -P -- "$d"; [[ $PWD == "$d" && $(stat -c "%u:%g:%a" .) == 0:0:700 ]]
     : > admin.cnf                         # noclobber, diretório novo, umask 077
     ds=$(snap "$d"); fs=$(snap admin.cnf)
     [[ $ds =~ ^[0-9]+:[0-9]+:0:0:700:2:directory:[0-9]+$ ]]
     [[ $fs =~ ^[0-9]+:[0-9]+:0:0:600:1:regular\ empty\ file:0$ ]]
     printf "%s\t%s\t%s\n" "$d" "$ds" "$fs"; exit 0
   fi
   [[ $d =~ ^/dev/shm/retention-admin\.[A-Za-z0-9]{10}$ ]]
   if [[ $op == clean ]] && absent_path "$d"; then absent_path "$d/admin.cnf"; exit; fi
   [[ ! -L $d && $(snap "$d") == "$ds" ]] || {
     # Só o tamanho do diretório pode ter mudado após unlink parcial.
     [[ $op == clean && ! -L $d && $(stat -c "%d:%i:%u:%g:%a:%h:%F" -- "$d") == "${ds%:*}" ]] || exit 1;
   }
   cd -P -- "$d"; [[ $PWD == "$d" && $(stat -c "%d:%i:%u:%g:%a:%h:%F" .) == "${ds%:*}" ]]
   if [[ $op == load ]]; then
     exec 8< admin.cnf                     # sem criar/truncar por nome
     [[ $(snap admin.cnf) == "$fs" && $(stat -Lc "$fmt" /proc/self/fd/8) == "$fs" ]]
     exec 9>>/proc/self/fd/8               # mesmo inode, ainda vazio e 0600
     [[ $(stat -Lc "$fmt" /proc/self/fd/9) == "$fs" ]]
     cat >&9; [[ -s admin.cnf ]]; exit
   fi
   if ! absent_path admin.cnf; then
     # Tipo regular (inclusive vazio), dev:ino, uid:gid, modo e link originais.
     [[ -f admin.cnf && ! -L admin.cnf && $(stat -c "%d:%i:%u:%g:%a:%h" admin.cnf) == "${fs%:*:*}" ]]
     if [[ $op == check ]]; then [[ -s admin.cnf ]]; exit; fi
     [[ $op == clean ]]; rm -- admin.cnf
   fi
   [[ $op == clean ]]; absent_path admin.cnf
   cd /dev/shm; [[ ! -L $d && $(stat -c "%d:%i:%u:%g:%a:%h:%F" -- "$d") == "${ds%:*}" ]]
   rmdir -- "$d"; absent_path "$d"; absent_path "$d/admin.cnf"'

   admin_run() { "${X[@]}" /bin/bash -c "$admin_op" -- "$1" "$shm_id" "$ad" "$ad_stat" "$af_stat"; }
   admin_finish() {
     [[ $admin_state != none ]] || return 0
     [[ $admin_state == owned ]] || return 1   # recibo parcial: supervisor reconcilia
     admin_run clean </dev/null || return 1
     admin_closed "$TASK" "$CID" "$shm_id" "$ad" || return 1
     admin_state=none
   }
   admin_exit() { local rc=$?; trap - EXIT; trap '' HUP INT TERM; admin_finish || rc=1; exit "$rc"; }

   if [[ $ROUTE == option_file && ${ADMIN_SOURCE:?} == temporary ]]; then
     [[ $ADMIN_PLUGIN =~ ^[a-z0-9_]+$ && ${VAULT_EXPORT[0]:?} == /* && -x ${VAULT_EXPORT[0]} ]]
     for hook in admin_arm admin_receipt admin_closed; do declare -F "$hook" >/dev/null; done
     check_task
     shm_id=$("${X[@]}" stat -c '%d:%i:%u:%g:%a' -- /dev/shm); [[ $shm_id =~ ^[0-9]+:[0-9]+:0:0:1777$ ]]
     admin_arm "$TASK" "$CID" "$shm_id" </dev/null
     ad= ad_stat= af_stat=; admin_state=arming
     # Armados antes de mktemp, portanto já ativos imediatamente após a criação.
     trap admin_exit EXIT; trap 'exit 129' HUP; trap 'exit 130' INT; trap 'exit 143' TERM
     receipt=$(admin_run new </dev/null) || exit 1
     IFS=$'\t' read -r ad ad_stat af_stat <<< "$receipt"
     [[ $ad =~ ^/dev/shm/retention-admin\.[A-Za-z0-9]{10}$ && -n $ad_stat && -n $af_stat ]]
     ADMIN_CNF=$ad/admin.cnf; admin_state=owned
     admin_receipt "$TASK" "$CID" "$shm_id" "$ad" "$ad_stat" "$af_stat" </dev/null
     check_task
     "${VAULT_EXPORT[@]}" </dev/null 2>/dev/null | admin_run load 2>/dev/null || exit 1
     admin_run check </dev/null
   fi
   case "$ROUTE" in
     auth_socket) opts=(--no-defaults); ADMIN_PLUGIN=auth_socket ;;
     option_file)
       [[ $ADMIN_CNF == /* && $ADMIN_PLUGIN =~ ^[a-z0-9_]+$ ]]
       "${X[@]}" /usr/bin/test ! -L "$ADMIN_CNF"
       cnf_stat=$("${X[@]}" /usr/bin/stat -c '%u:%g:%a:%F:%h' "$ADMIN_CNF") || exit 1
       case "$ADMIN_SOURCE" in
         existing) [[ $cnf_stat == '0:0:600:regular file:1' ]] ;;
         temporary) [[ $admin_state == owned && $cnf_stat == '0:0:600:regular file:1' ]]; admin_run check </dev/null ;;
         *) exit 1 ;;
       esac
       opts=("--defaults-file=$ADMIN_CNF") ;;
     *) exit 1 ;;
   esac
   client=("${X[@]}" "$MYSQL_BIN" "${opts[@]}" --protocol=SOCKET "--socket=$SOCK" --user=root "--database=$SCHEMA" --batch --raw --skip-column-names --skip-reconnect)
   }
   ```

   **Encerramento único:** ao primeiro sucesso do §7 (incluída a leitura administrativa final), ou ao concluir o §8, executar imediatamente `admin_finish || exit 1`. Em erro, sinal, desconexão ou prazo, usar a mesma limpeza (§1); não aguardar reconciliação para apagar a cópia administrativa. O supervisor usa o CID completo e o recibo original, nunca o nome do serviço ou a tarefa substituta. Se a tarefa desapareceu, registrar em privado a baixa daquele TASK/CID **e** a evidência de que seu tmpfs exclusivo se desfez, sem mounts ou descritores remanescentes. Confirmar com o manager pinado e uma listagem local de todos os containers (incluindo parados) concluída com êxito: o TASK original não está mais em execução e o CID original não existe. Um registro histórico de tarefa encerrada não é um container vivo. Falha de `docker exec`, daemon indisponível ou mera mudança do CID corrente não provam a perda do tmpfs. Identidade divergente, recibo parcial ou ausência não comprovada: não apagar homônimos nem desarmar como se estivesse limpo; registrar incidente e escalar. Se o §8 precisar recriar o arquivo na mesma janela ainda válida, exigir limpeza comprovada da cópia anterior e **nova transmissão do cofre coberta explicitamente pela aprovação dessa mesma janela**, em outro diretório aleatório com novo recibo; nova janela exige nova aprovação de Felippe.

   Confirmar que a versão do cliente é a revisada. Em `option_file`, verificar ainda que todos os ancestrais são confiáveis, que o arquivo não é gravável por terceiros e que o DBA atesta o conteúdo permitido; não exibi-lo nem usar `--print-defaults`. Um erro encerra a tentativa, sem habilitar diagnósticos literais.

3. **Validar o banco e a política de logs antes de gerar segredo.** Conectar ao schema existente (sem `CREATE DATABASE`). A guarda abaixo roda **na mesma conexão** antes de cada lote. Com divergência, a subconsulta devolve duas linhas, erro fatal em batch; nunca usar `--force`. Versão/fornecedor devem corresponder à imagem aprovada. Além de `log_raw=OFF`, o DBA deve confirmar para essa configuração que CREATE USER reconhecido é mascarado no general/slow/binlog/relay e nos destinos de auditoria, performance/statement tracing, APM, captura de tráfego, gravação de comandos/erros e backups; logs de verificador permanecem protegidos. Não confiar só em stderr suprimido, nem desligar auditoria para contornar o requisito. Se a política de qualquer coletor for desconhecida, **não enviar CREATE**. [MySQL: Passwords and Logging](https://dev.mysql.com/doc/refman/8.0/en/password-logging.html).

   ```bash
   {
   # Só caracteres seguros nos dois literais; não abreviar o pin para fazê-lo passar.
   vendor_re='^MySQL [A-Za-z0-9 .()+_-]+$'
   [[ $MYSQL_VERSION =~ ^8\.(0|4)\.[0-9]+([-+][A-Za-z0-9._+-]+)?$ && $MYSQL_VENDOR =~ $vendor_re ]] || exit 1
   guard="SET @retention_guard = (SELECT n FROM (SELECT 1 AS n UNION ALL SELECT 2) z WHERE n=1 OR NOT COALESCE((BINARY VERSION()=BINARY '$MYSQL_VERSION' AND BINARY @@version_comment=BINARY '$MYSQL_VENDOR' AND BINARY DATABASE()=BINARY '$SCHEMA' AND LOWER(@@server_uuid)=LOWER('$UUID') AND @@port=3306 AND BINARY CURRENT_USER()=BINARY 'root@localhost' AND @@global.log_raw=0 AND @@global.mandatory_roles='' AND @@lower_case_table_names=0 AND @@session.sql_quote_show_create=1 AND FIND_IN_SET('ANSI_QUOTES',@@session.sql_mode)=0 AND (SELECT plugin FROM mysql.user WHERE User='root' AND Host='localhost')='$ADMIN_PLUGIN'),0));"
   q() { printf '%s\n' "$guard" "$1" | "${client[@]}" 2>/dev/null; }
   q 'SELECT @@global.log_raw, @@global.general_log, @@global.slow_query_log, @@global.log_bin;' || exit 1
   expected_tables=$(printf '%s\tBASE TABLE\n' NewsletterBatch NewsletterErrors NewsletterMessages NewsletterNotificationOrphan NewsletterNotifications SystemMails) || exit 1
   actual_tables=$(q "SELECT TABLE_NAME,TABLE_TYPE FROM information_schema.tables WHERE BINARY TABLE_SCHEMA=BINARY DATABASE() AND BINARY TABLE_NAME IN ('NewsletterBatch','NewsletterErrors','NewsletterMessages','NewsletterNotificationOrphan','NewsletterNotifications','SystemMails') ORDER BY BINARY TABLE_NAME;") || exit 1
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

   Conferir exatamente os seis nomes/case e `BASE TABLE`, sem acessar linhas de campanhas. Ausência de qualquer tabela ou nome já usado em **qualquer host** é impeditivo. Não adotar, alterar, remover nem testar login de conta preexistente.

### §1b · Aceitação da rede na janela, depois do §3 e antes de qualquer DDL

Usar apenas os destinos numéricos, interfaces, porta, origens esperadas e redes da tarefa do inventário privado independente. Não descobrir novos alvos nem publicar saídas. Nova conexão por teste; nunca usar conta existente, senha, credencial do proxy ou arquivo de opções. T3 e DBA mantêm a matriz da janela (origem, rota, destino, família ativa, resultado, horário e peer visto) em privado. A sonda não substitui a regra do provedor nem a verificação de saúde do proxy. Na recuperação, o §8 permite reconciliar por socket sem repetir o provisionamento; qualquer DDL autorizado requer novamente as travas aplicáveis, inclusive §1b.

**DBA, no N02 — regra e topologia.** Obter do inventário `FILTER_UNIT`, `WG_IF` e `EXPECTED_NETWORK_IDS` (lista exata de IDs das redes efetivamente anexadas à tarefa, uma linha por rede, inclusive redes auxiliares aprovadas). No registro privado conferir, com `wg show "$WG_IF" allowed-ips` e `wg show "$WG_IF" endpoints`, unicidade da associação e endpoint do mesmo peer, sem copiar chaves para o tópico. Revisar a ordem efetiva dos hooks e regras nas duas famílias e os contadores **antes e depois** da matriz. Uma tentativa bloqueada no provedor não precisa atingir os contadores locais. Manter a configuração congelada até o fim da janela.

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
shopt -s nullglob
for conf in /etc/wireguard/*.conf "${WG_EXTRA_CONFIGS[@]}"; do
  [[ -f $conf && -r $conf ]] || exit 1
  if grep -Eiq '^[[:space:]]*(PreUp|PostUp|PreDown|PostDown)[[:space:]]*=' -- "$conf"; then exit 1; else [[ $? == 1 ]] || exit 1; fi
done
shopt -u nullglob
# Saída dos dois comandos somente no registro privado: verificar interface/origem,
# porta, descarte restante, ordem e contadores; saída zero não certifica o conteúdo.
iptables -t raw -nvL PREROUTING --line-numbers
ip6tables -t raw -nvL PREROUTING --line-numbers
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
        if b[:1]==b'\xff': return 'INCONCLUSIVE'
        wr(s,q+1,struct.pack('<IIB',0x88200,1<<24,45)+bytes(23)+u+b'\0\0caching_sha2_password\0')
        for _ in range(4):
            q,b=rd(s)
            if b[:1]==b'\0': return 'ACCEPTED'
            if b[:1]==b'\xff':
                m=b[3:].decode('utf-8','replace'); m=m[6:] if m.startswith('#') else m
                p="Access denied for user '"+u.decode()+"'@'"
                if struct.unpack('<H',b[1:3])[0]==1045 and m.startswith(p) and "'" in m[len(p):]:
                    return 'DENIED origem='+m[len(p):].split("'")[0]
                return 'INCONCLUSIVE'
            wr(s,q+1,b'')
        return 'INCONCLUSIVE'
    except Exception: return 'INCONCLUSIVE'
    finally: s.close()
u=sys.argv[1].encode(); a=sys.argv[2:]
for i in range(0,len(a),3): print(a[i],probe(u,a[i+1],int(a[i+2])))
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

6. **Criar a conta nova; depois conceder os seis grants.** Revisar [`mysql-user.sql`](mysql-user.sql) e [`provision-db.py`](provision-db.py) na release aprovada. O helper verifica o SHA do template, usa **somente** a linha CREATE, fixa `127.0.0.1` e explicita `IDENTIFIED WITH caching_sha2_password BY` (mesmo segredo literal previsto no template). Gera localmente no N02 32 bytes por CSPRNG, grava 64 hex diretamente no arquivo final, exclusivo, root 0600, e envia a instrução em memória apenas ao stdin privado do cliente. Não existe SQL renderizado em disco, senha no shell/argv/env, eco do cliente ou fallback. Não redirecionar ou depurar o helper. Anotar `NEW`, `CREATE submitting` e `CREATE acknowledged` separadamente: criação de arquivo **não** prova criação da conta.

   ```bash
   {
   check_task || exit 1; [[ ${NETWORK_PROOF_TASK:?} == "$TASK" ]] || exit 1; require_absent || exit 1
   python3 -I "$OPS/provision-db.py" create "$RSA_SHA" "$guard" "${client[@]}"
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
   [[ ${template_sum%% *} == 0e221a158590ef6f9c7d6118eea9d8668ba30eecfb3236128a337d72983f002c ]]
   grants=$(sed -n '/^-- GRANT /{s/^-- //;s/SOURCE_IP/127.0.0.1/g;s/PROXY_SCHEMA/'"$SCHEMA"'/g;p;}' "$template") || exit 1
   grant_count=$(printf '%s\n' "$grants" | wc -l) || exit 1
   [[ $grant_count -eq 6 ]] || exit 1
   # SHOW GRANTS do MySQL usa crases, não aspas simples, e não inclui ponto e vírgula.
   grantee=${principal//\'/\`}; dbq="\`$SCHEMA\`"
   expected_rows=("GRANT USAGE ON *.* TO $grantee")
   for t in NewsletterBatch NewsletterErrors NewsletterMessages NewsletterNotifications; do
     expected_rows+=("GRANT SELECT, DELETE ON $dbq.\`$t\` TO $grantee")
   done
   expected_rows+=("GRANT SELECT ON $dbq.\`NewsletterNotificationOrphan\` TO $grantee"
                   "GRANT SELECT (\`id\`, \`messageId\`) ON $dbq.\`SystemMails\` TO $grantee")
   expected_grants=$(printf '%s\n' "${expected_rows[@]}" | LC_ALL=C sort) || exit 1
   require_grants() {
     local rows ordered
     rows=$(q "SHOW GRANTS FOR $principal;") || return 1
     ordered=$(printf '%s\n' "$rows" | LC_ALL=C sort) || return 1
     [[ $ordered == "$expected_grants" ]]
   }
   q "$grants" || exit 1
   require_grants || exit 1
   }
   ```

   Exigir **somente** USAGE em `*.*` (sem privilégio real), SELECT + DELETE em `NewsletterBatch`, `NewsletterMessages`, `NewsletterErrors`, `NewsletterNotifications`; só SELECT em `NewsletterNotificationOrphan`; só SELECT das colunas `id`, `messageId` em `SystemMails`, sempre no schema pinado e para o principal exato. Rejeitar grants globais, de schema, extras de coluna/tabela, roles, `PROXY`, `WITH GRANT OPTION` ou divergência. Não usar DML como teste, `FLUSH PRIVILEGES`, `CREATE IF NOT EXISTS` ou conceder privilégios para consertar falha.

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

8. **Falha parcial: conter e reconciliar, sem replay.** DDL de conta e GRANT têm commits próprios. Manter rotina/timer inativos e a janela exclusiva. Recuperar os pins, a rota DBA e as guardas dos §§1–3 numa sessão nova no mesmo alvo, **sem executar a exigência de ausência nem DDL**. Impedir novos envios e confirmar com o operador/supervisor que os produtores da janela anterior terminaram e não podem iniciar outro `docker exec` (inclusive um envio já enfileirado). Um timeout ou a saída do cliente local não provam que o cliente na tarefa ou o DDL no servidor terminaram.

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

   A aprovação dos §§1–7 não cobre DROP; só quando houver prova de ausência anterior, ACK do CREATE **desta** janela, ausência de recriação/transferência e confirmação do alvo, o DBA autorizado à reversão pode remover a conta nova (mesmo com grants parciais): `check_task || exit 1; q "DROP USER 'newsletter_retention'@'127.0.0.1';" || exit 1` e, em nova conexão, `require_absent || exit 1`. Não usar `IF EXISTS`, wildcard ou DROP automático. Se a requisição CREATE comprovadamente nunca foi enviada, basta confirmar a ausência. Com a ausência **confirmada** e sem consumidor, remover individualmente apenas arquivos `NEW` desta tentativa sob o diretório confiável, depois de conferir `! -L`, tipo regular, root:root, link count 1 e `stat -c '%d:%i'` idêntico ao registro. Confirmar que cada nome deixou de existir (inclusive symlinks pendentes). `rmdir` somente em diretórios vazios, do mesmo inode e comprovadamente criados nesta janela; nunca `rm -rf`, `mv -f`, remover credenciais de terceiros ou sobrescrever para “recomeçar”. Ao concluir a reconciliação, executar `admin_finish || exit 1` (§2), registrar o fim e não deixar arquivo nem diretório temporários. Na dúvida sobre arquivos de retenção, preservar sob proteção root e escalar. Não publicar senhas, PEM, SQL renderizado ou diagnósticos brutos.
