import AdmZip from 'adm-zip'
import { createHash } from 'crypto'
import { existsSync, mkdirSync, statSync } from 'fs'
import { join, posix } from 'path'
import { isValidProjectName, PROJECT_NAME_RULE } from '../types/project-name.js'
import { NOOP_LOGGER, type Logger } from './logger.js'

export { createManifest } from './manifest.js'

/** Options controlling which files {@link zipFolder} puts into a bundle. */
export interface ZipFolderOptions {
  /**
   * Include files and folders whose name starts with `.` (e.g. `.env`,
   * `.git/`, `.npmrc`, `.acurast/`). Defaults to `false`: bundles are pinned
   * publicly on IPFS, so dotfiles are left out unless explicitly requested.
   *
   * Below a `node_modules` folder, dot entries are kept even when this is
   * `false`, because packages load code from them (e.g.
   * `node_modules/.prisma/client`). Only names that can hold credentials or
   * local state are left out there: `.env*`, `.npmrc`, `.yarnrc*`, `.netrc`,
   * `.git`, `.cache` and `.acurast`.
   */
  includeDotfiles?: boolean
  /**
   * Additional exclusion predicate. Called with a path relative to the input
   * folder, using `/` as separator and without a trailing slash, for every
   * file and folder, and also for each of its parent folders. Returning `true`
   * excludes that entry (a folder excludes everything below it), e.g.
   * `exclude: (p) => p === 'node_modules'`.
   */
  exclude?: (relPath: string) => boolean
}

/** Names that are used as the bundle file name without changes. */
const SAFE_FILE_NAME = /^[A-Za-z0-9._-]{1,64}$/

/**
 * Path of the bundle in `outputFolder`. The deployment name usually comes from
 * `acurast.json`: a name like `../../x` is rejected, and a name that is not a
 * plain file name (`@scope/app`, `My Project`) is turned into one. The hash
 * keeps names apart that only differ in the replaced characters.
 */
const bundlePath = (outputFolder: string, deploymentName: string): string => {
  if (!isValidProjectName(deploymentName)) {
    throw new Error(`Invalid deployment name: ${PROJECT_NAME_RULE}.`)
  }
  if (SAFE_FILE_NAME.test(deploymentName)) return join(outputFolder, `${deploymentName}.zip`)

  const readable = deploymentName.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 64)
  const hash = createHash('sha256').update(deploymentName).digest('hex').slice(0, 12)
  return join(outputFolder, `${readable}-${hash}.zip`)
}

/** Dot entries that are left out even below `node_modules`. */
const SENSITIVE_DOT_ENTRY = /^\.(env.*|npmrc|yarnrc.*|netrc|git|cache|acurast)$/i

/** Whether the dotfile rule leaves out `segments[index]` (see {@link ZipFolderOptions}). */
const isExcludedDotEntry = (segments: string[], index: number): boolean => {
  const name = segments[index]
  if (!name.startsWith('.')) return false
  return !segments.slice(0, index).includes('node_modules') || SENSITIVE_DOT_ENTRY.test(name)
}

export const checkIsFolder = async (path: string): Promise<boolean> => {
  const stats = statSync(path)
  return stats.isDirectory()
}

/**
 * Bundle `input` (a file or a folder) together with `manifest` into
 * `<outputFolder>/<deploymentName>.zip`. Characters other than `A-Z`, `a-z`,
 * `0-9`, `.`, `_` and `-` are replaced in the file name (use the returned
 * `zipPath`); names with `.` or `..` path segments are rejected.
 *
 * When `input` is a folder, dotfiles and dot-folders are excluded by default
 * (see {@link ZipFolderOptions}); a warning lists what was left out.
 * `node_modules` is not excluded by default because some runtimes ship it;
 * use `options.exclude` to drop it.
 */
export const zipFolder = async (
  input: string,
  outputFolder: string,
  manifest: string,
  deploymentName: string,
  logger: Logger = NOOP_LOGGER,
  options: ZipFolderOptions = {},
): Promise<{ zipPath: string }> => {
  const zipPath = bundlePath(outputFolder, deploymentName)

  if (!existsSync(input)) {
    throw new Error(`Input folder ${input} does not exist`)
  }

  mkdirSync(outputFolder, { recursive: true })

  const zip = new AdmZip()

  // Fixed timestamp so that identical inputs produce byte-identical zips
  // (and therefore identical IPFS CIDs). Zip stores DOS timestamps whose
  // epoch is 1980-01-01. adm-zip derives the DOS date/time fields from the
  // Date's *local* components, so build the Date from local components too:
  // the stored fields are then 1980-01-01 00:00:00 in every timezone (the
  // same bytes a UTC machine produced with the former UTC instant).
  const CREATED_AT = new Date(1980, 0, 1, 0, 0, 0)

  zip.addFile('manifest.json', Buffer.from(manifest, 'utf8'))

  const stats = statSync(input)
  if (stats.isFile()) {
    zip.addLocalFile(input)
  } else {
    const isExcluded = (segments: string[]): boolean => {
      for (let i = 0; i < segments.length; i++) {
        if (!options.includeDotfiles && isExcludedDotEntry(segments, i)) return true
        if (options.exclude?.(segments.slice(0, i + 1).join('/'))) return true
      }
      return false
    }

    const excluded: string[] = []
    // adm-zip calls the filter for every file and folder below `input`, with a
    // path relative to `input` that uses OS separators (folders end with one).
    zip.addLocalFolder(input, undefined, (relPath: string) => {
      const segments = relPath.split(/[\\/]/).filter((s) => s !== '')
      if (isExcluded(segments)) {
        excluded.push(segments.join('/'))
        return false
      }
      logger.debug(`bundling: ${segments.join('/')}`)
      return true
    })

    // Report only the topmost excluded paths (not every file inside `.git/`).
    const excludedSet = new Set(excluded)
    const topLevelExcluded = excluded.filter((p) => {
      const segments = p.split('/')
      for (let i = 1; i < segments.length; i++) {
        if (excludedSet.has(segments.slice(0, i).join('/'))) return false
      }
      return true
    })
    if (topLevelExcluded.length > 0) {
      logger.warn(
        `Excluded from the bundle: ${topLevelExcluded.join(', ')}` +
          (options.includeDotfiles
            ? ''
            : ' (dotfiles are excluded by default; set includeDotfiles to include them)'),
      )
    }
  }

  // Permissions are part of the zip bytes too, and adm-zip copies them from the
  // file system, where they depend on the umask (CI runners check out with
  // 666/777, developer machines with 644/755). Store them the way git does:
  // 755 for folders and executable files, 644 for everything else.
  const S_IFDIR = 0o040000
  const S_IFREG = 0o100000
  const MSDOS_DIR = 0x10
  zip.getEntries().forEach((entry) => {
    entry.header.time = CREATED_AT
    const executable = ((entry.attr >>> 16) & 0o111) !== 0
    entry.attr = entry.isDirectory
      ? (((S_IFDIR | 0o755) << 16) | MSDOS_DIR) >>> 0
      : ((S_IFREG | (executable ? 0o755 : 0o644)) << 16) >>> 0
  })

  logger.debug(`zipPath: ${zipPath}`)

  // Write synchronously. The callback form of writeZip is asynchronous, and
  // this function returned before it finished — callers that then read or
  // transform the zip (e.g. injecting the devtools snippet) raced the write,
  // and since the path is reused across deploys they operated on stale content
  // that the pending write then overwrote. The synchronous form guarantees the
  // file is complete before we return, and throws on error rather than logging.
  zip.writeZip(zipPath)

  return { zipPath }
}

/**
 * Check that the bundle built from the folder `input` contains `entrypoint`, so
 * that a job which cannot start is not uploaded and paid for.
 *
 * An entrypoint without a file extension matches `<entrypoint>.*` or a folder
 * of that name. With `allowMissing` (Shell runtime, where the entrypoint can be
 * a binary of the image), an entrypoint that is not in `input` either only
 * logs a warning.
 *
 * @internal
 */
export const checkEntrypointBundled = (
  zipPath: string,
  input: string,
  entrypoint: string,
  { allowMissing, logger }: { allowMissing: boolean; logger: Logger },
): void => {
  const relPath = posix.normalize(entrypoint.replace(/\\/g, '/')).replace(/^\/+/, '')
  const hasExtension = posix.extname(relPath) !== ''
  const bundled = new AdmZip(zipPath)
    .getEntries()
    .some(
      ({ entryName }) =>
        entryName === relPath ||
        (!hasExtension &&
          (entryName.startsWith(`${relPath}.`) || entryName.startsWith(`${relPath}/`))),
    )
  if (bundled) return

  if (existsSync(join(input, relPath))) {
    throw new Error(
      `Entrypoint "${entrypoint}" was left out of the bundle. Dotfiles and dot-folders are ` +
        'excluded by default; set the bundle option includeDotfiles: true to include them, ' +
        'or point fileUrl at the build output folder.',
    )
  }
  if (!allowMissing) {
    throw new Error(`Entrypoint "${entrypoint}" does not exist in ${input}`)
  }
  logger.warn(`Entrypoint "${entrypoint}" is not in the bundle; it must exist in the image.`)
}
