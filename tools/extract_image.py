#!/usr/bin/env python
"""
Convert story-scene stills (adv/still) and backgrounds (adv/back) to PNG.

  python tools/extract_image.py --kind still hs_aera_st_0201 [other names ...]
  python tools/extract_image.py --kind back  ab_001_shujinkoumura
  python tools/extract_image.py --kind still --all        (all of that kind. Around 1,700 images; takes time)

Output: data/viewer_cache/adv/<kind>/<name>.png
  - already converted ones are skipped (--force redoes them)
  - prints "PROGRESS current/total name" per image (read by the server to show progress)
  - failures print "ERROR name: reason" and move on
The original assets are not rewritten. Requires: pip install UnityPy
"""
import argparse
import gzip
import os
import sys

import UnityPy

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from asset_root import ASSET_ROOT, CACHE_ROOT, WEB_ROOT, asset_path  # noqa: E402
ADV_DIR = os.path.join(ASSET_ROOT, 'adv')
OUT_DIR = os.path.join(CACHE_ROOT, 'adv')
EXTS = {'still': ('.jpg', '.png'), 'back': ('.png', '.jpg'), 'icon': ('.png',)}
# Character icons (--kind icon, names are default_<9-digit ID>). Falls back to the browser assets when the PC assets lack one. Output: <cache>/icon/<name>.png
ICON_SUB = ('ui', 'character', 'thumbnail', 'default')


def kind_dirs(kind):
    if kind == 'icon':
        return [os.path.join(ASSET_ROOT, *ICON_SUB), os.path.join(WEB_ROOT, *ICON_SUB)]
    return [os.path.join(ADV_DIR, kind)]


def out_path(kind, name):
    if kind == 'icon':
        return os.path.join(CACHE_ROOT, 'icon', name + '.png')
    return os.path.join(OUT_DIR, kind, name + '.png')


def source_for(kind, name):
    """Find the source file for a name. .gz files are used only when the normal file is absent"""
    for folder in kind_dirs(kind):
        for ext in EXTS[kind]:
            for suffix in ('', '.gz'):
                p = os.path.join(folder, name + ext + suffix)
                if os.path.isfile(p):
                    return p
    return None


def list_names(kind):
    names = set()
    for folder in kind_dirs(kind):
        if not os.path.isdir(folder):
            continue
        for f in os.listdir(folder):
            base = f[:-3] if f.endswith('.gz') else f
            stem, ext = os.path.splitext(base)
            if ext in EXTS[kind]:
                names.add(stem)
    return sorted(names)


def convert(kind, name, force=False):
    out = out_path(kind, name)
    if os.path.isfile(out) and not force:
        return 'skip'
    src = source_for(kind, name)
    if not src:
        raise FileNotFoundError('元のファイルがありません')
    data = open(src, 'rb').read()
    if len(data) == 0:
        raise ValueError('元のファイルが 0 バイトです')
    if data[:2] == b'\x1f\x8b':
        data = gzip.decompress(data)
    env = UnityPy.load(data)
    tex = None
    for obj in env.objects:
        if obj.type.name == 'Texture2D':
            tex = obj.read()
            break
    if tex is None:
        raise ValueError('テクスチャが入っていません')
    img = tex.image
    if img.mode == 'RGBA' and img.getchannel('A').getextrema() == (255, 255):
        img = img.convert('RGB')  # Images without transparency are converted to RGB to reduce size
    os.makedirs(os.path.dirname(out), exist_ok=True)
    tmp = out + '.part'
    img.save(tmp, format='PNG')
    os.replace(tmp, out)  # No broken PNG is left even if interrupted
    return 'ok'


def main():
    ap = argparse.ArgumentParser(description='静止画・背景を PNG に変換する')
    ap.add_argument('--kind', required=True, choices=['still', 'back', 'icon'])
    ap.add_argument('names', nargs='*')
    ap.add_argument('--all', action='store_true')
    ap.add_argument('--force', action='store_true')
    args = ap.parse_args()
    names = list_names(args.kind) if args.all else args.names
    if not names:
        ap.print_help()
        return 2
    ok = skipped = failed = 0
    for i, name in enumerate(names, 1):
        try:
            r = convert(args.kind, name, args.force)
            if r == 'skip':
                skipped += 1
            else:
                ok += 1
        except Exception as e:  # One failure does not stop the whole run
            failed += 1
            print(f'ERROR {name}: {e}', flush=True)
        print(f'PROGRESS {i}/{len(names)} {name}', flush=True)
    print(f'DONE ok={ok} skipped={skipped} failed={failed}', flush=True)
    return 0 if failed == 0 else 1


if __name__ == '__main__':
    sys.exit(main())
