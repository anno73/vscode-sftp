# Change Log

All notable changes to the "vscode-sftp" extension will be documented in this file.

Check [Keep a Changelog](http://keepachangelog.com/) for recommendations on how to structure this file.

## 2.2.0

### Changed

* The release packaging uses `@vscode/vsce` 3.9.2 instead of the deprecated `vsce` package.
* The build is fixed to run on current Node.js versions: the gulp tasks wait for their work to finish, and the localization step accepts the host key messages.

## 2.1.4

### Changed

* The remote watcher script is renamed from `watch.sh` to `vscode-sftp-watch.sh`.

## 2.1.3

### Changed

* Downloaded files keep the permission bits of the remote file.

### Fixed

* Remote file names that cannot be stored locally (for example names containing `\` or `..`) are skipped with a warning instead of being written outside the download folder.
* Symbolic links are only created on non-Windows hosts when their target stays inside the download folder.
* The temporary file used by the add-config command is written to a private directory with owner-only permissions and removed after use.

## 2.1.2

### Added

* Remote watching mechanism: `"watch": { "mechanism": "off" | "poll" | "inotify" }`. `inotify` uses `inotifywait` on the remote host and falls back to `poll` when inotify-tools is missing. `"enable": false` turns watching off.
* Poll tuning: `"pollInterval"` (minimum delay between poll runs, default 500 ms, floor 100 ms) and `"concurrency"` (maximum simultaneous poll runs per host, 1–4, default 2).
* Ordered gitignore-style `"patterns"` for watched folders, where a `!` pattern re-includes a path.
* SSH config keywords per host: `VsCodeSftpWatchEnable`, `VsCodeSftpWatchMechanism`, `VsCodeSftpWatchPollInterval`, `VsCodeSftpWatchConcurrency` and `VsCodeSftpWatchPatterns`.

### Changed

* Poll runs back off while a folder is idle (doubling up to 10 s) and reset to the minimum delay after a change, instead of running every 500 ms forever.

### Fixed

* A failing watch no longer leaves an unhandled promise rejection in the poll loop.

## 2.1.1

### Fixed

* Stat of a missing remote file now reports `FileNotFound` instead of an error popup, which silences the `Failed to resolve files` errors when VS Code probes files such as `.vscode/launch.json`
* Dead SSH connections are evicted from the pool when they close, so they are no longer reused after a connection reset
* SSH client `error` events are handled, so a dropped connection no longer surfaces as an unhandled error
* Pooled connections no longer lose their close listener after each use
* SSH config hosts whose `IdentityFile` is encrypted no longer fail with "no passphrase given"; the key is skipped and the SSH agent is used, as ssh does

### Added

* `serverAliveInterval`, `serverAliveCountMax` and `tcpKeepAlive` JSON options. Defaults: keepalive probes off (`0`), 3 probes, TCP keepalive on. SSH config entries use `ServerAliveInterval`, `ServerAliveCountMax` and `TCPKeepAlive`.
* TCP keepalive is enabled by default on all connections.

## 2.1.0

### Added

* Connection list includes hosts from OpenSSH config files (default user and system config, plus files added with `SFTP: Add SSH Config File`), following `Include` and host pattern matching
* Each connection entry shows its source (SFTP JSON profile or SSH config file)
* `SFTP: Remove SSH Config File` to remove added config files
* SSH config entries default to agent mode `auto` (OpenSSH agent, then Pageant on Windows) and ssh defaults for port, user and identity file

## 2.0.0

### Security

* Pin SSH host keys on first connection (trust-on-first-use); refuse connections when the key changes
* Store passwords, passphrases and private key contents in VS Code SecretStorage; plaintext values are migrated automatically
* Quote remote paths in all shell commands; use a quoted heredoc for the watch script
* Use a random remote temp folder under `/tmp/vscode-sftp`
* Show error messages instead of stack traces
* Upgrade `ssh2` to 1.16 (fixes CVE-2020-26301)

### Added

* `"agent": "pageant"` option to authenticate through Pageant on Windows

## 1.1.1

### Bug Fixes

* fix connecting failed when using privateKey

## 1.1.0

### Bug Fixes

* lower watch frequency when error occured
* fix reconnecting bug when network recovered
* fix bugs when path contains special characters

### Features

* allow create new folder during `SFTP: Open Folder`
* add `SFTP: Open File` command
* add `SFTP: Download` command
* add `SFTP: Upload`, `SFTP: Upload File`, `SFTP: Upload Folder` command

## 1.0.0

### Features

* add `SFTP: Open Folder` command
* add `SFTP: Add Folder` command
* add `SFTP: Remove Configuration` command
* add `SFTP: Help` command
