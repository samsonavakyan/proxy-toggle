# proxy-toggle

Toggle the HTTP(S) proxy in your terminal (`bash`/`zsh`) on a per-tab basis, with `no_proxy` exceptions, and open Chromium-based browsers through the same proxy.

Proxy settings are plain environment variables (`http_proxy`, `https_proxy`, `no_proxy`) that live inside a single shell process. That means `proxy-off` in one terminal tab does not affect the proxy in any other tab.

## Install

```bash
npm install -g proxy-toggle
proxy-toggle init --url http://proxy.example.com:8080 --no-proxy "localhost,127.0.0.1,*.internal.example.com"
source ~/.zshrc   # or ~/.bashrc
```

`init` creates `~/.proxy-togglerc` with your values and appends a managed block to `~/.bashrc` and `~/.zshrc` (limit to one shell with `--shell`). Nothing is bundled with the package itself — the proxy URL and exceptions are always supplied by the user.

## Terminal

After `init`, these functions are available in every new terminal tab:

```bash
proxy-on      # enable the proxy in the current session
proxy-off     # disable the proxy in the current session
proxy-status  # show whether the proxy is on/off in THIS session
```

`proxy-toggle config` prints the *saved* URL and `no_proxy` list from `~/.proxy-togglerc`, regardless of whether the proxy is enabled in your session. `proxy-status` shows what's active right now.

By default the proxy is enabled automatically when a new session starts (the `proxy-on` call at the end of the managed block). To disable that, re-run `init` with `--no-autostart`.

### `init` options

| Flag | Description |
|---|---|
| `--url <url>` | proxy address, required |
| `--no-proxy <list>` | comma-separated exception list (optional) |
| `--shell bash\|zsh\|both` | which rc files to update (default `both`) |
| `--no-autostart` | don't enable the proxy automatically on new sessions |
| `--pac <file>` | PAC file for the browser instead of the single proxy (terminal still uses `--url`) |

Re-running `init` is safe — the managed block in the rc file is marked and fully rewritten in place; the rest of the file is left untouched.

## Browser

Browsers don't read `http_proxy`, so `proxy-on` doesn't affect them. `proxy-toggle browser` opens a Chromium-based browser with the saved proxy instead:

```bash
proxy-toggle browser canary                       # chrome, canary, chromium, edge, brave, vivaldi, opera, yandex
proxy-toggle browser canary https://example.com   # open URLs
proxy-toggle browser "Arc"                        # any other app name (macOS) or executable (Linux)
```

It reads `~/.proxy-togglerc` and starts the browser (`open -na <App> --args ...` on macOS, the executable on Linux) with Chromium flags:

- `--proxy-server=<url>`: the browser's traffic goes through the proxy instead of the system proxy;
- `--proxy-bypass-list=<list>`: the `no_proxy` exceptions, separated by `;` (Chromium's separator). In Chromium, `example.com` matches only that host, while in `no_proxy` it also covers subdomains, so each domain is passed as `example.com;*.example.com`;
- `--user-data-dir=~/.proxy-toggle/browsers/<name>`: a separate profile (`--profile-dir <dir>` to change it).

With `--pac <file>` in `init`, the browser gets `--proxy-pac-url` instead of the first two flags: the PAC file decides per URL which proxy to use, or `DIRECT`. It is read at launch and passed inline as a `data:` URL, so no web server is needed; after editing it, relaunch the browser. Example: send AI services through one proxy, blocked sites through another, everything else direct:

```js
function FindProxyForURL(url, host) {
  if (dnsDomainIs(host, "claude.ai") || dnsDomainIs(host, "chatgpt.com")) return "PROXY 10.0.0.1:2080";
  if (dnsDomainIs(host, "instagram.com")) return "PROXY 10.0.0.1:2090";
  return "DIRECT";
}
```

Chromium runs one process per profile: launching a browser whose profile is already open just hands the URLs over to the running process, which keeps the proxy settings it was started with. The separate profile avoids that, so the proxied browser runs next to your regular one (a second Dock icon on macOS). It starts empty — no bookmarks, extensions or logins — and keeps what you set up there.

`--main-profile` uses the browser's own profiles instead. The proxy then applies only if the browser isn't already running; if it was started directly (e.g. from the Dock), the command warns that the page opens unproxied.

Notes:

- The system proxy settings are never changed.
- Chromium ignores credentials in the proxy URL (`http://user:pass@host`) and asks for them in a dialog.
- Browsers with their own shell over Chromium (such as Arc) may ignore these flags.

## Default browser (macOS)

```bash
proxy-toggle default-browser canary                                  # app "Google Chrome Canary Proxy"
proxy-toggle default-browser canary --name "Google Chrome Canary S"  # custom app name
```

Creates a small AppleScript app in `~/Applications` and makes it the default browser (macOS asks to confirm). The app forwards every link from any app, and `.html` files, to `proxy-toggle browser <name> --main-profile <url>`, so they open in the browser's own profiles through the proxy. Opened without a link, it starts the browser through the proxy.

- Start the browser only through this app, e.g. put it in the Dock instead of the browser itself. Started directly, the browser runs without the proxy, and so do the links opened while it runs.
- For direct access, use another browser.
- The app stores absolute paths to `node` and `proxy-toggle`: re-run the command after they move (e.g. another Node version in nvm).

## Uninstall

```bash
proxy-toggle uninstall               # remove the block from bash+zsh rc files, delete ~/.proxy-togglerc
proxy-toggle uninstall --keep-config # remove the block but keep ~/.proxy-togglerc
```

If you used `default-browser`, also pick another default browser in System Settings → Desktop & Dock and delete the app from `~/Applications`. Separate browser profiles live in `~/.proxy-toggle/browsers`.

## License

MIT
