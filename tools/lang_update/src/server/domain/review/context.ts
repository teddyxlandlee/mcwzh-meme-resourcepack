import type { TermHit, ValidationThresholds } from '../../../shared/domain';
import type { AppConfig } from '../../config';
import type { Database } from '../../db/database';
import { getSettingNumber } from '../../lib/settings';
import type { GlossaryService } from '../glossary/service';
import { loadSafeWords, type SafeWordsBundle } from '../safe-words/service';
import type { OverlayTerm } from '../writeback/overlay';
import type { ValidationTerm } from '../validation/types';

export function readThresholds(db: Database): ValidationThresholds {
  const min = Math.max(0, getSettingNumber(db, 'validation.minLengthRatio', 0.2));
  const max = Math.max(min, getSettingNumber(db, 'validation.maxLengthRatio', 2));
  return {
    minLengthRatio: min,
    maxLengthRatio: max,
    maxChars: Math.max(10, Math.trunc(getSettingNumber(db, 'validation.maxChars', 200))),
  };
}

export interface TermContext {
  validationTerms: ValidationTerm[];
  overlayTerms: OverlayTerm[];
}

export interface ReviewContext {
  thresholds: ValidationThresholds;
  glossaryHash: string;
  safeWords: SafeWordsBundle;
  safeWordsHash: string;
  termsFor(hits: TermHit[]): TermContext;
}

export function buildReviewContext(
  db: Database,
  config: AppConfig,
  glossary: GlossaryService,
): ReviewContext {
  const safeWords = loadSafeWords(config, db);
  return {
    thresholds: readThresholds(db),
    glossaryHash: glossary.getMeta().approvedHash,
    safeWords,
    safeWordsHash: safeWords.hash,
    termsFor(hits: TermHit[]): TermContext {
      const validationTerms: ValidationTerm[] = [];
      const overlayTerms: OverlayTerm[] = [];
      const seen = new Set<string>();
      for (const hit of hits) {
        if (seen.has(hit.glossaryId)) continue;
        seen.add(hit.glossaryId);
        let entry;
        try {
          entry = glossary.get(hit.glossaryId);
        } catch {
          continue;
        }
        validationTerms.push({
          glossaryId: entry.id,
          en: entry.en,
          zhMeme: entry.zhMeme,
          sfw: entry.sfw,
          sfc: entry.sfc,
          severity: entry.severity,
        });
        overlayTerms.push({
          glossaryId: entry.id,
          zhCn: entry.zhCn,
          zhMeme: entry.zhMeme,
          sfw: entry.sfw,
          sfc: entry.sfc,
        });
      }
      return { validationTerms, overlayTerms };
    },
  };
}
