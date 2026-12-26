# chorus

Diário de álbuns e curador pessoal. Lê o seu Spotify (mais ouvidos nos três
prazos, álbuns salvos, playlists, lançamentos e artistas relacionados), monta
um perfil de gosto (gêneros, décadas, artistas) e recomenda álbuns inteiros
com match % e o motivo real de cada um. Deck arrastável (quero ouvir / sem
interesse / já ouvi), fileiras, tópicos gerados do gosto, playlist "pra hoje"
salvável no Spotify de verdade, folha do álbum com faixas reais e prévia de
30s quando o Spotify libera, nota de 0,5 a 10 com resenha, favoritos,
retrospectiva e leitura do gosto.

Node sem dependências, igual ao ECO. O token do Spotify fica só no servidor
(sessão em cookie HttpOnly, OAuth PKCE sem Client Secret); o frontend nunca
vê token.

## Rodar local

```bash
cp .env.example .env   # ou crie o .env na mão (veja abaixo)
node server.js         # http://127.0.0.1:3000
```

`.env` (nunca commitar — já está no `.gitignore`):

```
SPOTIFY_CLIENT_ID=seu_client_id
SPOTIFY_REDIRECT_URI=http://127.0.0.1:3000/callback
```

Sem `SPOTIFY_CLIENT_ID` o site sobe mesmo assim: mostra a tela de entrada
com o aviso de configuração pendente e o diário local funcionando. Nada de
recomendação inventada.

## Diário e conta (Supabase)

Diário, quero ouvir, descartados e perfil de gosto moram nas tabelas
`chorus_diary`, `chorus_want`, `chorus_dismissed` e `chorus_profile` do
mesmo projeto Supabase do CENA (schema em `supabase-setup.sql`, RLS por
conta). Login por e-mail/senha via Supabase Auth — a mesma conta do CENA
funciona. Sem conta, tudo fica no aparelho (localStorage) e sincroniza
quando entrar. A chave no frontend é a publicável (pública por design,
protegida pela RLS).

## Publicar (passo a passo)

1. **Repositório**: criar o repo vazio no GitHub (ex.: `iegomonteiro/chorus`),
   marcar o acesso do Muse e subir esta pasta. `.env` fora do repo.
2. **Render**: New → Web Service → conectar o repo.
   - Build command: *(vazio — sem dependências)*
   - Start command: `node server.js`
   - Instance type: Free serve (primeira abertura demora, igual aos outros).
3. **Variáveis de ambiente no Render**:
   - `SPOTIFY_CLIENT_ID` — o mesmo Client ID do app Spotify do ECO.
   - `SPOTIFY_REDIRECT_URI` — `https://<nome-do-servico>.onrender.com/callback`
     (a URL exata que o Render der, com `/callback` no fim).
4. **App do Spotify** (o mesmo do ECO, em developer.spotify.com/dashboard):
   em *Redirect URIs*, adicionar a mesma URL do passo 3, além da que já
   existe pro ECO e da local `http://127.0.0.1:3000/callback` se for testar
   local. Salvar.
5. **Deploy manual** no Render e conferir a versão no ar: abrir o site,
   conectar o Spotify, arrastar o deck, salvar a playlist "pra hoje" e
   registrar um álbum no diário. Conferir também no iPhone pelo atalho
   (ícone e manifest já vão no `public/`).

Escopos pedidos no login: `user-top-read user-read-recently-played
user-library-read playlist-read-private playlist-modify-private
user-read-private`. A playlist criada é privada.

## Limitações honestas

- **Sessão em memória**: reiniciar o servidor (deploy, Render dormindo)
  derruba o login do Spotify — é só conectar de novo. O diário não se perde
  (localStorage + Supabase).
- **Artistas relacionados**: o Spotify restringiu `related-artists` (e
  `recommendations`) para apps novos desde nov/2024. Se responder 403, o
  chorus cobre com busca por gênero forte + lançamentos + álbuns dos seus
  top artistas — sem inventar dado.
- **Prévia de 30s**: `preview_url` vem nulo em muitas faixas hoje. Sem
  prévia, o toque abre a faixa no Spotify.
- **Rate limit**: se o Spotify responder 429, o chorus mostra o aviso com o
  tempo de espera em vez de fingir que carregou.

Desenvolvido por [Iego](https://iego.onrender.com)
