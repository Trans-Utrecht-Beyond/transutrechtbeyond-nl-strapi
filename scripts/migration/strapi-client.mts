import { z } from 'zod';
import { MigrationError } from './errors.mts';

type QueryValue = string | number | boolean | undefined | readonly QueryValue[] | Query;
export type Query = { readonly [key: string]: QueryValue };

const isList = (value: QueryValue): value is readonly QueryValue[] => Array.isArray(value);

export const encodeQuery = (query: Query): string => {
  const pairs = (key: string, value: QueryValue): [string, string][] => {
    if (value === undefined) return [];
    if (isList(value)) return value.flatMap((item, index) => pairs(`${key}[${index}]`, item));
    if (typeof value === 'object') {
      return Object.entries(value).flatMap(([name, item]) => pairs(key === '' ? name : `${key}[${name}]`, item));
    }
    return [[key, String(value)]];
  };
  return new URLSearchParams(pairs('', query)).toString();
};

export const entrySchema = z.looseObject({
  documentId: z.string(),
  locale: z.string().nullable().optional(),
  publishedAt: z.string().nullable().optional(),
});
export type Entry = z.infer<typeof entrySchema>;

export const listResponseSchema = z.object({
  data: z.array(entrySchema),
  meta: z.looseObject({
    pagination: z.object({ page: z.number(), pageSize: z.number(), pageCount: z.number(), total: z.number() }),
  }),
});

export const singleResponseSchema = z.object({ data: entrySchema });

export const fileSchema = z.looseObject({
  id: z.number(),
  name: z.string(),
  alternativeText: z.string().nullable().optional(),
  caption: z.string().nullable().optional(),
  focalPoint: z.object({ x: z.number(), y: z.number() }).nullable().optional(),
  url: z.string(),
  mime: z.string(),
  formats: z.record(z.string(), z.looseObject({ url: z.string() })).nullable().optional(),
});
export type StrapiFile = z.infer<typeof fileSchema>;

export class HttpError extends MigrationError {
  override name = 'HttpError';
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

const strapiErrorSchema = z.looseObject({
  error: z.looseObject({ message: z.string(), details: z.unknown().optional() }),
});

const describeFailure = async (response: Response): Promise<string> => {
  const body = await response.text();
  const parsed = z
    .string()
    .transform((text, context) => {
      try {
        return JSON.parse(text);
      } catch {
        context.addIssue({ code: 'custom', message: 'not JSON' });
        return z.NEVER;
      }
    })
    .pipe(strapiErrorSchema)
    .safeParse(body);
  if (!parsed.success) return body.slice(0, 500);
  const details = JSON.stringify(parsed.data.error.details ?? {});
  return details === '{}' ? parsed.data.error.message : `${parsed.data.error.message} ${details}`;
};

export type ReadClient = {
  readonly label: string;
  readonly baseUrl: URL;
  get<T>(path: string, query: Query, schema: z.ZodType<T>): Promise<T>;
  find<T>(path: string, query: Query, schema: z.ZodType<T>, absentOn?: readonly number[]): Promise<T | null>;
  download(url: URL): Promise<Blob>;
};

export type WriteClient = ReadClient & {
  send<T>(method: 'POST' | 'PUT', path: string, query: Query, body: unknown, schema: z.ZodType<T>): Promise<T>;
  upload<T>(form: FormData, query: Query, schema: z.ZodType<T>): Promise<T>;
};

export const createClient = (label: string, baseUrl: URL, token: string | undefined): WriteClient => {
  const authorization: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};

  const request = async <T,>(
    method: string,
    path: string,
    query: Query,
    init: { body?: string | FormData; headers?: Record<string, string> },
    schema: z.ZodType<T>,
    absentOn: readonly number[],
  ): Promise<T | null> => {
    const url = new URL(path, baseUrl);
    url.search = encodeQuery(query);
    const response = await fetch(url, {
      method,
      body: init.body,
      headers: { ...authorization, ...init.headers },
      signal: AbortSignal.timeout(120_000),
    });
    if (absentOn.includes(response.status)) return null;
    if (!response.ok) {
      throw new HttpError(
        `${label}: ${method} ${url.pathname}${url.search} failed with ${response.status}: ${await describeFailure(response)}`,
        response.status,
      );
    }
    const parsed = schema.safeParse(await response.json());
    if (!parsed.success) {
      throw new MigrationError(
        `${label}: unexpected response shape from ${method} ${url.pathname}:\n${z.prettifyError(parsed.error)}`,
      );
    }
    return parsed.data;
  };

  const expectPresent = <T,>(value: T | null): T => {
    if (value === null) throw new MigrationError(`${label}: response unexpectedly absent`);
    return value;
  };

  return {
    label,
    baseUrl,
    get: async (path, query, schema) => expectPresent(await request('GET', path, query, {}, schema, [])),
    find: (path, query, schema, absentOn = [404]) => request('GET', path, query, {}, schema, absentOn),
    send: async (method, path, query, body, schema) =>
      expectPresent(
        await request(method, path, query, { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }, schema, []),
      ),
    upload: async (form, query, schema) => expectPresent(await request('POST', '/api/upload', query, { body: form }, schema, [])),
    download: async (url) => {
      const response = await fetch(url, { signal: AbortSignal.timeout(600_000) });
      if (!response.ok) throw new HttpError(`${label}: downloading ${url} failed with ${response.status}`, response.status);
      return response.blob();
    },
  };
};

export const readOnly = (client: WriteClient): ReadClient => ({
  label: client.label,
  baseUrl: client.baseUrl,
  get: client.get,
  find: client.find,
  download: client.download,
});
