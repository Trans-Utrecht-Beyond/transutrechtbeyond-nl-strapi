import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { MigrationError } from './errors.mts';

const localizedOption = z
  .looseObject({ i18n: z.looseObject({ localized: z.boolean() }).optional() })
  .optional();

const scalarTypes = [
  'string',
  'text',
  'richtext',
  'email',
  'uid',
  'enumeration',
  'integer',
  'biginteger',
  'float',
  'decimal',
  'date',
  'time',
  'datetime',
  'timestamp',
  'boolean',
  'json',
  'blocks',
] as const;

const required = z.boolean().default(false);

const scalarAttribute = z.looseObject({
  type: z.enum(scalarTypes),
  required,
  pluginOptions: localizedOption,
});

const mediaAttribute = z.looseObject({
  type: z.literal('media'),
  multiple: z.boolean().default(false),
  required,
  pluginOptions: localizedOption,
});

const relationAttribute = z
  .looseObject({
    type: z.literal('relation'),
    required,
    relation: z.enum(['oneToOne', 'oneToMany', 'manyToOne', 'manyToMany']),
    target: z.string().startsWith('api::', {
      message: 'relations to plugin types (such as users) are not migrated',
    }),
    mappedBy: z.never({ message: 'bidirectional relations are not supported' }).optional(),
    inversedBy: z.never({ message: 'bidirectional relations are not supported' }).optional(),
  })
  .transform((attribute) => ({
    ...attribute,
    multiple: attribute.relation === 'oneToMany' || attribute.relation === 'manyToMany',
  }));

const componentAttribute = z.looseObject({
  type: z.literal('component'),
  component: z.string(),
  repeatable: z.boolean().default(false),
  required,
  pluginOptions: localizedOption,
});

const dynamicZoneAttribute = z.looseObject({
  type: z.literal('dynamiczone'),
  components: z.array(z.string()),
  required,
  pluginOptions: localizedOption,
});

const attributeTypes = [...scalarTypes, 'media', 'relation', 'component', 'dynamiczone'];

const attributeSchema = z.discriminatedUnion('type', [
  scalarAttribute,
  mediaAttribute,
  relationAttribute,
  componentAttribute,
  dynamicZoneAttribute,
]);

export type Attribute = z.infer<typeof attributeSchema>;
export type Attributes = Readonly<Record<string, Attribute>>;

const contentTypeSchema = z.looseObject({
  kind: z.enum(['collectionType', 'singleType']),
  info: z.looseObject({ singularName: z.string(), pluralName: z.string() }),
  options: z.looseObject({ draftAndPublish: z.boolean().default(false) }).default({ draftAndPublish: false }),
  pluginOptions: localizedOption,
  attributes: z.record(z.string(), z.unknown()),
});

const componentSchema = z.looseObject({
  attributes: z.record(z.string(), z.unknown()),
});

export type ContentType = {
  readonly uid: string;
  readonly kind: 'collectionType' | 'singleType';
  readonly route: string;
  readonly draftAndPublish: boolean;
  readonly localized: boolean;
  readonly attributes: Attributes;
};

export type ContentModel = {
  readonly contentTypes: readonly ContentType[];
  readonly components: ReadonlyMap<string, Attributes>;
};

const readJson = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, 'utf8'));

const subdirectories = async (directory: string): Promise<string[]> =>
  (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

const parseAttributes = (owner: string, raw: Record<string, unknown>): Attributes =>
  Object.fromEntries(
    Object.entries(raw).map(([name, value]) => {
      const type = z.looseObject({ type: z.string() }).safeParse(value);
      if (!type.success || !attributeTypes.includes(type.data.type)) {
        throw new MigrationError(
          `${owner}.${name} has attribute type "${type.data?.type ?? 'unknown'}", which this script cannot migrate`,
        );
      }
      const attribute = attributeSchema.safeParse(value);
      if (!attribute.success) {
        throw new MigrationError(`${owner}.${name} cannot be migrated:\n${z.prettifyError(attribute.error)}`);
      }
      return [name, attribute.data];
    }),
  );

const loadComponents = async (componentsDir: string): Promise<Map<string, Attributes>> => {
  const entries = await Promise.all(
    (await subdirectories(componentsDir)).flatMap(async (category) => {
      const files = (await readdir(path.join(componentsDir, category))).filter((file) => file.endsWith('.json'));
      return Promise.all(
        files.map(async (file) => {
          const uid = `${category}.${path.basename(file, '.json')}`;
          const schema = componentSchema.parse(await readJson(path.join(componentsDir, category, file)));
          return [uid, parseAttributes(uid, schema.attributes)] as const;
        }),
      );
    }),
  );
  return new Map(entries.flat());
};

const loadContentTypes = async (apiDir: string): Promise<ContentType[]> => {
  const nested = await Promise.all(
    (await subdirectories(apiDir)).map(async (apiName) => {
      const typesDir = path.join(apiDir, apiName, 'content-types');
      return Promise.all(
        (await subdirectories(typesDir)).map(async (typeName): Promise<ContentType> => {
          const uid = `api::${apiName}.${typeName}`;
          const schema = contentTypeSchema.parse(await readJson(path.join(typesDir, typeName, 'schema.json')));
          return {
            uid,
            kind: schema.kind,
            route: schema.kind === 'singleType' ? schema.info.singularName : schema.info.pluralName,
            draftAndPublish: schema.options.draftAndPublish,
            localized: schema.pluginOptions?.i18n?.localized === true,
            attributes: parseAttributes(uid, schema.attributes),
          };
        }),
      );
    }),
  );
  return nested.flat();
};

const relationTargets = (attributes: Attributes, components: ReadonlyMap<string, Attributes>): string[] =>
  Object.values(attributes).flatMap((attribute) => {
    switch (attribute.type) {
      case 'relation':
        return [attribute.target];
      case 'component':
        return relationTargets(componentAttributes(components, attribute.component), components);
      case 'dynamiczone':
        return attribute.components.flatMap((uid) => relationTargets(componentAttributes(components, uid), components));
      default:
        return [];
    }
  });

export const componentAttributes = (components: ReadonlyMap<string, Attributes>, uid: string): Attributes => {
  const attributes = components.get(uid);
  if (!attributes) throw new MigrationError(`Component ${uid} is referenced but has no schema in src/components`);
  return attributes;
};

const dependencyOrder = (contentTypes: ContentType[], components: ReadonlyMap<string, Attributes>): ContentType[] => {
  const byUid = new Map(contentTypes.map((contentType) => [contentType.uid, contentType]));
  const visit = (ordered: ContentType[], contentType: ContentType, trail: readonly string[]): ContentType[] => {
    if (ordered.includes(contentType)) return ordered;
    if (trail.includes(contentType.uid)) {
      throw new MigrationError(`Relation cycle between content types: ${[...trail, contentType.uid].join(' -> ')}`);
    }
    const withDependencies = relationTargets(contentType.attributes, components).reduce((acc, target) => {
      const dependency = byUid.get(target);
      if (!dependency) throw new MigrationError(`${contentType.uid} relates to ${target}, which has no schema in src/api`);
      return visit(acc, dependency, [...trail, contentType.uid]);
    }, ordered);
    return [...withDependencies, contentType];
  };
  return contentTypes.reduce<ContentType[]>((ordered, contentType) => visit(ordered, contentType, []), []);
};

export const loadContentModel = async (projectRoot: string): Promise<ContentModel> => {
  const components = await loadComponents(path.join(projectRoot, 'src', 'components'));
  const contentTypes = await loadContentTypes(path.join(projectRoot, 'src', 'api'));
  return { contentTypes: dependencyOrder(contentTypes, components), components };
};
