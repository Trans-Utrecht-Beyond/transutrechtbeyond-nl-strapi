import path from 'node:path';
import { z } from 'zod';
import { MigrationError } from './errors.mts';
import type { State } from './state.mts';
import { fileSchema, type ReadClient, type StrapiFile, type WriteClient } from './strapi-client.mts';

export type SourceFile = {
  readonly key: string;
  readonly path: string;
  readonly name: string;
  readonly mime: string | null;
  readonly alternativeText: string | null;
  readonly caption: string | null;
  readonly focalPoint: { readonly x: number; readonly y: number } | null;
  readonly formatPaths: ReadonlyMap<string, string>;
};

const uploadsPath = /^\/uploads\/[^/]+$/;

const urlLike = /https?:\/\/[^\s"'<>()]*[^\s"'<>().,;:!?]|(?<![^\s"'(=])\/uploads\/[^\s"'<>()]*[^\s"'<>().,;:!?]/g;

export const fromStrapiFile = (file: StrapiFile): SourceFile => {
  if (!uploadsPath.test(file.url)) {
    throw new MigrationError(
      `Source file ${file.id} has URL ${file.url}; only the local upload provider (/uploads/…) is supported`,
    );
  }
  return {
    key: `file:${file.id}`,
    path: file.url,
    name: file.name,
    mime: file.mime,
    alternativeText: file.alternativeText ?? null,
    caption: file.caption ?? null,
    focalPoint: file.focalPoint ?? null,
    formatPaths: new Map(Object.entries(file.formats ?? {}).map(([format, { url }]) => [format, url])),
  };
};

export const fromReferencedPath = (uploadPath: string): SourceFile => {
  const { name, ext } = path.parse(decodeURIComponent(uploadPath));
  return {
    key: `url:${uploadPath}`,
    path: uploadPath,
    name: `${name.replace(/_[0-9a-f]{10}$/, '')}${ext}`,
    mime: null,
    alternativeText: null,
    caption: null,
    focalPoint: null,
    formatPaths: new Map(),
  };
};

export const replaceUploadReferences = (
  text: string,
  sourceBase: URL,
  replace: (uploadPath: string, absolute: boolean) => string | null,
): string =>
  text.replace(urlLike, (match) => {
    const url = new URL(match, sourceBase);
    if (url.origin !== sourceBase.origin || !url.pathname.startsWith('/uploads/')) return match;
    return replace(url.pathname, match.startsWith('http')) ?? match;
  });

export const listSourceLibrary = (source: ReadClient): Promise<StrapiFile[] | null> =>
  source.find('/api/upload/files', {}, z.array(fileSchema), [401, 403]);

export const listTargetLibrary = (target: ReadClient): Promise<StrapiFile[]> =>
  target.get('/api/upload/files', {}, z.array(fileSchema));

const fileInfo = (file: SourceFile, clearWith: '' | null) =>
  JSON.stringify({
    name: file.name,
    alternativeText: file.alternativeText ?? clearWith,
    caption: file.caption ?? clearWith,
    ...(file.focalPoint ? { focalPoint: file.focalPoint } : {}),
  });

const sameInfo = (file: SourceFile, target: StrapiFile): boolean =>
  file.name === target.name &&
  (file.alternativeText ?? '') === (target.alternativeText ?? '') &&
  (file.caption ?? '') === (target.caption ?? '');

export type FileOutcome = 'created' | 'updated' | 'unchanged';

const declaredForUpload = async (file: SourceFile, blob: Blob): Promise<Blob> =>
  file.mime === null || file.mime === blob.type
    ? blob
    : new Blob([await blob.arrayBuffer()], { type: 'application/octet-stream' });

export const migrateFile = async (
  file: SourceFile,
  source: ReadClient,
  target: WriteClient,
  targetLibrary: ReadonlyMap<number, StrapiFile>,
  state: State,
): Promise<{ outcome: FileOutcome; file: StrapiFile | null }> => {
  const existing = targetLibrary.get(state.fileId(file.key) ?? Number.NaN);

  if (existing && sameInfo(file, existing)) return { outcome: 'unchanged', file: existing };

  if (existing) {
    if (state.dryRun) return { outcome: 'updated', file: existing };
    const form = new FormData();
    form.append('fileInfo', fileInfo(file, ''));
    return { outcome: 'updated', file: await target.upload(form, { id: existing.id }, fileSchema) };
  }

  if (state.dryRun) return { outcome: 'created', file: null };
  const form = new FormData();
  form.append('files', await declaredForUpload(file, await source.download(new URL(file.path, source.baseUrl))), file.name);
  form.append('fileInfo', fileInfo(file, null));
  const [uploaded] = await target.upload(form, {}, z.tuple([fileSchema]));
  await state.recordFile(file.key, uploaded.id);
  return { outcome: 'created', file: uploaded };
};
