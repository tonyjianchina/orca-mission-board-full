"""Build an installable UTF-8 ZIP from the committed full edition."""
from datetime import datetime, timezone
import io
import json
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tarfile
import zipfile


def git(*args):
    return subprocess.check_output(['git', *args], cwd=Path(__file__).resolve().parents[1])


def runtime_file(name):
    path = PurePosixPath(name)
    if path.is_absolute() or '..' in path.parts or '\\' in name:
        raise ValueError(name)
    if any(part.startswith('.') or part in {'node_modules', '__pycache__'} for part in path.parts):
        return False
    if path.name.startswith('test_') or path.name.endswith(('.test.mjs', '.pyc')):
        return False
    return name not in {'rail/check-archive.sh', 'rail/fixtures.py', 'rail/package-release.py'}


def package(directory):
    commit = git('rev-parse', 'HEAD').decode().strip()
    version = json.loads(git('show', commit + ':orca-plugin.json'))['version']
    if not re.fullmatch(r'\d+\.\d+\.\d+', version):
        raise ValueError('Expected a release version')
    date = datetime.fromtimestamp(int(git('show', '-s', '--format=%ct', commit)), timezone.utc)
    name = 'mission-board-v' + version
    output = directory / (name + '.zip')
    data = io.BytesIO(git('archive', '--format=tar', commit))
    with tarfile.open(fileobj=data, mode='r:') as source, zipfile.ZipFile(output, 'x') as dest:
        for member in source:
            if member.isdir() or not runtime_file(member.name):
                continue
            if not member.isfile():
                raise ValueError(member.name)
            entry = zipfile.ZipInfo(name + '/' + member.name, date.timetuple()[:6])
            # Preserve the UTF-8 editor name and UNIX modes with both ditto and unzip.
            entry.create_system = 3
            entry.external_attr = (0o100755 if member.mode & 0o111 else 0o100644) << 16
            dest.writestr(entry, source.extractfile(member).read(), zipfile.ZIP_DEFLATED, compresslevel=9)
    with zipfile.ZipFile(output) as result:
        if result.testzip() or name + '/任务看板.orcaboard' not in result.namelist():
            raise ValueError('Invalid plugin archive')
        print(commit, output, len(result.namelist()), 'files')


if __name__ == '__main__':
    package(Path(sys.argv[1]))
