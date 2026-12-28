# gornn-editor

`/write/` 편집기의 GitHub 로그인과 GitHub API 전달을 맡는 Cloudflare Worker다. 저장소 소유자 한 명만 쓸 수 있고, 토큰은 암호화해 브라우저에 돌려줄 뿐 Worker에 저장하지 않는다. Node 22.19 이상이 필요하다. 명령은 모두 `worker/` 폴더에서 실행한다.

## 1. 로컬 실행

```sh
npm ci
cp .dev.vars.example .dev.vars   # 두 값을 채운다
npm run dev                      # http://localhost:8787, 허용 origin은 http://localhost:4321
npm run typecheck && npm test
```

로컬에서 로그인까지 해 보려면 GitHub App의 redirect URL에 `http://localhost:8787/auth/callback`도 등록해야 한다. 로그인하면 실제 저장소에 쓸 수 있으니 주의한다.

## 2. SESSION_KEY 생성

세션을 암호화하는 32바이트 키다. 출력된 값을 4번에서 붙여 넣는다. 값을 바꾸면 기존 로그인이 모두 풀린다.

```sh
openssl rand -base64 32
```

## 3. Cloudflare 로그인

```sh
npx wrangler login
```

## 4. 비밀값 등록

물어보면 값을 붙여 넣는다. 첫 등록 때 Worker가 없으니 만들겠냐고 물으면 그렇게 한다.

```sh
npx wrangler secret put GITHUB_CLIENT_SECRET   # GitHub App 설정에서 만든 client secret
npx wrangler secret put SESSION_KEY            # 2번 값
```

## 5. 배포

```sh
npm run build    # 올리지 않고 묶어만 본다
npm run deploy
```

비밀값이 없거나 `SESSION_KEY` 길이가 틀리면 로그인과 API 요청이 500 `{"error":"misconfigured"}`로 실패한다.

## 6. GitHub로 넘기는 요청

글을 쓰는 데 필요한 경로만 넘긴다. 브랜치를 만들거나 옮기는 요청은 본문도 검사한다. `drafts/` 임시글 브랜치만 만들 수 있고, 강제로 옮기는(`force`) 요청은 403 `not_allowed`로 거절한다.
