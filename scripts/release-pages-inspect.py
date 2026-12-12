#!/usr/bin/env python3
"""Inspect a Pages action tar and extract only a manifest's bounded files."""
import json
import pathlib
import shutil
import sys
import tarfile
import unicodedata

MAX_FILES = 10000
MAX_BYTES = 512 * 1024 * 1024


def path_key(name):
    parts = name.split('/')
    if not name or name.startswith('/') or '\\' in name or any(p in ('', '.', '..') for p in parts):
        raise ValueError('unsafe archive path')
    for part in parts:
        stem = part.split('.', 1)[0].upper()
        if (part.endswith((' ', '.')) or any(ord(c) < 32 or ord(c) == 127 or c in '<>:"|?*' for c in part)
                or stem in {'CON', 'PRN', 'AUX', 'NUL'}
                or (len(stem) == 4 and stem[:3] in {'COM', 'LPT'} and stem[3] in '123456789¹²³')):
            raise ValueError('non-portable archive path')
    return '/'.join(unicodedata.normalize('NFD', unicodedata.normalize('NFD', p).casefold()) for p in parts)


def inspect(archive, manifest_path, destination):
    manifest = json.loads(pathlib.Path(manifest_path).read_bytes())
    records = manifest['files']
    if not isinstance(records, list) or not 0 < len(records) <= MAX_FILES:
        raise ValueError('manifest file count out of bounds')
    expected = {}
    portable = {}
    allowed_dirs = set()
    for record in records:
        name, size = record['path'], record['size']
        if not isinstance(size, int) or isinstance(size, bool) or size < 0 or size > MAX_BYTES or name in expected:
            raise ValueError('invalid manifest inventory')
        parts = name.split('/')
        for i in range(1, len(parts) + 1):
            prefix = '/'.join(parts[:i])
            key = path_key(prefix)
            if key in portable and portable[key] != prefix:
                raise ValueError('portable manifest collision')
            portable[key] = prefix
            if i < len(parts):
                allowed_dirs.add(prefix)
        expected[name] = size
    for name in expected:
        parts = name.split('/')
        if any('/'.join(parts[:i]) in expected for i in range(1, len(parts))):
            raise ValueError('manifest file-directory collision')
    if sum(expected.values()) > MAX_BYTES:
        raise ValueError('manifest expansion out of bounds')
    target = pathlib.Path(destination)
    created = False
    try:
        with tarfile.open(archive, 'r:') as tar:
            members = []
            seen = set()
            seen_portable = {}
            seen_files = set()
            total = 0
            for member in tar:
                if len(members) >= MAX_FILES * 2 + 1:
                    raise ValueError('archive entry count out of bounds')
                members.append(member)
                raw = member.name
                if raw in ('.', './') and member.isdir():
                    if '' in seen:
                        raise ValueError('duplicate archive root')
                    seen.add('')
                    continue
                if not raw.startswith('./'):
                    raise ValueError('unsafe archive path')
                name = raw[2:].rstrip('/') if member.isdir() else raw[2:]
                key = path_key(name)
                if name in seen or (key in seen_portable and seen_portable[key] != name):
                    raise ValueError('duplicate or colliding archive path')
                seen.add(name)
                seen_portable[key] = name
                if member.isdir():
                    if name not in allowed_dirs or member.size != 0:
                        raise ValueError('unexpected archive directory')
                elif member.type in (tarfile.REGTYPE, tarfile.AREGTYPE):
                    if name not in expected or member.size != expected[name]:
                        raise ValueError('unexpected or altered archive file')
                    total += member.size
                    if total > MAX_BYTES:
                        raise ValueError('archive expansion out of bounds')
                    seen_files.add(name)
                else:
                    raise ValueError('unsupported archive entry')
            if seen_files != set(expected):
                raise ValueError('missing archive file')
            target.mkdir(mode=0o700, parents=False, exist_ok=False)
            created = True
            for member in members:
                if member.type not in (tarfile.REGTYPE, tarfile.AREGTYPE):
                    continue
                name = member.name[2:]
                path = target.joinpath(*name.split('/'))
                path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
                source = tar.extractfile(member)
                if source is None:
                    raise ValueError('unreadable archive file')
                with source, path.open('xb') as out:
                    shutil.copyfileobj(source, out)
    except BaseException:
        if created:
            shutil.rmtree(target, ignore_errors=True)
        raise


if __name__ == '__main__':
    try:
        if len(sys.argv) != 4:
            raise ValueError('usage: release-pages-inspect.py TAR MANIFEST NEW-DIRECTORY')
        inspect(*sys.argv[1:])
    except (ValueError, OSError, KeyError, TypeError, tarfile.TarError) as error:
        print(f'Pages tar inspection failed: {error}', file=sys.stderr)
        sys.exit(1)
