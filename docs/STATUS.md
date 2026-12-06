# CoinBlink · estado para retomar

Documento de handoff: leia isto antes de abrir o repositório inteiro.
Atualizado em 2026-12-06 (WO-DEV-01 fase 1).

## Produção

- Worker `coinblink-production` · `https://coinblink-production.kayzendev.workers.dev`
- D1 `coinblink-cms` (`d47ec576-cec4-470e-966f-bc05b8cfcdc1`), migrações até `0020`
- `main` em `1cb13e1` (06/12/2026): Astro 7.4.12 (#473), Node 22.23.4 fixado em todos os workflows (#471 + #473), home alinhada ao Golden (#474), smoke de OAuth sem sessão owner (#475), bump de segurança minimatch 11.0.10 (#476)
- Publicação automática **ligada**: `M08_AUTO_PUBLISH=on`, 3/hora, locale `en`
- Provedor: DeepSeek (`deepseek-v4.1-flash`) com fallback automático para Workers AI — confirmado em código em 06/12: `src/modules/CB-M08/provider-config.mjs` escolhe um provedor por configuração (`M08_PROVIDER`), e `src/modules/CB-M08/article-draft.mjs` (`generateArticleDraft`, "An external provider is tried first; any failure falls back to Workers AI") tenta o DeepSeek primeiro e cai para Workers AI em qualquer falha, registrando o motivo (`fallback`)
- Fila social: `M07_IG_PER_DAY=10`, `M07_TIKTOK_PER_DAY=10`; OAuth e envio implementados (#467), apps Meta/TikTok ainda não criados — as quatro rotas `/api/oauth/{instagram,tiktok}/{start,callback}` respondem 503 até as credenciais existirem
- **X (Twitter) não publica:** só OAuth + cofre existem; não há `POST /2/tweets` em código e o X está fora da fila `SOCIAL_NETWORKS` (só `instagram`, `tiktok`). Post automático no X é a fase 2 da WO-DEV-01
- Higiene (06/12): `.tmp-ad-id.txt` e `.tmp-checkout-url.txt` removidos da raiz (#478) e `.tmp-*` coberto no `.gitignore`; `.env.example` na raiz com 41 variáveis, só nomes e placeholders (#479; o gate de escopo de PR precisou de uma exceção exata para `.env.example`, #480)

## Regras de produto já decididas

- `/news` mostra só os nossos artigos quando existe publicado; sem artigo, mantém o demo rotulado. A faixa de veículos saiu da página.

- Nenhuma notícia encaminha para o site da fonte; toda notícia abrível é publicada pelo CoinBlink.
- Artigos de IA levam o selo "published automatically · checked for citations, copying and numbers".
- Guardas: JSON, citação obrigatória, 8 palavras copiadas da manchete / 12 da página, número sem fonte.
- Migração aplicada fora do workflow **precisa** entrar em `d1_migrations` (ver memória do projeto).

## Pendências, em ordem

1. **#472 (M09 crawler + sitemap) — BLOQUEADO, não mergeado.** O App GitHub do Muse não tem a permissão `workflows`: `update-branch` e `merge` retornam 403 porque o PR altera `.github/workflows/cloudflare-production.yml` e esse arquivo mudou em `main` desde a base do PR (`42a09b9`). Desbloqueio: o owner clica em "Update branch" no PR #472 na interface do GitHub (o token do owner pode; o do App não) e o merge pode prosseguir — ou concede a permissão `workflows` à instalação do App. Sem isso o `noindex` global continua ativo (a correção existe só no PR).
2. **#437/#14**: apps Meta e TikTok. O código está no ar (OAuth + envio `POST /admin/social/send`); o Owner cria os apps apontando para `https://coinblink-production.kayzendev.workers.dev/api/oauth/{instagram,tiktok}/callback` e cola `META_APP_ID/SECRET` e `TIKTOK_CLIENT_KEY/SECRET` em `/admin/settings` (grupo Social). Para publicar vídeo o TikTok também precisa de `M07_TIKTOK_VIDEO_URL`; o Instagram usa `/brand/og-image.jpg` por padrão.
3. **Fase 2 da WO-DEV-01 — post automático no X** (módulo `POST /2/tweets`, X na fila `SOCIAL_NETWORKS`, disparo ao publicar). Depende do handle da conta do X e da decisão automático vs. manual do owner.
4. **#19**: Stripe live (decisão do Owner). O código só aceita chave `sk_test_`; ir ao vivo exige mudança de código + chaves live.
5. **#27**: mídia própria/vídeo (M17).
6. **Paginação de `/news`** — hoje lista só 12 artigos; os mais antigos somem da lista (seguem acessíveis por URL/sitemap/feed).
7. **Design**: S1 concluído (cards 9px→13px, radar em grid, painel de mercado colado ao conteúdo). Resta um S5 opcional para a home em telas largas. Sempre medir geometria antes de mexer.

## Armadilhas conhecidas

- `npm run build` = `astro build`; rodar `node_modules/astro/bin/astro.mjs build`.
- e2e local exige `PUBLIC_BUILD_ENV=production` (o `.env` define production).
- Workflow M01-M05 só dispara para caminhos listados; se o PR não tocar nenhum, o check obrigatório nunca reporta e o merge fica BLOCKED.
- Gitleaks barra linhas parecidas com `key: '...'`; reescrever o commit resolve.
- Nunca commitar capturas/scripts temporários (já aconteceu duas vezes).
- O App GitHub do Muse não tem permissão `workflows`: não consegue atualizar nem mergear PR que altere um workflow já alterado em `main` (ver #472 acima). PRs que só tocam workflow sem conflito com `main` mergeiam normalmente.
- O gate de escopo de PR (`scripts/pr-assurance.mjs`) trata qualquer arquivo `.env.*` como proibido, **exceto** `.env.example` (exceção exata, #480). Nunca commitar `.env` real ou `.env.local`/`.env.production`.
