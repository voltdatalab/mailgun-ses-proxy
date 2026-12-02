# Rotina do N02 — proposta, não instalar por meio deste PR

Não há migration ou integração com o bootstrap do proxy. O timer só tem efeito se instalado e habilitado separadamente. A política inicial é **simular**. Uma simulação não envia DELETE, não altera os bancos nem recebe mensagens SQS; grava manifesto/controles privados locais e envia o relatório agregado. `apply` precisa de autorização operacional separada.

## Pré-requisitos para uma futura liberação

- Checkout imutável aprovado, dependências do lock e Prisma gerado em `/opt/nucleo-retention/release`; Node 22+ e Bun revisados em `/opt/nucleo-retention/bin`. Sem deploy/restart da aplicação.
- O controlador vincula automaticamente `/run/netns/nucleo-retention-proxy` à única tarefa MySQL verificada, a cada ativação, e remove o vínculo ao terminar. Não montar à mão. O worker executa como `nuclia`. Plano de instalação e reversão: [INSTALL.md](INSTALL.md). A rotina não publica nem usa a porta de host do MySQL. A publicação existente para o app no N01 só é aceita nas condições de [rede do DBA, §1](install-database.md). O programa só usa `newsletter_retention@127.0.0.1:3306`. Não usar root nem a senha da aplicação como fallback. Confirmar acesso SSH à rota Ghost já aprovada, host key fixa e saída HTTPS para AWS e Telegram a partir desse namespace.
- Provisionamento MySQL **separado** pelo [§6 do procedimento DBA](install-database.md#criar-conta), após as verificações dos §§1–5. `mysql-user.sql` é somente o template revisado. O helper gera a senha no N02 e a grava diretamente em `/etc/nucleo-retention/secrets/proxy-password`; o token do bot fica em arquivo separado `telegram-token`. Diretório 0700, arquivos 0600 root, nunca argv/checkout/tópico. Systemd expõe cópias somente leitura via `LoadCredential=` para a unidade. Conferir `SHOW GRANTS`, testar a conta e prever rotação. Não há procedimento armazenado ou exclusão de órfãs: presença de órfã **ou vínculo transacional** barra a campanha.
- `pins.env` (administrador, não gravável pelo serviço): `NUCLEO_SITE_ID`, `NUCLEO_PROXY_DATABASE_NAME`, `NUCLEO_PROXY_SERVER_UUID`, `NUCLEO_GHOST_DATABASE_NAME`, `NUCLEO_GHOST_SERVER_UUID`, `AWS_REGION`, `NEWSLETTER_QUEUE`, `NEWSLETTER_NOTIFICATION_QUEUE`, `TRANSACTIONAL_NOTIFICATION_QUEUE`. Usar as três URLs regionais reais e um perfil/role AWS dedicado limitado a `sqs:GetQueueAttributes` nas seis filas; não reutilizar credenciais da aplicação. Configurar `RETENTION_LIMIT=10` e `RETENTION_MODE=simulate`. Sem tokens ou senhas nesse arquivo.

## Primeira simulação, só após provisionamento autorizado

No MySQL com `caching_sha2_password`, provisionar **a chave pública RSA do servidor de autenticação** em `/etc/nucleo-retention/proxy-rsa-public.pem`, a partir de fonte DBA independente. Não é a chave privada nem um segredo; manter íntegra e não gravável pelo serviço. Permite a primeira autenticação e o login após perda do cache sem aceitar chave fornecida por endpoint não validado. Não muda nenhum grant.

```sh
systemctl start nucleo-retention@simulation.service
journalctl -u 'nucleo-retention-worker@*-simulation.service' -n 50 --no-pager
```

Essa instância força simulação mesmo que a configuração da instância noturna mude. Não habilita o timer. No mesmo ambiente protegido, a alternativa em duas fases é `node scripts/retention-routine.mjs discover onda-01.json` e `node scripts/retention-routine.mjs simulate onda-01.json`. O destino é `/var/lib/nucleo-retention/manifests/`; arquivos 0600, não substituídos, validade 24 h. A precedência é sempre menores primeiro; a descoberta examina uma janela limitada e reporta `deferred`. Campanhas bloqueadas repetidamente no início devem ser revisadas, nunca forçadas. O teto do executor de 20 mil linhas por tabela/campanha continua em vigor.

Duas simulações e revisão dos recibos, depois onda manual de até três campanhas de um manifesto aprovado (`RETENTION_LIMIT=3`, verifique as três primeiras). Só depois, e mediante nova aprovação, habilitar a execução diária às 04:00 UTC em apply. O limite controla tentativas (inclusive pulos), não só commits. O máximo processável também depende do número de candidatas examinadas. Despacho de uma campanha por vez. Resultado de commit incerto, pós-leitura inconclusiva ou falha de entrega após apply exigem reconciliação; não repetir automaticamente.

Para **pausar**, criar `/var/lib/nucleo-retention/PAUSE` no diretório privado da unidade; o processo não interrompe uma transação em voo. Para pausar as próximas ativações, parar o timer. Não remover `RUNNING`, `BATCH` ou `PAUSE` após queda sem confirmar ausência de dono e reconciliar o último escopo; um retrato remanescente é privado. Relatório de agregados e recibos no tópico indicado no inventário privado aprovado, sem destinatários. Se o envio falhar, consultar o journal privado antes de qualquer nova ação.

Fora deste PR: tratar o npm audit e a descoberta de biblioteca da fixture legada em tarefa separada. Não são dispensadas falhas novas na prova de permissões mínimas ou nas novas etapas de teste.
