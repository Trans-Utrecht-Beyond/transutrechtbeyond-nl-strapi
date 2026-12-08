import path from 'node:path';
import { parseArgs, type ParseArgsOptionsConfig } from 'node:util';
import { z } from 'zod';
import { loadContentModel, type ContentModel, type ContentType } from './migration/content-model.mts';
import { MigrationError } from './migration/errors.mts';
import { menuSeed } from './migration/menu-seed.mts';
import {
  fromReferencedPath,
  fromStrapiFile,
  listSourceLibrary,
  listTargetLibrary,
  migrateFile,
  replaceUploadReferences,
  type FileOutcome,
  type SourceFile,
} from './migration/media.mts';
import {
  canonical,
  entrySystemKeys,
  identityMapping,
  populateFor,
  toPayload,
  type Json,
  type Mapping,
  type Payload,
} from './migration/payload.mts';
import { openState, type State } from './migration/state.mts';
import {
  createClient,
  entrySchema,
  listResponseSchema,
  readOnly,
  singleResponseSchema,
  type Entry,
  type Query,
  type ReadClient,
  type StrapiFile,
  type WriteClient,
} from './migration/strapi-client.mts';

const usage = `Usage: npm run migrate-content -- [options]

  --source-url <url>        Strapi to copy from (env MIGRATE_SOURCE_URL)
  --source-token <token>    API token for the source; a read-only token works together with --locales
                            (env MIGRATE_SOURCE_TOKEN)
  --target-url <url>        Strapi to copy into (env MIGRATE_TARGET_URL)
  --target-token <token>    Full-access API token for the target (env MIGRATE_TARGET_TOKEN)
  --public-url <url>        URL the target will be reached at, for absolute upload links inside content,
                            when that differs from --target-url (env MIGRATE_PUBLIC_URL; default: --target-url)
  --state <file>            Where source-to-target id mappings are kept between runs (env MIGRATE_STATE_FILE)
  --locales <codes>         Comma-separated locales, when the source token cannot list them
  --referenced-media-only   Copy only media that content refers to, when the source token cannot list the media library
  --unlink-invalid-links    Replace blocks links the target would reject by their plain text
  --drop <uid.field:kept>   Leave out a relation the target schema no longer has, after checking that every
                            document it points to is also in the relation <kept>; repeatable,
                            e.g. --drop 'api::event.event.Host:Hosts'
  --drop-anyway <id>        Accept losing what --drop would lose for this source documentId; repeatable, and
                            refused when that document loses nothing
  --seed-menu               Fill an empty Global Information menu with the menu the website used to hard-code,
                            for a source that predates the Menu field; a menu on the target is kept
  --fill <uid.field=json>   Value for a required field that is empty on the source, which the target would refuse
                            to publish; repeatable, e.g. --fill 'api::event.event.Sober=true'
  --dry-run                 Report what would be written without writing anything
`;

type Config = {
  readonly sourceUrl: URL;
  readonly sourceToken: string | undefined;
  readonly targetUrl: URL;
  readonly targetToken: string;
  readonly publicUrl: URL;
  readonly stateFile: string;
  readonly locales: readonly string[] | null;
  readonly referencedMediaOnly: boolean;
  readonly fills: readonly Fill[];
  readonly drops: readonly Drop[];
  readonly dropAnyway: ReadonlySet<string>;
  readonly seedMenu: boolean;
  readonly unlinkInvalidLinks: boolean;
  readonly dryRun: boolean;
};

type Fill = { readonly contentType: string; readonly field: string; readonly value: Json };

const parseFill = (spec: string): Fill => {
  const match = /^(api::[\w-]+\.[\w-]+)\.(\w+)=(.+)$/.exec(spec);
  const value = match ? z.string().transform((text) => JSON.parse(text)).pipe(z.json()).safeParse(match[3]) : null;
  if (!match?.[1] || !match[2] || !value?.success) {
    throw new MigrationError(`--fill expects uid.field=<JSON value>, such as api::event.event.Sober=true; got ${spec}`);
  }
  return { contentType: match[1], field: match[2], value: value.data };
};

type Drop = { readonly contentType: string; readonly field: string; readonly keptIn: string };

const parseDrop = (spec: string): Drop => {
  const match = /^(api::[\w-]+\.[\w-]+)\.(\w+):(\w+)$/.exec(spec);
  if (!match?.[1] || !match[2] || !match[3]) {
    throw new MigrationError(`--drop expects uid.field:kept, such as api::event.event.Host:Hosts; got ${spec}`);
  }
  return { contentType: match[1], field: match[2], keptIn: match[3] };
};

const cliOptions = {
  'source-url': { type: 'string' },
  'source-token': { type: 'string' },
  'target-url': { type: 'string' },
  'public-url': { type: 'string' },
  'target-token': { type: 'string' },
  state: { type: 'string' },
  locales: { type: 'string' },
  'referenced-media-only': { type: 'boolean', default: false },
  fill: { type: 'string', multiple: true, default: [] },
  drop: { type: 'string', multiple: true, default: [] },
  'drop-anyway': { type: 'string', multiple: true, default: [] },
  'seed-menu': { type: 'boolean', default: false },
  'unlink-invalid-links': { type: 'boolean', default: false },
  'dry-run': { type: 'boolean', default: false },
  help: { type: 'boolean', default: false },
} satisfies ParseArgsOptionsConfig;

const parseOptions = (argv: string[]) => {
  try {
    return parseArgs({ args: argv, options: cliOptions }).values;
  } catch (error) {
    throw new MigrationError(`${error instanceof Error ? error.message : String(error)}\n\n${usage}`);
  }
};

const parseConfig = (argv: string[], env: NodeJS.ProcessEnv): Config => {
  const values = parseOptions(argv);
  if (values.help) {
    process.stdout.write(usage);
    process.exit(0);
  }

  const required = (value: string | undefined, name: string): string => {
    if (!value) throw new MigrationError(`Missing ${name}.\n\n${usage}`);
    return value;
  };
  const baseUrl = (value: string, name: string): URL => {
    const url = URL.parse(value.endsWith('/') ? value : `${value}/`);
    if (!url || !['http:', 'https:'].includes(url.protocol)) throw new MigrationError(`${name} is not an http(s) URL: ${value}`);
    return url;
  };

  const sourceUrl = baseUrl(required(values['source-url'] ?? env.MIGRATE_SOURCE_URL, '--source-url'), '--source-url');
  const targetUrl = baseUrl(required(values['target-url'] ?? env.MIGRATE_TARGET_URL, '--target-url'), '--target-url');
  if (sourceUrl.origin === targetUrl.origin) throw new MigrationError('Source and target are the same instance');
  const publicUrlValue = values['public-url'] ?? env.MIGRATE_PUBLIC_URL;

  return {
    sourceUrl,
    sourceToken: values['source-token'] ?? env.MIGRATE_SOURCE_TOKEN,
    targetUrl,
    targetToken: required(values['target-token'] ?? env.MIGRATE_TARGET_TOKEN, '--target-token'),
    publicUrl: publicUrlValue ? baseUrl(publicUrlValue, '--public-url') : targetUrl,
    stateFile: path.resolve(required(values.state ?? env.MIGRATE_STATE_FILE, '--state')),
    locales: values.locales ? values.locales.split(',').map((code) => code.trim()) : null,
    referencedMediaOnly: values['referenced-media-only'],
    fills: values.fill.map(parseFill),
    drops: values.drop.map(parseDrop),
    dropAnyway: new Set(values['drop-anyway']),
    seedMenu: values['seed-menu'],
    unlinkInvalidLinks: values['unlink-invalid-links'],
    dryRun: values['dry-run'],
  };
};

type Locale = string | null;
type Status = 'draft' | 'published';
type Versions<T> = { readonly draft?: T; readonly published?: T };
type Snapshot = ReadonlyMap<string, ReadonlyMap<Locale, Versions<Entry>>>;

const SINGLE = 'single';

const localesOf = (contentType: ContentType, locales: readonly string[]): readonly Locale[] =>
  contentType.localized ? locales : [null];

const statusesOf = (contentType: ContentType): readonly Status[] =>
  contentType.draftAndPublish ? ['draft', 'published'] : ['published'];

const readEntries = async (
  client: ReadClient,
  contentType: ContentType,
  populate: Query,
  locale: Locale,
  status: Status,
): Promise<Entry[]> => {
  const query: Query = {
    ...(locale ? { locale } : {}),
    ...(contentType.draftAndPublish ? { status } : {}),
    populate,
  };
  if (contentType.kind === 'singleType') {
    const single = await client.find(`/api/${contentType.route}`, query, singleResponseSchema);
    return single ? [single.data] : [];
  }
  const readPage = async (page: number): Promise<Entry[]> => {
    const response = await client.get(
      `/api/${contentType.route}`,
      { ...query, sort: ['id:asc'], pagination: { page, pageSize: 100 } },
      listResponseSchema,
    );
    const rest = page < response.meta.pagination.pageCount ? await readPage(page + 1) : [];
    return [...response.data, ...rest];
  };
  return readPage(1);
};

const readSnapshot = async (
  client: ReadClient,
  contentType: ContentType,
  populate: Query,
  locales: readonly string[],
): Promise<Snapshot> => {
  const reads = localesOf(contentType, locales).flatMap((locale) =>
    statusesOf(contentType).map(async (status) => ({
      locale,
      status,
      entries: await readEntries(client, contentType, populate, locale, status),
    })),
  );
  const snapshot = new Map<string, Map<Locale, Versions<Entry>>>();
  for (const { locale, status, entries } of await Promise.all(reads)) {
    for (const entry of entries) {
      const key = contentType.kind === 'singleType' ? SINGLE : entry.documentId;
      const byLocale = snapshot.get(key) ?? new Map<Locale, Versions<Entry>>();
      byLocale.set(locale, { ...byLocale.get(locale), [status]: entry });
      snapshot.set(key, byLocale);
    }
  }
  return snapshot;
};

const localeListSchema = z.array(z.looseObject({ code: z.string(), isDefault: z.boolean().optional() }));

const resolveLocales = async (source: ReadClient, target: ReadClient, requested: readonly string[] | null) => {
  const sourceLocales = await source.find('/api/i18n/locales', {}, localeListSchema, [401, 403]);
  const locales =
    requested ??
    sourceLocales?.toSorted((a, b) => Number(b.isDefault ?? false) - Number(a.isDefault ?? false)).map(({ code }) => code);
  if (!locales) {
    throw new MigrationError('The source does not let this token list locales; grant i18n access or pass --locales');
  }
  const targetCodes = new Set((await target.get('/api/i18n/locales', {}, localeListSchema)).map(({ code }) => code));
  const missing = locales.filter((code) => !targetCodes.has(code));
  if (missing.length > 0) {
    throw new MigrationError(
      `The target lacks locales ${missing.join(', ')}. Add them under Settings → Internationalization first; ` +
        'the content API cannot create locales.',
    );
  }
  return locales;
};

const mapVersions = (
  snapshot: Snapshot,
  transform: (entry: Entry, documentId: string, locale: Locale, status: Status) => Entry,
): Snapshot =>
  new Map(
    [...snapshot].map(([documentId, byLocale]) => [
      documentId,
      new Map(
        [...byLocale].map(([locale, { draft, published }]) => [
          locale,
          {
            ...(draft ? { draft: transform(draft, documentId, locale, 'draft') } : {}),
            ...(published ? { published: transform(published, documentId, locale, 'published') } : {}),
          },
        ]),
      ),
    ]),
  );

const isEmpty = (value: unknown): boolean => value === null || value === '' || (Array.isArray(value) && value.length === 0);

const applyFills = (
  model: ContentModel,
  snapshots: ReadonlyMap<ContentType, Snapshot>,
  fills: readonly Fill[],
): { snapshots: Map<ContentType, Snapshot>; filled: ReadonlyMap<string, ReadonlySet<string>> } => {
  for (const fill of fills) {
    const contentType = model.contentTypes.find(({ uid }) => uid === fill.contentType);
    if (!contentType?.attributes[fill.field]?.required) {
      throw new MigrationError(`--fill names ${fill.contentType}.${fill.field}, which is not a required field`);
    }
  }

  const filled = new Map<string, Set<string>>();
  const unfilled = new Map<string, Set<string>>();
  const note = (gaps: Map<string, Set<string>>, key: string, documentId: string) =>
    gaps.set(key, (gaps.get(key) ?? new Set()).add(documentId));

  const fillEntry = (contentType: ContentType, documentId: string, entry: Entry, published: boolean): Entry => {
    const replacements = Object.entries(contentType.attributes)
      .filter(([name, attribute]) => attribute.required && isEmpty(entry[name]))
      .flatMap(([name]) => {
        const key = `${contentType.uid}.${name}`;
        const fill = fills.find((candidate) => candidate.contentType === contentType.uid && candidate.field === name);
        if (fill) note(filled, key, documentId);
        else if (published) note(unfilled, key, documentId);
        return fill ? [[name, fill.value] as const] : [];
      });
    return { ...entry, ...Object.fromEntries(replacements) };
  };

  const filledSnapshots = new Map(
    [...snapshots].map(([contentType, snapshot]): [ContentType, Snapshot] => [
      contentType,
      mapVersions(snapshot, (entry, documentId, _locale, status) =>
        fillEntry(contentType, documentId, entry, status === 'published'),
      ),
    ]),
  );

  if (unfilled.size > 0) {
    const lines = [...unfilled].map(
      ([key, documents]) => `${key}: empty in ${documents.size} published documents, e.g. ${[...documents].slice(0, 3).join(', ')}`,
    );
    throw new MigrationError(
      `Required fields are empty in published source content, which the target will refuse to publish:\n  ${lines.join('\n  ')}\n` +
        'Fix them on the source, or pass --fill uid.field=<JSON value> to choose a value.',
    );
  }
  return { snapshots: filledSnapshots, filled };
};

const relationIds = (value: unknown, where: string): string[] => {
  const reference = z.looseObject({ documentId: z.string() });
  const parsed = z.union([z.null(), z.undefined(), reference, z.array(reference)]).safeParse(value);
  if (!parsed.success) throw new MigrationError(`${where}: expected a populated relation, got ${JSON.stringify(value)}`);
  return [parsed.data ?? []].flat().map(({ documentId }) => documentId);
};

const GLOBAL_INFORMATION = 'api::global-information.global-information';

const sourcePopulate = (model: ContentModel, contentType: ContentType, config: Config): Query => {
  const attributes = Object.fromEntries(
    Object.entries(contentType.attributes).filter(
      ([name]) => !(config.seedMenu && contentType.uid === GLOBAL_INFORMATION && name === 'Menu'),
    ),
  );
  const dropped = config.drops.filter(({ contentType: uid }) => uid === contentType.uid);
  return {
    ...populateFor(model, attributes),
    ...Object.fromEntries(dropped.map(({ field }) => [field, { fields: ['documentId'] }])),
  };
};

const checkSourceFields = async (
  source: ReadClient,
  model: ContentModel,
  config: Config,
  locales: readonly string[],
): Promise<void> => {
  const problems = await Promise.all(
    model.contentTypes.map(async (contentType) => {
      const query: Query = {
        ...(contentType.localized && locales[0] ? { locale: locales[0] } : {}),
        ...(contentType.draftAndPublish ? { status: 'draft' } : {}),
        populate: '*',
      };
      const sample =
        contentType.kind === 'singleType'
          ? (await source.find(`/api/${contentType.route}`, query, singleResponseSchema))?.data
          : (await source.get(`/api/${contentType.route}`, { ...query, pagination: { pageSize: 1 } }, listResponseSchema))
              .data[0];
      if (!sample) return [];
      const dropped = new Set(config.drops.filter(({ contentType: uid }) => uid === contentType.uid).map(({ field }) => field));
      const seeded = new Set(config.seedMenu && contentType.uid === GLOBAL_INFORMATION ? ['Menu'] : []);
      const extra = Object.keys(sample).filter(
        (key) => !(key in contentType.attributes) && !entrySystemKeys.has(key) && !dropped.has(key),
      );
      const missing = Object.keys(contentType.attributes).filter((key) => !(key in sample) && !seeded.has(key));
      return [
        ...extra.map((key) => `${contentType.uid}.${key} is on the source but not in this schema; drop it with --drop`),
        ...missing.map(
          (key) =>
            `${contentType.uid}.${key} is in this schema but not on the source` +
            (contentType.uid === GLOBAL_INFORMATION && key === 'Menu' ? '; fill it with --seed-menu' : ''),
        ),
      ];
    }),
  );
  if (problems.flat().length > 0) {
    throw new MigrationError(`The source and this schema differ:\n  ${problems.flat().join('\n  ')}`);
  }
};

const checkDrops = (model: ContentModel, drops: readonly Drop[]): void => {
  for (const drop of drops) {
    const contentType = model.contentTypes.find(({ uid }) => uid === drop.contentType);
    const name = `${drop.contentType}.${drop.field}`;
    if (!contentType) throw new MigrationError(`--drop names ${drop.contentType}, which is not a content type here`);
    if (drop.field in contentType.attributes) {
      throw new MigrationError(`--drop names ${name}, which this schema still has; only fields removed from it can be dropped`);
    }
    if (contentType.attributes[drop.keptIn]?.type !== 'relation') {
      throw new MigrationError(`--drop ${name}:${drop.keptIn}: ${drop.keptIn} is not a relation of ${drop.contentType}`);
    }
  }
};

const applyDrops = (
  snapshots: ReadonlyMap<ContentType, Snapshot>,
  drops: readonly Drop[],
  acknowledged: ReadonlySet<string>,
): { snapshots: Map<ContentType, Snapshot>; dropped: ReadonlyMap<string, number>; lost: readonly string[] } => {
  const dropped = new Map<string, number>();
  const violations: string[] = [];
  const lost: string[] = [];
  const losing = new Set<string>();
  const result = new Map(
    [...snapshots].map(([contentType, snapshot]): [ContentType, Snapshot] => {
      const own = drops.filter(({ contentType: uid }) => uid === contentType.uid);
      if (own.length === 0) return [contentType, snapshot];
      return [
        contentType,
        mapVersions(snapshot, (entry, documentId, locale, status) => {
          const where = `${contentType.uid} ${documentId}${locale ? ` [${locale}]` : ''} (${status})`;
          for (const { field, keptIn } of own) {
            if (!(field in entry)) throw new MigrationError(`${where}: the source did not return ${field}`);
            const ids = relationIds(entry[field], `${where} ${field}`);
            const kept = new Set(relationIds(entry[keptIn], `${where} ${keptIn}`));
            const missing = ids.filter((id) => !kept.has(id));
            if (missing.length > 0) {
              const message = `${where}: ${field} ${missing.join(', ')} is not in ${keptIn}`;
              losing.add(documentId);
              (acknowledged.has(documentId) ? lost : violations).push(message);
            }
            if (ids.length > 0) dropped.set(`${contentType.uid}.${field}`, (dropped.get(`${contentType.uid}.${field}`) ?? 0) + 1);
          }
          return entrySchema.parse(Object.fromEntries(Object.entries(entry).filter(([key]) => !own.some(({ field }) => field === key))));
        }),
      ];
    }),
  );
  if (violations.length > 0) {
    throw new MigrationError(
      `Dropping would lose links that are not kept elsewhere:\n  ${violations.join('\n  ')}\n` +
        'Add them to the kept relation on the source first, or accept the loss per document with --drop-anyway; ' +
        'nothing was written.',
    );
  }
  const stale = [...acknowledged].filter((documentId) => !losing.has(documentId));
  if (stale.length > 0) {
    throw new MigrationError(`--drop-anyway names ${stale.join(', ')}, which lose nothing by dropping; remove the flag.`);
  }
  return { snapshots: result, dropped, lost };
};

const applyMenuSeed = (
  model: ContentModel,
  snapshots: ReadonlyMap<ContentType, Snapshot>,
  targetSnapshots: ReadonlyMap<ContentType, Snapshot>,
): { snapshots: Map<ContentType, Snapshot>; seeded: readonly string[] } => {
  const contentType = model.contentTypes.find(({ uid }) => uid === GLOBAL_INFORMATION);
  if (contentType?.attributes.Menu?.type !== 'component') {
    throw new MigrationError(`--seed-menu needs a Menu component field on ${GLOBAL_INFORMATION}`);
  }
  const seeded: string[] = [];
  const current = targetSnapshots.get(contentType)?.get(SINGLE);
  const seededSnapshot = mapVersions(snapshots.get(contentType) ?? new Map(), (entry, _documentId, locale, status) => {
    const existing = current?.get(locale)?.[status]?.Menu;
    if (Array.isArray(existing) && existing.length > 0) return { ...entry, Menu: existing };
    const seed = locale ? menuSeed[locale] : undefined;
    if (!seed) throw new MigrationError(`--seed-menu has no menu for locale ${locale ?? '(none)'}`);
    seeded.push(`${locale} (${status})`);
    return { ...entry, Menu: seed };
  });
  return { snapshots: new Map([...snapshots, [contentType, seededSnapshot]]), seeded };
};

type FileReference = { readonly file: SourceFile; readonly format: string | null };
type FileIndex = {
  readonly files: readonly SourceFile[];
  readonly byPath: ReadonlyMap<string, FileReference>;
};

const indexFiles = (files: readonly SourceFile[]): FileIndex => ({
  files,
  byPath: new Map(
    files.flatMap((file): [string, FileReference][] => [
      [file.path, { file, format: null }],
      ...[...file.formatPaths].map(([format, formatPath]): [string, FileReference] => [formatPath, { file, format }]),
    ]),
  ),
});

type InvalidLink = { readonly where: string; readonly url: string };

const inspectSource = (
  model: ContentModel,
  snapshots: ReadonlyMap<ContentType, Snapshot>,
  library: readonly StrapiFile[] | null,
  sourceBase: URL,
): { files: FileIndex; invalidLinks: readonly InvalidLink[] } => {
  const contentFiles = new Map<number, StrapiFile>();
  const referencedPaths = new Set<string>();
  const invalidLinks: InvalidLink[] = [];
  const recordFile = (file: StrapiFile): Json => {
    contentFiles.set(file.id, file);
    return null;
  };
  const recording = (where: string): Mapping => ({
    document: () => null,
    fileId: recordFile,
    fileObject: recordFile,
    text: (value) =>
      replaceUploadReferences(value, sourceBase, (uploadPath) => {
        referencedPaths.add(uploadPath);
        return null;
      }),
    unwrapInvalidLink: (url) => {
      invalidLinks.push({ where, url });
      return false;
    },
  });
  for (const [contentType, snapshot] of snapshots) {
    for (const [documentId, byLocale] of snapshot) {
      for (const [locale, versions] of byLocale) {
        for (const [status, entry] of Object.entries(versions)) {
          const where = `${contentType.uid} ${documentId}${locale ? ` [${locale}]` : ''} (${status})`;
          toPayload(model, contentType.attributes, entry, recording(where), where);
        }
      }
    }
  }

  const known = indexFiles((library ?? [...contentFiles.values()]).map(fromStrapiFile));
  const missing = [...contentFiles.values()].filter(({ url }) => !known.byPath.has(url));
  if (missing.length > 0) {
    throw new MigrationError(
      `Content uses files missing from the source media library:\n  ${missing.map(({ url }) => url).join('\n  ')}`,
    );
  }
  const linkedOnly = [...referencedPaths].filter((uploadPath) => !known.byPath.has(uploadPath));
  return { files: indexFiles([...known.files, ...linkedOnly.map(fromReferencedPath)]), invalidLinks };
};

type Counts = { documents: number; versions: number; created: number; updated: number; unchanged: number };
const noCounts: Counts = { documents: 0, versions: 0, created: 0, updated: 0, unchanged: 0 };
type Step = { readonly status: Status; readonly payload: Payload };

const same = (a: Payload | undefined, b: Payload | undefined): boolean =>
  a !== undefined && b !== undefined && canonical(a) === canonical(b);

const planSteps = (
  contentType: ContentType,
  desired: Versions<Payload>,
  current: Versions<Payload>,
  where: string,
): Step[] => {
  if (!contentType.draftAndPublish) {
    return desired.published && !same(desired.published, current.published)
      ? [{ status: 'published', payload: desired.published }]
      : [];
  }
  if (!desired.draft) throw new MigrationError(`${where}: published version without a draft`);
  if (!desired.published) {
    if (current.published) {
      throw new MigrationError(
        `${where} is published on the target but only a draft on the source. The content API cannot unpublish; ` +
          'unpublish it in the target admin and run again.',
      );
    }
    return same(desired.draft, current.draft) ? [] : [{ status: 'draft', payload: desired.draft }];
  }
  const publish = !same(desired.published, current.published);
  const draftAfterPublish = publish ? desired.published : current.draft;
  return [
    ...(publish ? [{ status: 'published' as const, payload: desired.published }] : []),
    ...(same(desired.draft, draftAfterPublish) ? [] : [{ status: 'draft' as const, payload: desired.draft }]),
  ];
};

const migrateContentType = async (
  model: ContentModel,
  contentType: ContentType,
  sourceSnapshot: Snapshot,
  targetSnapshot: Snapshot,
  target: WriteClient,
  state: State,
  mapping: Mapping,
): Promise<Counts> => {
  const toPayloads = (versions: Versions<Entry> | undefined, entryMapping: Mapping, where: string): Versions<Payload> => ({
    ...(versions?.draft ? { draft: toPayload(model, contentType.attributes, versions.draft, entryMapping, where) } : {}),
    ...(versions?.published ? { published: toPayload(model, contentType.attributes, versions.published, entryMapping, where) } : {}),
  });

  let counts: Counts = { ...noCounts };
  for (const [sourceKey, byLocale] of sourceSnapshot) {
    const mappedId = contentType.kind === 'singleType' ? SINGLE : state.documentId(contentType.uid, sourceKey);
    let targetId = mappedId && targetSnapshot.has(mappedId) ? mappedId : undefined;
    counts = { ...counts, documents: counts.documents + 1 };

    for (const [locale, versions] of byLocale) {
      const where = `${contentType.uid} ${sourceKey}${locale ? ` [${locale}]` : ''}`;
      const current = targetId ? targetSnapshot.get(targetId)?.get(locale) : undefined;
      const steps = planSteps(
        contentType,
        toPayloads(versions, mapping, where),
        toPayloads(current, identityMapping, `target ${where}`),
        where,
      );
      const outcome = steps.length === 0 ? 'unchanged' : current ? 'updated' : 'created';
      counts = { ...counts, versions: counts.versions + 1, [outcome]: counts[outcome] + 1 };

      for (const step of steps) {
        process.stdout.write(`${state.dryRun ? 'would write' : 'writing'} ${where} (${step.status})\n`);
        if (state.dryRun) {
          targetId ??= `new:${sourceKey}`;
          continue;
        }
        const query = { ...(locale ? { locale } : {}), ...(contentType.draftAndPublish ? { status: step.status } : {}) };
        const body = { data: step.payload };
        const route = `/api/${contentType.route}`;
        if (contentType.kind === 'singleType') {
          await target.send('PUT', route, query, body, singleResponseSchema);
          targetId = SINGLE;
        } else if (targetId) {
          await target.send('PUT', `${route}/${targetId}`, query, body, singleResponseSchema);
        } else {
          const created = await target.send('POST', route, query, body, z.object({ data: entrySchema }));
          targetId = created.data.documentId;
          await state.recordDocument(contentType.uid, sourceKey, targetId);
        }
      }
    }
  }
  return counts;
};

const main = async (): Promise<void> => {
  const config = parseConfig(process.argv.slice(2), process.env);
  const model = await loadContentModel(path.resolve(import.meta.dirname, '..'));
  const source = readOnly(createClient('source', config.sourceUrl, config.sourceToken));
  const target = createClient('target', config.targetUrl, config.targetToken);
  const state = await openState(config.stateFile, config.sourceUrl, config.targetUrl, config.dryRun);

  const locales = model.contentTypes.some(({ localized }) => localized)
    ? await resolveLocales(source, target, config.locales)
    : [];
  process.stdout.write(`Reading content in locales ${locales.join(', ')}\n`);
  if (config.publicUrl.href !== config.targetUrl.href) {
    process.stdout.write(`Absolute upload links will point at ${config.publicUrl.href}\n`);
  }

  checkDrops(model, config.drops);
  await checkSourceFields(source, model, config, locales);
  const snapshotsOf = async (client: ReadClient, populate: (contentType: ContentType) => Query) =>
    new Map(
      await Promise.all(
        model.contentTypes.map(
          async (contentType) => [contentType, await readSnapshot(client, contentType, populate(contentType), locales)] as const,
        ),
      ),
    );
  const [rawSourceSnapshots, targetSnapshots, sourceLibrary, targetLibrary] = await Promise.all([
    snapshotsOf(source, (contentType) => sourcePopulate(model, contentType, config)),
    snapshotsOf(target, (contentType) => populateFor(model, contentType.attributes)),
    listSourceLibrary(source),
    listTargetLibrary(target),
  ]);

  const { snapshots: keptSnapshots, dropped, lost } = applyDrops(rawSourceSnapshots, config.drops, config.dropAnyway);
  const { snapshots: seededSnapshots, seeded } = config.seedMenu
    ? applyMenuSeed(model, keptSnapshots, targetSnapshots)
    : { snapshots: keptSnapshots, seeded: [] };
  const { snapshots: sourceSnapshots, filled } = applyFills(model, seededSnapshots, config.fills);

  const unaccounted = [
    ...model.contentTypes
      .filter(({ kind }) => kind === 'collectionType')
      .flatMap((contentType) => {
        const mapped = state.mappedDocumentIds(contentType.uid);
        const extra = [...(targetSnapshots.get(contentType)?.keys() ?? [])].filter((id) => !mapped.has(id));
        return extra.length > 0 ? [`${extra.length} ${contentType.uid} documents`] : [];
      }),
    ...(targetLibrary.some(({ id }) => !state.mappedFileIds().has(id)) ? ['media files'] : []),
  ];
  if (unaccounted.length > 0) {
    throw new MigrationError(
      `The target holds ${unaccounted.join(', ')} that the state file ${config.stateFile} does not account for. ` +
        'Use an empty target, or the state file of the earlier run against it.',
    );
  }

  if (!sourceLibrary && !config.referencedMediaOnly) {
    throw new MigrationError(
      'The source token cannot list the media library, so unreferenced files would be left behind. ' +
        'Use a token with Upload find permission, or pass --referenced-media-only to accept that.',
    );
  }
  const { files, invalidLinks } = inspectSource(model, sourceSnapshots, sourceLibrary, config.sourceUrl);
  if (invalidLinks.length > 0 && !config.unlinkInvalidLinks) {
    throw new MigrationError(
      `Blocks links the target would reject (Strapi 5.65 only accepts http(s), mailto, tel, ftp and relative links):\n  ` +
        invalidLinks.map(({ where, url }) => `${where}: ${JSON.stringify(url.slice(0, 80))}`).join('\n  ') +
        '\nFix them on the source, or pass --unlink-invalid-links to keep their text without the link.',
    );
  }

  const targetFiles = new Map<string, StrapiFile | null>();
  const libraryById = new Map(targetLibrary.map((file) => [file.id, file]));
  let fileCounts: Record<FileOutcome, number> = { created: 0, updated: 0, unchanged: 0 };
  for (const file of files.files) {
    const result = await migrateFile(file, source, target, libraryById, state);
    if (result.outcome !== 'unchanged') {
      process.stdout.write(`${state.dryRun ? 'would upload' : 'uploading'} ${file.path} (${result.outcome})\n`);
    }
    targetFiles.set(file.key, result.file);
    fileCounts = { ...fileCounts, [result.outcome]: fileCounts[result.outcome] + 1 };
  }

  const targetFile = (key: string): StrapiFile | null => {
    const file = targetFiles.get(key);
    if (file === undefined) throw new MigrationError(`No migrated file for ${key}`);
    if (file === null && !state.dryRun) throw new MigrationError(`File ${key} was not uploaded`);
    return file;
  };
  const mapping: Mapping = {
    document: (contentType, documentId) => {
      const mapped = state.documentId(contentType, documentId);
      if (mapped) return mapped;
      if (state.dryRun) return `new:${documentId}`;
      throw new MigrationError(`${contentType} ${documentId} is referenced but was not migrated`);
    },
    fileId: (file) => targetFile(`file:${file.id}`)?.id ?? `new:file:${file.id}`,
    fileObject: (file) => z.json().parse(targetFile(`file:${file.id}`) ?? { new: file.id }),
    text: (value) =>
      replaceUploadReferences(value, config.sourceUrl, (uploadPath, absolute) => {
        const reference = files.byPath.get(uploadPath);
        if (!reference) throw new MigrationError(`No migrated file for ${uploadPath}`);
        const migrated = targetFile(reference.file.key);
        if (!migrated) return null;
        const url = (reference.format && migrated.formats?.[reference.format]?.url) || migrated.url;
        return absolute ? new URL(url, config.publicUrl).href : url;
      }),
    unwrapInvalidLink: () => config.unlinkInvalidLinks,
  };

  const results: [string, Counts][] = [];
  for (const contentType of model.contentTypes) {
    const counts = await migrateContentType(
      model,
      contentType,
      sourceSnapshots.get(contentType) ?? new Map(),
      targetSnapshots.get(contentType) ?? new Map(),
      target,
      state,
      mapping,
    );
    results.push([contentType.uid, counts]);
  }

  const orphans = model.contentTypes.flatMap((contentType) => {
    const sourceIds = new Set(sourceSnapshots.get(contentType)?.keys() ?? []);
    const stale = [...(targetSnapshots.get(contentType)?.keys() ?? [])].filter(
      (targetId) => ![...sourceIds].some((sourceId) => state.documentId(contentType.uid, sourceId) === targetId),
    );
    return contentType.kind === 'collectionType' && stale.length > 0 ? [`${contentType.uid}: ${stale.join(', ')}`] : [];
  });

  const columns = ['documents', 'versions', 'created', 'updated', 'unchanged'] as const;
  const width = Math.max(...results.map(([uid]) => uid.length), 'media files'.length);
  const row = (label: string, cells: readonly (string | number)[]) =>
    `${label.padEnd(width)}  ${cells.map((cell) => String(cell).padStart(9)).join(' ')}\n`;
  process.stdout.write(`\n${state.dryRun ? 'Dry run, nothing was written.\n' : ''}`);
  process.stdout.write(row('', columns));
  for (const [uid, counts] of results) process.stdout.write(row(uid, columns.map((column) => counts[column])));
  process.stdout.write(
    row('media files', [files.files.length, '', fileCounts.created, fileCounts.updated, fileCounts.unchanged]),
  );
  for (const [key, documents] of filled) {
    process.stdout.write(`\nFilled empty ${key} in ${documents.size} documents as requested with --fill.`);
  }
  if (invalidLinks.length > 0) {
    process.stdout.write(`\nReplaced ${invalidLinks.length} invalid blocks links by their text as requested.`);
  }
  for (const [key, versions] of dropped) {
    process.stdout.write(`\nDropped ${key} from ${versions} versions as requested with --drop.`);
  }
  if (lost.length > 0) {
    process.stdout.write(`\nLost by dropping, accepted with --drop-anyway:\n  ${lost.join('\n  ')}`);
  }
  if (config.seedMenu) {
    process.stdout.write(
      seeded.length > 0
        ? `\n${state.dryRun ? 'Would seed' : 'Seeded'} the Global Information menu in ${seeded.join(', ')} as requested with --seed-menu.`
        : '\nKept the menu already on the target; --seed-menu only fills an empty one.',
    );
  }
  process.stdout.write(filled.size > 0 || invalidLinks.length > 0 || dropped.size > 0 || lost.length > 0 || config.seedMenu ? '\n' : '');
  if (orphans.length > 0) {
    process.stdout.write(
      `\nThese target documents no longer exist on the source and were left alone:\n  ${orphans.join('\n  ')}\n`,
    );
  }
};

main().catch((error: unknown) => {
  process.stderr.write(`\n${error instanceof MigrationError ? error.message : error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
