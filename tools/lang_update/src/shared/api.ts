import { z } from 'zod';
import { CATEGORIES } from './domain';

/** 请求侧共享 schema（响应 DTO 见 domain.ts）。 */

export const createRunSchema = z.object({
  versionId: z.string().trim().min(1).max(64),
});

export const fetchRunSchema = z.object({
  refresh: z.boolean().default(false),
});

export const refreshManifestSchema = z.object({}).default({});

export const createBaselineSchema = z.object({
  versionId: z.string().trim().min(1).max(64),
  note: z.string().trim().max(1000).nullable().optional(),
});

export const listVersionsQuerySchema = z.object({
  query: z.string().trim().max(64).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(10),
});

export const listRunsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
});

const categoriesSchema = z
  .string()
  .transform((raw) =>
    raw
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0),
  )
  .pipe(z.array(z.enum(CATEGORIES)).min(1));

export const queueQuerySchema = z.object({
  category: categoriesSchema.optional(),
  term: z.enum(['none', 'hit', 'violation', 'untranslated']).optional(),
  q: z.string().trim().max(200).optional(),
  sort: z.enum(['category', 'key', 'term']).default('category'),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export type QueueQuery = z.infer<typeof queueQuerySchema>;

export const updateSettingsSchema = z.object({
  actorName: z.string().trim().min(1).max(64),
});

export const jobIdParamsSchema = z.object({
  id: z.string().trim().min(1),
});
