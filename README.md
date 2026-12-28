# xcsh

xcsh is an AI assistant for your terminal that helps you work with code and automate F5 Distributed Cloud tasks.

## Quick start

Choose your platform to install the [latest release](https://github.com/f5-sales-demo/xcsh/releases/latest).

### macOS

With [Homebrew](https://brew.sh/), install the signed and notarized cask.

```bash
brew install --cask f5-sales-demo/tap/xcsh
```

### Linux

On x64 or ARM64, make sure you have cURL, `jq`, and either `sha256sum` or `shasum`.
This is also the recommended installer for Ubuntu and Debian.

```bash
curl -fsSL https://raw.githubusercontent.com/f5-sales-demo/xcsh/main/scripts/install.sh | sh
```

If your shell cannot find `xcsh`, add `~/.local/bin` to your `PATH`.

### Windows x64

Run this command in PowerShell, then restart your terminal to refresh its `PATH`.
For sessions that run tools, install Git Bash from [Git for Windows](https://git-scm.com/download/win).

```powershell
irm https://raw.githubusercontent.com/f5-sales-demo/xcsh/main/scripts/install.ps1 | iex
```

### Send your first prompt

In your terminal, run `xcsh --version` to check that it prints a version, then run `xcsh` to open the interactive prompt.

```bash
xcsh --version
xcsh
```

You need a model provider account for your first prompt. F5 Distributed Cloud credentials are only needed for live tenant commands.

On first launch, choose a provider in **Add Model Provider** and follow its sign-in steps. Review the model family and select **Apply** to save it. Open `/model` to add a provider or switch families.

If you use an API key, follow the [model authentication instructions](https://f5-sales-demo.github.io/xcsh/en/getting-started/model-authentication/#which-authentication-method-should-i-choose).

At the xcsh prompt, send this message.

```text
Reply with only: xcsh is ready
```

If you see `xcsh is ready`, your selected family is responding.

## Documentation

- [Other installation methods](https://f5-sales-demo.github.io/xcsh/en/#installation-options)
- [Container guide](https://f5-sales-demo.github.io/xcsh/en/integrations-deployment/containers/)
- [Full documentation](https://f5-sales-demo.github.io/xcsh/)

🌐 English |
[日本語](https://f5-sales-demo.github.io/xcsh/ja/) |
[한국어](https://f5-sales-demo.github.io/xcsh/ko/) |
[简体中文](https://f5-sales-demo.github.io/xcsh/zh-cn/) |
[繁體中文](https://f5-sales-demo.github.io/xcsh/zh-tw/) |
[Español](https://f5-sales-demo.github.io/xcsh/es/) |
[Português](https://f5-sales-demo.github.io/xcsh/pt-br/) |
[Français](https://f5-sales-demo.github.io/xcsh/fr/) |
[Deutsch](https://f5-sales-demo.github.io/xcsh/de/) |
[Italiano](https://f5-sales-demo.github.io/xcsh/it/) |
[العربية](https://f5-sales-demo.github.io/xcsh/ar/) |
[हिन्दी](https://f5-sales-demo.github.io/xcsh/hi/) |
[ไทย](https://f5-sales-demo.github.io/xcsh/th/)

## Contributing

[![GitHub Pages Deploy](https://github.com/f5-sales-demo/xcsh/actions/workflows/github-pages-deploy.yml/badge.svg)](https://github.com/f5-sales-demo/xcsh/actions/workflows/github-pages-deploy.yml)
[![Repository Settings](https://github.com/f5-sales-demo/docs-control/actions/workflows/reconcile-fleet-settings.yml/badge.svg)](https://github.com/f5-sales-demo/docs-control/actions/workflows/reconcile-fleet-settings.yml)
[![CI](https://github.com/f5-sales-demo/xcsh/actions/workflows/ci.yml/badge.svg)](https://github.com/f5-sales-demo/xcsh/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/f5-sales-demo/xcsh)](LICENSE)

See [CONTRIBUTING.md](CONTRIBUTING.md) for workflow rules, branch naming, and CI requirements.

## License

See [LICENSE](LICENSE).
