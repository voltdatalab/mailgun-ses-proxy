# Publicar somente o código da retenção no N02

**Resultado:** `/opt/nucleo-retention/release` aponta para `releases/<SHA completo>`; `/opt/nucleo-retention/bin` aponta para `release/runtime`. Uma troca atômica seleciona código, dependências e os dois executáveis juntos. Não instala unidades, não inicia o proxy, não executa migração, descoberta, simulação nem `apply`. Manter timer parado e nenhuma instância ou manutenção concorrente, inclusive no rollback. Não tocar em estado, credenciais ou bancos.

## 1. Aprovar a origem e preparar insumos públicos — revisor + construtor

**Preparação da fase 2A.** Claude Code (T3) é o construtor. Usa a VM descartável do UTM no Mac de Felippe: Ubuntu 22.04.5 amd64 emulada, glibc 2.35, OpenSSL 3.0.2; usuário `builder` sem sudo, sem credenciais e sem `ssh-agent`. Só a obtenção dos insumos públicos usa rede; retirar o acesso externo antes da geração e mantê-lo desligado até o fim. O N02 não acessa essa VM. Felippe designa o revisor: agente de **outro provedor**, em VM separada e compatível, sem reutilizar a árvore nem o cache de T3. O Mac de Felippe é a estação de transferência; a aprovação do build não autoriza a promoção.

O revisor registra **fora do Git**, após a revisão final e CI, o repositório, o SHA completo do **commit que contém a versão aprovada**, plataforma, pins abaixo e identidade do construtor. Não se inscreve o SHA do próprio commit neste arquivo; merge, rebase ou qualquer edição produz outro candidato a revisar. Não usar `HEAD`, branch, tag, `refs/pull/*/head` ou SHA curto como autorização. O segundo controle, depois do build, associa o SHA-256 do pacote exato ao mesmo registro de aprovação. Sem os dois valores independentes, não publicar.

Usar uma VM descartável, sem dados, credenciais, socket de contêiner, mounts, agente SSH, perfis de nuvem ou acesso à produção. Mesmo Linux **x86_64 glibc, família Debian, OpenSSL 3** do alvo; em plataforma diferente, parar e aprovar outro conjunto. Bash, Git, GNU tar/coreutils, curl, unzip, Python 3 e util-linux. Todos os passos desta e da próxima seção rodam como **UID dedicado não root**, nunca como `nuclia` do serviço; nem `sudo npm`, nem instalador `curl | sh`. Iniciar em shell limpa (`env -i HOME="$HOME" PATH=/usr/bin:/bin /bin/bash --noprofile --norc`) nessa VM. Blocos consecutivos na mesma sessão.

```bash
set -euo pipefail; umask 077
[[ $(id -u) != 0 && $(uname -m) == x86_64 ]]
read -r -p 'SHA completo do registro aprovado: ' SHA
[[ $SHA =~ ^[0-9a-f]{40}$ ]]
W=$(mktemp -d); export W SHA; cd "$W"
mkdir home src warm cache tools; export HOME="$W/home" GIT_CONFIG_NOSYSTEM=1
git init -q repo
git -C repo fetch --no-tags --depth=1 https://github.com/voltdatalab/mailgun-ses-proxy.git "$SHA"
[[ $(git -C repo rev-parse 'FETCH_HEAD^{commit}') == "$SHA" ]]
# Só insumos versionados; não copiar uma árvore de trabalho, .env*, dist ou node_modules.
git -C repo archive "$SHA" -- package.json package-lock.json bun.lock vendor prisma prisma.config.ts tsconfig.json ops/retention scripts service lib | tar -xf - -C src
for f in package-lock.json bun.lock; do git -C repo show "$SHA:$f" | cmp - "src/$f"; done
curl -fLsS --proto '=https' -o node.tar.xz https://nodejs.org/dist/v22.23.2/node-v22.23.2-linux-x64.tar.xz
curl -fLsS --proto '=https' -o bun.zip https://github.com/oven-sh/bun/releases/download/bun-v1.3.6/bun-linux-x64-baseline.zip
printf '%s  %s\n' d60acfe00a2932254bb0ad20e01b0d74397a0875595de719654b214f4b03f307 node.tar.xz 1954abee08900de610a8b4692f5fffa6c6b15d8afde7d1de4d3f88cfc60e7d5f bun.zip | sha256sum -c -
tar -xJf node.tar.xz --strip-components=1 -C tools
unzip -p bun.zip bun-linux-x64-baseline/bun > tools/bin/bun; chmod 0755 tools/bin/bun
export PATH="$W/tools/bin:/usr/bin:/bin"
[[ $(node --version) == v22.23.2 && $(bun --version) == 1.3.6 ]]
```

**Como conferir os pins independentemente:** o revisor compara com o [manifesto Node v22.23.2](https://nodejs.org/dist/v22.23.2/SHASUMS256.txt) (também disponível [assinado](https://nodejs.org/dist/v22.23.2/SHASUMS256.txt.asc)), e o `digest` do asset `bun-linux-x64-baseline.zip` na [API do publicador oven-sh, bun-v1.3.6](https://api.github.com/repos/oven-sh/bun/releases/tags/bun-v1.3.6) e nos [SHASUMS da release Bun](https://github.com/oven-sh/bun/releases/download/bun-v1.3.6/SHASUMS256.txt). São hashes dos **arquivos distribuídos**. Os hashes dos binários internos, conferidos novamente no N02 abaixo, são diferentes. Não usar um hash calculado do download local como valor esperado, nem apenas `--version`.

Ainda com rede **pública** no construtor, aquecer somente o cache npm, sem scripts de instalação, em diretório separado. O engine Prisma corresponde ao commit em `@prisma/engines-version` do lock; o digest comprimido vem do arquivo `schema-engine.gz.sha256` do mesmo diretório do distribuidor. Mudança de engine/lock exige nova revisão.

```bash
cd "$W"; cp -R src/{package.json,package-lock.json,vendor} warm/
(cd warm && npm ci --cache "$W/cache" --ignore-scripts --no-audit --no-fund)
ENGINE=0edf323efd1d98336f3f0a68684b56f689b900d3
[[ $(node -p "require('./warm/node_modules/@prisma/engines-version').enginesVersion") == "$ENGINE" ]]
curl -fLsS --proto '=https' -o engine.gz "https://binaries.prisma.sh/all_commits/$ENGINE/debian-openssl-3.0.x/schema-engine.gz"
printf '%s  engine.gz\n' b7210b525a6e592c0d5db7e7d48edbc0f334e14e212af7af11c0d4a8de755a31 | sha256sum -c -
gzip -dc engine.gz > tools/schema-engine; chmod 0755 tools/schema-engine
```

## 2. Gerar e testar sem rede — construtor, ainda sem privilégios

O namespace de rede é novo, sem interface externa. `--map-current-user` preserva UID não zero; se o host bloquear user namespaces, usar VM sem adaptador de rede e o mesmo UID não privilegiado, **não** executar o build como root. Não montar segredos nem mesmo somente leitura. `DATABASE_URL` abaixo é fictícia, usada só para carregar `prisma.config.ts`. O controlador usa os fontes e o cliente gerado; não precisa do build de Next, do servidor, de `bun install`, de `npx` nem de migrations. `npm ci` usa `package-lock.json` (incluindo `vendor/braces`); `bun.lock` acompanha o commit, não há uma segunda resolução.

```bash
unshare --map-current-user --net -- env -i W="$W" SHA="$SHA" HOME="$W/home" PATH="$PATH" LANG=C /bin/bash --noprofile --norc -seu -o pipefail <<'BUILD'
[[ $(id -u) != 0 ]]; cd "$W/src"
npm ci --offline --cache "$W/cache" --ignore-scripts --no-audit --no-fund
DATABASE_URL=mysql://127.0.0.1:1/build_only PRISMA_SCHEMA_ENGINE_BINARY="$W/tools/schema-engine" CHECKPOINT_DISABLE=1 \
  node node_modules/prisma/build/index.js generate --schema prisma/schema.prisma
test -s lib/generated/index.js; diff -b prisma/schema.prisma lib/generated/schema.prisma  # Prisma realinha colunas
node scripts/retention-routine.mjs --help
bun -e "import {PrismaClient} from './lib/generated/index.js'; import {PrismaMariaDb} from '@prisma/adapter-mariadb'; if(typeof PrismaClient !== 'function' || typeof PrismaMariaDb !== 'function') process.exit(1)"
mkdir runtime; install -m 0755 "$W/tools/bin/"{node,bun} runtime/
printf '%s\n' "$SHA" > SOURCE_COMMIT
# Materializar apenas links internos válidos (ex.: .bin e vendor/braces).
python3 -I - <<'PY'
from pathlib import Path
root = Path.cwd()
for p in root.rglob('*'):
    if p.is_symlink(): p.resolve(strict=True).relative_to(root)
PY
tar --dereference --hard-dereference --exclude='node_modules/.cache' -czf "$W/$SHA.tar.gz" \
  SOURCE_COMMIT runtime package.json package-lock.json bun.lock tsconfig.json prisma vendor lib service scripts ops/retention node_modules
BUILD
sha256sum "$W/$SHA.tar.gz"
```

**Saída do construtor.** Só depois de fechar o pacote e calcular seu SHA-256, anexar à VM ainda sem rede um disco virtual de transporte vazio. Copiar para ele somente o arquivo compactado, desmontar e desanexar o disco da VM. Felippe abre o disco somente para leitura no Mac, confere o hash e entrega uma cópia do arquivo ao revisor. Não compartilhar pasta do Mac com a VM, religar a rede nem transferir a imagem da VM ou credenciais.

**Revisão independente.** O revisor obtém o mesmo SHA e os insumos por conta própria e refaz os passos 1–2 em sua VM sem privilégios, incluindo a geração sem rede. Preserva o pacote que reconstruiu **separado** do candidato recebido, sem sobrescrever nenhum dos dois. No bloco abaixo, `A` deve apontar para o pacote real de T3, não para o reconstruído. O revisor confere a procedência, os pins dos insumos e a lista de membros (`tar -tzf "$A"`); compara os fontes efetivamente embarcados com os blobs do Git, inclusive os auxiliares privilegiados. Não executa conteúdo do candidato nem confia apenas em `SOURCE_COMMIT`:

```bash
set -euo pipefail; cd "$W"; A="$W/recebido/$SHA.tar.gz"  # cópia real de T3, não $W/$SHA.tar.gz reconstruído
# Processar todo o pacote uma vez, não extrair nem executar código do remetente.
/usr/bin/python3 -I - "$A" "$SHA" <<'PY'
import hashlib, pathlib, subprocess, sys, tarfile
scope = 'package.json package-lock.json bun.lock tsconfig.json prisma vendor lib service scripts ops/retention'.split()
rows = subprocess.check_output(['git','-C','repo','ls-tree','-rz',sys.argv[2],'--',*scope])
blobs = {}
for row in rows.rstrip(b'\0').split(b'\0'):
    h, n = row.split(b'\t',1); mode, typ, oid = h.split()
    if mode not in (b'100644',b'100755') or typ != b'blob': sys.exit('modo inesperado no Git')
    blobs[n.decode()] = oid.decode()
seen = set()
with tarfile.open(sys.argv[1], 'r:gz') as t:
    for m in t:
        n = m.name
        if m.isdir(): continue
        if not m.isreg() or n in seen: sys.exit('entrada inválida');
        seen.add(n)
        if n in blobs:
            data = t.extractfile(m).read(); oid = hashlib.sha1(b'blob '+str(len(data)).encode()+b'\0'+data).hexdigest()
            if oid != blobs.pop(n): sys.exit('blob diverge: '+n)
        elif not (n in ('SOURCE_COMMIT','runtime/node','runtime/bun') or n.startswith(('node_modules/','lib/generated/'))):
            sys.exit('arquivo extra: '+n)
if blobs: sys.exit('faltam arquivos versionados')
PY
sha256sum "$A"
```

**Conferência adicional obrigatória, a cargo do revisor:**

1. Ler **os dois pacotes** sem executar seus membros. Para cada pacote, produzir um manifesto de `node_modules` e outro de `lib/generated`, sobre os arquivos regulares **como embarcados**, não sobre o diretório de trabalho. Exigir ambas as árvores presentes; rejeitar caminhos ambíguos, duplicados ou tipos inesperados antes de indexar os arquivos.
2. Cada entrada contém o caminho relativo à raiz do pacote e o SHA-256 dos bytes integrais do arquivo. Usar a mesma codificação inequívoca nos dois lados (por exemplo, pares em JSON) e ordenar por caminho em ordem de bytes, sem depender da localidade. Comparar as listas completas de cada árvore. Arquivo extra, ausente, duplicado ou com conteúdo diferente **bloqueia a aprovação**. Não excluir diferenças para obter igualdade.
3. Só se os fontes e os dois manifestos coincidirem, o revisor envia a Felippe, em canal autenticado separado da entrega, o resultado e o par **SHA completo do commit + SHA-256 do pacote real de T3 que conferiu**. Felippe aprova esse par no Telegram; Hermes recebe o mesmo par para conferir a cópia no N02. Não aprovar o hash do pacote reconstruído em seu lugar. A comparação por arquivo não depende de datas, donos ou ordem dos membros no tar; não se exige que os dois arquivos compactados tenham o mesmo hash.

### Aceite adicional do piloto (somente se solicitado)

Para a rota `piloto`, o revisor também compara a lista completa de caminhos, tipos e bits de execução efetivos do candidato aos do pacote reconstruído. Não aceitar `PILOT_BUILD.json` do construtor, links, membros especiais, caminhos ambíguos, extras nem modos divergentes. Comparar `runtime/{node,bun}` com os binários internos das distribuições verificadas (§1) **por bytes**, além das versões na VM do revisor. Depois do aceite do pacote real `$A`, **na VM do revisor**, produzir o registro externo a partir dos blobs Git aprovados, não de arquivos extraídos do candidato:

```bash
set -euo pipefail; cd "$W"; PKG=$(sha256sum -- "$A"); PKG=${PKG%% *}
# O escopo de archive, tar e ls-tree nos §§1–2 já inclui scripts/, service/, prisma/ e ops/retention/ inteiros.
# Falta no próprio commit não apareceria como “blob faltante” no comparador genérico. Exigir o perfil manual.
manual=(ops/retention/{nucleo-retention-netns.py,nucleo-retention@.service,nucleo-retention-worker@.service,nucleo-retention.timer}
        ops/retention/nucleo-retention-pilot-{resume,inspect,record}@.service
        ops/retention/{pilot-7b.patch,render-pilot-7b.py,install-activation.md,stage-pilot-release.py,mysql-user.sql}
        scripts/retention-pilot-{resume.ts,seal.ts,typescript.mjs,preseal.ts,manifest.ts,inputs.mjs,live.mjs,resume-lock.mjs,dispatch.mjs}
        scripts/{retention-large-pilot-worker.ts,retention-routine.mjs,newsletter-retention-ghost-snapshot.mjs}
        service/newsletter-retention-{large-proof.ts,large-plan.ts,large-journal.ts,large-residual.ts,large-executor.ts,ghost-snapshot.ts,ghost-state.mjs}
        prisma/schema.prisma prisma/migrations/20261209120000_add_newsletter_retention_large_journal/migration.sql)
for f in "${manual[@]}"; do
  # pipefail obrigatório: blob ausente não pode virar o hash dos bytes vazios.
  digest=$(git -C repo cat-file blob "$SHA:$f" | sha256sum); printf '%s  %s\n' "${digest%% *}" "$f"
done
/usr/bin/python3 -I - "$SHA" "$PKG" <<'PY'
import hashlib, json, pathlib, subprocess, sys
commit, artifact = sys.argv[1:]
def blob(name): return subprocess.check_output(['git','-C','repo','show',commit+':'+name])
def sha(b): return hashlib.sha256(b).hexdigest()
pkg = blob('package.json')
a = dict(decision='accept-pilot-release-v1',sourceCommit=commit,artifactSha256=artifact,
         applicationVersion=json.loads(pkg)['version'],packageJsonSha256=sha(pkg),
         pilotReaderSha256=sha(blob('scripts/retention-pilot-inputs.mjs')))
with pathlib.Path(commit+'.aceite').open('xb') as f: f.write((json.dumps(a,separators=(',',':'))+'\n').encode())
with pathlib.Path('stage-pilot-release.py').open('xb') as f: f.write(blob('ops/retention/stage-pilot-release.py'))
PY
sha256sum -- "$SHA.aceite" stage-pilot-release.py
```

Guardar a lista de hashes dos blobs no dossiê privado de [promoção das unidades manuais](install-units.md#unidades-manuais-do-piloto). Ela complementa, não substitui, a comparação anterior de **todo o pacote real** com o Git e os manifestos reconstruídos. Nenhum `*.json` de autorização de campanha, senha ou recibo de execução é insumo de build.

Registrar em canal autenticado o **commit, hash do pacote, hash dos bytes do aceite e hash do auxiliar administrativo**. Felippe aprova os quatro valores para a promoção do piloto; um hash fornecido só pelo uploader não autoriza nada. O hash do aceite inclui o LF. Transferir `$SHA.aceite` junto ao pacote para `/var/spool/retention-upload/$SHA.aceite`. Entregar o blob revisado `stage-pilot-release.py` **separadamente por canal administrativo** como `/root/retention-promotion/stage-pilot-release.py` (root:root `0444`, diretório físico root:root `0700`, sem ACL). Não carregar nem instalar o auxiliar a partir do tar, checkout do construtor ou release corrente. A rota legada não usa esses dois arquivos.

Não copiar cache, HOME, `.git` ou arquivos de ambiente. Falhou resolução offline, geração, import ou aprovação: descartar a VM sem promover nada. Entregar o pacote pelo canal de artefatos autorizado como **arquivo**, não como checkout compartilhado. Convenção abaixo: conta de transferência não privilegiada `retention-upload` no N02, pacote em `/var/spool/retention-upload/<SHA>.tar.gz`; a conta não é o construtor, root nem o serviço. Provisionar o canal/conta separadamente se ausente. No **Mac de Felippe**, após comparar o hash do arquivo recebido com o registro aprovado, usar o alias administrativo aprovado `N02` com host key já fixada por canal independente:

```bash
set -euo pipefail
[[ $SHA =~ ^[0-9a-f]{40}$ && $PKG =~ ^[0-9a-f]{64}$ ]]
printf '%s  %s\n' "$PKG" "$SHA.tar.gz" | sha256sum -c -
scp -o StrictHostKeyChecking=yes -o BatchMode=yes -o ForwardAgent=no -- "$SHA.tar.gz" "retention-upload@N02:/var/spool/retention-upload/$SHA.tar.gz"
```

Somente para `piloto`, no Mac, conferir `printf '%s  %s\n' "$ACCEPT_SHA" "$SHA.aceite" | sha256sum -c -` com o pin aprovado e transferir com `scp -o StrictHostKeyChecking=yes -o BatchMode=yes -o ForwardAgent=no -- "$SHA.aceite" "retention-upload@N02:/var/spool/retention-upload/$SHA.aceite"`.

O upload não publica a release; a cópia privada no destino será verificada de novo.

## 3. Selar no N02 e trocar o apontador — administrador

A partir daqui, comandos **futuros**, em Bash administrativo limpo, a partir de `/`, somente com autorização de instalação. Na publicação, root só verifica e instala arquivos; não importa código do projeto, não roda npm, Bun, Prisma ou build. Requisitos administrativos locais: `getfacl` (pacote `acl`), `runuser`, `flock`, Python 3 e GNU coreutils/findutils. Usar volume local administrado por root, sem ACL padrão nem montagens controladas por usuários. O código anterior permanece para rollback. Não adotar uma instalação legada em diretório gravável: parar e investigar; não “corrigir” a confiança apenas com `chown -R`.

```bash
set -euo pipefail; umask 077; cd /; export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[[ $(id -u) == 0 ]]; read -r -p 'SHA de commit aprovado: ' SHA
read -r -p 'SHA-256 do pacote no registro independente: ' PKG
[[ $SHA =~ ^[0-9a-f]{40}$ && $PKG =~ ^[0-9a-f]{64}$ ]]
B=/opt/nucleo-retention
read -r -p 'Rota aprovada [legada] ou piloto: ' ROTA; ROTA=${ROTA:-legada}
[[ $ROTA == legada || $ROTA == piloto ]]
safe_dir() { [[ -d $1 && ! -L $1 && $(stat -c %u "$1") == 0 ]] && (( (8#$(stat -c %a "$1") & 8#022) == 0 )); }
for d in / /opt; do safe_dir "$d"; done
for d in "$B" "$B/releases"; do
  if [[ ! -e $d && ! -L $d ]]; then mkdir -m 0755 "$d"; fi; safe_dir "$d"
done
exec 9<"$B"; flock -nx 9   # manter o descritor até concluir; outros operadores usam a mesma trava
for d in / /opt "$B" "$B/releases"; do
  a=$(getfacl -cp -- "$d"); ! grep -Eq '^(default:|user:[^:]|group:[^:])' <<<"$a" || exit 1
done
F="$B/releases/$SHA"; [[ ! -e $F && ! -L $F ]]
prev=; if [[ -L $B/release ]]; then prev=$(readlink "$B/release"); [[ $prev =~ ^releases/[0-9a-f]{40}$ ]]; safe_dir "$B/$prev"; else [[ ! -e $B/release ]]; fi
if [[ -L $B/bin ]]; then [[ $(readlink "$B/bin") == release/runtime ]]; else [[ ! -e $B/bin && -z $prev ]]; fi
printf 'Anotar ANTES da troca no registro da janela: anterior=%s novo=%s\n' "${prev:-nenhum}" "$SHA"
read -r -p 'Repita o alvo anterior anotado (nenhum se primeira instalação): ' anotado; [[ $anotado == "${prev:-nenhum}" ]]
S=$(mktemp -d "$B/.publicacao.XXXXXXXX")
# O uploader só recebe o pipe, nunca FD gravável do inode privado nem FD da trava. pipefail obrigatório.
runuser -u retention-upload -- /bin/cat -- "/var/spool/retention-upload/$SHA.tar.gz" 9<&- | /bin/cat > "$S/pacote"
printf '%s  %s\n' "$PKG" "$S/pacote" | sha256sum -c -
```

Extrair **a cópia verificada**, não a origem mutável. A extração abaixo só cria diretórios e arquivos regulares novos: não segue nem restaura links, UID do produtor, ACL, capabilities, setuid, dispositivos ou permissões fornecidas pelo arquivo. Nenhum login não privilegiado consegue atravessar o staging em uso.

**Ponto de promoção do piloto:** somente na rota explícita `piloto`, com o registro adicional do §2, conferir o auxiliar externo e produzir o recibo **neste staging novo**, antes de selar diretórios ou selecionar a release. Nunca acrescentar o recibo a uma release já instalada. Qualquer falha: parar, sem fallback para `legada` e sem reutilizar o staging. `BUILD_SHA` é o hash do recibo final, não o hash do aceite. Ele será o `buildSha256` de NIGHT, não uma autorização de execução.

```bash
if [[ $ROTA == piloto ]]; then
  read -r -p 'SHA-256 do aceite externo aprovado: ' ACCEPT_SHA
  read -r -p 'SHA-256 do auxiliar no registro independente: ' HELPER_SHA
  [[ $ACCEPT_SHA =~ ^[0-9a-f]{64}$ && $HELPER_SHA =~ ^[0-9a-f]{64}$ ]]
  # A release futura também precisa ser legível pelo parser físico do NIGHT.
  (( (8#$(stat -c %a "$B/releases") & 8#7022) == 0 ))
  if [[ -L $B/bin ]]; then [[ $(stat -c '%u:%h' "$B/bin") == 0:1 ]]; fi
  D=/root/retention-promotion; H=$D/stage-pilot-release.py
  for d in /root "$D"; do
    safe_dir "$d"; a=$(getfacl -cp -- "$d"); ! grep -Eq '^(default:|user:[^:]|group:[^:])' <<<"$a" || exit 1
  done
  [[ $(stat -c '%u:%g:%a' "$D") == 0:0:700 && -f $H && ! -L $H && $(stat -c '%u:%g:%a:%h' "$H") == 0:0:444:1 ]]
  printf '%s  %s\n' "$HELPER_SHA" "$H" | sha256sum -c -
  runuser -u retention-upload -- /bin/cat -- "/var/spool/retention-upload/$SHA.aceite" 9<&- | /bin/cat > "$S/aceite"
  chmod 0400 "$S/pacote" "$S/aceite"
  BUILD_SHA=$(/usr/bin/python3 -I /root/retention-promotion/stage-pilot-release.py "$S" "$SHA" "$PKG" "$ACCEPT_SHA")
  [[ $BUILD_SHA =~ ^[0-9a-f]{64}$ ]]; printf '%s  %s\n' "$BUILD_SHA" "$S/tree/PILOT_BUILD.json" | sha256sum -c -
  rm -- "$S/aceite"
else
mkdir "$S/tree"
/usr/bin/python3 -I - "$S/pacote" "$S/tree" <<'PY'
import os, pathlib, shutil, sys, tarfile
base = pathlib.Path(sys.argv[2]); os.umask(0o022)
with tarfile.open(sys.argv[1], 'r:gz') as tar:
    seen = set()
    for m in tar:
        parts = m.name.split('/')
        if any(p in ('', '.', '..') for p in parts) or m.name in seen or parts[0] == 'PILOT_BUILD.json': sys.exit('caminho inválido')
        seen.add(m.name); out = base.joinpath(*parts)
        if m.isdir(): out.mkdir(mode=0o755, parents=True, exist_ok=True); continue
        if not m.isreg(): sys.exit('tipo proibido')
        out.parent.mkdir(mode=0o755, parents=True, exist_ok=True)
        with tar.extractfile(m) as src, out.open('xb') as dst: shutil.copyfileobj(src, dst)
        out.chmod(0o555 if m.mode & 0o111 else 0o444)
PY
fi
T=$S/tree; cmp "$T/SOURCE_COMMIT" <(printf '%s\n' "$SHA")
(cd "$T/runtime" && printf '%s  %s\n' 3517c2df0b2f8cd7f422b4b8450ef81c6889f08eb03e281d6de9079b15e6a327 node 0b915853a0dc2687ffbb0741b9bcaffcd1478ff02d6997ec1df667d850bc7481 bun | sha256sum -c -)
test -s "$T/lib/generated/index.js"; test -s "$T/scripts/retention-routine.mjs"
find "$T" -type d -exec chmod 0555 {} +
bad=$(find "$T" \( ! -user root -o ! -group root -o -perm /7022 -o \( ! -type d ! -type f \) \) -print -quit); [[ -z $bad ]]
/usr/bin/python3 -I -c 'import os,sys; os.rename(sys.argv[1], sys.argv[2])' "$T" "$F"  # sem fallback para cópia
[[ $(realpath -e "$F") == "$F" ]]
# Testes de carregamento como UID de serviço, HOME vazio, sem ambiente de produção.
check_as_service() { runuser -u nuclia -- /usr/bin/env -i HOME=/nonexistent PATH=/usr/bin:/bin LANG=C "$@" 9<&-; }
[[ $(check_as_service "$F/runtime/node" --version) == v22.23.2 ]]
[[ $(check_as_service "$F/runtime/bun" --version) == 1.3.6 ]]
check_as_service "$F/runtime/node" "$F/scripts/retention-routine.mjs" --help
if [[ ! -L $B/bin ]]; then ln -s release/runtime "$B/bin"; fi
ln -s "releases/$SHA" "$S/next"; mv -Tf "$S/next" "$B/release"
[[ $(realpath -e "$B/release") == "$F" && $(realpath -e "$B/bin/node") == "$F/runtime/node" && $(realpath -e "$B/bin/bun") == "$F/runtime/bun" ]]
namei -l "$B/release/ops/retention/run-unit.sh" "$B/bin/node" "$B/bin/bun"
printf 'commit=%s pacote=%s anterior=%s\n' "$SHA" "$PKG" "${prev:-nenhum}"
if [[ $ROTA == piloto ]]; then printf '%s  %s\n' "$BUILD_SHA" "$F/PILOT_BUILD.json" | sha256sum -c -; printf 'buildSha256=%s\n' "$BUILD_SHA"; fi
rm -- "$S/pacote"; rmdir -- "$S"; flock -u 9; exec 9<&-
```

**Fronteira de privilégio:** a unidade de retenção e os testes que importam o projeto usam o UID de serviço. Se houver auxiliar de inicialização privilegiado, verificar **antes** da habilitação: `namei -l` no entrypoint, interpretador e caminho real de **cada** import, `source`, executável e arquivo de configuração que controla código; todos os ancestrais e destinos devem ser de root, sem escrita não administrativa nem ACL que a conceda. Para código incluído nesta release, a verificação recursiva acima inclui `scripts`, `service`, `node_modules`, `lib/generated` e runtimes. Para `prepare-access.mjs`, isso inclui `scripts/retention-queue-refs.mjs` e o Node fixado; para `provision-db.py`, também `mysql-user.sql`; para o hook `nucleo-retention-netns.py`, o Python e seus módulos do sistema. Um hook copiado para outro diretório deve ser cópia root de bytes idênticos ao blob revisado, não link para HOME. Conferir `cmp -- <origem-selada> <cópia-instalada>` e `namei -l` também na cópia e nos binários externos. Por exemplo, somente inspeção, sem chamar os auxiliares:

```bash
namei -l /opt/nucleo-retention/bin/node /usr/bin/python3 \
  /opt/nucleo-retention/release/ops/retention/{prepare-access.mjs,provision-db.py,mysql-user.sql,nucleo-retention-netns.py} \
  /opt/nucleo-retention/release/scripts/retention-queue-refs.mjs
```

A unidade, drop-ins e arquivos externos têm de passar pelo mesmo controle; verificar também dependências do SO via gerenciador de pacotes confiável. Preferir auxiliar mínimo que não importe o projeto e abandone privilégio antes de carregar a aplicação. Usar caminhos absolutos, ambiente permitido explícito, sem `NODE_OPTIONS`, `NODE_PATH`, `BASH_ENV`, `LD_*`, busca de módulos em diretório gravável ou binário no HOME do serviço. Se não for possível demonstrar a cadeia inteira, **não iniciar como root**. Nem `ProtectSystem` nem o bit de execução substituem este controle.

## Desfazer — administrador, mesma janela sem execuções

Após falha **antes** da troca, manter o link antigo; um staging ou diretório selado não selecionado não está ativo. Examinar o caminho exato antes da limpeza; não sobrescrever uma release existente nem destravar o executor. Após a troca, usar o valor **anterior anotado**, não “a segunda pasta mais recente”. Em shell com `B` e `SHA` definidos como na publicação:

```bash
set -euo pipefail; exec 9<"$B"; flock -nx 9
[[ $SHA =~ ^[0-9a-f]{40}$ && $(readlink "$B/release") == "releases/$SHA" ]]
read -r -p 'Alvo anterior registrado (releases/<SHA> ou nenhum): ' old
if [[ $old == nenhum ]]; then
  [[ $(readlink "$B/bin") == release/runtime ]]; unlink "$B/release"; unlink "$B/bin"
  [[ ! -L $B/release && ! -L $B/bin ]]
else
  [[ $old =~ ^releases/[0-9a-f]{40}$ && $(realpath -e "$B/$old") == "$B/$old" ]]
  [[ $(<"$B/$old/SOURCE_COMMIT") == "${old#releases/}" ]]
  R=$(mktemp -d "$B/.rollback.XXXXXXXX"); ln -s "$old" "$R/next"; mv -Tf "$R/next" "$B/release"; rmdir "$R"
  [[ $(realpath -e "$B/bin/node") == "$B/$old/runtime/node" && $(readlink "$B/release") == "$old" ]]
fi
flock -u 9; exec 9<&-
```

Registrar o alvo observado. Se houve [promoção de unidades manuais](install-units.md#unidades-manuais-do-piloto), concluir e conferir primeiro sua reversão pelo inventário, sem trocar o apontador sob o helper instalado. A reversão só muda o código selecionado; não desfaz dados, relatórios ou trabalho em voo. Manter releases e recibos conforme a política de auditoria.
