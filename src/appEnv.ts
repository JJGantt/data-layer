/**
 * The environment for anything that can START an app (osascript, open). LaunchServices hands the caller's
 * environment to the app it starts, and an app may write its environment out: Apple's Installer logs every
 * variable to /var/log/install.log, which every account can read. This process's holds every key in .env
 * (client.ts loads it), so only these names are passed on: an allow-list, so a new secret is never in it.
 */
const PASSED = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'SSH_AUTH_SOCK', '__CF_USER_TEXT_ENCODING'];
export function appEnv(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const k of PASSED) if (from[k] !== undefined) env[k] = from[k];
  return env;
}
