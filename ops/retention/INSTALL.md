# Instalação da retenção no N02 — uma aprovação por fase

**Regra de execução:** no Telegram, apresentar o número da fase, o host, o SHA e os blocos de comandos indicados abaixo, sem valores secretos. Aguardar o **sim de Felippe para esses blocos** antes de executar; um sim não autoriza a fase seguinte nem o rollback. Ao fim, entregar a conferência e parar. Sem aprovação, insumo ou canal privado, parar no primeiro comando afetado. Nunca fazer merge nem deploy do proxy por este roteiro. O `apply` manual pertence exclusivamente à fase 8; configurar o `apply` noturno e habilitar o timer pertence exclusivamente à fase 9. Ambas exigem aprovação própria; publicar este documento não autoriza nenhuma execução.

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
| §§6–7 · conta e primeiro login | Criar a senha no N02 em `secrets/proxy-password`; distinguir arquivo criado de CREATE reconhecido. Conferir os seis grants exatos, primeiro login com cache frio no loopback da tarefa, principal/schema/UUID e ausência de role; reler conta e grants pela sessão administrativa. |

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
  local enabled active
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

## Fase 7B — backup obrigatório e prova de restauração

Só com autorização específica de Felippe: seguir [backup e restauração de teste — fase 7B](install-activation.md#fase-7b--backup-único-pré-ativação-e-prova-de-restauração-no-mac). Exigir backup anterior à primeira exclusão e **restauração conferida em destino isolado**, nunca por cima da produção. Hash ou sucesso da cópia não substituem a prova. Sem as duas evidências, a fase 8 fica bloqueada. Esta fase não habilita backup periódico, timer ou DML de retenção.

## Fase 8 — onda manual, sem `nightly`

Só com novo sim de Felippe após 7B: seguir [onda manual — fase 8](install-activation.md#fase-8--onda-manual-com-manifesto-aprovado). Usar o manifesto aprovado e o limite de **três tentativas**, uma campanha de cada vez; não redescobrir, repor pulos, iniciar `@nightly` nem habilitar o timer. Contar como commit limpo apenas o que tem recibo, releitura independente do proxy e `postVerify` do Ghost confirmados. Menos de três commits limpos não libera a fase 9.

### O que a política preserva — e o que a exclusão perde

O Ghost é a referência de newsletter do Núcleo. Antes de excluir, a rotina confere os totais `recipients`, `delivered`, `failed`, `opened`. Na comparação proxy × Ghost **por destinatário**, `verifyParity` compara identidade normalizada e instantes de entrega/falha até o segundo; não reconcilia cada evento bruto de abertura do SES. Abertura por destinatário está protegida no **estado do Ghost**: o retrato anterior e o `postVerify` posterior incluem `openedAt` ao lado de `deliveredAt` e `failedAt` de cada destinatário. São provas diferentes. Falha de paridade reconhecida no preflight é **pulo antes de DML** dessa campanha; não forçar nem substituir a candidata. Após o commit, a releitura independente deve achar zero linhas do escopo no proxy; `postVerify` coleta **novo** retrato Ghost e compara os totais e o digest dos estados por destinatário ao pré-commit. Divergência ou leitura inconclusiva **não é pulo nem rollback**: parar a onda, exigir `PAUSE` (ou lock retido se não der para gravá-lo), preservar recibos e reconciliar. Não repetir o `apply`.

A rotina noturna **não faz backups periódicos**. O backup único da fase 7B cobre somente o conteúdo e o instante comprovados na restauração. Quando excluídos, eventos/payloads SES brutos (inclusive detalhes de bounce e histórico de repetições) e HTML individual por destinatário deixam de estar no proxy; relatórios agregados, manifestos e recibos **não contêm nem reconstituem** esses dados. Dados criados após o backup ou fora do seu escopo não estão cobertos por ele. Esta é a decisão de Felippe sobre a cobertura: não fazer backup periódico e aceitar a perda do que não estiver na cópia única. A decisão não dispensa o sim operacional da fase 9.

**Pendências para a próxima release; não são garantias da atual:** (1) conferir no Ghost `email_recipient_failures` por destinatário, inclusive **código e mensagem** do bounce; `failed` por si só não comprova esses detalhes; (2) limpar identificadores fixos no código, testes e documentação e revisar a sanitização de relatórios, recibos e diagnósticos; não presumir que um hash seja anônimo. Não publicar os valores no tópico nem alterar a release instalada para realizar essas verificações.

## Fase 9 — ativar a rotina diária às 04:00 UTC

**Não habilitar por ter três tentativas.** Apresentar a Felippe a conferência da fase 8: **três commits manuais distintos e limpos** do manifesto autorizado, escopos e contagens exatos, zero remanescentes no proxy, três recibos com `ghostVerified=true`, relatório entregue no tópico correto, sem incerteza nem incidente pendente. Se faltar qualquer prova, manter `simulate/10` e timer `disabled/inactive`. A aprovação própria desta fase deve abranger **ativação** (`apply`, limite de dez tentativas/noite, perda descrita acima) e a **contenção/reversão abaixo em caso de falha**. Não começar se algum desses blocos estiver fora do sim. Isto não autoriza disparo imediato, replay de execução perdida, restauração em produção ou retirada de `PAUSE`.

**Preparação comum à ativação e à pausa:** no N02 em Bash root privado, janela exclusiva sem outro instalador/operador, `N02_HOST` (hostname curto) e `RELEASE_SHA` do registro independente. Executar primeiro este bloco; ele só define as verificações e os procedimentos para os blocos seguintes. Numa nova sessão, repetir a preparação. Não carregar `pins.env` com `source`.

```bash
set +x; set -euo pipefail; umask 077; export TZ=UTC LC_ALL=C
[[ $EUID == 0 && $(hostname -s) == "${N02_HOST:?hostname curto aprovado do N02}" ]]
timer=nucleo-retention.timer; nightly=nucleo-retention@nightly.service
state=/var/lib/nucleo-retention
prop() { systemctl show "$1" --property="$2" --value; }
sem_servico() {
  local lista
  lista=$(SYSTEMD_COLORS=0 LC_ALL=C systemctl list-units --all --plain --no-legend --no-pager --full) || return 1
  awk '$1 ~ /^nucleo-retention.*\.service$/ && $3!="inactive" && $3!="failed" {exit 1}' <<< "$lista"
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
conter9() {
  local erro=0
  pausa9 || erro=1
  # Tentar ambos mesmo se a criação do PAUSE ou o stop falhar. Nunca parar o serviço.
  systemctl stop "$timer" || erro=1
  systemctl disable "$timer" || erro=1
  [[ $(prop "$timer" ActiveState) == inactive && $(prop "$timer" UnitFileState) == disabled ]] || erro=1
  (( erro == 0 )) || { printf 'Contenção incompleta; manter incidente aberto.\n' >&2; return 1; }
  sem_servico || { printf 'Não interromper execução; aguardar, reconciliar e repetir a contenção.\n' >&2; return 1; }
  pins9 simular || return 1
  printf 'PAUSE presente, timer disabled/inactive, pins simulate/10 conferidos.\n'
}
```

**Ativação autorizada.** Confirmar a mesma release da onda manual, ausência de controles pendentes, timer instalado sem alterações e sem replay. Fazer longe da virada de 04:00 UTC; o primeiro disparo deve ser **futuro**. Não usar `systemctl start` no serviço para testar. O `EnvironmentFile` é lido no próximo início do worker; não há edição de unidade ou reload do proxy.

```bash
(
set -euo pipefail
sha=${RELEASE_SHA:?SHA completo aprovado}; [[ $sha =~ ^[0-9a-f]{40}$ ]]
r=$(realpath -e /opt/nucleo-retention/release)
[[ $r == "/opt/nucleo-retention/releases/$sha" && $(<"$r/SOURCE_COMMIT") == "$sha" ]]
sem_servico
for x in "$state/PAUSE" "$state/RUNNING" "$state/BATCH" /run/netns/nucleo-retention-proxy; do
  [[ ! -e $x && ! -L $x ]]
done
u=/etc/systemd/system/$timer
[[ $(prop "$timer" LoadState) == loaded && $(prop "$timer" FragmentPath) == "$u" ]]
drop=$(prop "$timer" DropInPaths); [[ -z $drop ]]
[[ $(prop "$timer" NeedDaemonReload) == no && $(prop "$timer" UnitFileState) == disabled && $(prop "$timer" ActiveState) == inactive ]]
cmp -- "$r/ops/retention/$timer" "$u"
grep -Fxq 'OnCalendar=*-*-* 04:00:00 UTC' "$u"; grep -Fxq 'Persistent=false' "$u"
[[ $(prop "$timer" Persistent) == no && $(prop "$timer" Unit) == "$nightly" ]]
antes=$(prop "$nightly" ExecMainStartTimestampMonotonic); [[ $antes =~ ^[0-9]+$ ]]
agora=$(date -u +%s); hoje=$(date -u -d 'today 04:00 UTC' +%s)
(( agora < hoje-300 || agora > hoje+300 ))
if (( agora < hoje )); then previsto=$hoje; else previsto=$(date -u -d 'tomorrow 04:00 UTC' +%s); fi
# A partir da primeira alteração, saída com falha aciona SOMENTE a contenção já autorizada.
trap 'rc=$?; if (( rc )); then conter9 || printf "Reversão NÃO confirmada; reconciliar no N02.\n" >&2; fi; exit "$rc"' EXIT
pins9 ativar
limite=$(date -u +%s); (( limite >= agora && limite-agora < 60 ))
systemctl enable --now "$timer"
[[ $(prop "$timer" UnitFileState) == enabled && $(prop "$timer" ActiveState) == active && $(prop "$timer" SubState) == waiting ]]
[[ $(prop "$timer" Persistent) == no && $(prop "$timer" Unit) == "$nightly" ]]
prox=$(prop "$timer" NextElapseUSecRealtime); [[ -n $prox ]]
[[ $(date -u -d "$prox" +%s) == "$previsto" ]]; (( previsto > $(date -u +%s) ))
[[ $(prop "$nightly" ExecMainStartTimestampMonotonic) == "$antes" ]]; sem_servico; pins9 conferir
printf 'apply/10; próximo disparo: %s; Persistent=false; sem disparo imediato.\n' "$prox"
)
```

**Conferência:** registrar o próximo instante UTC, `enabled/active (waiting)`, unidade alvo, ausência de execução imediata e `apply/10` relido. `Persistent=false` significa que um horário perdido com timer parado ou host desligado **não será reposto**: não executar `nightly` manualmente para compensar. Na primeira execução efetivamente agendada, conferir no journal e no tópico os pulos, recibos e pós-verificações; falha ou entrega incerta exige contenção e reconciliação, não novo despacho.

**Pausa/reversão literal, com autorização de contenção:** repetir a preparação comum se necessário. Parar/desabilitar **só o timer**. `PAUSE` impede novos despachos; não desfaz um commit nem mata a transação em voo. Se ainda houver serviço ativo, o bloco mantém o latch e o timer parado; aguardar, conferir o último escopo no proxy/Ghost e repetir a contenção para voltar a `simulate/10`.

```bash
conter9
```

Conferir a mensagem de retorno e o código de saída; em falha parcial identificar qual dos três controles (`PAUSE`, timer, pins) não foi comprovado. Não remover `PAUSE`, `RUNNING` ou `RUNNING/BATCH` automaticamente, não forçar desmontagem, não matar o dono e não refazer `apply`. A volta a `simulate` **não** retoma a rotina: só considerar retirar a pausa depois de reconciliar recibos e bancos, comprovar ausência de dono e obter **nova autorização explícita**.
