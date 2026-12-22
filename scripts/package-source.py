from contextlib import ExitStack, contextmanager
from pathlib import Path
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import tempfile
import time
import unicodedata
import zipfile

# 配布ZIPには git で追跡している通常ファイルだけを入れる。
# 秘密用の名前が追跡されていたり、リンクが混ざっていたりすれば作らずに止める。
SOURCE_SKIP = {"node_modules", ".git", "dist", "test-results", "playwright-report"}
SECRET_NAMES = {".vercel", ".aws", ".ssh", ".netrc", ".npmrc.private", "id_rsa", "id_ed25519"}
SECRET_SUFFIXES = (".pem", ".key", ".p12", ".pfx")
MANIFEST = Path("SOURCE-MANIFEST.json")
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


def tracked_files(root):
    entries = subprocess.check_output(["git", "ls-files", "--stage", "-z"], cwd=root)
    files = []
    for entry in entries.split(b"\0")[:-1]:
        header, name = entry.split(b"\t", 1)
        mode, _, stage = header.split()
        name = os.fsdecode(name)
        if (
            "\\" in name
            or any(unicodedata.category(char) == "Cc" for char in name)
            or any(part in {"", ".", ".."} or re.match(r"^[A-Za-z]:", part)
                   for part in name.split("/"))
        ):
            raise ValueError("配布できるファイル名ではありません")
        path = Path(name)
        parts = [part.lower() for part in path.parts]
        if any(part.startswith(".env") or part in SECRET_NAMES or part.endswith(SECRET_SUFFIXES) for part in parts):
            raise ValueError(f"秘密用の名前が追跡されています ({path})")
        if mode not in {b"100644", b"100755"} or stage != b"0":
            raise ValueError(f"配布できる通常ファイルではありません ({path})")
        files.append(path)
    return sorted(files)


@contextmanager
def tracked_file(root_fd, path):
    with ExitStack() as directories:
        directory = root_fd
        for part in path.parts[:-1]:
            directory = os.open(part, DIRECTORY_FLAGS, dir_fd=directory)
            directories.callback(os.close, directory)
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode):
                raise ValueError(f"配布できる通常ファイルではありません ({path})")
            with os.fdopen(fd, "rb", closefd=False) as stream:
                yield stream, info
        finally:
            os.close(fd)


def check_destinations(*paths):
    for path in paths:
        try:
            mode = path.lstat().st_mode
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(mode):
            raise ValueError(f"配布物の書き出し先が通常ファイルではありません ({path.name})")


@contextmanager
def staged_output(base):
    stream = tempfile.NamedTemporaryFile(dir=base, delete=False)
    try:
        with stream:
            yield stream
    finally:
        Path(stream.name).unlink(missing_ok=True)


def package(root):
    root = root.absolute()
    source = tracked_files(root)
    base = root.parent
    archive = base / "ayumi-draft-source.zip"
    sums = base / "SHA256SUMS.txt"
    manifest = {"files": []}
    with ExitStack() as files:
        base_fd = os.open(base, DIRECTORY_FLAGS)
        files.callback(os.close, base_fd)
        # ZIP と検算値は、同じ配布処理でまとめて更新する。
        fcntl.flock(base_fd, fcntl.LOCK_EX)
        check_destinations(archive, sums)
        root_fd = os.open(root.name, DIRECTORY_FLAGS, dir_fd=base_fd)
        files.callback(os.close, root_fd)
        staged = files.enter_context(staged_output(base))
        staged_sums = files.enter_context(staged_output(base))
        with zipfile.ZipFile(staged, "w", zipfile.ZIP_DEFLATED) as z:
            for path in source:
                with tracked_file(root_fd, path) as (stream, info):
                    if path == MANIFEST or SOURCE_SKIP.intersection(path.parts):
                        continue
                    data = stream.read()
                manifest["files"].append({"path": path.as_posix(), "bytes": len(data),
                                          "sha256": hashlib.sha256(data).hexdigest()})
                entry = zipfile.ZipInfo(f"{root.name}/{path.as_posix()}", time.localtime(info.st_mtime)[:6])
                entry.external_attr = (info.st_mode & 0xFFFF) << 16
                z.writestr(entry, data, zipfile.ZIP_DEFLATED)
            z.writestr(f"{root.name}/{MANIFEST}", json.dumps(manifest, ensure_ascii=False, indent=2) + "\n")
        size = staged.tell()
        staged.seek(0)
        digest = hashlib.sha256()
        for chunk in iter(lambda: staged.read(1024 * 1024), b""):
            digest.update(chunk)
        staged_sums.write(f"{digest.hexdigest()}  {archive.name}\n".encode("ascii"))
        staged.close()
        staged_sums.close()
        check_destinations(archive, sums)
        os.replace(staged.name, archive)
        os.replace(staged_sums.name, sums)
    print(f"Packaged {len(manifest['files']) + 1} files: {archive.name} ({size} bytes)")


if __name__ == "__main__":
    try:
        package(Path(__file__).resolve().parents[1])
    except (OSError, ValueError, subprocess.CalledProcessError) as exc:
        raise SystemExit(f"配布ZIPを作成できません ({exc})") from exc
