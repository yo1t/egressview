#!/usr/bin/env python3
"""Build the semgrep ruleset ASH runs from a pinned commit of semgrep-rules.

The ruleset used to be the registry pack p/owasp-top-ten, read on every scan,
so rules changed under unchanged code. .ash/semgrep-pin.json names a commit of
https://github.com/semgrep/semgrep-rules and the rule ids to take from it; this
script fetches that commit and writes the rules to .ash/semgrep/owasp-top-ten.yaml,
which is gitignored. The rules are not committed here because the Semgrep Rules
License does not allow redistributing them.

Usage: python3 scripts/ash-semgrep-rules.py
Exits non-zero when a pinned rule is not found, so a bad pin fails loudly
instead of scanning with fewer rules.
"""
import json
import os
import shutil
# Runs git only, with an argument list and no shell; the repository and commit
# come from the committed pin file, which is validated below.
import subprocess  # nosec B404
import sys
import re

import yaml  # PyYAML, installed with ASH

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PIN = os.path.join(ROOT, '.ash', 'semgrep-pin.json')
SOURCE = os.path.join(ROOT, '.ash', 'semgrep-rules-src')
OUTPUT = os.path.join(ROOT, '.ash', 'semgrep', 'owasp-top-ten.yaml')


GIT = shutil.which('git')
COMMIT_RE = re.compile(r'^[0-9a-f]{40}$')
REPOSITORY = 'https://github.com/semgrep/semgrep-rules.git'


def run_git(*args, **kwargs):
    if not GIT:
        raise SystemExit('git is required to fetch the pinned semgrep rules')
    return subprocess.run([GIT, *args], cwd=SOURCE, **kwargs)  # nosec B603


def git(*args):
    run_git(*args, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)


def fetch(repository, commit):
    os.makedirs(SOURCE, exist_ok=True)
    if repository != REPOSITORY or not COMMIT_RE.match(commit):
        raise SystemExit(f'unexpected pin: {repository} {commit}')
    head = run_git('rev-parse', 'HEAD', capture_output=True, text=True)
    if head.returncode == 0 and head.stdout.strip() == commit:
        return
    if not os.path.isdir(os.path.join(SOURCE, '.git')):
        git('init', '-q')
    git('fetch', '-q', '--depth', '1', repository, commit)
    git('checkout', '-q', '--detach', 'FETCH_HEAD')


_listing = {}


def find_case_insensitive(parts, ext):
    """Registry ids are lower-cased paths; some files are not (UseSRIForCDNs.yaml)."""
    current = SOURCE
    names = list(parts[:-1]) + [parts[-1] + ext]
    for name in names:
        if current not in _listing:
            try:
                _listing[current] = {entry.lower(): entry for entry in os.listdir(current)}
            except (FileNotFoundError, NotADirectoryError):
                _listing[current] = {}
        actual = _listing[current].get(name.lower())
        if actual is None:
            return None
        current = os.path.join(current, actual)
    return current


def rule_files(rule_id):
    """Registry ids are <directory>.<file stem>.<id in file>; yield candidates."""
    parts = rule_id.split('.')
    for k in range(len(parts) - 1, 0, -1):
        for ext in ('.yaml', '.yml'):
            path = find_case_insensitive(parts[:k], ext)
            if path:
                yield path, '.'.join(parts[k:])


def build(pin):
    wanted = pin['rules']
    cache = {}
    rules, missing = [], []
    for rule_id in wanted:
        found = None
        for path, local_id in rule_files(rule_id):
            if not os.path.isfile(path):
                continue
            if path not in cache:
                with open(path, encoding='utf-8') as handle:
                    cache[path] = yaml.safe_load(handle) or {}
            for rule in cache[path].get('rules', []):
                if str(rule.get('id', '')).lower() == local_id.lower():
                    found = dict(rule, id=rule_id)
                    break
            if found:
                break
        if found:
            rules.append(found)
        else:
            missing.append(rule_id)
    return rules, missing


def main():
    with open(PIN, encoding='utf-8') as handle:
        pin = json.load(handle)
    fetch(pin['repository'], pin['commit'])
    rules, missing = build(pin)
    if missing:
        sys.stderr.write(f"{len(missing)} pinned semgrep rules were not found at "
                         f"{pin['commit']}:\n  " + '\n  '.join(missing[:20]) + '\n')
        return 1
    os.makedirs(os.path.dirname(OUTPUT), exist_ok=True)
    with open(OUTPUT, 'w', encoding='utf-8') as handle:
        handle.write(f"# Built by scripts/ash-semgrep-rules.py from semgrep-rules "
                     f"{pin['commit']}.\n# Semgrep Rules License v1.0: "
                     f"https://semgrep.dev/legal/rules-license (internal use only;"
                     f" do not commit or distribute this file).\n")
        yaml.safe_dump({'rules': rules}, handle, sort_keys=False, allow_unicode=True)
    print(f"{len(rules)} semgrep rules from {pin['commit'][:12]} -> "
          f"{os.path.relpath(OUTPUT, ROOT)}")
    return 0


if __name__ == '__main__':
    sys.exit(main())
