# Instalação da retenção no N02 — uma aprovação por fase

**Regra de execução:** no Telegram, apresentar o número da fase, o host, o SHA e os blocos de comandos indicados abaixo, sem valores secretos. Aguardar o **sim de Felippe para esses blocos** antes de executar; um sim não autoriza a fase seguinte nem o rollback. Ao fim, entregar a conferência e parar. Sem aprovação, insumo ou canal privado, parar no primeiro comando afetado. Não fazer merge, deploy do proxy, `apply` ou habilitação do timer neste roteiro.

## Fase 1 — concluída: identificadores e IAM

Felippe aprovou o commit de **código da release** `5edb196648f287b35de25f954a4af41250f86c17` e os pins de imagem e bancos registrados em SES-RET-INSTALA-17/18. **Este roteiro é uma revisão documental:** consultar estes anexos na revisão do roteiro, mas construir os executáveis do SHA aprovado, não do HEAD do PR. Um pacote novo ainda requer aprovação do SHA-256 dos seus bytes.

Felippe informou que a política `nucleo-retention-read-six` já existe na conta indicada pelo inventário privado aprovado, com as seis filas de `us-east-2`, como única política anexada e *permissions boundary* de `nucleo-retention`. Não criar identidade, política, versão ou chave. A conferência técnica independente vem **depois** da instalação da release; a declaração da fase 1 não a substitui.

## Fase 2 — instalar a release em `/opt`, depois conferir a política existente

- **2A · Preparação e build.** Felippe designa um revisor de outro provedor e aprova o build do SHA completo da fase 1. Claude Code (T3) constrói na VM descartável do UTM do Mac de Felippe, não no N02: [release §§1–2](install-release.md), dependências do lock, Prisma gerado sem rede, Node `v22.23.2` e Bun `1.3.6`. Só o pacote sai da VM, por disco virtual de transporte.
- **Revisão independente.** Na sua própria VM, o revisor refaz o build, confere os fontes do pacote de T3 contra o Git e compara os manifestos de conteúdo de `node_modules` e `lib/generated` com os do seu build. Divergência bloqueia a aprovação; T3 não revisa o próprio pacote.
- **Aprovação, transferência e promoção.** Só após a revisão, Felippe aprova no Telegram o par **SHA do commit + SHA-256 do pacote real de T3**. Do seu Mac, estação de transferência, confere o hash e envia esse mesmo arquivo. Hermes recebe o par aprovado, não constrói nem revisa; só com **aprovação separada de Felippe para [a promoção no N02 (§3)](install-release.md)** confere a cópia privada antes de extraí-la e promove a release. Exigir `SOURCE_COMMIT` correto, release root não gravável pelo serviço, apontadores `release`/`bin` e versões conferidos. Nenhum segredo, unidade ou banco nesta etapa.
- **2B · Felippe aprova a área privada e o gerador local; Hermes executa no N02.** Só após a promoção: [acessos §1](install-access.md), incluindo `mkdir -m 0700 /run/nucleo-retention-access` e `prepare-access.mjs policy` pelo Node de `/opt`. Usar as três URLs reais e `QueueArn`/`RedrivePolicy` atuais fornecidos por Felippe; não inferir DLQs nem rodar do checkout. Registrar `sha256sum /run/nucleo-retention-access/{inventory,sqs-policy}.json` privadamente. Esse JSON é **referência de comparação**, não payload para criar ou atualizar IAM.
- **2C · Felippe, só leitura na estação AWS.** Executar o [bloco de comparação](iam-policy.md) contra a **versão padrão** de `nucleo-retention-read-six` usando perfil administrativo de consulta, não a chave do serviço. Exigir só `sqs:GetQueueAttributes`, os mesmos seis ARNs, anexo e boundary corretos. Entregar versão e resultado; em divergência, parar sem corrigir AWS. Reversão da promoção: somente [release → Desfazer](install-release.md), com aprovação separada.

## Fase 3 — criar o usuário MySQL dedicado e conferir a RSA

**Aprovar os blocos [DBA §§1–7](install-database.md)**: identificação da tarefa e sessão por socket; conferência de UUID, logs e pin independente RSA/SPKI; diretórios; publicação da **chave pública**; criação de `newsletter_retention`@`127.0.0.1` e dos seis grants; primeiro login no loopback. A senha nasce no N02 em `secrets/proxy-password` sem passar pelo tópico. Informar apenas confirmações de identidade, RSA, login e grants. Sem rota DBA ou pin RSA confiável, parar antes do DDL. Em ACK incerto: reconciliar pelo §8, sem replay nem exclusão automática da conta.

## Fase 4 — materializar apenas AWS e token do bot

- **Aprovar [acessos §2](install-access.md); Felippe executa em sessão privada.** Após o `OK` de 2C, usar exclusivamente o item **`AWS nucleo-retention key`**, cofre Proton Pass **`nuclia`**. O bloco sem eco confere a chave ativa aprovada e publica, sem sobrescrita, `/etc/nucleo-retention/secrets/aws-credentials` (root:root `0600`, perfil único `[nucleo-retention]`). O agente não abre o cofre. Sem canal de entrada privado, parar; nunca colar os campos no chat ou no shell.
- **Aprovar separadamente o comando `prepare-access.mjs token` de [acessos §3](install-access.md)**, confirmando o perfil Hermes indicado. Copiar apenas o token para `secrets/telegram-token`, não o `.env`; conferir proprietário, modo e existência, não conteúdo. Reportar só os dois estados de instalação. Reversão local: [acessos §5](install-access.md); não revogar a chave, a política ou o bot compartilhado.

## Fase 5 — escrever `pins.env`, instalar unidades e verificar acessos

**Aprovar três blocos no N02, em ordem: [pins, unidades e checagem §§1–3](install-units.md).** (1) validar inventário e pins aprovados, criar `proxy-image-id` e `pins.env` com `RETENTION_MODE=simulate`, `RETENTION_LIMIT=10`; (2) instalar scripts/unidades, `systemd-analyze verify` e `systemctl daemon-reload`, mantendo o timer **disabled/inactive**; (3) `systemctl start nucleo-retention@check.service` com autorização das seis leituras SQS e das sondas SSH e Telegram. Exigir `Result=success`, recibo com `ssh`, `sqs` e `telegram` verdadeiros, e vínculo de namespace removido. Essa checagem não envia mensagem nem autoriza simulação. Em falha, parar; reversão só pelos blocos locais do anexo.

## Fase 6 — primeira simulação e relatório

**Aprovar exclusivamente o bloco abaixo**, após sucesso da fase 5, sem outra ativação. Ele força simulação e autoriza o envio do relatório ao tópico indicado no inventário privado aprovado, não `DELETE` nem agendamento.

```bash
set -euo pipefail
inicio=$(date '+%Y-%m-%d %H:%M:%S.%6N')
systemctl start nucleo-retention@simulation.service
systemctl show nucleo-retention@simulation.service -p Result -p ExecMainStatus
journalctl -u 'nucleo-retention-worker@*-simulation.service' --since "$inicio" -o cat --no-pager
test ! -e /run/netns/nucleo-retention-proxy && test ! -L /run/netns/nucleo-retention-proxy
[[ $(systemctl is-enabled nucleo-retention.timer || :) == disabled && $(systemctl is-active nucleo-retention.timer || :) == inactive ]]
```

**Conferência:** `Result=success`, worker em `simulate`, limite 10; confrontar com o relatório do tópico do inventário privado aprovado, tentativas, puladas por motivo e recibos `preflight_ok` das simuladas, zero commits. Zero candidatas não prova paridade de uma campanha. Resultado `paused`, `locked`, envio não confirmado, falta do recibo ou falha de desmontagem não são sucesso operacional. Conferir o journal privadamente, não reenviar nem repetir às cegas. **Desfazer:** não há DML a reverter. Manter manifesto e recibos; não iniciar timer, não executar `apply`.
