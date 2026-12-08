import { readFile, rename, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { MigrationError } from './errors.mts';

const stateSchema = z.object({
  version: z.literal(1),
  source: z.string(),
  target: z.string(),
  documents: z.record(z.string(), z.record(z.string(), z.string())),
  files: z.record(z.string(), z.number()),
});

type StateData = z.infer<typeof stateSchema>;

export type State = {
  readonly dryRun: boolean;
  readonly isEmpty: boolean;
  documentId(contentType: string, sourceDocumentId: string): string | undefined;
  fileId(key: string): number | undefined;
  mappedDocumentIds(contentType: string): ReadonlySet<string>;
  mappedFileIds(): ReadonlySet<number>;
  recordDocument(contentType: string, sourceDocumentId: string, targetDocumentId: string): Promise<void>;
  recordFile(key: string, targetFileId: number): Promise<void>;
};

const readExisting = async (file: string): Promise<unknown> => {
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
};

export const openState = async (file: string, source: URL, target: URL, dryRun: boolean): Promise<State> => {
  const raw = await readExisting(file);
  const parsed = raw === null ? null : stateSchema.safeParse(raw);
  if (parsed && !parsed.success) throw new MigrationError(`State file ${file} is malformed:\n${z.prettifyError(parsed.error)}`);

  let data: StateData = parsed?.data ?? { version: 1, source: source.href, target: target.href, documents: {}, files: {} };
  if (data.source !== source.href || data.target !== target.href) {
    throw new MigrationError(
      `State file ${file} belongs to ${data.source} -> ${data.target}, not ${source.href} -> ${target.href}`,
    );
  }

  const persist = async (next: StateData): Promise<void> => {
    data = next;
    if (dryRun) return;
    await writeFile(`${file}.tmp`, `${JSON.stringify(next, null, 2)}\n`);
    await rename(`${file}.tmp`, file);
  };

  return {
    dryRun,
    isEmpty: Object.keys(data.files).length === 0 && Object.keys(data.documents).length === 0,
    documentId: (contentType, sourceDocumentId) => data.documents[contentType]?.[sourceDocumentId],
    fileId: (key) => data.files[key],
    mappedDocumentIds: (contentType) => new Set(Object.values(data.documents[contentType] ?? {})),
    mappedFileIds: () => new Set(Object.values(data.files)),
    recordDocument: (contentType, sourceDocumentId, targetDocumentId) =>
      persist({
        ...data,
        documents: {
          ...data.documents,
          [contentType]: { ...data.documents[contentType], [sourceDocumentId]: targetDocumentId },
        },
      }),
    recordFile: (key, targetFileId) => persist({ ...data, files: { ...data.files, [key]: targetFileId } }),
  };
};
