#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const HOME = os.homedir();
const CONFIG_PATH = path.join(HOME, '.proxy-togglerc');
const BROWSER_PROFILES_DIR = path.join(HOME, '.proxy-toggle', 'browsers');
const LSREGISTER =
  '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
const START_MARKER = '# >>> proxy-toggle managed block >>>';
const END_MARKER = '# <<< proxy-toggle managed block <<<';

const SHELL_RC_FILES = {
  bash: '.bashrc',
  zsh: '.zshrc',
};

// Chromium-based browsers: macOS app name and Linux executable. Any other
// name passed to `browser` is used as-is (app name on macOS, binary on Linux).
const BROWSERS = {
  chrome: { mac: 'Google Chrome', linux: 'google-chrome' },
  canary: { mac: 'Google Chrome Canary', linux: 'google-chrome-unstable' },
  chromium: { mac: 'Chromium', linux: 'chromium' },
  edge: { mac: 'Microsoft Edge', linux: 'microsoft-edge' },
  brave: { mac: 'Brave Browser', linux: 'brave-browser' },
  vivaldi: { mac: 'Vivaldi', linux: 'vivaldi' },
  opera: { mac: 'Opera', linux: 'opera' },
  yandex: { mac: 'Yandex', linux: 'yandex-browser' },
};

// Flags that never take a value, so a following positional (e.g. a URL)
// isn't swallowed as their value.
const BOOLEAN_FLAGS = new Set(['no-autostart', 'keep-config', 'main-profile']);

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eqIdx = a.indexOf('=');
      if (eqIdx !== -1) {
        args[a.slice(2, eqIdx)] = a.slice(eqIdx + 1);
        continue;
      }
      const key = a.slice(2);
      const next = argv[i + 1];
      if (BOOLEAN_FLAGS.has(key) || next === undefined || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i++;
      }
    } else {
      args._.push(a);
    }
  }
  return args;
}

// POSIX single-quoting: nothing inside '...' is interpreted, so this is safe
// against injection regardless of $, ", `, \ in the value. A literal ' can't
// appear inside single quotes, so it's closed, escaped, and reopened: '\''
function shQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// Flags without a value parse to `true` (see parseArgs); treat that the same
// as "not provided" so callers get a plain string or the fallback.
function stringArg(args, key, fallback) {
  const value = args[key];
  return value && value !== true ? value : fallback;
}

function resolveShells(shellArg) {
  if (!shellArg || shellArg === 'both') return ['bash', 'zsh'];
  if (shellArg === 'bash' || shellArg === 'zsh') return [shellArg];
  throw new Error(`Unknown shell: ${shellArg}. Allowed: bash, zsh, both`);
}

function rcPathFor(shell) {
  return path.join(HOME, SHELL_RC_FILES[shell]);
}

function buildBlock(autostart) {
  const autostartLine = autostart
    ? 'proxy-on'
    : '# proxy-on  # autostart disabled (see proxy-toggle init --no-autostart)';

  return `${START_MARKER}
[ -f "$HOME/.proxy-togglerc" ] && source "$HOME/.proxy-togglerc"

proxy-on() {
  if [ -z "$PROXY_TOGGLE_URL" ]; then
    echo "proxy-toggle: proxy not configured, run: proxy-toggle init --url <url>" >&2
    return 1
  fi
  export HTTP_PROXY="$PROXY_TOGGLE_URL" HTTPS_PROXY="$PROXY_TOGGLE_URL"
  export http_proxy="$PROXY_TOGGLE_URL" https_proxy="$PROXY_TOGGLE_URL"
  if [ -n "$PROXY_TOGGLE_NO_PROXY" ]; then
    export NO_PROXY="$PROXY_TOGGLE_NO_PROXY" no_proxy="$PROXY_TOGGLE_NO_PROXY"
  fi
  echo "proxy on: $PROXY_TOGGLE_URL"
}

proxy-off() {
  unset HTTP_PROXY HTTPS_PROXY http_proxy https_proxy NO_PROXY no_proxy
  echo "proxy off"
}

proxy-status() {
  if [ -n "$http_proxy" ]; then
    echo "proxy on: $http_proxy"
  else
    echo "proxy off"
  fi
}

${autostartLine}
${END_MARKER}
`;
}

function upsertBlock(rcPath, block) {
  let content = fs.existsSync(rcPath) ? fs.readFileSync(rcPath, 'utf8') : '';
  const startIdx = content.indexOf(START_MARKER);
  const endIdx = content.indexOf(END_MARKER);
  if (startIdx !== -1) {
    // If END_MARKER is missing or precedes START_MARKER, the previous block
    // is corrupted (e.g. hand-edited) — replace everything from START_MARKER
    // to end of file rather than appending a second block on top of it.
    const tailStart = endIdx > startIdx ? endIdx + END_MARKER.length : content.length;
    content = content.slice(0, startIdx) + block + content.slice(tailStart);
  } else {
    if (content.length && !content.endsWith('\n')) content += '\n';
    content += '\n' + block;
  }
  fs.writeFileSync(rcPath, content);
}

function removeBlock(rcPath) {
  if (!fs.existsSync(rcPath)) return false;
  const content = fs.readFileSync(rcPath, 'utf8');
  const startIdx = content.indexOf(START_MARKER);
  const endIdx = content.indexOf(END_MARKER);
  if (startIdx === -1 || endIdx === -1) return false;
  // Only collapse blank lines directly around the removed block, leave the
  // rest of the user's rc file formatting untouched.
  const before = content.slice(0, startIdx).replace(/\n+$/, '\n');
  const after = content.slice(endIdx + END_MARKER.length).replace(/^\n+/, '\n');
  fs.writeFileSync(rcPath, before + after);
  return true;
}

function cmdInit(args) {
  const url = stringArg(args, 'url', null);
  if (!url) {
    console.error('--url is required, e.g.: proxy-toggle init --url http://proxy.local:8080');
    process.exit(1);
  }
  if (!/^https?:\/\/.+/i.test(url)) {
    console.error(`--url must start with http:// or https://, got: ${url}`);
    process.exit(1);
  }
  const noProxy = stringArg(args, 'no-proxy', '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .join(',');
  const autostart = !('no-autostart' in args);
  const shells = resolveShells(stringArg(args, 'shell', null));
  const pac = stringArg(args, 'pac', '');
  if (pac && !fs.existsSync(pac)) {
    console.error(`--pac file not found: ${pac}`);
    process.exit(1);
  }

  const configContent = `# generated by proxy-toggle init ${new Date().toISOString()}
PROXY_TOGGLE_URL=${shQuote(url)}
PROXY_TOGGLE_NO_PROXY=${shQuote(noProxy)}
${pac ? `PROXY_TOGGLE_PAC=${shQuote(path.resolve(pac))}\n` : ''}`;
  // mode is set via chmodSync (not the writeFileSync option) because the option
  // is ignored when the file already exists
  fs.writeFileSync(CONFIG_PATH, configContent);
  fs.chmodSync(CONFIG_PATH, 0o600);
  console.log(`Config written: ${CONFIG_PATH}`);

  const block = buildBlock(autostart);
  for (const shell of shells) {
    const rcPath = rcPathFor(shell);
    upsertBlock(rcPath, block);
    console.log(`Updated: ${rcPath}`);
  }

  console.log('\nApply in the current session:');
  for (const shell of shells) {
    console.log(`  source ~/${SHELL_RC_FILES[shell]}`);
  }
  console.log(
    '\nNew tabs will start with the proxy ' +
      (autostart
        ? 'enabled automatically (proxy-off to disable in a specific session).'
        : 'disabled by default (proxy-on to enable in a specific session).')
  );
}

function cmdUninstall(args) {
  const shells = resolveShells(stringArg(args, 'shell', null));
  let removedAny = false;
  for (const shell of shells) {
    const rcPath = rcPathFor(shell);
    if (removeBlock(rcPath)) {
      console.log(`Removed from: ${rcPath}`);
      removedAny = true;
    }
  }
  if (!removedAny) {
    console.log('No managed block found in the given rc files.');
  }
  if (args['keep-config']) {
    console.log(`Config kept: ${CONFIG_PATH}`);
  } else if (fs.existsSync(CONFIG_PATH)) {
    fs.unlinkSync(CONFIG_PATH);
    console.log(`Config removed: ${CONFIG_PATH}`);
  }
}

// Reads the KEY='value' lines written by cmdInit, undoing shQuote.
function readConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return null;
  const config = {};
  for (const line of fs.readFileSync(CONFIG_PATH, 'utf8').split('\n')) {
    const match = /^(\w+)=(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2];
    if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1).replace(/'\\''/g, "'");
    }
    config[match[1]] = value;
  }
  return config;
}

function requireConfig() {
  const config = readConfig();
  if (!config || !config.PROXY_TOGGLE_URL) {
    console.error('Proxy not configured. Run: proxy-toggle init --url <url>');
    process.exit(1);
  }
  return config;
}

function run(bin, argv) {
  const result = spawnSync(bin, argv, { encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`${bin} failed: ${(result.stderr || result.stdout || '').trim()}`);
  }
  return result.stdout;
}

function proxyFlags(config) {
  if (config.PROXY_TOGGLE_PAC) {
    // A PAC file decides per URL (e.g. one proxy for some sites, another or
    // DIRECT for the rest). Read at launch and passed inline as a data: URL,
    // so no local web server is needed; edit the file and relaunch to apply.
    const pac = fs.readFileSync(config.PROXY_TOGGLE_PAC, 'utf8');
    return [`--proxy-pac-url=data:application/x-ns-proxy-autoconfig;base64,${Buffer.from(pac).toString('base64')}`];
  }
  const flags = [`--proxy-server=${config.PROXY_TOGGLE_URL}`];
  if (config.PROXY_TOGGLE_NO_PROXY) {
    // Chromium separates bypass rules with ';', no_proxy uses ','. A bare
    // hostname in no_proxy also covers its subdomains, in Chromium only the
    // host itself, so each one gets a '*.' rule as well.
    const rules = config.PROXY_TOGGLE_NO_PROXY.split(',').map((s) => s.trim()).filter(Boolean)
      .flatMap((rule) => {
        if (rule.startsWith('.')) return [rule.slice(1), `*${rule}`];
        if (rule.includes('*') || rule.includes('/') || /^[\d.]+$/.test(rule) || rule.startsWith('[')) return [rule];
        return [rule, `*.${rule}`];
      });
    flags.push(`--proxy-bypass-list=${rules.join(';')}`);
  }
  return flags;
}

// State of the app's main process: 'stopped', 'proxied', or 'unproxied' (e.g.
// started from the Dock). Chromium hands new launches over to a running
// process, which keeps the proxy settings it was started with.
function runState(app) {
  const mainProcesses = run('ps', ['-axo', 'args='])
    .split('\n')
    .filter((line) => line.includes(`/${app}.app/Contents/MacOS/`) && !line.includes('--type='));
  if (mainProcesses.length === 0) return 'stopped';
  return mainProcesses.some((line) => line.includes('--proxy-server=') || line.includes('--proxy-pac-url='))
    ? 'proxied'
    : 'unproxied';
}

function cmdBrowser(args) {
  const name = args._[0];
  if (!name) {
    console.error(`Browser name is required: proxy-toggle browser <${Object.keys(BROWSERS).join('|')}|app name>`);
    process.exit(1);
  }
  const config = requireConfig();
  const known = BROWSERS[name.toLowerCase()];
  const urls = args._.slice(1);

  // Chromium allows one process per profile and hands a second launch over to
  // the running one, which keeps the proxy it was started with. A separate
  // profile avoids that; --main-profile uses the browser's own profiles and
  // relies on the browser being started only through proxy-toggle.
  const flags = proxyFlags(config);
  let profileDir = null;
  if (!args['main-profile']) {
    const defaultDir = path.join(BROWSER_PROFILES_DIR, name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'));
    profileDir = stringArg(args, 'profile-dir', defaultDir);
    flags.unshift(`--user-data-dir=${profileDir}`);
  }
  if (/^https?:\/\/[^/]*@/i.test(config.PROXY_TOGGLE_URL)) {
    console.warn('Note: Chromium ignores credentials in --proxy-server, it will ask for them in a dialog.');
  }

  if (process.platform === 'darwin') {
    const app = known ? known.mac : name;
    const state = profileDir ? null : runState(app);
    if (state === 'unproxied') {
      console.warn(`Warning: ${app} is already running without the proxy, the page will open there unproxied.`);
    }
    // Main profile already running with the proxy: just hand the URLs over, as
    // a regular click would. `open -n` would start a second process that only
    // forwards them and exits, which flashes a second Dock icon on every link.
    // Otherwise -n starts a new process even if the app is running (with a
    // separate profile that is the proxied instance).
    const openArgs = state === 'proxied'
      ? ['-a', app, ...urls]
      : ['-na', app, '--args', ...flags, ...urls];
    const result = spawnSync('open', openArgs, { stdio: 'inherit' });
    if (result.status !== 0) {
      console.error(`Failed to launch "${app}". Is it installed?`);
      process.exit(1);
    }
  } else {
    const bin = known ? known.linux : name;
    const child = spawn(bin, [...flags, ...urls], { detached: true, stdio: 'ignore' });
    child.on('error', (err) => {
      console.error(`Failed to launch "${bin}": ${err.message}`);
      process.exit(1);
    });
    child.unref();
  }
  console.log(`Launched ${name} via ${config.PROXY_TOGGLE_URL}`);
  console.log(`Profile: ${profileDir || 'main'}`);
}

// AppleScript app that forwards every link (`open location`) or file (`open`)
// it receives, and a plain launch (`run`), to the given shell command.
function buildForwardingApp(appPath, appName, command, iconSource) {
  const asQuote = (s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  const script = `on run
  do shell script ${asQuote(command)}
end run

on open location theURL
  do shell script ${asQuote(command + ' ')} & quoted form of theURL
end open location

on open theFiles
  repeat with f in theFiles
    do shell script ${asQuote(command + ' ')} & quoted form of ("file://" & POSIX path of f)
  end repeat
end open
`;
  const scriptPath = path.join(os.tmpdir(), `proxy-toggle-${process.pid}.applescript`);
  fs.writeFileSync(scriptPath, script);
  fs.mkdirSync(path.dirname(appPath), { recursive: true });
  fs.rmSync(appPath, { recursive: true, force: true });
  try {
    run('osacompile', ['-o', appPath, scriptPath]);
  } finally {
    fs.unlinkSync(scriptPath);
  }

  // Declaring http/https and HTML is what makes macOS list it as a browser
  const plist = path.join(appPath, 'Contents', 'Info.plist');
  const plutil = (...argv) => run('plutil', [...argv, plist]);
  const slug = appName.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  plutil('-replace', 'CFBundleIdentifier', '-string', `local.proxy-toggle.${slug}`);
  plutil('-replace', 'CFBundleName', '-string', appName);
  plutil('-replace', 'LSUIElement', '-bool', 'YES'); // no Dock icon of its own
  plutil('-replace', 'CFBundleURLTypes', '-json',
    JSON.stringify([{ CFBundleURLName: 'Web site URL', CFBundleURLSchemes: ['http', 'https'] }]));
  plutil('-replace', 'CFBundleDocumentTypes', '-json',
    JSON.stringify([{ CFBundleTypeName: 'HTML document', CFBundleTypeRole: 'Viewer',
      LSItemContentTypes: ['public.html', 'public.xhtml'] }]));

  if (iconSource) {
    // With an `on open` handler the applet is a "droplet": its icon is
    // droplet.icns, and Assets.car would take precedence over it
    const resources = path.join(appPath, 'Contents', 'Resources');
    fs.copyFileSync(iconSource, path.join(resources, 'droplet.icns'));
    fs.rmSync(path.join(resources, 'Assets.car'), { force: true });
    plutil('-remove', 'CFBundleIconName');
  }
  // Info.plist changes invalidate the signature osacompile made
  run('codesign', ['--force', '-s', '-', appPath]);
  run(LSREGISTER, ['-f', appPath]);
}

// Asks macOS to make the app the http/https handler (the user confirms in a
// system dialog). Setting http also switches https and the second call may
// then report a spurious error, so success is judged by the resulting handlers.
function setDefaultBrowser(appPath) {
  const swift = `import AppKit
let app = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
let ws = NSWorkspace.shared
let isDefault = { (scheme: String) in
  ws.urlForApplication(toOpen: URL(string: scheme + "://example.com")!)?.standardizedFileURL == app
}
for scheme in ["http", "https"] where !isDefault(scheme) {
  var done = false
  ws.setDefaultApplication(at: app, toOpenURLsWithScheme: scheme) { _ in done = true }
  while !done { RunLoop.main.run(until: Date() + 0.1) }
}
exit(isDefault("http") && isDefault("https") ? 0 : 1)
`;
  const swiftPath = path.join(os.tmpdir(), `proxy-toggle-${process.pid}.swift`);
  fs.writeFileSync(swiftPath, swift);
  try {
    return spawnSync('swift', [swiftPath, appPath], { stdio: 'inherit' }).status === 0;
  } finally {
    fs.unlinkSync(swiftPath);
  }
}

function cmdDefaultBrowser(args) {
  if (process.platform !== 'darwin') {
    console.error('default-browser is only supported on macOS.');
    process.exit(1);
  }
  const name = (args._[0] || '').toLowerCase();
  const known = BROWSERS[name];
  if (!known) {
    console.error(`Browser name is required: proxy-toggle default-browser <${Object.keys(BROWSERS).join('|')}>`);
    process.exit(1);
  }
  const config = requireConfig();
  const target = `/Applications/${known.mac}.app`;
  if (!fs.existsSync(target)) {
    console.error(`${target} not found.`);
    process.exit(1);
  }

  const appName = stringArg(args, 'name', `${known.mac} Proxy`);
  const appPath = path.join(HOME, 'Applications', `${appName}.app`);
  // Absolute paths: the app runs without the shell's PATH (nvm etc.)
  const command = [process.execPath, fs.realpathSync(__filename), 'browser', name, '--main-profile']
    .map(shQuote)
    .join(' ');
  const iconFile = run('defaults', ['read', `${target}/Contents/Info`, 'CFBundleIconFile']).trim();
  const iconSource = iconFile && `${target}/Contents/Resources/${iconFile.replace(/(\.icns)?$/, '.icns')}`;

  buildForwardingApp(appPath, appName, command, iconSource);
  console.log(`Created: ${appPath}`);
  if (setDefaultBrowser(appPath)) {
    console.log(`Default browser: ${appName}`);
  } else {
    console.log('Could not set it automatically. Choose it in System Settings → Desktop & Dock → Default web browser.');
  }
  console.log(`
Links now open in ${known.mac} through ${config.PROXY_TOGGLE_URL}.
Start ${known.mac} only through "${appName}" (e.g. put it in the Dock instead of ${known.mac}):
started directly, it runs without the proxy, and so do the links opened while it runs.`);
}

function cmdConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    console.log('Not configured yet. Run: proxy-toggle init --url <url>');
    return;
  }
  console.log(fs.readFileSync(CONFIG_PATH, 'utf8'));
}

function printHelp() {
  console.log(`proxy-toggle — toggle HTTP(S) proxy in the terminal (bash/zsh) and Chromium browsers

Usage:
  proxy-toggle init --url <url> [--no-proxy <list>] [--shell bash|zsh|both] [--no-autostart]
  proxy-toggle uninstall [--shell bash|zsh|both] [--keep-config]
  proxy-toggle browser <name> [url...] [--profile-dir <dir> | --main-profile]
                            open a Chromium-based browser through the saved proxy
                            (${Object.keys(BROWSERS).join(', ')}, or an app name)
  proxy-toggle default-browser <name> [--name <app name>]
                            macOS: make an app that opens every link in <name>
                            through the proxy the default browser
  proxy-toggle config       show the saved proxy URL and no_proxy list
  proxy-toggle --version    print the installed version

After init, these functions are available in new tabs:
  proxy-on      enable the proxy in the current session
  proxy-off     disable the proxy in the current session
  proxy-status  show whether the proxy is on/off in THIS session
                (unlike "proxy-toggle config", which shows what's saved,
                regardless of whether it's currently applied)
`);
}

function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  const args = parseArgs(argv.slice(1));

  try {
    switch (cmd) {
      case 'init':
        cmdInit(args);
        break;
      case 'uninstall':
        cmdUninstall(args);
        break;
      case 'config':
        cmdConfig();
        break;
      case 'browser':
        cmdBrowser(args);
        break;
      case 'default-browser':
        cmdDefaultBrowser(args);
        break;
      case '--version':
      case '-v':
        console.log(require('../package.json').version);
        break;
      case '--help':
      case '-h':
      case undefined:
        printHelp();
        break;
      default:
        console.error(`Unknown command: ${cmd}`);
        printHelp();
        process.exit(1);
    }
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}

main();
