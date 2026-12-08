# Trans Utrecht & Beyond CMS

The Strapi 5 instance behind [transutrechtbeyond.nl](https://transutrechtbeyond.nl). It holds the site's articles, events, event types and locations, people, permalinks and the home, global information and link-in-bio pages, in Dutch (`nl`, default) and English (`en`). The website itself lives in the separate `transutrechtbeyond-nl-fe` repository and reads this instance's REST API.

## Requirements

- Node.js 24 (see `.nvmrc`; Node 22.18 or later also works)
- PostgreSQL in production; local development uses SQLite

## Environment

Copy `.env.example` to `.env` and fill it in. Strapi reads:

| Variable | Purpose |
| --- | --- |
| `HOST`, `PORT` | Address to listen on (default `0.0.0.0:1337`) |
| `APP_KEYS` | Comma-separated session keys |
| `API_TOKEN_SALT`, `ADMIN_JWT_SECRET`, `TRANSFER_TOKEN_SALT`, `JWT_SECRET`, `ENCRYPTION_KEY` | Secrets; generate each with `openssl rand -base64 32`. `ENCRYPTION_KEY` lets the admin show API tokens again after creation |
| `DATABASE_CLIENT` | `sqlite` (default) or `postgres` |
| `DATABASE_URL` or `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME`, `DATABASE_USERNAME`, `DATABASE_PASSWORD` | PostgreSQL connection |
| `DATABASE_SSL` and `DATABASE_SSL_*` | TLS for the database connection |
| `DATABASE_FILENAME` | SQLite file, relative to the project (default `.tmp/data.db`) |
| `SPARKPOST_API_KEY` | SMTP password for outgoing mail through SparkPost |

Changing the secrets on an existing installation logs everyone out and invalidates API tokens, so keep them stable per environment.

## Running locally

```sh
npm ci
npm run develop
```

The admin panel is at http://localhost:1337/admin; the first visit asks you to create an administrator. A fresh database only has the `en` locale. Add Dutch under Settings → Internationalization and make it the default. Then grant the Public role `find` and `findOne` on the content types the website reads (Settings → Users & Permissions plugin → Roles → Public), or the site will get 403s.

### Drafts stay private

Out of the box, Strapi serves draft versions to anyone with `find` permission who adds `?status=draft` to a request. `src/index.ts` registers a document service middleware that pins every content API read to published content, including populated relations, unless the request authenticated with an API token. The admin panel and API-token clients (such as the migration script) still see drafts. The middleware recognizes tokens by the name of Strapi's authentication strategy (`content-api-token` in 5.65); check that name after a Strapi upgrade, because if it changes, token requests silently lose access to drafts.

Content type schemas live in `src/api/*/content-types/*/schema.json` and components in `src/components`. Edit them through the admin's Content-Type Builder in development mode, which keeps `types/generated` in sync.

## Building and deploying

Every push to `main` and every `v*.*.*` tag builds a `linux/arm64` image and publishes it to `ghcr.io/trans-utrecht-beyond/transutrechtbeyond-nl-strapi` (`.github/workflows/docker-publish.yaml`). To build locally:

```sh
docker build -t transutrechtbeyond-nl-strapi .
```

The container listens on port 1337 and needs the environment above with `DATABASE_CLIENT=postgres`. Uploaded media are stored in `/opt/app/public/uploads`; mount a volume there, or they are lost when the container is replaced.

## Copying content between instances

`npm run migrate-content` copies all content, in every locale, with drafts, relations, components and media, from one running instance to another over their REST APIs. It only reads from the source and never copies users, roles, permissions or tokens. `npm run migrate-content -- --help` lists its options.

[MIGRATION.md](MIGRATION.md) is the runbook for moving the live site to this version: setting up the new instance, the migration command and its flags, and the checks afterwards.
