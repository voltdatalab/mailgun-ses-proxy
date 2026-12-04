# Instalação da retenção no N02 — uma aprovação por fase

**Regra de execução:** no Telegram, apresentar o número da fase, o host, o SHA e os blocos de comandos indicados abaixo, sem valores secretos. Aguardar o **sim de Felippe para esses blocos** antes de executar; um sim não autoriza a fase seguinte nem o rollback. Ao fim, entregar a conferência e parar. Sem aprovação, insumo ou canal privado, parar no primeiro comando afetado. Não fazer merge, deploy do proxy, `apply` ou habilitação do timer neste roteiro.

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
