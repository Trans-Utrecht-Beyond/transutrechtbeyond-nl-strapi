import { z } from 'zod';
import { componentAttributes, type Attributes, type ContentModel } from './content-model.mts';
import { MigrationError } from './errors.mts';
import { fileSchema, type Query, type StrapiFile } from './strapi-client.mts';

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type Payload = { readonly [key: string]: Json };

export type Mapping = {
  readonly document: (contentType: string, documentId: string) => Json;
  readonly fileId: (file: StrapiFile) => Json;
  readonly fileObject: (file: StrapiFile) => Json;
  readonly text: (value: string) => string;
  readonly unwrapInvalidLink: (url: string) => boolean;
};

const allowedLinkProtocols = new Set(['http:', 'https:', 'ftp:', 'mailto:', 'tel:']);
export const isValidBlocksLink = (url: string): boolean =>
  url !== '#' &&
  allowedLinkProtocols.has(
    URL.parse(url.startsWith('/') || url.startsWith('#') ? `https://example.org${url}` : url)?.protocol ?? '',
  );

export const entrySystemKeys: ReadonlySet<string> = new Set(['id', 'documentId', 'locale', 'localizations', 'createdAt', 'updatedAt', 'publishedAt']);
const componentSystemKeys = new Set(['id', '__component']);

const json = z.json();
const relationSchema = z.looseObject({ documentId: z.string() });
const recordSchema = z.record(z.string(), z.unknown());

const isRecord = (value: Json): value is { readonly [key: string]: Json } =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const rewriteStrings = (value: Json, mapping: Mapping): Json => {
  if (typeof value === 'string') return mapping.text(value);
  if (Array.isArray(value)) return value.map((item: Json) => rewriteStrings(item, mapping));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, rewriteStrings(item, mapping)]));
  return value;
};

const isInvalidLink = (value: Json, mapping: Mapping): value is { readonly children: readonly Json[] } =>
  isRecord(value) &&
  value.type === 'link' &&
  typeof value.url === 'string' &&
  Array.isArray(value.children) &&
  !isValidBlocksLink(value.url) &&
  mapping.unwrapInvalidLink(value.url);

const rewriteBlocks = (value: Json, mapping: Mapping): Json => {
  if (Array.isArray(value)) {
    return value.flatMap((item: Json): Json[] =>
      isInvalidLink(item, mapping) ? item.children.map((child) => rewriteBlocks(child, mapping)) : [rewriteBlocks(item, mapping)],
    );
  }
  if (isRecord(value)) {
    const isImageNode = value.type === 'image';
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        isImageNode && key === 'image' ? mapping.fileObject(asFile(item, 'blocks image')) : rewriteBlocks(item, mapping),
      ]),
    );
  }
  return rewriteStrings(value, mapping);
};

const asList = (value: unknown, where: string): unknown[] => {
  if (value === null) return [];
  if (!Array.isArray(value)) throw new MigrationError(`${where}: expected a list, got ${JSON.stringify(value)}`);
  return value;
};

const asRecord = (value: unknown, where: string): Record<string, unknown> => {
  const parsed = recordSchema.safeParse(value);
  if (!parsed.success) throw new MigrationError(`${where}: expected an object, got ${JSON.stringify(value)}`);
  return parsed.data;
};

const asJson = (value: unknown, where: string): Json => {
  const parsed = json.safeParse(value);
  if (!parsed.success) throw new MigrationError(`${where}: value is not plain JSON`);
  return parsed.data;
};

const asFile = (value: unknown, where: string): StrapiFile => {
  const parsed = fileSchema.safeParse(value);
  if (!parsed.success) throw new MigrationError(`${where}: unexpected media shape:\n${z.prettifyError(parsed.error)}`);
  return parsed.data;
};

const asRelation = (value: unknown, where: string): string => {
  const parsed = relationSchema.safeParse(value);
  if (!parsed.success) throw new MigrationError(`${where}: unexpected relation shape ${JSON.stringify(value)}`);
  return parsed.data.documentId;
};

export const toPayload = (
  model: ContentModel,
  attributes: Attributes,
  entry: Readonly<Record<string, unknown>>,
  mapping: Mapping,
  where: string,
  systemKeys: ReadonlySet<string> = entrySystemKeys,
): Payload => {
  const unknownKeys = Object.keys(entry).filter((key) => !(key in attributes) && !systemKeys.has(key));
  if (unknownKeys.length > 0) {
    throw new MigrationError(`${where}: fields ${unknownKeys.join(', ')} are not in the schema in this repository`);
  }

  return Object.fromEntries(
    Object.entries(attributes).map(([name, attribute]): [string, Json] => {
      const at = `${where}.${name}`;
      if (!(name in entry)) throw new MigrationError(`${at}: missing from the response`);
      const value = entry[name];

      switch (attribute.type) {
        case 'media':
          return attribute.multiple
            ? [name, asList(value, at).map((file) => mapping.fileId(asFile(file, at)))]
            : [name, value === null ? null : mapping.fileId(asFile(value, at))];
        case 'relation':
          return attribute.multiple
            ? [name, asList(value, at).map((related) => mapping.document(attribute.target, asRelation(related, at)))]
            : [name, value === null ? null : mapping.document(attribute.target, asRelation(value, at))];
        case 'component': {
          const component = componentAttributes(model.components, attribute.component);
          const convert = (item: unknown, index: number): Payload =>
            toPayload(model, component, asRecord(item, at), mapping, `${at}[${index}]`, componentSystemKeys);
          return attribute.repeatable
            ? [name, asList(value, at).map(convert)]
            : [name, value === null ? null : convert(value, 0)];
        }
        case 'dynamiczone':
          return [
            name,
            asList(value, at).map((item, index) => {
              const record = asRecord(item, at);
              const uid = z.string().parse(record.__component);
              if (!attribute.components.includes(uid)) {
                throw new MigrationError(`${at}[${index}]: component ${uid} is not allowed in this dynamic zone`);
              }
              const component = componentAttributes(model.components, uid);
              return { __component: uid, ...toPayload(model, component, record, mapping, `${at}[${index}]`, componentSystemKeys) };
            }),
          ];
        case 'blocks':
          return [name, rewriteBlocks(asJson(value, at), mapping)];
        default:
          return [name, rewriteStrings(asJson(value, at), mapping)];
      }
    }),
  );
};

export const populateFor = (model: ContentModel, attributes: Attributes): Query =>
  Object.fromEntries(
    Object.entries(attributes).flatMap(([name, attribute]): [string, Query[string]][] => {
      const nested = (uid: string): Query[string] => {
        const populate = populateFor(model, componentAttributes(model.components, uid));
        return Object.keys(populate).length > 0 ? { populate } : true;
      };
      switch (attribute.type) {
        case 'media':
          return [[name, true]];
        case 'relation':
          return [[name, { fields: ['documentId'] }]];
        case 'component':
          return [[name, nested(attribute.component)]];
        case 'dynamiczone':
          return [[name, { on: Object.fromEntries(attribute.components.map((uid) => [uid, nested(uid)])) }]];
        default:
          return [];
      }
    }),
  );

export const canonical = (value: Json): string =>
  JSON.stringify(value, (_key, item: Json) =>
    isRecord(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item,
  );

export const identityMapping: Mapping = {
  document: (_contentType, documentId) => documentId,
  fileId: (file) => file.id,
  fileObject: (file) => asJson(file, 'file'),
  text: (value) => value,
  unwrapInvalidLink: () => false,
};
