import fs from 'node:fs/promises';
import path from 'node:path';
import { getLibraryRoots, normalizeLibraryRoot } from './libraryConfig';
import logger from '../utils/logger';

/**
 * Scene releases (voices38, RUNE, CODEX...) and repacks (FitGirl, DODI...) ship
 * an installer or an ISO, not the game's files. They are kept in their own
 * folder, away from the archives that hold a ready-to-run game.
 *
 * P2P and 0xdeadcode are deliberately absent: those are plain game folders.
 */
const SCENE_GROUPS = [
  'voices38', 'rune', 'codex', 'tenoke', 'flt', 'skidrow', 'reloaded', 'plaza',
  'cpy', 'empress', 'razor1911', 'hoodlum', 'doge', 'darksiders', 'simplex',
  'prophet', 'masquerade',
];

const REPACKER = /(?:^|[^a-z0-9])(?:fitgirl|dodi|elamigos)(?![a-z0-9])/i;

// Case matters. Scene files are `rune-game.iso` and releases are `Game-RUNE`,
// while `Rune-Factory-5.zip` and `Magic-Rune.zip` are just games.
const LEADING_GROUP = new RegExp(`^(?:${SCENE_GROUPS.join('|')})[-_.]`);
const TRAILING_GROUP = new RegExp(`-(?:voices38|${SCENE_GROUPS.map(group => group.toUpperCase()).join('|')})$`);

/** The value itself, or the last path segment of a URL. */
function fileName(value: string): string {
  const name = value.trim();
  if (!/^https?:\/\//i.test(name)) return name;
  try {
    return decodeURIComponent(new URL(name).pathname.split('/').filter(Boolean).pop() || '');
  } catch {
    return '';
  }
}

/** Release name from a title, file name or download URL. */
function releaseName(value: string): string {
  return fileName(value)
    .replace(/\.html?$/i, '')
    .replace(/\.(?:zip|iso|rar|7z|r\d{2,3})(?:\.\d{3})?$/i, '')
    .replace(/\.part\d+$/i, '')
    .trim();
}

/**
 * True for a known scene group or repacker, and for any .iso whoever made it:
 * a disc image is never a ready-to-run game folder.
 */
export function isRepackRelease(names: Array<string | undefined>): boolean {
  return names.some(value => {
    if (/\.iso(?:\.html?)?$/i.test(fileName(value || ''))) return true;
    const name = releaseName(value || '');
    return LEADING_GROUP.test(name) || TRAILING_GROUP.test(name) || REPACKER.test(name);
  });
}

/**
 * Where repacked releases go: LIBRARY_REPACK_ROOT, or an existing `Repacks`
 * folder in the library. Null (nothing is redirected) when there is neither.
 */
export async function getRepackRoot(): Promise<string | null> {
  const configured = (process.env.LIBRARY_REPACK_ROOT || '').trim();
  if (configured.toLowerCase() === 'off') return null;
  if (configured) {
    const root = path.resolve(normalizeLibraryRoot(configured));
    const stat = await fs.stat(root).catch(() => null);
    if (stat?.isDirectory()) return root;
    logger.warn(`LIBRARY_REPACK_ROOT is not a folder, ignoring it: ${root}`);
    return null;
  }

  for (const root of getLibraryRoots()) {
    const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
    const match = entries.find(entry => entry.isDirectory() && entry.name.toLowerCase() === 'repacks');
    if (match) return path.join(root, match.name);
  }
  return null;
}

export function getDownloadRoot(): string | undefined {
  return (process.env.JD2_DOWNLOAD_ROOT || process.env.LIBRARY_DOWNLOAD_ROOT || '').trim() || undefined;
}

/**
 * Moves a finished download to the repack folder when its file names give it
 * away. Catches releases whose post didn't name the group, so JD2 saved them
 * with the normal games. Never overwrites. Returns how many files moved.
 */
export async function moveFinishedRepack(files: Array<{ name: string; size: number }>): Promise<number> {
  const downloadRoot = getDownloadRoot();
  if (!downloadRoot || !isRepackRelease(files.map(file => file.name))) return 0;
  const repackRoot = await getRepackRoot();
  if (!repackRoot || path.resolve(downloadRoot) === repackRoot) return 0;

  let moved = 0;
  for (const { name, size } of files) {
    if (!name || path.basename(name) !== name) continue;
    const source = path.join(downloadRoot, name);
    const target = path.join(repackRoot, name);
    const stat = await fs.lstat(source).catch(() => null);
    // Absent means JD2 already saved it in the repack folder.
    if (!stat?.isFile()) continue;
    if (size > 0 && stat.size !== size) {
      logger.warn(`Not moving ${name} to the repack folder: its size differs from the download.`);
      continue;
    }
    if (await fs.lstat(target).catch(() => null)) {
      logger.warn(`Not moving ${name}: the repack folder already has a file with that name.`);
      continue;
    }
    try {
      await fs.rename(source, target);
      moved += 1;
      logger.info(`Moved ${name} to the repack folder.`);
    } catch (error) {
      // Includes EXDEV (a different disk): copying 100+ GB here isn't worth it.
      logger.warn(`Could not move ${name} to the repack folder:`, error);
    }
  }
  return moved;
}
