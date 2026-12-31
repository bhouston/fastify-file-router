# Documentation website

<p align="center">
  <a href="https://codecov.io/gh/bhouston/fastify-file-router"><img src="https://codecov.io/gh/bhouston/fastify-file-router/branch/main/graph/badge.svg" alt="coverage"></a>
  <a href="https://github.com/bhouston/fastify-file-router/actions/workflows/verify.yml"><img src="https://raw.githubusercontent.com/bhouston/fastify-file-router/verifyscript-badges/verified.svg" title="Repository verification coverage" alt="VerifyScript verified coverage in selected modules"></a>
</p>

Docusaurus site for Fastify File Router, deployed to <https://fastify-file-router.ben3d.ca/>.

From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm docs:dev
pnpm docs:build
pnpm --filter @fastify-file-router/docs serve
```

`typedoc.json` drives `pnpm generate`, which regenerates `docs/api/` from the library source and TSDoc comments before every development or production build. Edit source comments for API changes; edit `docs/*.md` for guides. Generated API pages and build outputs are ignored.

CI runs `pnpm docs:build`, so pull request CI checks generated pages and broken links. The site deploys only from the Release workflow: `.github/workflows/pages.yml` builds the new release tag, uploads it with `upload-pages-artifact` and publishes it with `deploy-pages`. GitHub Pages must use **GitHub Actions** as its build source. A manual workflow dispatch redeploys the latest release; see `RELEASING.md`.
