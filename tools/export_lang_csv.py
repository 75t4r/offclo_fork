#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Write the CSVs of the language master data (the zip built by tools/build_lang_master.py) that differ from the Japanese one to data/master_csv_<lang>/.

  python -I tools/export_lang_csv.py [--lang=en]

  - Used by the admin page's viewer to show character names, skills, profiles, etc. when language in data/config.json is en
    (lib/master.js; display only, never used for game calculations).
  - Which zip to use comes from data/lang_masters.json (source Japanese GUID -> GUID per language). Also run at the end of tools/build_lang_master.py.
  - The previous output is deleted before writing. No network access.
"""
import os
import shutil
import sys

try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    pass

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, 'tools'))
from build_lang_master import FILES, LANG_MAP, load_json, open_zip, source_guid  # noqa: E402


def export(lang='en'):
    src = source_guid()
    v = (load_json(LANG_MAP, {}).get(src) or {}).get(lang)  # one ID or a list: the first zip that exists (as server.js)
    guid = next((g for g in ([v] if isinstance(v, str) else v or []) if os.path.exists(os.path.join(FILES, g + '.zip'))), None)
    if not guid:
        print('No %s master data (run python -I tools/build_lang_master.py first)' % lang)
        return 1
    jz = open_zip(os.path.join(FILES, src + '.zip'))
    lz = open_zip(os.path.join(FILES, guid + '.zip'))
    out = os.path.join(ROOT, 'data', 'master_csv_' + lang)
    if os.path.isdir(out):
        shutil.rmtree(out)
    jn = set(jz.namelist())
    n = 0
    for name in lz.namelist():
        if not name.endswith('.csv'):
            continue
        data = lz.read(name)
        if name in jn and jz.read(name) == data:
            continue
        p = os.path.join(out, *name.split('/'))
        os.makedirs(os.path.dirname(p), exist_ok=True)
        with open(p, 'wb') as f:
            f.write(data)
        n += 1
    print('Wrote %s (%d files, from files/%s.zip)' % (os.path.relpath(out, ROOT), n, guid))
    return 0


if __name__ == '__main__':
    lang = 'en'
    for a in sys.argv[1:]:
        if a.startswith('--lang='):
            lang = a.split('=', 1)[1]
    sys.exit(export(lang))
