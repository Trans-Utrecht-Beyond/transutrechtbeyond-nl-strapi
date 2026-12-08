# Moving to Strapi 5.65

1. **Choose a hostname.** Use a new hostname (default, where `NEW_CMS` and `PUBLIC_CMS` are the same) or take over `strapi.transutrechtbeyond.nl` (deploy at a temporary `NEW_CMS` and set `MIGRATE_PUBLIC_URL` / `--public-url` to `https://strapi.transutrechtbeyond.nl`).

2. **Release the new frontend first.** In `transutrechtbeyond-nl-fe`, keep `VITE_STRAPI_URL` in `.env.production` at `https://strapi.transutrechtbeyond.nl`, run `npm run build`, and deploy `dist/`. At the same moment, delete the credits section from the old CMS footer, because the new frontend shows the credits itself: in Content Manager → Global Information, remove the section "Website door:" in Dutch (nl) and "Website by:" in English (en), and save and publish each locale.

3. **Configure and start the new instance.** Copy `.env.example`, generate each secret with `openssl rand -base64 32`, and deploy `ghcr.io/trans-utrecht-beyond/transutrechtbeyond-nl-strapi` against an empty PostgreSQL database with a persistent volume at `/opt/app/public/uploads` (without Docker: `npm ci`, `NODE_ENV=production npm run build`, `NODE_ENV=production npm run start`):

   | Variable | Value |
   | --- | --- |
   | `HOST`, `PORT` | `0.0.0.0` and `1337` in the container |
   | `APP_KEYS` | Several secrets, comma-separated |
   | `API_TOKEN_SALT`, `ADMIN_JWT_SECRET`, `TRANSFER_TOKEN_SALT`, `JWT_SECRET` | One secret each |
   | `ENCRYPTION_KEY` | One secret (encrypts API tokens so they can be viewed again in the admin) |
   | `DATABASE_CLIENT` | `postgres` |
   | `DATABASE_URL`, or `DATABASE_HOST`, `DATABASE_PORT`, `DATABASE_NAME`, `DATABASE_USERNAME`, `DATABASE_PASSWORD` | The empty database |
   | `DATABASE_SSL` | `true` if the database requires TLS |
   | `SPARKPOST_API_KEY` | As on the old instance, for outgoing mail |

4. **Set up the admin panel at `NEW_CMS/admin`.** Register the first administrator and click **Let's start**. Add Dutch as default: Settings → Global Settings → Internationalization → **Add new locale**; under **Basic settings** choose **Dutch (nl)**, under **Advanced settings** tick **Set as default locale**, and click **Save**. Under Settings → Users & Permissions plugin → Roles → **Public**, tick only these actions (leave everything else unticked) and click **Save**:

   | Section | Actions |
   | --- | --- |
   | Article | `find`, `findOne` |
   | Event | `find`, `findOne` |
   | Event-location | `find`, `findOne` |
   | Event-type | `find`, `findOne` |
   | Person | `find`, `findOne` |
   | Permalink | `find` |
   | Global-information | `find` |
   | Home | `find` |
   | Link-in-bio | `find` |

   Create the migration token: Settings → Global Settings → API Tokens → **Create new API Token** — Name `Content migration`, Token duration **7 days**, Token type **Full access**, click **Save** and copy it.

5. **Create a read-only token on the old CMS.** At `https://strapi.transutrechtbeyond.nl/admin`: Settings → API Tokens → **Create new API Token**, type **Read-only**, duration **7 days**, save and copy it.

6. **Dry run and migrate.** From a Node.js 24 checkout of this repository with `npm ci` done:

   ```sh
   export MIGRATE_SOURCE_URL=https://strapi.transutrechtbeyond.nl
   export MIGRATE_SOURCE_TOKEN=<read-only token from step 5>
   export MIGRATE_TARGET_URL=<NEW_CMS>
   export MIGRATE_TARGET_TOKEN=<full-access token from step 4>
   export MIGRATE_PUBLIC_URL=<PUBLIC_CMS>
   export MIGRATE_STATE_FILE=$HOME/tub-migration/migration-state.json

   npm run migrate-content -- --locales nl,en \
     --fill 'api::event.event.Sober=true' \
     --unlink-invalid-links \
     --drop 'api::event.event.Host:Hosts' \
     --drop-anyway hg6zfe39qbawdf9bk0umauen \
     --seed-menu \
     --dry-run
   ```

   - `--locales nl,en`: locales to copy (a read-only token cannot list them).
   - `--fill 'api::event.event.Sober=true'`: fills missing required `Sober` values on older events.
   - `--unlink-invalid-links`: drops invalid rich-text link URLs while keeping their text.
   - `--drop 'api::event.event.Host:Hosts'`: leaves out the retired single `Host` relation, after checking that every event's `Host` is also in its `Hosts`.
   - `--drop-anyway hg6zfe39qbawdf9bk0umauen`: accepts the one link `--drop` would lose, a Host in the unpublished English draft of a past event that is not in its `Hosts`. The script refuses this flag once that document no longer loses anything.
   - `--seed-menu`: fills the new, empty Global Information menu with the menu the website used to hard-code.
   - `--dry-run`: reports planned writes without writing anything or creating the state file.

   Run the migration for real, then run it again and expect 0 writes (0 created and 0 updated):

   ```sh
   npm run migrate-content -- --locales nl,en \
     --fill 'api::event.event.Sober=true' \
     --unlink-invalid-links \
     --drop 'api::event.event.Host:Hosts' \
     --drop-anyway hg6zfe39qbawdf9bk0umauen \
     --seed-menu
   ```

7. **Check the new instance.** Counts must match for every type and locale:

   ```sh
   for t in articles people events event-types event-locations permalinks; do
     for l in nl en; do
       old=$(curl -s "$MIGRATE_SOURCE_URL/api/$t?locale=$l&pagination[pageSize]=1" | jq .meta.pagination.total)
       new=$(curl -s "$MIGRATE_TARGET_URL/api/$t?locale=$l&pagination[pageSize]=1" | jq .meta.pagination.total)
       echo "$t $l $old $new"
     done
   done
   ```

   Confirm drafts stay private: `curl "$MIGRATE_TARGET_URL/api/articles?status=draft&pagination[pageSize]=1"` without a token returns only published entries (the same total as the published count; more with `-H "Authorization: Bearer $MIGRATE_TARGET_TOKEN"`).

8. **Switch over and delete tokens.** New hostname: set `VITE_STRAPI_URL` in `transutrechtbeyond-nl-fe`'s `.env.production` to `NEW_CMS`, run `npm run build`, and deploy `dist/`. Same hostname: copy the old `public/uploads` into the new uploads volume without overwriting (`cp -n old-uploads/* /path/to/new/uploads/`) so old `/uploads/...` URLs keep working, then move `strapi.transutrechtbeyond.nl` to the new instance. Delete the `Content migration` token on the new instance and the read-only token on the old one.

## Not migrated

- Admin users and their roles (invite again under Settings → Administration Panel → Users).
- Users & Permissions users, roles, permissions and API tokens.
- Settings (such as email templates).
- Media library folders (all files land in the root).
- Created, updated and published dates, and creator/editor fields.
