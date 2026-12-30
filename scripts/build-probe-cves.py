#!/usr/bin/env python3
"""Build src/data/probe-cves.json: which addresses belong to which vulnerability.

Source: https://github.com/projectdiscovery/nuclei-templates (MIT), read from a
local checkout and never run. Needs PyYAML. From the repository root:

    git clone --depth 1 https://github.com/projectdiscovery/nuclei-templates <dir>
    python3 scripts/build-probe-cves.py <dir>

An address is kept only when every rule that asks for it is about one product.
One that many products share would name the wrong one.
"""
import collections
import datetime
import json
import os
import re
import sys

import yaml

REQUEST = re.compile(r'^\s*@?([A-Z]{3,10})\s+(\S+)(?:\s+HTTP/[\d.]+)?\s*$')
BASE = re.compile(r'^\{\{(?:BaseURL|RootURL|Hostname|Scheme)[^}]*\}\}(?:://\{\{[^}]+\}\})?(?::\d+)?')
# Where a visitor sees whether a product is there, whatever it plans to do next.
ENTRANCE = re.compile(r'(?:log_?[io]n|sign_?in|logon|readme|changelog|version|index|main|home|dashboard|welcome|status|health|setup|install)[\w-]*(?:\.\w+)?/?$|/$'
                      r'|\.(?:js|css|txt|xml|json|png|gif|ico|svg|html?)$')
# Words any product may use: an address made only of these names none.
PLAIN = set('''api rest web app apps auth oauth oauth2 sso user users me account accounts admin login logon signin sign_in sign-in
logout register authorize token tokens session sessions password reset public static assets js css img images config settings system info debug
vars status health version server client data file files upload uploads download search home main index dashboard console portal
login.html login.php login.jsp login.do login.action index.php index.html admin.php test'''.split())
FLAW = re.compile(r'\s+(?:Pre-?Auth|Unauth|SSRF|XXE|XSS|RCE|SQL|LFI|Remote (?:Code|Command)|Cross[- ]Site|Arbitrary|Path Traversal|Directory Traversal|Local File|Open Redirect|Authentication Bypass|Vulnerab|Information Disclosure).*$', re.I)


def address(raw):
    value = re.sub(r'^https?://[^/]+', '', BASE.sub('', raw.strip()))
    value = re.sub(r'/{2,}', '/', value.split('?')[0].split('#')[0]).lower()
    return value if value.startswith('/') else '/' + value


def addresses(rule):
    for step in rule.get('http') or rule.get('requests') or []:
        for path in step.get('path') or []:
            yield address(str(path))
        for raw in step.get('raw') or []:
            for line in str(raw).split('\n'):
                if not line.strip() or line.strip().startswith('@'):
                    continue
                found = REQUEST.match(line)
                if found:
                    yield address(found[2])
                break


def product_name(title):
    """'Example Server <= 4.2 - Remote Code Execution' -> 'Example Server'"""
    name = re.split(r'\s+[-–—|]\s+|\s*:\s+', str(title))[0]
    name = re.sub(r'\s*(?:<=?|>=?|v?\d+(?:\.\d+)+).*$', '', name)
    name = re.sub(r'[^\x20-\x7e]', '', FLAW.sub('', name)).strip(' ,-')
    return name if len(name) <= 60 else name[:60].rsplit(' ', 1)[0]


def commit_of(root):
    """The commit a fresh clone has checked out, read without running git."""
    git = os.path.join(root, '.git')
    with open(os.path.join(git, 'HEAD'), encoding='ascii') as handle:
        head = handle.read().strip()
    if head.startswith('ref: '):
        with open(os.path.join(git, *head[5:].split('/')), encoding='ascii') as handle:
            head = handle.read().strip()
    if not re.fullmatch(r'[0-9a-f]{40}', head):
        raise SystemExit('Could not read the commit of the checkout')
    return head


def main():
    root = sys.argv[1]
    here = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..')
    own = [re.compile('^' + re.sub(r'\{[^}]*\}', '[^/]+', path).lower() + '/?$')
           for path in json.load(open(os.path.join(here, 'docs/openapi.json')))['paths']]
    asked = collections.defaultdict(list)
    for folder, _, files in os.walk(os.path.join(root, 'http')):
        for file in files:
            if not file.endswith('.yaml'):
                continue
            with open(os.path.join(folder, file), encoding='utf-8') as handle:
                try:
                    rule = yaml.safe_load(handle)
                except yaml.YAMLError:
                    continue
            info = rule.get('info') or {}
            cves = re.findall(r'CVE-\d{4}-\d{4,7}', str((info.get('classification') or {}).get('cve-id') or '').upper())
            product = re.sub(r'[\W_]+', '-', str((info.get('metadata') or {}).get('product') or '').lower())
            for path in set(addresses(rule)):
                asked[path].append((sorted(set(cves)), product, product_name(info.get('name'))))
    entries = {}
    for path, rules in sorted(asked.items()):
        found = {cve for cves, _, _ in rules for cve in cves}
        products = {product for _, product, _ in rules if product}
        parts = [part for part in path.split('/') if part]
        if not found or len(products) > 1 or (not products and len(rules) > 1):
            continue
        # Variables, addresses too plain to mean one product, and this Hub's own.
        if re.search(r'\{\{|§|[^\x21-\x7e]', path) or len(path) > 200 or len(path) < 9:
            continue
        if len(parts) < 2 and re.search(r'\.\w+$|^/[a-z]+/?$', path):
            continue
        # An encoded payload: the next visitor sends another one.
        if any(re.fullmatch(r'(?=.*\d)[a-z0-9]{32,}=*', part) for part in parts):
            continue
        if all(part in PLAIN or re.fullmatch(r'v?\d+(?:\.\d+)?', part) for part in parts):
            continue
        if os.path.isfile(os.path.join(here, 'public', path.lstrip('/'))):
            continue
        if re.fullmatch(r'/api(?:/v?\d+)?/[a-z_-]+/?', path) or any(pattern.match(path) for pattern in own):
            continue
        names = collections.Counter(name for cves, _, name in rules if cves and name)
        if not names:
            continue
        newest = sorted(found, key=lambda cve: [int(part) for part in cve.split('-')[1:]], reverse=True)
        entrance = bool(ENTRANCE.search(path)) or any(not cves for cves, _, _ in rules)
        entries[path] = [names.most_common(1)[0][0], newest, 1 if entrance else 0]
    with open(os.path.join(root, 'LICENSE.md'), encoding='utf-8') as handle:
        license_text = handle.read().strip()
    head = {'source': 'https://github.com/projectdiscovery/nuclei-templates/tree/' + commit_of(root), 'builtOn': datetime.date.today().isoformat(), 'license': license_text}
    lines = ',\n'.join(f'    {json.dumps(path)}: {json.dumps(entry)}' for path, entry in entries.items())
    with open(os.path.join(here, 'src/data/probe-cves.json'), 'w', encoding='utf-8') as out:
        out.write(json.dumps(head, indent=2)[:-2] + ',\n  "addresses": {\n' + lines + '\n  }\n}\n')
    print(len(entries), 'addresses,', sum(not entry[2] for entry in entries.values()), 'of an attack itself')


if __name__ == '__main__':
    main()
