# Selo manual de uma campanha: inspecionar → restaurar 7B → registrar

Estes são **dois atos separados** no N02. Instalar o suporte não autoriza nenhum deles. A inspeção não requer backup, NIGHT nem journal existente: lê a campanha e devolve um compromisso, sem reservar linhas. O registro exige que um verificador tenha reconstruído **o mesmo plano v2** das linhas físicas restauradas na 7B; contagens iguais, cifra existente ou um candidato do worker não bastam. Não iniciar NIGHT, resume, timer nem tocar no PAUSE para preparar um selo.

## Pré-requisitos de instalação e acesso (decisões separadas)

- Release física aceita e `PILOT_BUILD.json` verificado conforme [promoção imutável](install-release.md). Manter o mesmo apontador, sem upgrade e sem outros runners durante a janela. A promoção fornece o commit completo e o hash dos bytes de `PILOT_BUILD.json`, não um SHA de branch. Fixar também site, schemas e UUIDs nas autorizações e em `pins.env`.
- Instalar o **helper atualizado** `nucleo-retention-netns.py` e ambos os templates `nucleo-retention-pilot-inspect@.service` e `nucleo-retention-pilot-record@.service` conforme [promoção opcional §2b, perfil `seal` ou `full`](install-units.md#unidades-manuais-do-piloto). Só o controlador `nucleo-retention@` hospeda hooks privilegiados; o helper seleciona a tarefa/imagem pinada, rejeita o namespace do host e delega à instância `<invocação-do-controlador>-seal-<modo>`. Não iniciar o worker diretamente. O worker verifica o inode do `NetworkNamespacePath=/run/netns/nucleo-retention-proxy` e o nome do diretório de credenciais antes de ler a política. Executa como `nuclia`, sem capabilities, socket Docker, senha de executor, AWS nem Telegram. Ghost usa a rota SSH existente, identidade e host key pinados de `nuclia` para `nuclia@10.0.0.1`; confirmar leitura pelo namespace efetivo, não por uma shell do host.
- **DBA, em janela autorizada**, preparar duas contas novas, sem roles, sem grants globais/schema/GRANT OPTION, exclusivas do MySQL 8 primário, ambas com host **`127.0.0.1`**, senha própria e a mesma chave pública RSA do servidor pinada em `/etc/nucleo-retention/proxy-rsa-public.pem`. Não reutilizar `newsletter_retention`, conta do app ou root. Comparar `SHOW GRANTS` completo com a matriz antes de liberar (USAGE não é privilégio). A CLI confere `CURRENT_USER()`, primário gravável, schema/UUID e RR em **cada** transação; host, porta 3306, contas e chave RSA não vêm do operador.

| Conta | Grants no schema exato | Credencial fonte (somente root) |
|---|---|---|
| `newsletter_seal_reader` | `SELECT` em `NewsletterBatch`, `NewsletterMessages`, `NewsletterErrors`, `NewsletterNotifications`, `NewsletterNotificationOrphan`; `SELECT (id,messageId)` em `SystemMails`; `SELECT` no `NewsletterRetentionLargeJournal` para a prova após registro | `/etc/nucleo-retention/secrets/seal-reader-password` |
| `newsletter_seal_writer` | **Somente `SELECT, INSERT`** em `NewsletterRetentionLargeJournal`; nenhuma tabela de origem, nenhum `UPDATE`/`DELETE` | `/etc/nucleo-retention/secrets/seal-writer-password` |

Seguir a custódia DBA de [install-database.md](install-database.md) para identidade, redaction de senha e verificação em sessão nova. Não executar o provisionador do executor para essas contas. Senhas por canal privado, arquivos regulares root `0600` em diretório root `0700`, nunca em argv, JSON ou repositório. `LoadCredential` entrega somente o leitor à inspeção; o registro recebe as duas senhas como arquivos privados distintos. A prova de leitura independente não usa o pool do writer. Nenhuma das duas contas pode apagar dados.

## Política fixa no N02

A autoridade, **fora do worker**, autentica cada aceite e publica os **bytes aprovados** em `/etc/nucleo-retention/pilot/`: diretório físico root:grupo-do-serviço `0750`, arquivos regulares dessa autoridade root `0440`, um link, ancestrais físicos protegidos; sem ACL que permita escrita não administrativa. Publicar atomicamente (fsync do staging + rename e fsync do diretório); não editar arquivo aberto. Máximo 16 KiB por arquivo, JSON compacto UTF-8 `JSON.stringify(obj)` + LF único, sem chaves duplicadas/extras. Usar `manifest.json` **original**, não redescobrir ou serializar de novo. `seal-inspect.json` e `seal-record.json` são aprovações diferentes; não são NIGHT nem recibos do worker. Estruturas abaixo são esquemas (não valores de teste para produção):

```text
proxy = {siteId,databaseName,serverUuid}; ghost = {databaseName,serverUuid}
counts = {B,M,E,N}; ghostTotals = {recipients,delivered,failed,opened}
inspectScope = {proxy,ghost,manifestSha256,campaignSha256,counts,ghostTotals}
recordScope  = {proxy,ghost,planSha256,manifestSha256,campaignSha256,counts,ghostTotals}
common = version:1,releaseCommit,buildSha256,startMs,expiresMs,batchId,cutoffUtc
seal-inspect.json = {common...,decision:"inspect-v2-seal",scope:inspectScope}
seal-record.json  = {common...,decision:"record-restored-v2-seal",scope:recordScope,restoreSha256,backupSha256}
restore.json = {version:1,state:"encrypted-backup-restored-and-verified",coverage:"only-approved-campaign-all-four-tables",
                scopeSha256,backupSha256,completedMs,restoredMs,restoredCounts:counts}
```

`common...` significa campos no nível superior, não um campo `common`. `releaseCommit` tem 40 hex minúsculos; todo SHA-256 tem 64 hex minúsculos. Hashes de documentos cobrem **todos os bytes, inclusive LF**. `batchId` é a chave literal privada já identificada pelo responsável pela campanha (ID do email Ghost), não é seu digest nem se deduz do manifesto. Sem essa chave e os pins independentes, parar. `campaignSha256 = SHA256(UTF8(batchId))`; manifesto com **uma** campanha e `skips:[]`, contagens, totais, site/schema/UUID e corte estritamente vinculados. O manifesto precisa continuar com menos de 24 h no relógio do primário em ambas as chamadas. `startMs ≤ agora < expiresMs` em ms Unix, duração máxima 1 h por decisão.

No registro, o aprovador **informa `scope.planSha256` explicitamente**, a partir do digest aprovado por canal independente após a prova 7B; nunca construir a autorização copiando automaticamente um resultado no estado do serviço. `restoreSha256` é o hash do `restore.json` aceito; `backupSha256`, o hash da cifra efetivamente restaurada. `scopeSha256 = SHA256(UTF8(JSON.stringify(recordScope)))`, **sem LF**, incluindo a ordem das chaves do escopo publicado (preservá-la para NIGHT). `restoredCounts` são as contagens medidas na VM; `completedMs ≤ restoredMs ≤ startMs`. O recibo de restauro é versão **1**; o **plano fisicamente reconstruído** é versão **2**. O worker não recebe cifra/chave e não certifica, sozinho, que o restauro ocorreu.

## Executar e custodiar os dois resultados

Em console administrativo privado do N02, uma autorização por vez. O hash usado para localizar o resultado é o hash **da autorização específica**, não o hash do plano. Compará-lo com o registro autenticado antes do start. Exemplo em Bash (`set -e` impede ler um recibo após falha do controlador):

```bash
# 1. Antes da 7B, após autorizar leitura desta campanha.
set -euo pipefail; umask 077
read -r -p 'SHA-256 aprovado de seal-inspect.json: ' AUTH
[[ $AUTH =~ ^[0-9a-f]{64}$ ]]
printf '%s  %s\n' "$AUTH" /etc/nucleo-retention/pilot/seal-inspect.json | sha256sum --check --status
systemctl start nucleo-retention@seal-inspect.service
cat -- "/var/lib/nucleo-retention/PILOT-SEAL-$AUTH.json"
```

`candidate_v2` contém `planSha256`, `parts`, `ghostStateSha256`. A CLI vincula primeiro o manifesto e só então coleta um snapshot novo de Ghost pela rota fixa, comprova paridade na seleção indexada do primário em RR e calcula o selo com `partSize:100`. Não abre writer nem escreve no journal. Reter esses compromissos no dossiê privado **antes da 7B**. Executar [7B e prova física da campanha](piloto-campanha-grande.md#preparar-sem-despachar); conferir o mesmo digest v2, obter aceite independente do restauro **e depois** autorização de INSERT daquele digest. Publicar `restore.json`, por último `seal-record.json`.

```bash
# 2. Outra decisão, somente após a restauração e aprovação explícita do plano.
set -euo pipefail; umask 077
read -r -p 'SHA-256 aprovado de seal-record.json: ' AUTH
[[ $AUTH =~ ^[0-9a-f]{64}$ ]]
printf '%s  %s\n' "$AUTH" /etc/nucleo-retention/pilot/seal-record.json | sha256sum --check --status
systemctl start nucleo-retention@seal-record.service
cat -- "/var/lib/nucleo-retention/PILOT-SEAL-$AUTH.json"
```

O registro relê política, manifesto, backup e release, coleta **outro** Ghost e reconstrói o plano, recusando qualquer diferença antes do INSERT. Uma transação insere somente header + partes. Antes de emitir `sealed_v2_verified`, o leitor do primário relê e valida o plano completo: `open`, versão 0, `nextOrdinal=1`, nenhum recibo/evidência final. Conferir os quatro campos do recibo privado contra os compromissos aceitos. Nenhum resultado é autorização para iniciar o nightly.

Os dois comandos mantêm `RUNNING/BATCH` exclusivos durante o trabalho e consomem com fsync o claim privado `PILOT-SEAL-<SHA-da-autorização>` antes do acesso às fontes. Preservam o estado original do PAUSE. Snapshot temporário privado é removido por identidade; não varrer arquivos de operação falha. O resultado `PILOT-SEAL-<SHA>.json` é criado sem substituição (`0600`, fsync arquivo/diretório), só após fechar os pools e liberar o lease; mover uma cópia autenticada para a custódia do operador. O arquivo do worker, isoladamente, não prova aprovação. Não mandar digests, chaves, eventos ou SQL ao tópico. Exit não zero, autorização alterada, colisão, ACK perdido, falha de limpeza ou de releitura: **sem retry**, preservar claim/estado e reconciliar a reserva/partes em sessão independente. Ausência de recibo não prova rollback. Nenhuma dessas ações suspende, reabre, remove PAUSE, agenda trabalho ou apaga linhas.
