import type { Layer, Severity, GlossaryStatus } from '../../../shared/domain';

export interface MatchSpan {
  start: number;
  end: number;
}

export interface TermMatcher {
  readonly id: string;
  match(text: string, phrase: string): MatchSpan[];
}

export interface TermPhrase {
  glossaryId: string;
  /** 术语的规范英文（用于展示，别名命中时也显示这一条）。 */
  en: string;
  phrase: string;
  source: 'en' | 'alias';
  matchMode: string;
  severity: Severity;
  zhMeme: string;
  sfw: string | null;
  sfc: string | null;
}

export interface TermMatch {
  glossaryId: string;
  en: string;
  matchedText: string;
  source: 'en' | 'alias';
  start: number;
  end: number;
  severity: Severity;
  expected: Record<Layer, string>;
}

export interface LayerValues {
  main: string | null;
  sfw: string | null;
  sfc: string | null;
}

export interface GlossaryRow {
  id: string;
  en: string;
  zh_cn: string | null;
  zh_meme: string;
  sfw: string | null;
  sfc: string | null;
  notes: string | null;
  severity: Severity;
  status: GlossaryStatus;
  match_mode: string;
  revision: number;
  created_at: string;
  created_by: string | null;
  updated_at: string;
  updated_by: string | null;
  approved_at: string | null;
  approved_by: string | null;
}

export interface GlossaryAliasRow {
  id: string;
  glossary_id: string;
  alias: string;
  match_mode: string;
  created_at: string;
}

export interface GlossaryMetaRow {
  id: number;
  revision: number;
  approved_hash: string;
  updated_at: string;
}

export interface GlossaryRevisionRow {
  id: number;
  glossary_id: string;
  revision: number;
  action: string;
  before_json: string | null;
  after_json: string | null;
  actor: string | null;
  note: string | null;
  created_at: string;
}
