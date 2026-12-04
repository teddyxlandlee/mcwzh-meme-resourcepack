import csv
import io
import json
import os
import requests
import typing
import zipfile
from abc import ABCMeta, abstractmethod
from functools import cached_property
from os import path


VERSION_MANIFEST_URL = 'https://piston-meta.mojang.com/mc/game/version_manifest_v2.json'
MEME_JSON_PATH = path.normpath(path.join(
    path.dirname(__file__),
    *'../../../modules/meme_resourcepack/assets/minecraft/lang/zh_meme.json'.split('/')
))


class VanillaTranslations(metaclass=ABCMeta):
    @property
    @abstractmethod
    def en_us(self) -> dict[str, str]: ...

    @property
    @abstractmethod
    def zh_cn(self) -> dict[str, str]: ...


def _download_ok(url: str) -> requests.Response:
    response = requests.get(url)
    try:
        response.raise_for_status()
    except:
        response.close()
        raise
    return response


def _download_json(url: str) -> typing.Any:
    with _download_ok(url) as response:
        return response.json()


def _download_raw(url: str) -> bytes:
    with _download_ok(url) as response:
        return response.content


def load_vanilla_translations(version: str | None) -> VanillaTranslations:
    manifest = _download_json(VERSION_MANIFEST_URL)

    # 查找版本元数据
    if version:
        version_meta_url = next((v['url'] for v in manifest['versions'] if v['id'] == version), None)
    else:
        version_meta_url = manifest['versions'][0]['url']
    if not version_meta_url:
        raise Exception(f"Version not found: {version}")

    version_meta = _download_json(version_meta_url)

    # en_us: from client.jar
    client_jar_url = version_meta['downloads']['client']['url']

    # zh_cn: from asset index
    asset_index_url = version_meta['assetIndex']['url']

    class CachedTranslations(VanillaTranslations):
        @cached_property
        def en_us(self) -> dict[str, str]:
            client_jar_content: bytes = _download_raw(client_jar_url)
            with zipfile.ZipFile(io.BytesIO(client_jar_content)) as zf:
                with zf.open('assets/minecraft/lang/en_us.json') as en_us_file:
                    return json.load(en_us_file)
                
        @cached_property
        def zh_cn(self) -> dict[str, str]:
            asset_index = _download_json(asset_index_url)
            zh_cn_hash = asset_index['objects']['minecraft/lang/zh_cn.json']['hash']
            zh_cn_url = f"https://resources.download.minecraft.net/{zh_cn_hash[:2]}/{zh_cn_hash}"
            return _download_json(zh_cn_url)
    return CachedTranslations()


def load_zh_cn(version: str | None) -> dict[str, str]:
    load_vanilla_translations(version).zh_cn


def load_meme() -> dict[str, str]:
    with open(MEME_JSON_PATH) as f:
        return json.load(f)

'''
Generates two CSV tables (memified.csv, kept.csv)
* memified.csv: key,original,zh_cn,zh_meme (for entries matching zh_cn[key] != zh_meme[key])
* kept.csv: key,original,zh (for entries matching zh_cn[key] == zh_meme[key])
'''
def make_table(
    version: str | None,
    memified_target: str = 'memified.csv',
    kept_target: str = 'kept.csv',
) -> tuple[int, int, int]:
    translations = load_vanilla_translations(version)
    en_us = translations.en_us
    zh_cn = translations.zh_cn
    zh_meme = load_meme()

    memified_rows = []
    kept_rows = []
    absent = 0

    for key, meme in zh_meme.items():
        if key not in zh_cn or key not in en_us:
            absent += 1
            continue

        original = en_us[key]
        chinese = zh_cn[key]

        if chinese != meme:
            memified_rows.append({
                'key': key,
                'original': original,
                'zh_cn': chinese,
                'zh_meme': meme,
            })
        else:
            kept_rows.append({
                'key': key,
                'original': original,
                'zh': meme,
            })

    def write_csv(target: str, fieldnames: list[str], rows: typing.Iterable[dict[str, typing.Any]]):
        parent = path.dirname(target)
        if parent:
            os.makedirs(parent, exist_ok=True)

        with open(target, 'w', encoding='utf-8', newline='') as f:
            writer = csv.DictWriter(f, fieldnames=fieldnames)
            writer.writeheader()
            writer.writerows(rows)

    write_csv(
        memified_target,
        ['key', 'original', 'zh_cn', 'zh_meme'],
        memified_rows,
    )
    write_csv(
        kept_target,
        ['key', 'original', 'zh'],
        kept_rows,
    )

    return len(memified_rows), len(kept_rows), absent

def main():
    import argparse

    parser = argparse.ArgumentParser(
        description='Generate CSV tables comparing vanilla and meme translations.'
    )
    parser.add_argument(
        '-v', '--version',
        default=None,
        help='Minecraft version (default: latest release)',
    )
    parser.add_argument(
        '--workspace',
        default=None,
        help='Output workspace directory (default: tools/lang_update/workspace/${version})',
    )
    parser.add_argument(
        '--override-memified',
        default=None,
        help='Override the default memified CSV filename',
    )
    parser.add_argument(
        '--override-kept',
        default=None,
        help='Override the default kept CSV filename',
    )

    args = parser.parse_args()

    version = args.version
    workspace = args.workspace or path.join(
        path.dirname(__file__), '..', 'workspace', version or 'latest'
    )

    memified_target = path.join(
        workspace,
        args.override_memified or 'memified.csv',
    )
    kept_target = path.join(
        workspace,
        args.override_kept or 'kept.csv',
    )

    memified_rows, kept_rows, absent = make_table(version, memified_target, kept_target)
    print(f'Memified: {memified_rows} entries -> {memified_target}')
    print(f'Kept: {kept_rows} entries -> {kept_target}')
    print(f'Absent in en_us or zh_cn: {absent} entries')


if __name__ == '__main__':
    main()