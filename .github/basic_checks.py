#!/usr/bin/env python3
"""Basic checks run on every push (by .github/workflows/checks.yml).
1. Every JavaScript file parses (vendor/library folders skipped).
2. Lists links in HTML pages to local files that don't exist (warning only, doesn't fail).
3. Every JSON file is valid.
Run by hand:  python3 .github/basic_checks.py"""
import glob, json, os, re, subprocess, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)
SKIP = re.compile(r'(^|/)(\.git|node_modules|vendor|vendors|lib|libs|third_party|dist|build|\.godot|\.netlify|\.wrangler|\.jstools)(/|$)')
fails = []
warns = []

def files(pattern):
    return [f for f in glob.glob(pattern, recursive=True) if not SKIP.search(f) and os.path.isfile(f)]

# 1. JavaScript parses
for f in sorted(files('**/*.js') + files('**/*.mjs')):
    if f.endswith('.min.js'):
        continue
    r = subprocess.run(['node', '--check', f], capture_output=True, text=True)
    if r.returncode:
        err = [l for l in r.stderr.strip().splitlines() if 'Error' in l]
        fails.append('JS error in %s: %s' % (f, err[-1] if err else r.stderr.strip()[-200:]))

# 2. HTML links to local files exist
ATTR = re.compile(r'''(?:src|href)\s*=\s*["']([^"'#?]+)''', re.I)
for page in sorted(files('**/*.html')):
    base = os.path.dirname(page)
    html = open(page, encoding='utf-8', errors='replace').read()
    html = re.sub(r'(?is)<script[^>]*>.*?</script>', '', html)  # skip links built inside code
    for ref in set(ATTR.findall(html)):
        if re.match(r'^([a-z]+:|//|\$|\{)', ref, re.I) or '${' in ref or '{{' in ref or ref.strip() in ('', '/', '.'):
            continue
        path = ref.lstrip('/') if ref.startswith('/') else os.path.normpath(os.path.join(base, ref))
        if ref.startswith('/'):
            cands = [path, os.path.join('public', path)]
        else:
            cands = [path]
        if not any(os.path.exists(c) for c in cands):
            warns.append('%s links to missing file: %s' % (page, ref))

# 3. JSON is valid
for f in sorted(files('**/*.json') + files('**/*.webmanifest')):
    try:
        json.load(open(f, encoding='utf-8'))
    except Exception as e:
        fails.append('bad JSON in %s: %s' % (f, e))

if warns:
    print('WARNINGS (broken links, not failing the build):\n  ' + '\n  '.join(warns))
if fails:
    print('FAILED:\n  ' + '\n  '.join(fails))
    sys.exit(1)
print('all basic checks passed')
