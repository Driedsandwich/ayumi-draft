import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";

let parent: string;
let root: string;
let script: string;
let sourceZip: string;

function track(...paths: string[]) {
  execFileSync("git", ["-C", root, "add", "--", ...paths]);
}

function entries(path: string): string[] {
  return JSON.parse(
    execFileSync(
      "python3",
      [
        "-c",
        "import json, sys, zipfile; print(json.dumps(zipfile.ZipFile(sys.argv[1]).namelist()))",
        path,
      ],
      { encoding: "utf8" },
    ),
  );
}

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), "ayumi-package-"));
  root = join(parent, "repo");
  script = join(root, "scripts", "package-source.py");
  sourceZip = join(parent, "ayumi-draft-source.zip");
  mkdirSync(join(root, "scripts"), { recursive: true });
  execFileSync("git", ["-C", root, "init", "-q"]);
  copyFileSync("scripts/package-source.py", script);
  writeFileSync(join(root, ".gitignore"), "*.local\n.vercel/\n");
  writeFileSync(join(root, "guide.md"), "案内");
  track(".gitignore", "guide.md", "scripts/package-source.py");
});

afterEach(() => rmSync(parent, { recursive: true, force: true }));

it("配布ZIPは追跡ファイルと生成した一覧だけを収める", () => {
  writeFileSync(join(root, "notes.local"), "手元のメモ");
  mkdirSync(join(root, ".vercel"));
  writeFileSync(join(root, ".vercel", "project.json"), "{}");
  writeFileSync(join(root, "draft.txt"), "下書き");
  execFileSync("python3", [script]);
  expect(entries(sourceZip).sort()).toEqual([
    "repo/.gitignore",
    "repo/SOURCE-MANIFEST.json",
    "repo/guide.md",
    "repo/scripts/package-source.py",
  ]);
});

it.each([".env.sample", ".vercel/info.txt", "example.pem"])(
  "秘密用の名前 %s が追跡されていれば配布ZIPを作らない",
  (path) => {
    if (path.startsWith(".vercel/")) mkdirSync(join(root, ".vercel"));
    writeFileSync(join(root, path), "配布対象の試験用メモ");
    execFileSync("git", ["-C", root, "add", "-f", "--", path]);
    expect(spawnSync("python3", [script]).status).not.toBe(0);
    expect(existsSync(sourceZip)).toBe(false);
  },
);

it("追跡されたシンボリックリンクがあれば配布ZIPを作らない", () => {
  symlinkSync("guide.md", join(root, "guide-copy.md"));
  track("guide-copy.md");
  expect(spawnSync("python3", [script]).status).not.toBe(0);
  expect(existsSync(sourceZip)).toBe(false);
});

it("配布元のディレクトリとファイルを記述子で確認し、同じファイルを読む", () => {
  execFileSync("python3", [
    "-c",
    `
import os, pathlib, runpy, stat, sys
from unittest.mock import patch

root = pathlib.Path(sys.argv[1])
package = runpy.run_path(sys.argv[2])["package"]
open_file, inspect_file, read_file = os.open, os.fstat, os.fdopen
selected, checked, read = set(), set(), set()

def open_path(path, flags, *args, **kwargs):
    fd = open_file(path, flags, *args, **kwargs)
    if path in ("scripts", "package-source.py"):
        assert kwargs.get("dir_fd") is not None
        assert flags & os.O_NOFOLLOW
        if path == "scripts":
            assert flags & os.O_DIRECTORY
        else:
            selected.add(fd)
    return fd

def inspect(fd):
    info = inspect_file(fd)
    if fd in selected:
        assert stat.S_ISREG(info.st_mode)
        checked.add(fd)
    return info

def open_stream(fd, *args, **kwargs):
    if fd in checked:
        read.add(fd)
    return read_file(fd, *args, **kwargs)

with patch("os.open", open_path), patch("os.fstat", inspect), patch("os.fdopen", open_stream):
    package(root)
assert selected and selected == checked == read
`,
    root,
    script,
  ]);
  expect(entries(sourceZip)).toContain("repo/scripts/package-source.py");
});

it.each(["SHA256SUMS.txt", "ayumi-draft-source.zip"])(
  "出力先 %s がリンクなら配布物を作らない",
  (name) => {
    const destination = join(parent, name);
    const missing = join(parent, "missing");
    symlinkSync(missing, destination);
    expect(spawnSync("python3", [script]).status).not.toBe(0);
    expect(existsSync(missing)).toBe(false);
    expect(
      existsSync(
        join(
          parent,
          name === "SHA256SUMS.txt"
            ? "ayumi-draft-source.zip"
            : "SHA256SUMS.txt",
        ),
      ),
    ).toBe(false);
  },
);

it.each([
  ["逆斜線", "案内\\本文.md", true],
  ["ドライブ名", "docs/C:guide.md", true],
  ["制御文字", "guide\t.md", true],
  ["空の部品", "docs//guide.md", false],
  ["点一つの部品", "docs/./guide.md", false],
  ["点二つの部品", "docs/../guide.md", false],
] as const)("配布ファイル名に%sがあれば止める", (_label, name, canTrack) => {
  const file = join(root, name);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "案内");
  if (canTrack) track(name);
  const args = canTrack
    ? [script]
    : [
        "-c",
        `
import os, pathlib, runpy, sys
from unittest.mock import patch
root, script, name = sys.argv[1:]
package = runpy.run_path(script)["package"]
entry = b"100644 test 0\\t" + os.fsencode(name) + b"\\0"
with patch("subprocess.check_output", return_value=entry):
    package(pathlib.Path(root))
`,
        root,
        script,
        name,
      ];
  const result = spawnSync("python3", args, { encoding: "utf8" });
  expect(result.status).not.toBe(0);
  expect(result.stderr).toContain("配布できるファイル名ではありません");
  expect(existsSync(sourceZip)).toBe(false);
});

it("日本語の追跡ファイルを配布し、出力を更新すると検算値も合う", () => {
  mkdirSync(join(root, "案内"));
  const name = "案内/本文.md";
  writeFileSync(join(root, name), "手順");
  track(name);
  const sums = join(parent, "SHA256SUMS.txt");
  let previous: number[] | undefined;
  for (const content of ["手順", "手順の更新"]) {
    writeFileSync(join(root, name), content);
    execFileSync("python3", [script]);
    expect(entries(sourceZip)).toContain(`repo/${name}`);
    const digest = createHash("sha256")
      .update(readFileSync(sourceZip))
      .digest("hex");
    expect(readFileSync(sums, "utf8")).toBe(
      `${digest}  ayumi-draft-source.zip\n`,
    );
    const current = [sourceZip, sums].map((file) => statSync(file).ino);
    if (previous) {
      expect(current[0]).not.toBe(previous[0]);
      expect(current[1]).not.toBe(previous[1]);
    }
    previous = current;
  }
});
