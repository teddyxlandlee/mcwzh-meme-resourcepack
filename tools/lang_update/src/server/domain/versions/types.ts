export interface ManifestMetaRow {
  id: number;
  source_url: string;
  fetched_at: string;
  latest_release: string | null;
  latest_snapshot: string | null;
  etag: string | null;
  raw_sha1: string;
}

export interface ManifestVersionRow {
  id: string;
  type: string;
  url: string;
  time: string;
  release_time: string;
  sha1: string;
  compliance_level: number | null;
}

export interface VersionRow {
  id: string;
  type: string;
  release_time: string;
  meta_url: string;
  client_url: string | null;
  client_sha1: string | null;
  client_size: number | null;
  asset_index_id: string | null;
  asset_index_url: string | null;
  asset_index_sha1: string | null;
  asset_index_size: number | null;
  metadata_json: string;
  fetched_at: string;
}

export type ArtifactKind = 'version_meta' | 'en_us' | 'zh_cn' | 'asset_index';

export interface VersionArtifactRow {
  version_id: string;
  kind: ArtifactKind;
  rel_path: string;
  sha1: string;
  size: number;
  source_url: string;
  fetched_at: string;
}

export interface BaselineRow {
  version_id: string;
  en_us_rel_path: string;
  zh_cn_rel_path: string;
  en_us_sha1: string;
  zh_cn_sha1: string;
  release_time: string;
  archived_at: string;
  archived_by: string | null;
  note: string | null;
}

export interface VersionMetaDownloadsClient {
  url: string;
  sha1: string;
  size: number;
}

export interface VersionMetaAssetIndex {
  id: string;
  url: string;
  sha1: string;
  size: number;
}

export interface VersionMetaJson {
  id: string;
  type: string;
  releaseTime: string;
  downloads: { client: VersionMetaDownloadsClient };
  assetIndex: VersionMetaAssetIndex;
  [key: string]: unknown;
}

export interface AssetObjectEntry {
  hash: string;
  size: number;
}

export interface AssetIndexJson {
  id: string;
  objects: Record<string, AssetObjectEntry>;
  [key: string]: unknown;
}
