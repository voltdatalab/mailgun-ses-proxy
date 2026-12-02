# DBA no N02: credencial do proxy, sem tocar em campanhas

**Plano futuro, não um instalador.** Escopo: uma conta nova `newsletter_retention`@`127.0.0.1` no MySQL existente, seis grants e dois arquivos no N02. Não criar schema, publicar porta, reiniciar, alterar logs, instalar pacote, iniciar a rotina ou habilitar timer. Não executar nada sem janela e autorização próprias. Os blocos são para o DBA, em sequência, numa única sessão Bash root privada do N02. **Qualquer divergência: parar**, não adaptar aos dados observados.

1. **Obter os pins antes de consultar o alvo.** Do inventário aprovado/DBA (canal independente), obter: ID de nó Swarm do N02 (`NODE`), nome e ID exatos do serviço (`SERVICE`, `SID`), ID da única tarefa atual (`TASK`), referência exata da spec (`IMAGE`, por digest ou pela exceção de tag abaixo) e ID local esperado da imagem dessa plataforma (`IMAGE_ID`, mesmo pin de `proxy-image-id` da unidade; não confundir com digest do manifesto), schema existente e UUID (`SCHEMA`, `UUID`), SHA-256 em hex minúsculo do **DER SubjectPublicKeyInfo da chave RSA pública de autenticação** (`RSA_SHA`). Não é o certificado TLS. O par schema/UUID precisa coincidir com os pins independentes do proxy aprovados na fase 1, não com os do Ghost; `pins.env` só será criado na fase 5. Não descobrir o valor “esperado” consultando o mesmo endpoint. No manager autorizado, conferir só os campos necessários: `docker service inspect --format '{{.ID}} {{.Spec.Name}} {{.Spec.TaskTemplate.ContainerSpec.Image}}' "$SERVICE"` e `docker service ps --no-trunc --filter desired-state=running --format '{{.ID}} {{.Node}} {{.CurrentState}}' "$SERVICE"`. Exigir uma única tarefa Running, no N02, sem rollout. Confirmar que nenhum mount substitui os binários.

   **Imagem por tag (opção A).** Antes do DDL, um revisor consulta o registro por canal independente da tarefa e do cache do N02. Registrar em privado a tag, o repositório, o instante e a referência `repositório@sha256:…` publicada para a tag (`REPO_DIGEST`). Não confundir digest do índice multi-plataforma, do manifesto da plataforma e ID local de configuração: exigir correspondência no mesmo nível, não substituir um pelo outro. A referência da spec deve ser literalmente `IMAGE`, a tag local e a tarefa devem apontar para o `IMAGE_ID` da fase 1, e a imagem local deve ter um único digest **desse repositório**, igual ao do registro. Fixar **`IMAGE_ID` + `REPO_DIGEST`**, nunca a tag sozinha. Revalidar a evidência do registro na janela antes do DDL; em mudança, falta de evidência ou ambiguidade, parar, sem pull/retag. Para `IMAGE` já pinada por digest, o próprio digest aprovado é a referência esperada.

   **Fonte de `RSA_SHA`.** Aceita-se a cópia da chave pública previamente fixada em `cachingRsaPublicKey` na configuração de conexão do proxy em produção. Se a opção aponta para arquivo, usar os bytes desse arquivo aprovado, não o nome do caminho. Por canal privado, processar **só a chave pública** com `openssl pkey -pubin -outform DER | sha256sum` (exigir sucesso de ambos com `pipefail`) e registrar o SHA-256 do DER SPKI. Não imprimir a URL, configuração ou credencial do proxy, nem usar essa credencial. Chave obtida dinamicamente ou ausente não é pin. O status de `performance_schema` do alvo serve apenas à comparação posterior (§5), nunca para formar a expectativa.

   Para a publicação existente usada pelo proxy no N01, exigir **todas** as evidências abaixo antes do DDL; não criar nem reconfigurar portas ou firewall nesta janela:

   - **Publicação única.** Comparar a configuração declarada e a efetiva do serviço (`.Spec.EndpointSpec.Ports` e `.Endpoint.Ports`) com o pin aprovado: uma única entrada TCP, porta publicada 1306 → alvo 3306, `PublishMode=host`. Conferir a publicação da tarefa e os listeners no N02; parar se houver porta adicional, modo ingress ou caminho alternativo não controlado.
   - **Internet bloqueada.** Registrar em privado a regra efetiva do firewall do provedor, atestada por Felippe para o N02, e o resultado negativo de um teste TCP à porta publicada no endereço público, de fora da infraestrutura e sem VPN. Cobrir IPv6 também se houver endereço público roteável. Um timeout isolado não comprova a política.
   - **Só o N01 pela WireGuard.** Exigir o filtro local na tabela `raw`, em `PREROUTING`, antes do DNAT do Docker. `DOCKER-USER` sozinho não basta: a `ts-forward` do Tailscale aceita `tailscale0` em `FORWARD` antes dele. Para a porta publicada, admitir apenas ingresso pela interface WireGuard com a origem de túnel exclusiva do N01; descartar todo o restante do TCP/1306 em IPv4 e IPv6 (sem origem autorizada numa família, descartar tudo nessa família). Não liberar a sub-rede inteira.
   - **Persistência e prova.** Conferir a unidade systemd que restaura o filtro no boot e a ordem efetiva das regras, com listagem e contadores nas duas famílias. Registrar privadamente contadores antes/depois dos testes, saúde do proxy no N01 pela rota permitida e testes negativos de outro peer WireGuard, pelo Tailscale e da internet. Relacionar os resultados ao ponto de bloqueio: uma tentativa barrada no provedor não chega ao contador local. Atestado do provedor não substitui filtro do túnel. Sem a persistência, regra ou evidência esperada, parar; não reaplicar regras neste procedimento.
   - **Principal de retenção só no loopback da tarefa.** O tráfego originado no próprio host segue `OUTPUT` e não passa por esse filtro. Essa exceção só é aceitável com a prova de origem abaixo: a publicação serve ao app do N01, não ao executor. Antes do DDL, confirmar pelo caminho de encaminhamento e pelo peer visto pelo MySQL em uma conexão existente do app que a origem remota não é reescrita como loopback. Nunca usar a senha de retenção nessa porta. Exigir ausência prévia do nome em qualquer host (§3), depois uma única entrada desse nome, exclusivamente no loopback, e `CURRENT_USER()` exato no primeiro login local (§7). Se a publicação puder selecionar o principal local, ou se isso não puder ser demonstrado, parar.

   Guardar regras, origens e resultados no registro privado da janela; não publicar endereços ou credenciais no PR. Congelar troca de tarefa, administração concorrente da conta e ativação da rotina até o fim (incluindo recuperação). Não imprimir `docker inspect` bruto, `Config.Env`, listas de processos com argumentos, arquivos de configuração ou logs de autenticação.

   Este roteiro suporta **Oracle MySQL 8.0 ou 8.4**, com cliente `mysql` da imagem revisada e `caching_sha2_password`. O operador deve identificar o caminho absoluto do cliente (`MYSQL_BIN`), socket (`SOCK`) e uma rota DBA **já provisionada** para `root@localhost`: `ROUTE=auth_socket` (UID 0 por socket), ou `ROUTE=option_file` com `ADMIN_CNF` já protegido na tarefa (somente seção `[client]` com credencial; sem `!include`, debug, saída ou opções de execução). No segundo caso informar também `ADMIN_PLUGIN`, plugin já conhecido da conta. Nenhum segredo é uma variável deste roteiro. **Imagem, versão, localização do socket ou rota administrativa desconhecida: obter do operador os pins de imagem acima e a rota de socket suportada; não tentar logins ou senhas para descobrir.** MariaDB, múltiplas tarefas, somente TCP ou a ausência de rota DBA provisionada bloqueiam a execução. A proposta a seguir não remove esse bloqueio sem aprovação. Não recorrer à senha do proxy, `MYSQL_PWD`, `docker exec ... env`, `--password=...` ou prompt de senha.

   **Proposta de `option_file` temporário — PENDENTE de aprovação específica de Felippe; não executar.** Somente Felippe, por ação humana, copia a senha administrativa da configuração do app no painel para seu cofre. Agente e operador não a leem do ambiente do contêiner ou da aplicação. Com aprovação, somente o operador transmite do cofre por stdin privado, sem eco, captura, argv, env, shell history ou logs. Na tarefa **já fixada**, criar exclusivamente um `ADMIN_CNF` novo em diretório privado confiável, fora de volume persistente, datadir, backup e snapshot (preferir memória volátil já disponível). Exigir root:root, 0600, arquivo regular sem symlink, um link, somente `[client]` com `user` e `password`; validar a representação segura dos valores sem exibi-los. Fixar `ADMIN_PLUGIN` pela evidência já existente da conta administrativa local; não adivinhar nem tentar plugins. Não alterar a spec/montagens para viabilizar a proposta. Sem essas garantias, parar.

2. **Fixar a tarefa.** Usar a release imutável, verificada e não gravável por `nuclia`. Preencher *somente* as variáveis não secretas acima na sessão; nada de `source` em arquivo gravável, histórico, xtrace, core dumps, debug do Docker/driver ou gravação da sessão/stdin. Confirmar localmente que o daemon/API e o canal DBA não capturam o stdin de exec. Não habilitar instalação para obter ferramenta ausente.

   ```bash
   set +x; set -euo pipefail; unset HISTFILE; ulimit -c 0; umask 077
   export LC_ALL=C
   cd /opt/nucleo-retention/release
   OPS=$PWD/ops/retention
   [[ $(id -u):$(id -g) == 0:0 ]]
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
   [[ -n $repo ]]; repo=$(canon_repo "$repo")
   if [[ $IMAGE =~ ^[^@]+@sha256:[0-9a-f]{64}$ ]]; then
     tagged=no; REPO_DIGEST="$repo@${IMAGE##*@}"
   else
     tagged=yes
     [[ $IMAGE != *@* && ${IMAGE##*/} =~ ^[^:]+:[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]]
     # REPO_DIGEST vem do registro independente (§1), nunca de docker inspect.
     [[ ${REPO_DIGEST:?} =~ ^[^@]+@sha256:[0-9a-f]{64}$ ]]
     [[ $(canon_repo "${REPO_DIGEST%@*}") == "$repo" ]]
   fi
   [[ $SERVICE == srv-captain--nucleo-ses-proxy-db && $IMAGE_ID =~ ^sha256:[0-9a-f]{64}$ ]]
   [[ $SID =~ ^[a-z0-9]{25}$ && $TASK =~ ^[a-z0-9]{25}$ && $NODE =~ ^[a-z0-9]{25}$ ]]
   [[ $SCHEMA =~ ^[A-Za-z0-9_-]{1,64}$ && $UUID =~ ^[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$ ]]
   [[ $RSA_SHA =~ ^[0-9a-f]{64}$ && $SOCK == /* && $MYSQL_BIN == /* ]]
   D=(/usr/bin/docker --host=unix:///var/run/docker.sock)
   local_id() { "${D[@]}" ps --no-trunc --quiet --filter "label=com.docker.swarm.service.id=$SID"; }
   CID=$(local_id); [[ $CID =~ ^[0-9a-f]{64}$ ]] # zero ou múltiplos falham
   check_task() {
     [[ $(local_id) == "$CID" && $("${D[@]}" info -f '{{.Swarm.NodeID}}') == "$NODE" ]] || return 1
     local meta imgid spec refs ref hash seen_digest= matched=no
     spec=$("${D[@]}" service inspect -f '{{.ID}} {{.Spec.TaskTemplate.ContainerSpec.Image}}' "$SERVICE") || return 1
     [[ $spec == "$SID $IMAGE" ]] || return 1
     meta=$("${D[@]}" inspect -f '{{.State.Running}} {{index .Config.Labels "com.docker.swarm.service.name"}} {{index .Config.Labels "com.docker.swarm.task.id"}} {{.Config.Image}} {{.Image}}' "$CID") || return 1
     imgid=$("${D[@]}" image inspect -f '{{.Id}}' "$IMAGE") || return 1
     [[ $imgid == "$IMAGE_ID" && $meta == "true $SERVICE $TASK $IMAGE $IMAGE_ID" ]] || return 1
     refs=$("${D[@]}" image inspect -f '{{range .RepoDigests}}{{println .}}{{end}}' "$IMAGE_ID") || return 1
     while IFS= read -r ref; do
       [[ $ref =~ ^[^@]+@sha256:[0-9a-f]{64}$ ]] || return 1
       [[ $(canon_repo "${ref%@*}") == "$repo" ]] || continue
       hash=${ref##*@}
       if [[ $tagged == yes && -n $seen_digest && $hash != "$seen_digest" ]]; then return 1; fi
       seen_digest=$hash
       if [[ $hash == "${REPO_DIGEST##*@}" ]]; then matched=yes; fi
     done <<< "$refs"
     [[ $matched == yes ]]
   }
   check_task
   X=("${D[@]}" exec -i --user=0:0 "$CID" /usr/bin/env -i HOME=/nonexistent MYSQL_HISTFILE=/dev/null MYSQL_TEST_LOGIN_FILE=/nonexistent/.mylogin.cnf)
   # O cliente lê login paths mesmo com --no-defaults; verificar a ausência no container.
   "${X[@]}" /usr/bin/test ! -e /nonexistent
   "${X[@]}" "$MYSQL_BIN" --no-defaults --version
   # O bloco pressupõe rota já provisionada. Para a proposta temporária, parar aqui:
   # só após a aprovação específica, revalidar check_task, provisionar conforme §1,
   # registrar a identidade para limpeza e exigir modo 0600 antes de prosseguir.
   case "$ROUTE" in
     auth_socket) opts=(--no-defaults); ADMIN_PLUGIN=auth_socket ;;
     option_file)
       [[ $ADMIN_CNF == /* && $ADMIN_PLUGIN =~ ^[a-z0-9_]+$ ]]
       "${X[@]}" /usr/bin/test ! -L "$ADMIN_CNF"
       [[ $("${X[@]}" /usr/bin/stat -c '%u:%g:%a:%F:%h' "$ADMIN_CNF") =~ ^0:0:(400|600):regular\ file:1$ ]]
       opts=("--defaults-file=$ADMIN_CNF") ;;
     *) exit 1 ;;
   esac
   client=("${X[@]}" "$MYSQL_BIN" "${opts[@]}" --protocol=SOCKET "--socket=$SOCK" --user=root "--database=$SCHEMA" --batch --raw --skip-column-names --skip-reconnect)
   ```

   **Somente se a proposta temporária do §1 for aprovada:** fazer `check_task` antes da entrega por stdin e conferir modo exatamente 0600 (a alternativa 0400 no bloco é só para arquivo preexistente). Registrar privadamente tarefa, caminho e identidade do arquivo novo, sem conteúdo. Combinar antes da criação quem fará a limpeza em saída normal, erro ou interrupção. Ao terminar a fase ou a recuperação, remover **somente esse arquivo temporário identificado**, na mesma tarefa; conferir a ausência do caminho inclusive como symlink e registrar o resultado. Se o processo cair, retomar a limpeza explicitamente; se tarefa/arquivo não puderem ser identificados, parar para reconciliação, não apagar um homônimo nem declarar limpeza concluída. Nunca remover um `ADMIN_CNF` preexistente.

   Confirmar que a versão do cliente é a revisada. Em `option_file`, verificar ainda que todos os ancestrais são confiáveis, que o arquivo não é gravável por terceiros e que o DBA atesta o conteúdo permitido; não exibi-lo nem usar `--print-defaults`. Um erro encerra a tentativa, sem habilitar diagnósticos literais.

3. **Validar o banco e a política de logs antes de gerar segredo.** Conectar ao schema existente (sem `CREATE DATABASE`). A guarda abaixo roda **na mesma conexão** antes de cada lote. Com divergência, a subconsulta devolve duas linhas, erro fatal em batch; nunca usar `--force`. Versão/fornecedor devem corresponder à imagem aprovada. Além de `log_raw=OFF`, o DBA deve confirmar para essa configuração que CREATE USER reconhecido é mascarado no general/slow/binlog/relay e nos destinos de auditoria, performance/statement tracing, APM, captura de tráfego, gravação de comandos/erros e backups; logs de verificador permanecem protegidos. Não confiar só em stderr suprimido, nem desligar auditoria para contornar o requisito. Se a política de qualquer coletor for desconhecida, **não enviar CREATE**. [MySQL: Passwords and Logging](https://dev.mysql.com/doc/refman/8.0/en/password-logging.html).

   ```bash
   guard="SET @retention_guard = (SELECT n FROM (SELECT 1 AS n UNION ALL SELECT 2) z WHERE n=1 OR NOT COALESCE((BINARY DATABASE()=BINARY '$SCHEMA' AND LOWER(@@server_uuid)=LOWER('$UUID') AND @@port=3306 AND CURRENT_USER()='root@localhost' AND @@global.log_raw=0 AND @@global.mandatory_roles='' AND (SELECT plugin FROM mysql.user WHERE User='root' AND Host='localhost')='$ADMIN_PLUGIN'),0));"
   q() { printf '%s\n' "$guard" "$1" | "${client[@]}" 2>/dev/null; }
   q 'SELECT DATABASE(), @@server_uuid, CURRENT_USER(), VERSION(), @@version_comment, @@global.log_raw, @@global.general_log, @@global.slow_query_log, @@global.log_bin;'
   q "SELECT TABLE_NAME,TABLE_TYPE FROM information_schema.tables WHERE BINARY TABLE_SCHEMA=BINARY DATABASE() AND TABLE_NAME IN ('NewsletterBatch','NewsletterMessages','NewsletterErrors','NewsletterNotifications','NewsletterNotificationOrphan','SystemMails') ORDER BY TABLE_NAME;"
   absent="SELECT COUNT(*) FROM mysql.user WHERE User='newsletter_retention';"
   [[ $(q "$absent") == 0 ]]
   ```

   Conferir exatamente os seis nomes/case e `BASE TABLE`, sem acessar linhas de campanhas. Ausência de qualquer tabela ou nome já usado em **qualquer host** é impeditivo. Não adotar, alterar, remover nem testar login de conta preexistente.

4. **Preparar somente os diretórios locais.** O pai `/etc/nucleo-retention` precisa ser atravessável pelo usuário da unidade para ler a chave pública; **somente** o subdiretório `secrets/` é 0700. Nunca aplicar `chmod`/`chown` a destino preexistente. Validar `/` e `/etc` reais, root:root, não graváveis por grupo/outros e sem ACL delegando escrita. Reutilizar diretórios somente se já atendem à política (incluindo ACL). Registrar privadamente quais foram criados agora e seu `dev:ino`.

   ```bash
   base=/etc/nucleo-retention
   for spec in "$base:755" "$base/secrets:700"; do
     p=${spec%:*}; m=${spec##*:}
     if [[ ! -e $p && ! -L $p ]]; then mkdir -m "$m" -- "$p"; stat -c 'NEW %n %d:%i' -- "$p"; fi
     [[ -d $p && ! -L $p && $(stat -c '%u:%g:%a' -- "$p") == "0:0:$m" ]]
   done
   key=$base/proxy-rsa-public.pem; pw=$base/secrets/proxy-password
   for p in "$key" "$pw"; do [[ ! -e $p && ! -L $p ]]; done
   ```

5. **Exportar e conferir só a chave pública ativa.** Obter do status de `caching_sha2_password` pela sessão socket já autenticada; `HEX` preserva quebras do PEM. Não abrir chave privada, copiar o datadir nem aceitar recuperação automática pelo cliente TCP. O helper valida RSA pública, compara SHA-256 do SPKI DER com o pin independente, cria sem substituição (`O_EXCL|O_NOFOLLOW`, root:root 0644) e repete a validação do arquivo gravado. Registrar `NEW` (caminho e inode) no controle privado.

   ```bash
   check_task
   q "SELECT HEX(VARIABLE_VALUE) FROM performance_schema.global_status WHERE VARIABLE_NAME='Caching_sha2_password_rsa_public_key';" |
     python3 -I "$OPS/provision-db.py" pin "$RSA_SHA"
   [[ $(stat -c '%u:%g:%a:%h' -- "$key") == 0:0:644:1 ]]
   ```

6. **Criar a conta nova; depois conceder os seis grants.** Revisar [`mysql-user.sql`](mysql-user.sql) e [`provision-db.py`](provision-db.py) na release aprovada. O helper verifica o SHA do template, usa **somente** a linha CREATE, fixa `127.0.0.1` e explicita `IDENTIFIED WITH caching_sha2_password BY` (mesmo segredo literal previsto no template). Gera localmente no N02 32 bytes por CSPRNG, grava 64 hex diretamente no arquivo final, exclusivo, root 0600, e envia a instrução em memória apenas ao stdin privado do cliente. Não existe SQL renderizado em disco, senha no shell/argv/env, eco do cliente ou fallback. Não redirecionar ou depurar o helper. Anotar `NEW`, `CREATE submitting` e `CREATE acknowledged` separadamente: criação de arquivo **não** prova criação da conta.

   ```bash
   check_task; [[ $(q "$absent") == 0 ]]
   python3 -I "$OPS/provision-db.py" create "$RSA_SHA" "$guard" "${client[@]}"
   [[ $(stat -c '%u:%g:%a:%s:%h' -- "$pw") == 0:0:600:64:1 ]]
   principal="'newsletter_retention'@'127.0.0.1'"
   account="SELECT Host,plugin,account_locked FROM mysql.user WHERE User='newsletter_retention';"
   [[ $(q "$account") == $'127.0.0.1\tcaching_sha2_password\tN' ]]
   check_task
   template=$OPS/mysql-user.sql
   [[ $(sha256sum -- "$template" | cut -d' ' -f1) == 0e221a158590ef6f9c7d6118eea9d8668ba30eecfb3236128a337d72983f002c ]]
   grants=$(sed -n '/^-- GRANT /{s/^-- //;s/SOURCE_IP/127.0.0.1/g;s/PROXY_SCHEMA/'"$SCHEMA"'/g;p;}' "$template")
   [[ $(printf '%s\n' "$grants" | wc -l) -eq 6 ]]
   q "$grants"
   q "SHOW GRANTS FOR $principal;"
   ```

   Exigir **somente** USAGE em `*.*` (sem privilégio real), SELECT + DELETE em `NewsletterBatch`, `NewsletterMessages`, `NewsletterErrors`, `NewsletterNotifications`; só SELECT em `NewsletterNotificationOrphan`; só SELECT das colunas `id`, `messageId` em `SystemMails`, sempre no schema pinado e para o principal exato. Rejeitar grants globais, de schema, extras de coluna/tabela, roles, `PROXY`, `WITH GRANT OPTION` ou divergência. Não usar DML como teste, `FLUSH PRIVILEGES`, `CREATE IF NOT EXISTS` ou conceder privilégios para consertar falha.

7. **Primeiro login (cache frio) no loopback correto.** Antes de qualquer outro login da conta nova: usar só o namespace de rede do CID validado, não o loopback do host. O processo Node/driver da release roda como `nuclia`, recebe o arquivo por FD já aberto por root, sem conceder ao usuário acesso a `secrets/`. O RSA protege a troca da senha, não cifra a sessão inteira; este teste é apenas para loopback da tarefa. Não usar URL, TLS oportunista, fetch de chave nem desabilitar verificação para fazê-lo passar.

   ```bash
   check_task
   pid=$("${D[@]}" inspect -f '{{.State.Pid}}' "$CID"); [[ $pid =~ ^[1-9][0-9]*$ ]]
   exec {netfd}</proc/"$pid"/ns/net
   check_task
   [[ $("${D[@]}" inspect -f '{{.State.Pid}}' "$CID") == "$pid" ]]
   [[ /proc/$$/fd/$netfd -ef /proc/$pid/ns/net && ! /proc/$$/fd/$netfd -ef /proc/1/ns/net ]]
   # Quando o namespace da unidade já existir, o inode também deve coincidir.
   if [[ -e /run/netns/nucleo-retention-proxy ]]; then [[ /proc/$$/fd/$netfd -ef /run/netns/nucleo-retention-proxy ]]; fi
   nsenter --net="/proc/$$/fd/$netfd" -- setpriv --reuid=nuclia --regid="$(id -g nuclia)" --clear-groups --no-new-privs \
     /usr/bin/env -i /opt/nucleo-retention/bin/node --input-type=module - "$SCHEMA" "$UUID" 3<"$pw" <<'JS'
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
     console.log('first_login_ok: exact account, schema, server UUID, no active role');
   } catch { process.exitCode=1; console.error('first_login_failed'); }
   finally { if (c) await c.end().catch(() => {process.exitCode=1;}); }
   JS
   exec {netfd}<&-
   check_task; q "$account"; q "SHOW GRANTS FOR $principal;"
   ```

   Só aceitar com saída zero e a conta/grants ainda exatos em leitura administrativa independente. Não aquecer o cache para esconder falha de pin. Entregar somente localização dos arquivos, identidade/pins não secretos e resultado. `LoadCredential=proxy-password:` da unidade é o mecanismo normal de consumo; não alterar owner da senha. Se a tarefa ou chave mudar, parar e revalidar fora desta janela; não substituir o PEM automaticamente.

8. **Falha parcial: conter e reconciliar, sem replay.** DDL de conta e GRANT têm commits próprios. Manter rotina/timer inativos e a janela exclusiva. Recuperar por uma sessão DBA nova no mesmo alvo, refazer passos 1–3 sem exigir ausência na consulta de reconciliação, ler somente `Host,plugin,account_locked` e, se a conta existir, seus grants. Nunca consultar ou registrar `authentication_string`/`SHOW CREATE USER`. Sem `CREATE acknowledged`, perda de transporte, alvo trocado, acesso concorrente, estado incompatível ou origem incerta: **não remover conta nem arquivo**, não repetir; entregar evidência mínima ao DBA para reconciliar. Se a conta já existia antes da tentativa, não é desta mudança.

   Só quando houver prova de ausência anterior, ACK do CREATE **desta** janela, ausência de recriação/transferência e confirmação do alvo, o DBA autorizado à reversão pode remover a conta nova (mesmo com grants parciais): `check_task; q "DROP USER 'newsletter_retention'@'127.0.0.1';"` e, em nova conexão, `[[ $(q "$absent") == 0 ]]`. Não usar `IF EXISTS`, wildcard ou DROP automático. Se a requisição CREATE comprovadamente nunca foi enviada, basta confirmar a ausência. Com a ausência **confirmada** e sem consumidor, remover individualmente apenas arquivos `NEW` desta tentativa sob o diretório confiável, depois de conferir `! -L`, tipo regular, root:root, link count 1 e `stat -c '%d:%i'` idêntico ao registro. Confirmar que cada nome deixou de existir (inclusive symlinks pendentes). `rmdir` somente em diretórios vazios, do mesmo inode e comprovadamente criados nesta janela; nunca `rm -rf`, `mv -f`, remover credenciais de terceiros ou sobrescrever para “recomeçar”. Na dúvida, preservar sob proteção root e escalar. Não publicar senhas, PEM, SQL renderizado ou diagnósticos brutos.
