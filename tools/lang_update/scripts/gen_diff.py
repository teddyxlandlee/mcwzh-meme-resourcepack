import json
import argparse
import os
from os import path

from make_table import load_zh_cn as load_chinese_translations, MEME_JSON_PATH



STATE_DIR = path.normpath(path.join(path.dirname(__file__), '..', 'state'))
OUTPUT_PENDING = path.join(STATE_DIR, 'pending.json')
OUTPUT_FILTERS = path.join(STATE_DIR, 'filters.json')



def whats_new(legacy: dict[str, str], new_unlocalized: dict[str, str]) -> dict[str, str]:
    new_unlocalized = dict(new_unlocalized) # edit on its copy
    for existing_key in legacy:
        if existing_key in new_unlocalized: # keys in `legacy` can be absent in `new_unlocalized` due to compatibility consideration
            del new_unlocalized[existing_key]
    return new_unlocalized


def gen_diff(version: str):
    with open(MEME_JSON_PATH, encoding='utf8') as f:
        old_meme = json.load(f)
    new_cn = load_chinese_translations(version if version != 'latest' else None)
    diff = whats_new(old_meme, new_cn)
    os.makedirs(STATE_DIR, exist_ok=True)
    with open(OUTPUT_PENDING, 'w', encoding='utf8') as f:
        json.dump(diff, f, indent=4, ensure_ascii=False, sort_keys=True)


def init_filters():
    filters = {}
    if path.exists(OUTPUT_FILTERS):
        with open(OUTPUT_FILTERS, encoding='utf8') as f:
            filters = json.load(f)
    for key in ('sfc', 'sfw'):
        if key not in filters:
            filters[key] = {}

    os.makedirs(STATE_DIR, exist_ok=True)
    with open(OUTPUT_FILTERS, 'w', encoding='utf8') as f:
        json.dump(filters, f, ensure_ascii=False, indent=2)


def main():
    parser = argparse.ArgumentParser(description='Generate diff from current zh_meme.json to target version')
    parser.add_argument('version', type=str, help='Target version id or "latest"')
    args = parser.parse_args()

    print('Generating diff...')
    gen_diff(args.version)
    print(f"Check out diff at {OUTPUT_PENDING}")

    init_filters()
    print(f'\nAlso check out filters at {OUTPUT_FILTERS}\n'
          'If suitable-for-children or suitable-for-work mappings need to be set, '
          'add "BEFORE": "AFTER" to the respective object.')

if __name__ == '__main__':
    main()
