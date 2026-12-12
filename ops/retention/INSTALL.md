# Instalação da retenção no N02 — uma aprovação por fase

**Regra de execução:** no Telegram, apresentar o número da fase, o host, o SHA e os blocos de comandos indicados abaixo, sem valores secretos. Aguardar o **sim de Felippe para esses blocos** antes de executar; um sim não autoriza a fase seguinte nem o rollback. Ao fim, entregar a conferência e parar. Sem aprovação, insumo ou canal privado, parar no primeiro comando afetado. Nunca fazer merge nem deploy do proxy por este roteiro. Na rotina de campanhas pequenas, o `apply` manual pertence exclusivamente à fase 8; configurar o `apply` noturno e habilitar o timer pertence exclusivamente à fase 9. Ambas exigem aprovação própria; publicar este documento não autoriza nenhuma execução.

**Campanhas grandes:** o [roteiro de aprovação e ensaio do piloto de uma campanha](piloto-campanha-grande.md) é separado da onda manual. Na noite combinada, a rotina pequena termina primeiro; só então o piloto pode usar um selo v2, backup 7B restaurado e autorização do dia UTC. Instalar a release com o piloto desligado não autoriza executá-lo. Os templates manuais exigem [promoção separada, §2b](install-units.md#unidades-manuais-do-piloto). A lista fechada de `definicao9` abaixo é a da ativação **legada**: não executar a fase 9 com templates do piloto presentes nem ampliar o filtro para `nucleo-retention*`. Para voltar ao perfil legado, reverter primeiro as promoções opcionais pelos recibos e verificar a release legada, sob aprovações próprias.

## Fase 1 — concluída: identificadores e IAM

Felippe aprovou o commit de **código da release** `5edb196648f287b35de25f954a4af41250f86c17` e os pins de imagem e bancos registrados em SES-RET-INSTALA-17/18. **Este roteiro é uma revisão documental:** consultar estes anexos na revisão do roteiro, mas construir os executáveis do SHA aprovado, não do HEAD do PR. Um pacote novo ainda requer aprovação do SHA-256 dos seus bytes.

Felippe informou que a política `nucleo-retention-read-six` já existe na conta indicada pelo inventário privado aprovado, com as seis filas de `us-east-2`, como única política anexada e *permissions boundary* de `nucleo-retention`. Não criar identidade, política, versão ou chave. A conferência técnica independente vem **depois** da instalação da release; a declaração da fase 1 não a substitui.

## Fase 2 — instalar a release em `/opt`, depois conferir a política existente

**Estado: concluída.**

- **2A · Preparação e build.** Felippe designa um revisor de outro provedor e aprova o build do SHA completo da fase 1. Claude Code (T3) constrói na VM descartável do UTM do Mac de Felippe, não no N02: [release §§1–2](install-release.md), dependências do lock, Prisma gerado sem rede, Node `v22.23.2` e Bun `1.3.6`. Só o pacote sai da VM, por disco virtual de transporte.
- **Revisão independente.** Na sua própria VM, o revisor refaz o build, confere os fontes do pacote de T3 contra o Git e compara os manifestos de conteúdo de `node_modules` e `lib/generated` com os do seu build. Divergência bloqueia a aprovação; T3 não revisa o próprio pacote.
- **Aprovação, transferência e promoção.** Só após a revisão, Felippe aprova no Telegram o par **SHA do commit + SHA-256 do pacote real de T3**. Do seu Mac, estação de transferência, confere o hash e envia esse mesmo arquivo. Hermes recebe o par aprovado, não constrói nem revisa; só com **aprovação separada de Felippe para [a promoção no N02 (§3)](install-release.md)** confere a cópia privada antes de extraí-la e promove a release. Exigir `SOURCE_COMMIT` correto, release root não gravável pelo serviço, apontadores `release`/`bin` e versões conferidos. Nenhum segredo, unidade ou banco nesta etapa.
- **2B · Felippe aprova a área privada e o gerador local; Hermes executa no N02.** Só após a promoção: [acessos §1](install-access.md), incluindo `mkdir -m 0700 /run/nucleo-retention-access` e `prepare-access.mjs policy` pelo Node de `/opt`. Usar as três URLs reais e `QueueArn`/`RedrivePolicy` atuais fornecidos por Felippe; não inferir DLQs nem rodar do checkout. Registrar `sha256sum /run/nucleo-retention-access/{inventory,sqs-policy}.json` privadamente. Esse JSON é **referência de comparação**, não payload para criar ou atualizar IAM.
- **2C · Felippe, só leitura na estação AWS.** Executar o [bloco de comparação](iam-policy.md) contra a **versão padrão** de `nucleo-retention-read-six` usando perfil administrativo de consulta, não a chave do serviço. Exigir só `sqs:GetQueueAttributes`, os mesmos seis ARNs, anexo e boundary corretos. Entregar versão e resultado; em divergência, parar sem corrigir AWS. Reversão da promoção: somente [release → Desfazer](install-release.md), com aprovação separada.

## Fase 3 — criar o usuário MySQL dedicado e conferir a RSA

**Estado: concluída.**

**Pedido de aprovação a Felippe, na própria mensagem da fase 3:** listar [DBA §§1–7, incluindo §1b](install-database.md), a janela e os responsáveis abaixo. Pedir um **sim explícito para T3 executar as provas externas do Mac de Felippe e do N01**, indicando as quatro rotas da tabela. Aprovação para o DBA não autoriza T3. O DBA executa somente a parte local no N02; não deve substituir uma origem externa por um teste no N02.

| Bloco a autorizar | Execução e evidência a entregar |
|---|---|
| §1 e §1b · pins e rede, antes do DDL | Conferir pins independentes. Para a **exceção de imagem por tag**, pedir aprovação da opção A: revisor independente revalida o digest do registro na janela; DBA confronta spec, tarefa, `IMAGE_ID` aprovado e `RepoDigests` com exatamente uma entrada no total, literalmente igual ao `REPO_DIGEST` aprovado, sem pull/retag. No N02 conferir publicação única em modo host, listeners, filtro pré-DNAT e persistência antes do Docker, associação exclusiva do peer, contadores antes/depois e origem vista pelo MySQL nos caminhos locais. Felippe atesta a regra do provedor. |
| §1/§1b · provas externas de T3 na mesma janela | **N01 via WireGuard:** confirmar saúde do proxy e origem de uma conexão nova com usuário inexistente, sem senha. **Mac como peer WireGuard distinto do N01:** exigir bloqueio. **Mac via Tailscale:** exigir bloqueio. **Internet pública independente**, fora da infraestrutura e sem VPN: exigir bloqueio, também em IPv6 se roteável. Vincular cada resultado à rota e ao ponto de bloqueio; recusa no provedor não incrementa contador local. Não testar credencial real pela porta publicada. |
| §§1–2 · rota administrativa | Fixar tarefa, imagem e cliente antes da sessão DBA por socket. Sem rota DBA já provisionada, o `option_file` temporário está **pendente**: incluir no mesmo pedido da fase 3 o bloco de janela abaixo. Ele se aplica apenas à cópia temporária, nunca a um arquivo já provisionado. |
| §3 · identidade e logs | Confirmar principal administrativo, schema/UUID, tabelas, ausência prévia da conta em qualquer host e mascaramento nos coletores. Sem essas confirmações ou pin RSA independente, não gerar senha nem enviar DDL. |
| §§4–5 · diretórios e RSA | Conferir donos/modos; exportar do alvo a chave **pública** de autenticação e publicar somente após comparar o SHA-256 do DER SPKI com o pin independente. Confirmar também o arquivo instalado. |
| §§6–7 · conta e primeiro login | Criar a senha no N02 em `secrets/proxy-password`; distinguir arquivo criado de CREATE reconhecido. Conferir os sete grants exatos após a [janela DBA isolada do journal](journal-promotion.md), primeiro login com cache frio no loopback da tarefa, principal/schema/UUID e ausência de role; reler conta e grants pela sessão administrativa. |

**Janela do `option_file` temporário — parte da aprovação da fase 3, sem aprovações intermediárias:**

1. **O que Felippe autoriza.** Vincular no registro privado o operador, o N02 e a tarefa fixada ao script `cleanup.sh` do §2, ao SHA-256 dos seus bytes revisados e ao par transitório de limpeza (`.timer` e `.service`). Aprovar a regra de nomes que vincula a unidade ao sufixo exclusivo da janela, o caminho raiz sob `/run` onde será criado o diretório privativo `W` de root (`0700`) e o caminho da FIFO de uso único sob `W`. Registrar o prazo absoluto em UTC, a margem reservada à limpeza e o disparo do timer **antes** do prazo, com essa margem. Não se trata do timer da rotina de retenção.
2. **Ensaio e abertura.** Incluir na autorização um ensaio curto, sem credencial nem DDL, na própria janela aprovada, com objetos distintos dos usados na transmissão: conferir o SHA-256 de `cleanup.sh`, observar o disparo da unidade e comprovar a limpeza dentro da margem. Se falhar, não transmitir. Antes da transmissão, conferir novamente o script em `W`, instalar o `trap`, **depois** armar o timer e conferir unidade, estado armado e próximo disparo UTC; só então executar `new` no tmpfs da tarefa. Antes de transmitir, conferir o recibo de identidade do diretório e do arquivo criados.
3. **Entrega pelo operador, a partir do Mac de Felippe.** Registrar em privado o comando exato do operador: exportador do cofre no Mac → stdin de SSH para o N02 com host pinado, `-T` e `BatchMode=yes` → receptor aprovado com `sudo -n`, que encaminha stdin à FIFO privada (`0600`) da janela. Um leitor, uma transmissão; não reabrir a mesma FIFO. O segredo não passa por argv, ambiente, terminal, arquivo intermediário ou log. Autorizar no mesmo pedido as retransmissões necessárias ao §8 **nessa janela**, somente após baixa comprovada da cópia anterior e com FIFO e recibo novos; sem replay de DDL nem extensão do prazo.
4. **Encerramento.** Na conclusão, falha, desconexão ou expiração, impedir novo uso e conferir a limpeza contra o recibo da tarefa original. Só com a ausência comprovada, o próprio script para o timer, confere que está inativo, retira de `W` os artefatos identificados (inclusive FIFO e `cleanup.sh`) e confirma a ausência do diretório. Se houve disparo, colher em privado o `Result` final do serviço e liberar a unidade transitória. Não confundir remoção do arquivo com cancelamento de DDL. Identidade divergente ou limpeza incerta: preservar a evidência privada e comunicar o bloqueio; não apagar por padrão de nome nem declarar sucesso.

**Relato no tópico:** dar o resultado de cada bloco (§§1–7, inclusive §1b): identidade e pins de imagem (incluindo a exceção, se usada), estado da rota DBA e da limpeza, diretórios, RSA/SPKI, login e grants. Para a janela temporária, informar somente se ensaio, disparo previsto e encerramento foram conferidos; comando, caminhos concretos, sufixo, hash e horários ficam no registro privado. Para rede, informar por rota permitida/bloqueada o resultado observado, origem esperada confirmada ou não, filtro persistente e variação dos contadores coerente ou não. Se faltar uma prova ou houver divergência, identificar o bloqueio e não declarar a fase concluída. Endereços, IDs, regras, contadores brutos e material de autenticação ficam fora do tópico. Em ACK incerto, reconciliar pelo §8, sem replay nem exclusão automática da conta.

## Fase 4 — materializar somente AWS e token do bot

**Estado: concluída.**

- **Aprovar [acessos §2](install-access.md); Felippe executa em sessão privada.** Após o `OK` de 2C, usar exclusivamente o item **`AWS nucleo-retention key`**, cofre Proton Pass **`nuclia`**. O bloco sem eco confere a chave ativa aprovada e publica, sem sobrescrita, `/etc/nucleo-retention/secrets/aws-credentials` (root:root `0600`, perfil único `[nucleo-retention]`). O agente não abre o cofre. Sem canal de entrada privado, parar; nunca colar os campos no chat ou no shell.
- **Aprovar separadamente o comando `prepare-access.mjs token` de [acessos §3](install-access.md)**, confirmando o perfil Hermes indicado. Copiar somente o token para `secrets/telegram-token`, não o `.env`; conferir proprietário, modo e existência, não conteúdo. Reportar só os dois estados de instalação. Reversão local: [acessos §5](install-access.md); não revogar a chave, a política ou o bot compartilhado.

## Fase 5 — escrever `pins.env`, instalar unidades e verificar acessos

**Estado: concluída.**

**Aprovar os blocos no N02, em ordem: [pins (§1), unidades (§2), DNS do worker (§2a) e checagem (§3)](install-units.md).** (1) validar inventário e pins aprovados, criar `proxy-image-id` e `pins.env` com `RETENTION_MODE=simulate`, `RETENTION_LIMIT=10`; (2) instalar scripts/unidades, `systemd-analyze verify` e `systemctl daemon-reload`, mantendo o timer **disabled/inactive**; (2a) com aprovação própria, criar o `resolv.conf` do worker e o único drop-in DNS, sem sobrescrita; verificar as unidades, recarregar o systemd e confirmar que o timer segue **disabled/inactive**; só então (3) `systemctl start nucleo-retention@check.service` com autorização das seis leituras SQS e das sondas SSH e Telegram. Exigir `Result=success`, recibo com `ssh`, `sqs` e `telegram` verdadeiros, e vínculo de namespace removido. Essa checagem não envia mensagem nem autoriza simulação. `ssh:true, sqs:false, telegram:false` é compatível com falha de DNS no worker. Em falha, parar; reversão só pelos blocos locais do anexo.

## Fase 6 — primeira simulação e relatório

**Estado: concluída.**

**Aprovar exclusivamente o bloco abaixo**, após sucesso da fase 5. Manter a janela exclusiva no N02, sem troca de release nem outra ativação. A autorização cobre uma simulação e o envio do relatório ao **chat e tópico** do inventário privado aprovado, não `DELETE` nem agendamento. Em terminal privado sem gravação, informar os dois IDs desse inventário independente, nunca da release ou do próprio bot; `getChat` da fase 5 não valida o tópico. A comparação é local: lê os literais usados por `sendTopicReport`, sem importar o módulo nem consultar o Telegram.

```bash
{
set +x; set -euo pipefail
export LC_ALL=C
base=/opt/nucleo-retention
sha=${RELEASE_SHA:?SHA completo da fase 1, obtido do registro privado e não do alvo}
[[ $sha =~ ^[0-9a-f]{40}$ ]]
release=$(realpath -e -- "$base/release")
[[ $release == "$base/releases/$sha" ]]
source_commit=$(cat -- "$release/SOURCE_COMMIT")
[[ $source_commit == "$sha" ]]
/usr/bin/python3 -I - "$release/scripts/retention-ops.mjs" <<'PY'
import getpass, pathlib, re, sys, warnings
warnings.simplefilter('error', getpass.GetPassWarning)  # sem fallback com eco
src = pathlib.Path(sys.argv[1]).read_text(encoding='utf-8')
pairs = re.findall(r'^const chatId = (-[1-9][0-9]*), threadId = ([1-9][0-9]*)$', src, re.M)
if len(pairs) != 1:
    sys.exit('Declaração de destino ausente ou ambígua; não iniciar.')
expected = (getpass.getpass('Chat aprovado: '), getpass.getpass('Tópico aprovado: '))
if pairs[0] != expected:
    sys.exit('Destino divergente; não iniciar.')
PY

timer_parado() {
  local enabled active jobs
  jobs=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-jobs --no-legend --no-pager --full && printf '.') || return 1
  [[ $jobs == . ]] || return 1
  enabled=$(systemctl show nucleo-retention.timer -p UnitFileState --value) || return 1
  active=$(systemctl show nucleo-retention.timer -p ActiveState --value) || return 1
  [[ $enabled == disabled && $active == inactive ]]
}
timer_parado
# A terceira coluna é ACTIVE; recusar inclusive estados transitórios ou desconhecidos.
instancias=$(systemctl list-units --all --plain --no-legend --no-pager \
  'nucleo-retention@*.service' 'nucleo-retention-worker@*.service')
awk 'NF && $3 != "inactive" && $3 != "failed" {exit 1}' <<< "$instancias"

inicio=$(date '+%Y-%m-%d %H:%M:%S.%6N')
rc=0; post=0
systemctl start nucleo-retention@simulation.service || rc=$?
# Colher ambos os diagnósticos mesmo se o start ou uma conferência falhar.
props=$(systemctl show nucleo-retention@simulation.service -p Result -p ExecMainStatus) || post=1
printf '%s\n' "$props" || post=1
grep -Fxq 'Result=success' <<< "$props" || post=1
grep -Fxq 'ExecMainStatus=0' <<< "$props" || post=1
journalctl -u nucleo-retention@simulation.service -u 'nucleo-retention-worker@*-simulation.service' \
  --since "$inicio" -o cat --no-pager || post=1
[[ ! -e /run/netns/nucleo-retention-proxy && ! -L /run/netns/nucleo-retention-proxy ]] || post=1
timer_parado || post=1
(( rc != 0 )) || rc=$post
exit "$rc"
}
```

**Conferência:** `Result=success`, worker em `simulate`, limite 10; confrontar com o relatório do tópico do inventário privado aprovado, tentativas, puladas por motivo e recibos `preflight_ok` das simuladas, zero commits. Zero candidatas não prova paridade de uma campanha. Resultado `paused`, `locked`, envio não confirmado, falta do recibo ou falha de desmontagem não são sucesso operacional. Conferir o journal privadamente, não reenviar nem repetir às cegas. **Desfazer:** não há DML a reverter. Manter manifesto e recibos; não iniciar timer, não executar `apply`.

## Fase 7 — segunda simulação, sem DML nem timer

**Antes do `start`:** pedir aprovação para comparar os pulos e executar **uma** segunda simulação com a mesma release, `simulate/10`. Usar a linha de base do registro privado da fase 6: total `skipped` e contagens **por motivo**, não os IDs de campanha. Confrontá-la com o relatório/manifesto **mais recente já disponível**. Se a fase 6 for a última execução, usar os artefatos dela; não inventar uma execução intermediária. O relatório inclui pulos da descoberta **e** em tempo de execução; o manifesto contém só os da descoberta. Comparar relatório com linha de base de relatório e manifesto com linha de base de manifesto. Não somar as duas fontes.

No N02, em Bash privado, executar o bloco abaixo para cada fonte disponível. Para `relatorio`, identificar no journal o worker da simulação correspondente (ID da invocação **do controlador**, que integra o nome do worker); conferir a entrega no tópico. Para `manifesto`, usar o nome exato sob `manifests/` associado àquela janela. Não escolher um arquivo anterior para obter igualdade. Digitar o mapa JSON de contagens do **registro da fase 6**, não o da fonte a testar (`{}` apenas para mapa realmente vazio).

```bash
(
set +x; set -euo pipefail; export LC_ALL=C
read -rp 'Fonte (relatorio/manifesto): ' fonte
case $fonte in
  relatorio)
    read -rp 'ID privado da invocação do controlador: ' id
    [[ $id =~ ^[0-9a-f]{32}$ ]]
    dados=$(journalctl --no-pager -o cat -u "nucleo-retention-worker@$id-simulation.service" |
      jq -Rscer 'split("\n") | map(fromjson? | objects | select(.status=="completed" and .mode=="simulate" and .limit==10)) |
                 select(length==1) | .[0] | {total:.skipped, motivos:.skips}') ;;
  manifesto)
    read -rp 'Nome privado do manifesto: ' nome
    [[ $nome =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,155}\.json$ ]]
    dados=$(runuser -u nuclia -- jq -ce '.skips | select(type=="array") |
      {total:(map(.count)|add // 0), motivos:(map({key:.reason,value:.count})|from_entries)}' \
      "/var/lib/nucleo-retention/manifests/$nome") ;;
  *) exit 1 ;;
esac
read -rp 'Total registrado na fase 6 para esta fonte: ' total
read -rp 'Mapa JSON por motivo registrado na fase 6: ' motivos
jq -en --argjson a "$dados" --argjson n "$total" --argjson m "$motivos" '
  def contagem: type=="number" and .>=0 and floor==.;
  ($n|contagem) and ($m|type=="object") and all($m[];contagem) and
  ([$m[]]|add // 0)==$n and $a.total==$n and $a.motivos==$m' >/dev/null
printf 'Pulos conferidos: total e mapa por motivo iguais aos da fase 6 (%s).\n' "$fonte"
)
```

Sem evidência identificável, total ou motivo divergente, parar **antes** do `start`; explicar a diferença e submeter a Felippe, sem alterar a linha de base. Com o confronto aceito, **executar literalmente o [mesmo bloco de Bash e a mesma conferência da fase 6](#fase-6--primeira-simulação-e-relatório)**, do início ao fim, inclusive validação do destino, estado do timer e das instâncias, journal, desmontagem e entrega. Não trocar por `nightly` nem fazer uma terceira simulação para obter um resultado melhor.

**Só depois** existirão o relatório e o manifesto da fase 7. Identificá-los pela nova janela, repetir a comparação acima com **essas** duas fontes e a mesma linha de base; conferir tentativas, recibos `preflight_ok`, zero commits, timer `disabled/inactive`. Registrar privadamente as contagens das duas simulações e qualquer diferença; no tópico, apenas agregados e decisão. Diferença não explicada, falha de entrega ou conferência incompleta bloqueiam 7B/8. Não há transação a desfazer.

## Ordem da onda manual: descoberta → backup único → exclusão → retirada

1. **8A e 8B, após a fase 7:** [instalar a rota e descobrir](install-activation.md#fase-8--onda-manual-com-manifesto-aprovado), sem `nightly`, timer ou DML. `discover` grava o manifesto e **para**. Felippe revisa a lista, as três primeiras campanhas e aprova os bytes pelo SHA-256. Este sim não autoriza backup nem exclusão.
2. **7B, só depois do SHA aprovado:** sob aprovação própria, [fazer o único backup e restaurá-lo no Mac](install-activation.md#fase-7b--backup-único-pré-ativação-e-prova-de-restauração-no-mac). O SHA define todo o escopo do backup, não só a primeira onda de três. Calcular disco e RAM sobre as linhas selecionadas, conservando as margens; se não couberem, parar. Antes de descartar a VM em tmpfs, conferir as seis contagens por campanha e os totais por tabela contra o snapshot e provar que não há linha de fora da lista. Vincular as contagens, o SHA do manifesto e o digest da cifra no recibo privado. Antes de abrir a janela DBA e logo antes do dump, conferir a validade restante com orçamento explícito até o despacho; sem margem, não fazer backup e retornar a 8B sob nova aprovação. Não congelar a ingestão nem exigir identidade byte a byte das campanhas até o `apply`.
3. **8C, só com novo sim e recibo 7B válido para aquele SHA:** o `stage.py` exige que o bilhete e os pins independentes coincidam nos três digests (manifesto, recibo compacto, cifra) e verifica o recibo e o manifesto antes de preparar o worker. Aplicar o mesmo arquivo, no máximo **três tentativas**, uma campanha de cada vez; não redescobrir, repor pulos, iniciar `@nightly` nem habilitar o timer. Contar como limpo apenas o commit com recibo, releitura independente do proxy e `postVerify` do Ghost confirmados.
4. **8D:** retirar a rota local e comprovar sua ausência. A retirada pode preservar um `PAUSE` identificado após reconciliação; isso não autoriza removê-lo. Sem retirada integral, sem três commits limpos ou com `PAUSE` presente, não abrir a fase 9.

### O que a política preserva — e o que a exclusão perde

O Ghost é a referência de newsletter do Núcleo. Antes de excluir, a rotina confere os totais `recipients`, `delivered`, `failed`, `opened`. Na comparação proxy × Ghost **por destinatário**, `verifyParity` compara identidade normalizada e instantes de entrega/falha até o segundo; não reconcilia cada evento bruto de abertura do SES. Abertura por destinatário está protegida no **estado do Ghost**: o retrato anterior e o `postVerify` posterior incluem `openedAt` ao lado de `deliveredAt` e `failedAt` de cada destinatário. São provas diferentes. Falha de paridade reconhecida no preflight é **pulo antes de DML** dessa campanha; não forçar nem substituir a candidata. Após o commit, a releitura independente deve achar zero linhas do escopo no proxy; `postVerify` coleta **novo** retrato Ghost e compara os totais e o digest dos estados por destinatário ao pré-commit. Divergência ou leitura inconclusiva **não é pulo nem rollback**: parar a onda, exigir `PAUSE` (ou lock retido se não der para gravá-lo), preservar recibos e reconciliar. Não repetir o `apply`.

A rotina noturna **não faz backups periódicos**. **O histórico de campanhas fora do manifesto aprovado na 7B será apagado pela rotina diária, quando elegível, sem cópia.** A cópia única cobre apenas as linhas da lista presentes no snapshot conferido. Quando excluídos, eventos/payloads SES brutos (inclusive detalhes de bounce e histórico de repetições) e HTML individual por destinatário deixam de estar no proxy; relatórios agregados, manifestos e recibos **não contêm nem reconstituem** esses dados. Eventos atrasados do SES que chegarem entre o backup e o `apply` e forem excluídos se perdem: não estão na fotografia. A garantia é o estado por destinatário no Ghost descrito acima, não o evento bruto nem o HTML. Esta é a decisão de Felippe sobre a cobertura: não fazer backup periódico e aceitar a perda do que não estiver na cópia única. A decisão não dispensa o sim operacional da fase 9.

**Pendências para a próxima release; não são garantias da atual:** (1) conferir no Ghost `email_recipient_failures` por destinatário, inclusive **código e mensagem** do bounce; `failed` por si só não comprova esses detalhes; (2) limpar identificadores fixos no código, testes e documentação e revisar a sanitização de relatórios, recibos e diagnósticos; não presumir que um hash seja anônimo. Não publicar os valores no tópico nem alterar a release instalada para realizar essas verificações.

## Fase 9 — ativar a rotina diária às 04:00 UTC

**Não habilitar por ter três tentativas.** Apresentar a Felippe a conferência da fase 8: **três commits manuais distintos e limpos** do manifesto autorizado, escopos e contagens exatos, zero remanescentes no proxy, três recibos com `ghostVerified=true`, relatório entregue no tópico correto, sem incerteza nem incidente pendente. Se faltar qualquer prova, manter `simulate/10` e timer `disabled/inactive`. A aprovação própria desta fase deve abranger **ativação** (`apply`, limite de dez tentativas/noite, perda descrita acima) e a **contenção/reversão abaixo em caso de falha**. Não começar se algum desses blocos estiver fora do sim. Isto não autoriza disparo imediato, replay de execução perdida, restauração em produção ou retirada de `PAUSE`.

**Pré-requisito: fase [8D](install-activation.md#8d--retirar-a-rota-local-rollback-de-dados-é-outra-autorização) encerrada e recibos arquivados.** Não basta a última onda ter terminado: exigir retirada do controlador manual, de `/run/nucleo-retention-wave` inteiro (inclusive `stage.py`, bilhetes e cópia selada) e de todos os drop-ins por invocação, inclusive `zz-wave.conf`; nenhum job, serviço ou lease da onda. O manifesto original arquivado não é uma rota de execução. Resíduo ou prova ausente bloqueia a fase 9; não limpar pela guarda.

**Preparação comum à ativação e à pausa:** no N02 em Bash root privado, janela exclusiva sem outro instalador/operador nem outra fonte de despacho ou reload durante os blocos, `N02_HOST` (hostname curto) e `RELEASE_SHA` do registro independente. Executar primeiro este bloco; ele só define as verificações e os procedimentos para os blocos seguintes. Numa nova sessão, repetir a preparação. Não carregar `pins.env` com `source`.

```bash
set +x; set -euo pipefail; umask 077; export TZ=UTC LC_ALL=C
[[ $EUID == 0 && $(hostname -s) == "${N02_HOST:?hostname curto aprovado do N02}" ]]
timer=nucleo-retention.timer; nightly=nucleo-retention@nightly.service
state=/var/lib/nucleo-retention
prop() { systemctl show "$1" --property="$2" --value; }
quiet9() {
  local lista jobs
  # A sentinela preserva LF em $(...): zero bytes, status zero, nenhum filtro por unidade.
  jobs=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-jobs --no-legend --no-pager --full && printf '.') || return 1
  [[ $jobs == . ]] || return 1
  lista=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-units --all --plain --no-legend --no-pager --full) || return 1
  awk '$1 ~ /^nucleo-retention.*\.service$/ && $3!="inactive" {bad=1} END {exit bad+0}' <<< "$lista"
}
definicao9() {
  # Somente leitura; a única diferença permitida após enable é o link em timers.target.wants.
  /usr/bin/python3 -I - "${RELEASE_SHA:?}" "$1" <<'PY'
import os, re, shlex, stat, subprocess, sys
from pathlib import Path
sha, estado = sys.argv[1:]
def exigir(ok, motivo):
    if not ok: sys.exit('Parar: ' + motivo)
def ctl(*args):
    return subprocess.check_output(['/usr/bin/systemctl','--no-pager',*args], text=True,
        env=dict(os.environ, LC_ALL='C', SYSTEMD_COLORS='0')).rstrip('\n')
def valor(unit, key): return ctl('show', '-p', key, '--value', unit)
def igual(unit, key, esperado): exigir(valor(unit,key)==esperado, unit+' / '+key)
def ausente(p):
    try: os.lstat(p)
    except FileNotFoundError: return True
    return False
exigir(re.fullmatch('[0-9a-f]{40}',sha) and estado in ('disabled','enabled'), 'pins da janela')
base=Path('/opt/nucleo-retention'); r=(base/'release').resolve(strict=True)
exigir(r==base/'releases'/sha and (r/'SOURCE_COMMIT').read_bytes()==(sha+'\n').encode(), 'release/SOURCE_COMMIT')
o=r/'ops/retention'; u=Path('/etc/systemd/system'); t='nucleo-retention.timer'
c='nucleo-retention@.service'; w='nucleo-retention-worker@.service'; d=u/(w+'.d'); dns=d/'dns.conf'
n='nucleo-retention@nightly.service'; link=u/'timers.target.wants'/t
for nome in (c,w,t):
    p=u/nome; exigir(stat.S_ISREG(p.lstat().st_mode) and p.read_bytes()==(o/nome).read_bytes(), nome)
exigir({b'OnCalendar=*-*-* 04:00:00 UTC', b'Persistent=false'} <= set((u/t).read_bytes().splitlines()), 'calendário da release')
helper=Path('/usr/local/libexec/nucleo-retention-netns.py')
exigir(stat.S_ISREG(helper.lstat().st_mode) and helper.read_bytes()==(o/helper.name).read_bytes(), 'hook netns')
exigir(stat.S_ISDIR(d.lstat().st_mode) and set(d.iterdir())=={dns} and stat.S_ISREG(dns.lstat().st_mode), 'diretório DNS')
exigir(dns.read_bytes()==b'[Unit]\nAssertFileNotEmpty=/etc/resolv.conf\n\n[Service]\nBindReadOnlyPaths=/etc/nucleo-retention/resolv.conf:/etc/resolv.conf\n', 'dns.conf')
exigir(Path('/etc/nucleo-retention/resolv.conf').read_bytes()==b'nameserver 127.0.0.11\n','resolvedor do worker')
for p in ('/run/nucleo-retention-wave','/run/systemd/system/nucleo-retention-wave@.service','/run/netns/nucleo-retention-proxy'):
    exigir(ausente(p),p)
leases=Path('/run/netns/.nucleo-retention-state')
exigir(ausente(leases) or (stat.S_ISDIR(leases.lstat().st_mode) and not any(leases.iterdir())), 'lease restante')
# O helper deriva o worker do InvocationID futuro. Uma sonda sozinha NÃO cobre overrides por ID.
paths=ctl('show','-p','UnitPath','--value'); dirs=paths.split(' ')
exigir(all(re.fullmatch('/[a-zA-Z0-9._/@+-]+',s) for s in dirs) and str(u) in dirs, 'UnitPath')
def ret(nome): return nome.startswith('nucleo-retention')
def aponta(p):
    return p.is_symlink() and (ret(Path(os.readlink(p)).name) or ret(p.resolve().name))
for pasta in map(Path,dirs):
    if ausente(pasta): continue
    for p in pasta.iterdir():  # erros, máscaras, links pendentes da retenção: nunca tratá-los como ausência
        if ret(p.name) or aponta(p): exigir(p in (u/c,u/w,u/t,d), 'fragmento, alias ou override: '+str(p))
        if p.name.endswith(('.wants','.requires','.upholds')):
            for e in p.iterdir():
                if ret(e.name) or aponta(e):
                    exigir(estado=='enabled' and e==link and e.is_symlink() and e.resolve(strict=True)==u/t,
                           'dependência não autorizada: '+str(e))
exigir((link.is_symlink() and link.resolve(strict=True)==u/t) if estado=='enabled' else ausente(link), 'link do timer')
# Disco limpo não prova que o gerente esqueceu os controladores da 8D.
for modo in ('discover','apply'):
    onda='nucleo-retention-wave@'+modo+'.service'
    try: carga=valor(onda,'LoadState')
    except subprocess.CalledProcessError as e:
        if e.returncode!=4: raise  # EXIT_UNKNOWN_UNIT só vale junto com o valor not-found
        carga=e.output.rstrip('\n')
    exigir(carga=='not-found',onda+' / LoadState')
# No systemd 249, consultar INSTÂNCIAS para ver a definição carregada, não iniciar nenhuma.
sonda='nucleo-retention-worker@'+'1'*32+'-nightly.service'
for unit,frag,drops in ((n,u/c,[]),(sonda,u/w,[dns]),(t,u/t,[])):
    headers=[s[2:] for s in ctl('cat',unit).splitlines() if s.startswith('# /')]
    exigir(headers==list(map(str,[frag,*drops])),unit+' / cat')
    for key,v in [('LoadState','loaded'),('FragmentPath',str(frag)),('DropInPaths',' '.join(map(str,drops))),('NeedDaemonReload','no')]:
        igual(unit,key,v)
# Mesma lista fechada de Requires de @check (§3), sem aceitar slices/mounts por padrão genérico.
escaped=subprocess.check_output(['systemd-escape','--','nucleo-retention'],text=True).rstrip('\n')
req=valor(n,'Requires'); exigir('\n' not in req and sorted(shlex.split(req))==sorted(['sysinit.target','-.mount','system-'+escaped+'.slice']), n+' / Requires')
igual(n,'Wants','network-online.target'); igual(n,'EnvironmentFiles','')
igual(sonda,'EnvironmentFiles','/etc/nucleo-retention/pins.env (ignore_errors=no)')
igual(sonda,'User','nuclia'); igual(sonda,'NetworkNamespacePath','/run/netns/nucleo-retention-proxy')
igual(t,'Unit',n); igual(t,'Persistent','no'); igual(t,'UnitFileState',estado)
PY
}
pins9() {
  # Permitir as duas transições da fase e a releitura sem escrita. Verificar os bytes antes e depois do rename.
  /usr/bin/python3 -I - "$1" <<'PY'
import os, re, stat, sys, tempfile
from pathlib import Path
def exigir(ok):
    if not ok: raise SystemExit('pins.env inesperado; parar sem expor o conteúdo')
d = Path('/etc/nucleo-retention'); p = d / 'pins.env'
exigir(os.geteuid()==0 and d.resolve(strict=True)==d)
for a in (d, *d.parents):
    s=a.stat(); exigir(s.st_uid==s.st_gid==0 and not s.st_mode & 0o022)
def ler():
    with os.fdopen(os.open(p, os.O_RDONLY|os.O_NOFOLLOW|os.O_NONBLOCK),'rb') as f:
        s=os.fstat(f.fileno())
        exigir(stat.S_ISREG(s.st_mode) and stat.S_IMODE(s.st_mode)==0o600 and
               s.st_uid==s.st_gid==0 and s.st_nlink==1 and 0<s.st_size<=65536)
        return s, f.read()
s, old=ler(); lines=old.split(b'\n'); exigir(lines.pop()==b'')
keys=[]
for line in lines:
    m=re.fullmatch(rb'([A-Z][A-Z0-9_]*)=[A-Za-z0-9:/._-]+',line)
    exigir(m and m[1] not in keys); keys.append(m[1])
exigir(all(k in keys for k in (b'RETENTION_MODE', b'RETENTION_LIMIT')))
i,j=map(keys.index,(b'RETENTION_MODE',b'RETENTION_LIMIT'))
sim=(b'RETENTION_MODE=simulate',b'RETENTION_LIMIT=10'); app=(b'RETENTION_MODE=apply',b'RETENTION_LIMIT=10')
actual=(lines[i],lines[j]); action=sys.argv[1]
if action=='ativar': exigir(actual==sim); target=app
elif action=='simular': exigir(actual in (sim,app)); target=sim
elif action=='conferir': exigir(actual==app); target=app
else: raise SystemExit('transição inválida')
lines[i],lines[j]=target; new=b'\n'.join(lines)+b'\n'
if new!=old:
    fd,tmp=tempfile.mkstemp(dir=d,prefix='.pins-')
    try:
        with os.fdopen(fd,'wb') as f:
            os.fchown(f.fileno(),0,0); os.fchmod(f.fileno(),0o600)
            f.write(new); f.flush(); os.fsync(f.fileno())
        now,again=ler(); exigir(os.path.samestat(s,now) and again==old)
        os.replace(tmp,p)
        df=os.open(d,os.O_RDONLY|os.O_DIRECTORY)
        try: os.fsync(df)
        finally: os.close(df)
    finally:
        if os.path.lexists(tmp): os.unlink(tmp)
exigir(ler()[1]==new)
PY
}
pausa9() {
  # Criar como usuário do serviço, sem seguir links, truncar ou remover latch existente.
  runuser -u nuclia -- /usr/bin/python3 -I - <<'PY'
import os, stat
p='/var/lib/nucleo-retention'; s=os.lstat(p)
assert os.path.realpath(p)==p and stat.S_ISDIR(s.st_mode) and s.st_uid==os.geteuid() and stat.S_IMODE(s.st_mode)==0o700
os.chdir(p)
try: os.close(os.open('PAUSE',os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW|os.O_WRONLY,0o600))
except FileExistsError: pass
s=os.lstat('PAUSE'); assert stat.S_ISREG(s.st_mode) and s.st_nlink==1 and s.st_uid==os.geteuid() and stat.S_IMODE(s.st_mode)==0o600
PY
}
livre9() {
  local x
  for x in "$state/PAUSE" "$state/RUNNING" "$state/BATCH"; do [[ ! -e $x && ! -L $x ]] || return 1; done
  quiet9
}
conter9() {
  local modo=${1:-reconciliado} erro=0
  [[ $modo == cautelar || $modo == reconciliado ]] || return 1
  pausa9 || erro=1
  # Um job/serviço em voo bloqueia até o próximo comando de systemd: não o cancelar nem esperar para “passar”.
  quiet9 || { printf 'Contenção em aberto: conferir PAUSE e timer; reconciliar job/serviço, sem stop/disable nem escrita de pins.\n' >&2; return 1; }
  # Só o timer; não cancelar/substituir jobs conflitantes nem parar um serviço.
  systemctl --job-mode=fail stop "$timer" || { printf 'Stop inconclusivo; reconciliar antes de disable.\n' >&2; return 1; }
  quiet9 || { printf 'Job ou serviço pendente após stop; parar e reconciliar.\n' >&2; return 1; }
  systemctl disable "$timer" || erro=1
  definicao9 disabled || erro=1  # disable pode recarregar o manager mesmo sem daemon-reload explícito
  [[ $(prop "$timer" ActiveState) == inactive ]] || erro=1
  quiet9 || erro=1
  if (( erro )) || [[ $modo == cautelar || -e $state/RUNNING || -L $state/RUNNING || -e $state/BATCH || -L $state/BATCH ]]; then
    printf 'Não publicar pins. Preservar PAUSE e recibos; conferir timer, jobs e último escopo antes de reconciliar.\n' >&2
    return 1
  fi
  pins9 simular || return 1
  quiet9 || { printf 'Contenção não fechada: reconciliar; não repetir a escrita.\n' >&2; return 1; }
  printf 'PAUSE presente, timer disabled/inactive, pins simulate/10 conferidos; sem jobs ou serviços em voo.\n'
}
```

**Ativação autorizada.** Confirmar a mesma release da onda manual, ausência de controles pendentes, timer instalado sem alterações e sem replay. Fazer longe da virada de 04:00 UTC; o primeiro disparo deve ser **futuro**. Não usar `systemctl start` no serviço para testar. O `EnvironmentFile` é lido no próximo início do worker; não há edição de unidade ou reload do proxy. Toda recarga do **systemd**, inclusive a implícita de `enable`/`disable`, invalida a prova: repetir `definicao9` com o estado esperado e conferir quiescência antes de prosseguir. Se houver recarga externa, job, serviço não inativo ou leitura inconclusiva, parar a janela e reconciliar; não publicar pins nem usar `daemon-reload` para fazer uma guarda passar.

```bash
(
set -euo pipefail
livre9
definicao9 disabled
[[ $(prop "$timer" ActiveState) == inactive ]]
antes=$(prop "$nightly" ExecMainStartTimestampMonotonic); [[ $antes =~ ^[0-9]+$ ]]
agora=$(date -u +%s); hoje=$(date -u -d 'today 04:00 UTC' +%s)
(( agora < hoje-300 || agora > hoje+300 ))
if (( agora < hoje )); then previsto=$hoje; else previsto=$(date -u -d 'tomorrow 04:00 UTC' +%s); fi
livre9  # última leitura antes de publicar apply/10; falha aqui não arma o trap nem escreve
# O trap só cria PAUSE e tenta conter o timer; NUNCA escreve pins nem cancela jobs.
trap 'rc=$?; trap - EXIT; if (( rc )); then conter9 cautelar || :; printf "Ativação NÃO confirmada; reconciliar no N02.\n" >&2; fi; exit "$rc"' EXIT
trap 'exit 1' HUP INT TERM
pins9 ativar
systemctl enable "$timer"  # sem --now: o reload implícito invalida toda a prova anterior
definicao9 enabled
[[ $(prop "$timer" ActiveState) == inactive && $(prop "$nightly" ExecMainStartTimestampMonotonic) == "$antes" ]]
pins9 conferir; livre9
limite=$(date -u +%s); (( limite >= agora && limite-agora < 60 ))
systemctl --job-mode=fail start "$timer"   # somente o timer; nunca o controlador ou a sonda
[[ $(prop "$timer" UnitFileState) == enabled && $(prop "$timer" ActiveState) == active && $(prop "$timer" SubState) == waiting ]]
[[ $(prop "$timer" Persistent) == no && $(prop "$timer" Unit) == "$nightly" ]]
prox=$(prop "$timer" NextElapseUSecRealtime); [[ -n $prox ]]
[[ $(date -u -d "$prox" +%s) == "$previsto" ]]; (( previsto > $(date -u +%s) ))
[[ $(prop "$nightly" ExecMainStartTimestampMonotonic) == "$antes" ]]; pins9 conferir; livre9
printf 'apply/10; próximo disparo: %s; Persistent=false; sem disparo imediato.\n' "$prox"
)
```

**Conferência:** registrar o próximo instante UTC, `enabled/active (waiting)`, unidade alvo, ausência de execução imediata e `apply/10` relido. `Persistent=false` significa que um horário perdido com timer parado ou host desligado **não será reposto**: não executar `nightly` manualmente para compensar. Na primeira execução efetivamente agendada, conferir no journal e no tópico os pulos, recibos e pós-verificações; falha ou entrega incerta exige contenção e reconciliação, não novo despacho.

**Pausa/reversão literal, com autorização de contenção:** repetir a preparação comum se necessário. Parar/desabilitar **só o timer**. `PAUSE` impede novos despachos; não desfaz um commit nem mata a transação em voo. Se for observado qualquer job do systemd, mesmo sem relação com a retenção, serviço não inativo ou falha de inspeção, **não publicar `simulate/10`**, nem continuar a sequência de `stop`/`disable` se o job foi observado. Confirmar separadamente o latch e o estado do timer; não presumir que a contenção funcionou. Aguardar o dono sem matar serviço nem cancelar job, conferir o último escopo no proxy/Ghost e os recibos. Só após reconciliação repetir o bloco com novas provas. O trap da ativação segue sempre o ramo cautelar, sem escrita de pins.

```bash
conter9
```

Conferir a mensagem de retorno e o código de saída; em falha parcial identificar qual dos três controles (`PAUSE`, timer, pins) não foi comprovado. Não remover `PAUSE`, `RUNNING` ou `RUNNING/BATCH` automaticamente, não forçar desmontagem, não matar o dono e não refazer `apply`. A volta a `simulate` **não** retoma a rotina: só considerar retirar a pausa depois de reconciliar recibos e bancos, comprovar ausência de dono e obter **nova autorização explícita**.
