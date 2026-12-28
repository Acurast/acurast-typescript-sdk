/** Longest accepted project name; the same limit as npm package names. */
const MAX_PROJECT_NAME_LENGTH = 214

/** Backslashes and control characters (including NUL and line breaks). */
const FORBIDDEN_CHARS = /[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/

export const PROJECT_NAME_RULE =
  'it must be 1-214 characters without control characters or "\\", and must not contain ' +
  'empty, "." or ".." path segments'

/**
 * Whether `name` can be used as a project name.
 *
 * Project names end up in file paths (the bundle file here, the deployment
 * file of the CLI), so names that could point outside a folder are rejected.
 * Everything else is allowed, including scoped package names like
 * `@scope/app` and names with spaces, because existing projects use them.
 */
export const isValidProjectName = (name: unknown): name is string =>
  typeof name === 'string' &&
  name.length <= MAX_PROJECT_NAME_LENGTH &&
  !FORBIDDEN_CHARS.test(name) &&
  name.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..')
