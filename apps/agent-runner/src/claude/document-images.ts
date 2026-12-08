/** The images a result's document shows: found by its markdown references, checked here and again by the server. */
import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  type DocumentImage,
  documentImageType,
  MAX_DOCUMENT_IMAGE_BYTES,
  MAX_DOCUMENT_IMAGES,
} from '@coredoc/core/agent-runner';
import { confinedPath, PathRefused } from './drive-files.js';

// ponytail: inline `![alt](path "title")` only. Reference-style images, raw HTML, brackets inside the alt text and
// indented code blocks are not understood; a markdown parser is the upgrade if documents start to need them.
const IMAGE = /!\[[^\]]*\]\(\s*(<[^>\n]*>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** The relative image paths of a document, once each, as the reader's markdown renderer will name them. */
export function imagePaths(markdown: string): string[] {
  const paths = new Set<string>();
  let fence: string | null = null;
  for (const line of markdown.split('\n')) {
    const marker = FENCE.exec(line)?.[1];
    if (fence) {
      if (marker?.[0] === fence[0] && marker.length >= fence.length) fence = null;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    for (const [, target] of line.replace(/`[^`]*`/g, '').matchAll(IMAGE)) {
      const path = relativePath(target!.startsWith('<') ? target!.slice(1, -1) : target!);
      if (path) paths.add(path);
    }
  }
  return [...paths];
}

/** Null for a URL, an absolute path and an anchor: those are not the run's files. */
function relativePath(target: string): string | null {
  let path = target;
  try {
    path = decodeURIComponent(target);
  } catch {
    // Not percent-encoded: the path is as written.
  }
  path = path.replace(/^(\.\/)+/, '');
  return !path || /^([a-z][a-z0-9+.-]*:|[/\\#])/i.test(path) ? null : path;
}

export type ReadImage = DocumentImage & { content: Buffer };

/** Throws `PathRefused` with the reason the agent should see. */
export async function readDocumentImages(markdown: string, directory: string): Promise<ReadImage[]> {
  const paths = imagePaths(markdown);
  if (paths.length > MAX_DOCUMENT_IMAGES) {
    throw new PathRefused(
      `The document shows ${paths.length} images and a result's document holds at most ${MAX_DOCUMENT_IMAGES}: remove some.`,
    );
  }
  const images: ReadImage[] = [];
  for (const path of paths) {
    const real = await confinedPath(join(directory, path), [directory]);
    const stat = await lstat(real).catch(() => null);
    if (!stat?.isFile()) {
      throw new PathRefused(
        `Image ${path} is not a file in ${directory}: write it there, or remove it from the document.`,
      );
    }
    if (stat.size > MAX_DOCUMENT_IMAGE_BYTES) {
      throw new PathRefused(
        `Image ${path} is ${stat.size} bytes and an image holds at most ${MAX_DOCUMENT_IMAGE_BYTES}: make it smaller.`,
      );
    }
    const content = await readFile(real);
    const contentType = documentImageType(content);
    if (!contentType) {
      throw new PathRefused(
        `Image ${path} is not a PNG, a JPEG or a WebP by its content: convert it, or remove it from the document.`,
      );
    }
    images.push({
      path,
      sha256: createHash('sha256').update(content).digest('hex'),
      contentType,
      bytes: content.length,
      content,
    });
  }
  return images;
}
