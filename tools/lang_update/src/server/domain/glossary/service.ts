import { readFileSync } from 'node:fs';
import type {
  GlossaryEntryDto,
  GlossaryMetaDto,
  GlossaryRevisionDto,
  GlossaryStatus,
} from '../../../shared/domain';
import type {
  GlossaryApproveInput,
  GlossaryCreateInput,
  GlossaryDeprecateInput,
  GlossaryListQuery,
  GlossaryUpdateInput,
} from '../../../shared/glossary';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { AppError } from '../../lib/http';
import { newId } from '../../lib/ids';
import { parseJsonColumn } from '../../lib/json';
import { atomicWriteFile, fileExists } from '../../lib/paths';
import { nowIso } from '../../lib/time';
import type { MatcherRegistry } from './matcher';
import {
  buildSnapshot,
  computeApprovedHash,
  emptyApprovedHash,
  entryToSnapshotEntry,
  parseSnapshot,
  serializeSnapshot,
  type GlossarySnapshot,
  type GlossarySnapshotEntry,
} from './snapshot';
import type {
  GlossaryAliasRow,
  GlossaryMetaRow,
  GlossaryRevisionRow,
  GlossaryRow,
  TermPhrase,
} from './types';

function emptyToNull(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function likeEscape(raw: string): string {
  return raw.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function normalizeAliases(en: string, aliases: string[]): string[] {
  const seen = new Set<string>([en.trim().toLowerCase()]);
  const result: string[] = [];
  for (const raw of aliases) {
    const alias = raw.trim();
    if (alias.length === 0) continue;
    const key = alias.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(alias);
  }
  return result;
}

export class GlossaryService {
  constructor(
    private readonly db: Database,
    private readonly config: AppConfig,
    private readonly matchers: MatcherRegistry,
  ) {}

  // ---------- 读取 ----------

  getMeta(): GlossaryMetaDto {
    const row = this.db.get<GlossaryMetaRow>('SELECT * FROM glossary_meta WHERE id = 1');
    if (!row) throw new AppError(500, 'INTERNAL_ERROR', 'glossary_meta 未初始化');
    return {
      revision: row.revision,
      approvedHash: row.approved_hash,
      updatedAt: row.updated_at,
    };
  }

  list(query: GlossaryListQuery): {
    items: GlossaryEntryDto[];
    total: number;
    page: number;
    pageSize: number;
    glossary: GlossaryMetaDto;
  } {
    const where: string[] = [];
    const params: Array<string | number> = [];

    if (query.status === 'active') {
      where.push("status IN ('draft','approved')");
    } else if (query.status !== 'all') {
      where.push('status = ?');
      params.push(query.status);
    }

    if (query.q !== undefined && query.q.length > 0) {
      const needle = `%${likeEscape(query.q.toLowerCase())}%`;
      where.push(`(
        lower(en) LIKE ? ESCAPE '\\'
        OR lower(zh_meme) LIKE ? ESCAPE '\\'
        OR lower(COALESCE(zh_cn,'')) LIKE ? ESCAPE '\\'
        OR lower(COALESCE(notes,'')) LIKE ? ESCAPE '\\'
        OR EXISTS (
          SELECT 1 FROM glossary_aliases a
          WHERE a.glossary_id = glossary_entries.id
            AND lower(a.alias) LIKE ? ESCAPE '\\'
        )
      )`);
      params.push(needle, needle, needle, needle, needle);
    }

    const whereSql = where.length > 0 ? `WHERE ${where.join(' AND ')}` : '';
    const totalRow = this.db.get<{ total: number }>(
      `SELECT COUNT(*) AS total FROM glossary_entries ${whereSql}`,
      params,
    );
    const total = totalRow?.total ?? 0;

    const offset = (query.page - 1) * query.pageSize;
    const rows = this.db.all<GlossaryRow>(
      `SELECT * FROM glossary_entries ${whereSql}
       ORDER BY updated_at DESC, lower(en) ASC
       LIMIT ? OFFSET ?`,
      [...params, query.pageSize, offset],
    );

    const aliases = this.aliasRows(rows.map((row) => row.id));
    return {
      items: rows.map((row) => this.rowToDto(row, aliases.get(row.id) ?? [])),
      total,
      page: query.page,
      pageSize: query.pageSize,
      glossary: this.getMeta(),
    };
  }

  get(id: string): GlossaryEntryDto {
    const row = this.db.get<GlossaryRow>('SELECT * FROM glossary_entries WHERE id = ?', [id]);
    if (!row) {
      throw new AppError(404, 'GLOSSARY_NOT_FOUND', `术语不存在：${id}`);
    }
    const aliases = this.aliasRows([id]);
    return this.rowToDto(row, aliases.get(id) ?? []);
  }

  revisions(id: string): GlossaryRevisionDto[] {
    const rows = this.db.all<GlossaryRevisionRow>(
      'SELECT * FROM glossary_revisions WHERE glossary_id = ? ORDER BY id DESC',
      [id],
    );
    return rows.map((row) => ({
      id: row.id,
      glossaryId: row.glossary_id,
      revision: row.revision,
      action: row.action,
      before: parseJsonColumn<unknown>(row.before_json, null),
      after: parseJsonColumn<unknown>(row.after_json, null),
      actor: row.actor,
      note: row.note,
      createdAt: row.created_at,
    }));
  }

  // ---------- 写入 ----------

  create(input: GlossaryCreateInput, actor: string): { entry: GlossaryEntryDto; glossary: GlossaryMetaDto } {
    const aliases = normalizeAliases(input.en, input.aliases);
    this.assertMatchModes(input.matchMode, aliases);
    this.assertNoConflict({ en: input.en, aliases });

    const now = nowIso();
    const id = newId();
    let entry!: GlossaryEntryDto;
    const meta = this.db.transaction(() => {
      this.db.run(
        `INSERT INTO glossary_entries (
           id, en, zh_cn, zh_meme, sfw, sfc, notes, severity, status, match_mode, revision,
           created_at, created_by, updated_at, updated_by, approved_at, approved_by
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, 1, ?, ?, ?, ?, NULL, NULL)`,
        [
          id,
          input.en,
          emptyToNull(input.zhCn),
          input.zhMeme,
          emptyToNull(input.sfw),
          emptyToNull(input.sfc),
          emptyToNull(input.notes),
          input.severity,
          input.matchMode,
          now,
          actor,
          now,
          actor,
        ],
      );
      this.insertAliases(id, aliases, now);
      entry = this.get(id);
      this.writeRevision(id, 1, 'created', null, entry, actor, null);
      this.writeAudit(actor, 'glossary.created', id, { en: input.en, status: 'draft' });
      return this.bumpMeta();
    });

    this.writeSnapshotSafe();
    return { entry, glossary: meta };
  }

  update(
    id: string,
    input: GlossaryUpdateInput,
    actor: string,
  ): { entry: GlossaryEntryDto; glossary: GlossaryMetaDto } {
    const before = this.get(id);
    if (input.expectedRevision !== before.revision) {
      throw new AppError(409, 'REVISION_CONFLICT', '术语已被其他人修改，请刷新后重试', {
        currentRevision: before.revision,
      });
    }

    const en = input.en ?? before.en;
    const aliases =
      input.aliases !== undefined ? normalizeAliases(en, input.aliases) : before.aliases;
    const matchMode = input.matchMode ?? before.matchMode;
    this.assertMatchModes(matchMode, aliases);
    this.assertNoConflict({ en, aliases, excludeId: id });

    const now = nowIso();
    let after!: GlossaryEntryDto;
    const meta = this.db.transaction(() => {
      this.db.run(
        `UPDATE glossary_entries SET
           en = ?, zh_cn = ?, zh_meme = ?, sfw = ?, sfc = ?, notes = ?, severity = ?,
           match_mode = ?, revision = revision + 1, updated_at = ?, updated_by = ?
         WHERE id = ?`,
        [
          en,
          input.zhCn !== undefined ? emptyToNull(input.zhCn) : before.zhCn,
          input.zhMeme ?? before.zhMeme,
          input.sfw !== undefined ? emptyToNull(input.sfw) : before.sfw,
          input.sfc !== undefined ? emptyToNull(input.sfc) : before.sfc,
          input.notes !== undefined ? emptyToNull(input.notes) : before.notes,
          input.severity ?? before.severity,
          matchMode,
          now,
          actor,
          id,
        ],
      );
      if (input.aliases !== undefined) {
        this.db.run('DELETE FROM glossary_aliases WHERE glossary_id = ?', [id]);
        this.insertAliases(id, aliases, now);
      }
      after = this.get(id);
      this.writeRevision(id, after.revision, 'updated', before, after, actor, null);
      this.writeAudit(actor, 'glossary.updated', id, {
        en: after.en,
        status: after.status,
        revision: after.revision,
      });
      return this.bumpMeta();
    });

    this.writeSnapshotSafe();
    return { entry: after, glossary: meta };
  }

  approve(
    id: string,
    input: GlossaryApproveInput,
    actor: string,
  ): { entry: GlossaryEntryDto; glossary: GlossaryMetaDto } {
    const before = this.get(id);
    if (before.status === 'approved') {
      return { entry: before, glossary: this.getMeta() };
    }
    if (before.status === 'deprecated') {
      throw new AppError(409, 'GLOSSARY_CONFLICT', '已弃用的术语不能重新批准，请新建一条', {
        reason: 'deprecated',
      });
    }
    if (input.expectedRevision !== before.revision) {
      throw new AppError(409, 'REVISION_CONFLICT', '术语已被其他人修改，请刷新后重试', {
        currentRevision: before.revision,
      });
    }
    this.assertMatchModes(before.matchMode, before.aliases);
    this.assertNoConflict({ en: before.en, aliases: before.aliases, excludeId: id });
    if (before.en.trim().length === 0) {
      throw new AppError(400, 'VALIDATION_ERROR', '批准前必须填写英文');
    }
    if (before.zhMeme.trim().length === 0) {
      throw new AppError(400, 'VALIDATION_ERROR', '批准前必须填写梗体中文');
    }

    const now = nowIso();
    let after!: GlossaryEntryDto;
    const meta = this.db.transaction(() => {
      this.db.run(
        `UPDATE glossary_entries SET
           status = 'approved', approved_at = ?, approved_by = ?,
           revision = revision + 1, updated_at = ?, updated_by = ?
         WHERE id = ?`,
        [now, actor, now, actor, id],
      );
      after = this.get(id);
      this.writeRevision(id, after.revision, 'approved', before, after, actor, input.note ?? null);
      this.writeAudit(actor, 'glossary.approved', id, { en: after.en, note: input.note ?? null });
      return this.bumpMeta();
    });

    this.writeSnapshotSafe();
    return { entry: after, glossary: meta };
  }

  deprecate(
    id: string,
    input: GlossaryDeprecateInput,
    actor: string,
  ): { entry: GlossaryEntryDto; glossary: GlossaryMetaDto } {
    const before = this.get(id);
    if (before.status === 'deprecated') {
      return { entry: before, glossary: this.getMeta() };
    }
    if (input.expectedRevision !== undefined && input.expectedRevision !== before.revision) {
      throw new AppError(409, 'REVISION_CONFLICT', '术语已被其他人修改，请刷新后重试', {
        currentRevision: before.revision,
      });
    }

    const now = nowIso();
    let after!: GlossaryEntryDto;
    const meta = this.db.transaction(() => {
      this.db.run(
        `UPDATE glossary_entries SET
           status = 'deprecated', revision = revision + 1, updated_at = ?, updated_by = ?
         WHERE id = ?`,
        [now, actor, id],
      );
      after = this.get(id);
      this.writeRevision(id, after.revision, 'deprecated', before, after, actor, input.note ?? null);
      this.writeAudit(actor, 'glossary.deprecated', id, { en: after.en, note: input.note ?? null });
      return this.bumpMeta();
    });

    this.writeSnapshotSafe();
    return { entry: after, glossary: meta };
  }

  remove(id: string, actor: string): { id: string; glossary: GlossaryMetaDto } {
    const before = this.get(id);
    if (before.status === 'approved') {
      throw new AppError(409, 'APPROVED_MUST_DEPRECATE', '已批准的术语不能直接删除，请先弃用', {
        id,
        currentRevision: before.revision,
      });
    }

    const meta = this.db.transaction(() => {
      this.db.run('DELETE FROM glossary_entries WHERE id = ?', [id]);
      this.writeRevision(id, before.revision, 'deleted', before, null, actor, null);
      this.writeAudit(actor, 'glossary.deleted', id, { en: before.en, status: before.status });
      return this.bumpMeta();
    });

    this.writeSnapshotSafe();
    return { id, glossary: meta };
  }

  // ---------- 术语命中 / 快照 ----------

  /** 供 diff / 队列使用的已批准（可选 draft）短语。 */
  phrases(includeDraft = false): TermPhrase[] {
    const statuses: GlossaryStatus[] = includeDraft ? ['approved', 'draft'] : ['approved'];
    const placeholders = statuses.map(() => '?').join(',');
    const rows = this.db.all<GlossaryRow>(
      `SELECT * FROM glossary_entries WHERE status IN (${placeholders}) ORDER BY lower(en)`,
      statuses,
    );
    const aliases = this.aliasRows(rows.map((row) => row.id));
    const phrases: TermPhrase[] = [];
    for (const row of rows) {
      phrases.push(this.toPhrase(row, row.en, 'en', row.match_mode));
      for (const alias of aliases.get(row.id) ?? []) {
        phrases.push(this.toPhrase(row, alias.alias, 'alias', alias.match_mode));
      }
    }
    return phrases;
  }

  listAll(): GlossaryEntryDto[] {
    const rows = this.db.all<GlossaryRow>('SELECT * FROM glossary_entries ORDER BY lower(en), id');
    const aliases = this.aliasRows(rows.map((row) => row.id));
    return rows.map((row) => this.rowToDto(row, aliases.get(row.id) ?? []));
  }

  exportSnapshot(): GlossarySnapshot {
    return buildSnapshot(this.getMeta(), this.listAll());
  }

  writeSnapshot(): void {
    const snapshot = this.exportSnapshot();
    atomicWriteFile(this.config.glossaryFile, serializeSnapshot(snapshot));
  }

  writeSnapshotSafe(): void {
    try {
      this.writeSnapshot();
    } catch (error) {
      console.warn(
        `[glossary] 写入 glossary.json 失败（不阻断主流程）：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  snapshotFileStatus(): 'ok' | 'stale' | 'missing' {
    if (!fileExists(this.config.glossaryFile)) return 'missing';
    try {
      const snapshot = parseSnapshot(this.readSnapshotText());
      const meta = this.getMeta();
      return snapshot.revision === meta.revision && snapshot.approvedHash === meta.approvedHash
        ? 'ok'
        : 'stale';
    } catch {
      return 'stale';
    }
  }

  private readSnapshotText(): string {
    return readFileSync(this.config.glossaryFile, 'utf8');
  }

  /**
   * 启动时：空库 + 快照存在 → 导入；否则若库已有内容但快照过期 → 重写。
   * 返回是否执行了导入。
   */
  syncSnapshotOnStartup(): boolean {
    this.normalizeInitialMeta();
    const imported = this.importSnapshotIfEmpty();
    if (!imported) {
      const meta = this.getMeta();
      if (meta.revision > 0 && this.snapshotFileStatus() !== 'ok') {
        this.writeSnapshotSafe();
      }
    }
    return imported;
  }

  private normalizeInitialMeta(): void {
    const meta = this.getMeta();
    const count = this.countEntries();
    if (meta.revision === 0 && count === 0 && meta.approvedHash !== emptyApprovedHash()) {
      this.db.run('UPDATE glossary_meta SET approved_hash = ?, updated_at = ? WHERE id = 1', [
        emptyApprovedHash(),
        nowIso(),
      ]);
    }
  }

  importSnapshotIfEmpty(): boolean {
    if (this.getMeta().revision !== 0 || this.countEntries() !== 0) return false;
    if (!fileExists(this.config.glossaryFile)) return false;

    let snapshot: GlossarySnapshot;
    try {
      snapshot = parseSnapshot(this.readSnapshotText());
    } catch (error) {
      console.warn(
        `[glossary] glossary.json 解析失败，忽略导入：${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return false;
    }

    if (snapshot.entries.length === 0) {
      this.db.run('UPDATE glossary_meta SET approved_hash = ?, updated_at = ? WHERE id = 1', [
        computeApprovedHash([]),
        nowIso(),
      ]);
      return false;
    }

    const now = nowIso();
    const revision = Math.max(snapshot.revision, 1);
    this.db.transaction(() => {
      for (const entry of snapshot.entries) {
        this.db.run(
          `INSERT INTO glossary_entries (
             id, en, zh_cn, zh_meme, sfw, sfc, notes, severity, status, match_mode, revision,
             created_at, created_by, updated_at, updated_by, approved_at, approved_by
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            entry.id,
            entry.en,
            entry.zhCn,
            entry.zhMeme,
            entry.sfw,
            entry.sfc,
            entry.notes,
            entry.severity,
            entry.status,
            entry.matchMode,
            entry.revision,
            entry.createdAt,
            entry.createdBy,
            entry.updatedAt,
            entry.updatedBy,
            entry.approvedAt,
            entry.approvedBy,
          ],
        );
        this.insertAliases(entry.id, entry.aliases, entry.createdAt);
        this.writeRevision(
          entry.id,
          entry.revision,
          'imported',
          null,
          entry,
          entry.createdBy ?? 'system',
          '从 glossary.json 导入',
        );
      }
      const entries = this.allEntriesSnapshots();
      this.db.run(
        'UPDATE glossary_meta SET revision = ?, approved_hash = ?, updated_at = ? WHERE id = 1',
        [revision, computeApprovedHash(entries), now],
      );
      this.writeAudit(null, 'glossary.imported', null, {
        entries: snapshot.entries.length,
        revision,
      });
    });
    return true;
  }

  // ---------- 内部 ----------

  private countEntries(): number {
    return this.db.get<{ total: number }>('SELECT COUNT(*) AS total FROM glossary_entries')?.total ?? 0;
  }

  private allEntriesSnapshots(): GlossarySnapshotEntry[] {
    return this.listAll().map(entryToSnapshotEntry);
  }

  private aliasRows(ids: string[]): Map<string, GlossaryAliasRow[]> {
    const result = new Map<string, GlossaryAliasRow[]>();
    if (ids.length === 0) return result;
    const placeholders = ids.map(() => '?').join(',');
    const rows = this.db.all<GlossaryAliasRow>(
      `SELECT * FROM glossary_aliases WHERE glossary_id IN (${placeholders}) ORDER BY lower(alias)`,
      ids,
    );
    for (const row of rows) {
      const list = result.get(row.glossary_id) ?? [];
      list.push(row);
      result.set(row.glossary_id, list);
    }
    return result;
  }

  private rowToDto(row: GlossaryRow, aliases: GlossaryAliasRow[]): GlossaryEntryDto {
    return {
      id: row.id,
      en: row.en,
      aliases: aliases.map((alias) => alias.alias),
      zhCn: row.zh_cn,
      zhMeme: row.zh_meme,
      sfw: row.sfw,
      sfc: row.sfc,
      notes: row.notes,
      severity: row.severity,
      status: row.status,
      matchMode: row.match_mode,
      revision: row.revision,
      createdAt: row.created_at,
      createdBy: row.created_by,
      updatedAt: row.updated_at,
      updatedBy: row.updated_by,
      approvedAt: row.approved_at,
      approvedBy: row.approved_by,
    };
  }

  private toPhrase(
    row: GlossaryRow,
    phrase: string,
    source: 'en' | 'alias',
    matchMode: string,
  ): TermPhrase {
    return {
      glossaryId: row.id,
      en: row.en,
      phrase,
      source,
      matchMode,
      severity: row.severity,
      zhMeme: row.zh_meme,
      sfw: row.sfw,
      sfc: row.sfc,
    };
  }

  private insertAliases(glossaryId: string, aliases: string[], createdAt: string): void {
    const matchMode =
      this.db.get<{ match_mode: string }>('SELECT match_mode FROM glossary_entries WHERE id = ?', [
        glossaryId,
      ])?.match_mode ?? 'exact';
    for (const alias of aliases) {
      this.db.run(
        'INSERT INTO glossary_aliases (id, glossary_id, alias, match_mode, created_at) VALUES (?, ?, ?, ?, ?)',
        [newId(), glossaryId, alias, matchMode, createdAt],
      );
    }
  }

  private assertMatchModes(matchMode: string, aliases: string[]): void {
    this.matchers.get(matchMode);
    // 别名继承术语的 match_mode；注册表校验一次足够。
    if (aliases.length > 0) this.matchers.get(matchMode);
  }

  private assertNoConflict(input: { en: string; aliases: string[]; excludeId?: string }): void {
    const excludeId = input.excludeId ?? '';
    const canonical = this.db.get<{ id: string; en: string; status: GlossaryStatus }>(
      `SELECT id, en, status FROM glossary_entries
       WHERE lower(en) = lower(?) AND id <> ? AND status <> 'deprecated'`,
      [input.en, excludeId],
    );
    if (canonical) {
      throw new AppError(409, 'GLOSSARY_CONFLICT', `英文「${input.en}」已被术语使用`, {
        field: 'en',
        conflict: 'canonical',
        existingId: canonical.id,
        existingEn: canonical.en,
      });
    }

    const asAlias = this.db.get<{ glossary_id: string; alias: string }>(
      `SELECT glossary_id, alias FROM glossary_aliases
       WHERE lower(alias) = lower(?) AND glossary_id <> ?`,
      [input.en, excludeId],
    );
    if (asAlias) {
      throw new AppError(409, 'GLOSSARY_CONFLICT', `英文「${input.en}」已被其他术语用作别名`, {
        field: 'en',
        conflict: 'alias',
        existingId: asAlias.glossary_id,
        existingAlias: asAlias.alias,
      });
    }

    for (const alias of input.aliases) {
      const aliasCanonical = this.db.get<{ id: string; en: string }>(
        `SELECT id, en FROM glossary_entries
         WHERE lower(en) = lower(?) AND id <> ? AND status <> 'deprecated'`,
        [alias, excludeId],
      );
      if (aliasCanonical) {
        throw new AppError(409, 'GLOSSARY_CONFLICT', `别名「${alias}」与现有术语的英文冲突`, {
          field: 'aliases',
          alias,
          conflict: 'canonical',
          existingId: aliasCanonical.id,
          existingEn: aliasCanonical.en,
        });
      }
      const aliasRow = this.db.get<{ glossary_id: string; alias: string }>(
        `SELECT glossary_id, alias FROM glossary_aliases
         WHERE lower(alias) = lower(?) AND glossary_id <> ?`,
        [alias, excludeId],
      );
      if (aliasRow) {
        throw new AppError(409, 'GLOSSARY_CONFLICT', `别名「${alias}」已被其他术语使用`, {
          field: 'aliases',
          alias,
          conflict: 'alias',
          existingId: aliasRow.glossary_id,
          existingAlias: aliasRow.alias,
        });
      }
    }
  }

  private bumpMeta(): GlossaryMetaDto {
    const hash = computeApprovedHash(this.allEntriesSnapshots());
    const now = nowIso();
    this.db.run(
      'UPDATE glossary_meta SET revision = revision + 1, approved_hash = ?, updated_at = ? WHERE id = 1',
      [hash, now],
    );
    return this.getMeta();
  }

  private writeRevision(
    glossaryId: string,
    revision: number,
    action: string,
    before: unknown,
    after: unknown,
    actor: string | null,
    note: string | null,
  ): void {
    this.db.run(
      `INSERT INTO glossary_revisions
         (glossary_id, revision, action, before_json, after_json, actor, note, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        glossaryId,
        revision,
        action,
        before === null || before === undefined ? null : JSON.stringify(before),
        after === null || after === undefined ? null : JSON.stringify(after),
        actor,
        note,
        nowIso(),
      ],
    );
  }

  private writeAudit(
    actor: string | null,
    action: string,
    entityId: string | null,
    detail: Record<string, unknown>,
  ): void {
    this.db.run(
      `INSERT INTO audit_log (at, actor, action, entity_type, entity_id, detail_json)
       VALUES (?, ?, ?, 'glossary', ?, ?)`,
      [nowIso(), actor, action, entityId, JSON.stringify(detail)],
    );
  }
}
