import { z } from 'zod';
import { GLOSSARY_STATUSES, SEVERITIES } from './domain';

/** 术语 severity / status 枚举，与数据库 CHECK 约束保持一致。 */
export const severitySchema = z.enum(SEVERITIES);
export const glossaryStatusSchema = z.enum(GLOSSARY_STATUSES);

const text = (max: number) => z.string().trim().max(max);
const nullableText = (max: number) => text(max).nullable();

/** matcher id 目前只允许已注册的 exact；服务层再校验一次注册表。 */
export const matchModeSchema = z.string().trim().min(1).max(32);

const aliasesSchema = z.array(text(200).min(1)).max(20);

export const glossaryCreateSchema = z.object({
  en: text(200).min(1),
  aliases: aliasesSchema.default([]),
  zhCn: nullableText(400).optional(),
  zhMeme: text(400).min(1),
  sfw: nullableText(400).optional(),
  sfc: nullableText(400).optional(),
  notes: nullableText(2000).optional(),
  severity: severitySchema.default('warn'),
  matchMode: matchModeSchema.default('exact'),
});

export type GlossaryCreateInput = z.infer<typeof glossaryCreateSchema>;

export const glossaryUpdateSchema = z.object({
  en: text(200).min(1).optional(),
  aliases: aliasesSchema.optional(),
  zhCn: nullableText(400).optional(),
  zhMeme: text(400).min(1).optional(),
  sfw: nullableText(400).optional(),
  sfc: nullableText(400).optional(),
  notes: nullableText(2000).optional(),
  severity: severitySchema.optional(),
  matchMode: matchModeSchema.optional(),
  expectedRevision: z.number().int().positive(),
});

export type GlossaryUpdateInput = z.infer<typeof glossaryUpdateSchema>;

export const glossaryApproveSchema = z.object({
  expectedRevision: z.number().int().positive(),
  note: nullableText(1000).optional(),
});

export type GlossaryApproveInput = z.infer<typeof glossaryApproveSchema>;

export const glossaryDeprecateSchema = z.object({
  expectedRevision: z.number().int().positive().optional(),
  note: nullableText(1000).optional(),
});

export type GlossaryDeprecateInput = z.infer<typeof glossaryDeprecateSchema>;

export const termMatchPreviewSchema = z.object({
  text: z.string().min(1).max(10_000),
  includeDraft: z.boolean().default(false),
});

export type TermMatchPreviewInput = z.infer<typeof termMatchPreviewSchema>;

export const glossaryListQuerySchema = z.object({
  status: z
    .enum(['active', 'all', 'draft', 'approved', 'deprecated'])
    .default('active'),
  q: z.string().trim().max(200).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export type GlossaryListQuery = z.infer<typeof glossaryListQuerySchema>;
