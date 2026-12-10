# Journal de retenção: janela DBA antes da aplicação

Procedimento futuro, não autorização. `start` e `start:bun` executam `prisma migrate deploy` antes do servidor: **não promover a imagem, iniciar um canário ou usar o startup para criar a tabela**. Impedir rollouts e qualquer executor de retenção durante a janela. Não mudar pins, unidades, timer ou PAUSE. A conta de retenção nunca recebe DDL nem acesso ao ledger do Prisma.

### 1. Fixar artefato e estado anterior

- Aprovação independente: commit completo, imagem da aplicação e migration do mesmo commit, versão do Prisma do lockfile, primário **do proxy** (schema, UUID, versão/fornecedor exatos), janela, DBA e rota administrativa. Revalidar `DATABASE(), @@server_uuid, VERSION(), @@version_comment, CURRENT_USER()` e a tarefa/rota antes de cada etapa, inclusive na conexão configurada para o Prisma. Não passar URL/senha em argumentos/logs nem usar credencial de retenção. Congelar DDL e outros migradores até a releitura final. Exigir backup privado com restauração validada.
- Da raiz do artefato aprovado, em diretório não gravável por terceiros, verificar os bytes abaixo **também** contra a aprovação independente. Incluir no recibo o nome completo e o checksum (SHA-256 do arquivo SQL, inclusive comentários/quebras de linha). Uma edição posterior exige nova revisão, não recalcular e aceitar o digest do alvo.

```bash
migration=20261209120000_add_newsletter_retention_large_journal
file="prisma/migrations/$migration/migration.sql"
printf '%s  %s\n' 6b0cd46418c61fed5d691d918ed2cf1b28c3c62a11625163d0dccf3217f85bae "$file" | sha256sum --check --strict - || exit 1
```

- Em fixture isolada, **antes da janela**, obter da execução desse arquivo na mesma versão MySQL o `SHOW CREATE TABLE NewsletterRetentionLargeJournal` revisado. Preservar essa referência independente com o mesmo `sql_mode`, `sql_quote_show_create=1`, charset de saída e formato de cliente para comparação exata. Sem referência não prosseguir. Guardar também os grants anteriores do principal dedicado (`SHOW GRANTS` privado).
- No primário pinado, conferir todas as linhas do ledger contra os diretórios/checksums do artefato. Cada migration anterior deve ter exatamente uma aplicação concluída, sem falhas, duplicatas, reversões ou divergências pendentes de análise; nenhuma migration desconhecida. Só o journal pode estar pendente. Para a primeira aplicação, exigir **zero** objetos do nome e **zero** linhas do ledger para ele. Não fazer baseline de uma instalação não reconhecida.

```sql
SELECT migration_name, checksum, finished_at, rolled_back_at
  FROM _prisma_migrations ORDER BY migration_name, started_at;
SELECT TABLE_NAME, TABLE_TYPE FROM information_schema.TABLES
 WHERE BINARY TABLE_SCHEMA = BINARY DATABASE()
   AND BINARY TABLE_NAME = BINARY 'NewsletterRetentionLargeJournal';
```

### 2. Aplicar, verificar, só então registrar

1. O DBA envia somente os bytes de `"$file"` ao cliente MySQL autenticado no primário/schema aprovados, precedidos na **mesma conexão** pela guarda de identidade ([DBA §3](install-database.md)). Modo batch sem `--force`/reconexão automática; limitar espera por metadata lock na sessão e abortar em contenção. Não usar `db push`, `migrate deploy`, `CREATE IF NOT EXISTS`, nem o workflow de inicialização para esta etapa. Registrar ACK: DDL MySQL tem commit próprio; retorno local ambíguo não autoriza repetir.
2. Em **conexão DBA nova**, conferir nome/case, `BASE TABLE` InnoDB e comparar `SHOW CREATE TABLE` completo com a referência do passo 1: todas as colunas, ordem, tipos/precisão, defaults, nulabilidade, charset/collations, PK, UNIQUE da reserva, expressões e enforcement de todos os CHECKs, índices/opções. Não basta `DESCRIBE`, o modelo Prisma ou o nome da constraint. Exigir zero triggers em `information_schema.TRIGGERS` para o schema/tabela e zero linhas no journal recém-criado (`SELECT COUNT(*)`, nunca `bodyJson`). Reler o ledger; o journal **ainda não** deve ter entrada. Se qualquer comparação falhar, bloquear a promoção; não marcar como aplicada.
3. Somente após o ACK e todas as provas, **no checkout de migração aprovado da aplicação**, com `prisma.config.ts`, schema, diretório de migrations e dependências do mesmo commit, executar o CLI local travado contra o mesmo primário pela rota privada aprovada (não o pacote reduzido do timer). `resolve --applied` registra o DDL já verificado; não o executa. Não inserir/editar linhas em `_prisma_migrations` manualmente.

```bash
./node_modules/.bin/prisma migrate resolve --applied 20261209120000_add_newsletter_retention_large_journal || exit 1
./node_modules/.bin/prisma migrate status || exit 1
```

4. Da conexão DBA independente, repetir as consultas do passo 1 e a comparação de schema. Exigir exatamente uma linha do nome exato, `checksum` igual ao SHA-256 acima, `finished_at IS NOT NULL`, `rolled_back_at IS NULL`, demais linhas inalteradas; nenhuma pendência no `migrate status`. Não inferir que DDL ocorreu de `applied_steps_count` (uma resolução manual não executou as instruções). Guardar recibo privado de schema, ledger e status. Somente então liberar **uma promoção de aplicação separadamente aprovada**, do mesmo artefato: seu `migrate deploy` deve pular a migration já registrada. Acompanhar ausência de migrations aplicadas no startup e reler ledger/schema; não repetir o deploy para corrigir drift. Isto não libera PR2 nem execução sobre campanhas.

### 3. Conceder ou retirar só o delta

Após o aceite do DDL, autorização DBA separada. Para conta **nova**, seguir [DBA §§1–7](install-database.md). Para o principal **existente** exigir o nome/host e a posse aprovados, ausência de roles (inclusive mandatory), e a lista anterior inteira: `USAGE`, quatro SELECT/DELETE de campanha, SELECT de órfã e SELECT só de `SystemMails(id,messageId)`, sem delegação. Não recriar a conta. No schema verificado (substituir literalmente `PROXY_SCHEMA`, nunca `*`):

```sql
GRANT SELECT, INSERT, UPDATE ON `PROXY_SCHEMA`.`NewsletterRetentionLargeJournal` TO 'newsletter_retention'@'127.0.0.1';
SHOW GRANTS FOR 'newsletter_retention'@'127.0.0.1';
```

Em conexão nova, comparar o conjunto **inteiro** com [as sete concessões exatas](mysql-user.sql) mais USAGE. SELECT lê o plano/recibos; INSERT sela a reserva e as partes (ou a reserva permanente da campanha pequena); UPDATE registra o recibo da parte e as transições condicionais do cabeçalho. **Nunca DELETE no journal**, nem privilégio de schema, DDL, `_prisma_migrations`, grant option ou role. Não usar writes como sondas em produção. Para retirada autorizada, sem consumidor nem transação em voo, verificar o estado pós-grant e a propriedade do delta; executar somente:

```sql
REVOKE SELECT, INSERT, UPDATE ON `PROXY_SCHEMA`.`NewsletterRetentionLargeJournal` FROM 'newsletter_retention'@'127.0.0.1';
SHOW GRANTS FOR 'newsletter_retention'@'127.0.0.1';
```

Reler em conexão nova: igualdade exata aos seis grants anteriores mais USAGE. Preservar conta, schema, planos e recibos; não fazer `REVOKE ALL` nem `DROP USER` para desfazer o delta.

### Drift, interrupção e rollback

| Estado observado sob exclusividade | Ação |
|---|---|
| Objeto e entrada ausentes, envio anterior incerto | Não reexecutar. Estabelecer término da tentativa anterior e reconciliar ACKs antes de outra janela. |
| Tabela presente, ledger ausente | No intervalo esperado do passo 2, só resolver após prova de autoria/ACK e schema exato. Fora dessa sequência ou com ACK incerto, parar e reconciliar; não adotar tabela preexistente. |
| Entrada presente mas tabela ausente/incompatível, checksum divergente, linha falha/revertida/duplicada, ou resolve sem ACK | Bloquear startup; verificar alvo, artefato, schema e histórico por leitura independente. Não repetir DDL/resolve, alterar migration já distribuída, falsificar ledger ou apagar reserva. Correção somente com plano DBA revisado. |
| Ambos exatos e aplicação já verificada no ledger | Não reaplicar DDL nem resolve. Confirmar status e grants exatos. |

Rollback da aplicação: verificar compatibilidade da imagem anterior, bloquear todo consumidor que possa ignorar reservas (inclusive o executor anterior de campanha inteira), reconciliar partes em voo/commit incerto. **Deixar tabela e ledger intactos**, mesmo vazios. `DROP`/`TRUNCATE` ou apagar linhas do journal perde recibos e libera campanhas parcialmente processadas; voltar código não restaura linhas de campanha já excluídas. Reversão física, se indispensável, é outra mudança: backup restaurável, reconciliação de reservas e histórico, análise de consumidores e plano específico de migração/recuperação, nunca `resolve --rolled-back` sobre migration concluída.

### Critérios para PR2 (não implementados por este roteiro)

- Na conexão de escrita que executa cada parte, **antes de qualquer leitura com trava/DML**, definir e reler `@@SESSION.innodb_lock_wait_timeout` positivo e **menor que 7 segundos** (por exemplo, 3 s); não `SET GLOBAL`. Esse limite é de row locks; avaliar separadamente `@@SESSION.lock_wait_timeout` para metadata locks e o orçamento total da transação. Timeout do cliente/Prisma não limita a espera do servidor nem prova rollback. Em pool não deixar a configuração escapar para outros consumidores. Ensaiar contenção, rollback e reconciliação sem retry cego.
- Para chaves seladas, preferir `IN` limitado com **um bind por chave** (sem interpolação de valores). `JSON_TABLE` introduz tipos/charset/collation, truncamento e coerções que podem mudar a igualdade ou o plano de índice. Só adotar com paridade de tipos/collations demonstrada no MySQL alvo, `EXPLAIN` e casos adversariais. Mesmo `IN` segue a collation da coluna: usar a busca indexada para candidatos e **comparar chaves, donos e conjunto completos pelos bytes UTF-8 no JS** (`Buffer.compare`/`equals`), nunca `localeCompare`, normalização ou igualdade do SQL como prova. Rejeitar aliases por caixa/acento/espaço e divergência de cardinalidade antes da mutação; vincular o DML à identidade conferida na mesma transação.
