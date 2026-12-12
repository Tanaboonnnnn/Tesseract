/** Low-level file helpers: atomic writes, frontmatter, YAML. */
import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync,
  rmdirSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import YAML from "yaml";
import { BrainError } from "./errors.ts";

export function readText(path: string, requireUtf8 = false): string | null {
  try {
    if (!requireUtf8) return readFileSync(path, "utf8");
    const bytes = readFileSync(path);
    if (!isUtf8(bytes)) throw new BrainError("CONFLICT", "Cannot safely undo changes to a non-UTF-8 file.");
    return bytes.toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Write via temp file + rename so readers never see half a file. `null` deletes. */
export function writeAtomic(path: string, content: string | null): void {
  if (content === null) {
    rmSync(path, { force: true });
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.tesseract-${randomUUID()}.tmp`);
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, content, "utf8");
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function listFiles(dir: string, ext: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith(ext))
    .map((e) => (ext ? e.name.slice(0, -ext.length) : e.name))
    .sort();
}

/** All files under a folder, as paths relative to it (forward slashes). */
export function listTree(dir: string, prefix = ""): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? listTree(join(dir, e.name), `${prefix}${e.name}/`) : e.isFile() ? [`${prefix}${e.name}`] : [],
  );
}

/** Best-effort cleanup after commit. rmdir preserves links and files created after the scan. */
export function removeIfEmpty(dir: string): void {
  try {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      if (item.isDirectory()) removeIfEmpty(join(dir, item.name));
    }
    rmdirSync(dir);
  } catch {
    // Leftover directories have no record marker. The deletion is already committed and undoable.
  }
}

export function listSubdirsWith(dir: string, marker: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, marker)))
    .map((e) => e.name)
    .sort();
}

export function fileInfo(path: string): { size: number; modified: Date } {
  const s = statSync(path);
  return { size: s.size, modified: s.mtime };
}

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n([\s\S]*))?$/;

export function parseFrontmatter(text: string): { data: unknown; body: string } {
  const m = FRONTMATTER.exec(text);
  if (!m) throw new Error("missing YAML frontmatter (--- ... ---)");
  return { data: YAML.parse(m[1]!) ?? {}, body: (m[2] ?? "").trim() };
}

export function toMarkdown(data: object, body: string): string {
  return `---\n${YAML.stringify(data).trimEnd()}\n---\n${body.trim()}\n`;
}

export const parseYaml = (text: string): unknown => YAML.parse(text);
export const toYaml = (data: unknown): string => YAML.stringify(data);
