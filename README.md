# vscode-sftp

Edit remote Linux files in VS Code directly.

> **Note**
>
> Only support remote **Linux** machine. Some functionality (like file watching) may not work well on other operating system (like FreeBSD).

## Features

* Edit remote Linux files in VS Code directly without temporary file involed.
* Extremely fast & low-cost file watching to detect remote file system changes.
* Convenient uploading/downloading with progress reporting & cancellation.

## Commands

All commands are grouped in `SFTP` category.

* `SFTP: Open Folder` to open remote folder
* `SFTP: Add Folder` to add remote folder into workspace
* `SFTP: Open File` to open remote file
* `SFTP: Download` to download remote file/folder
* For **non-Windows** users, `SFTP: Upload` to upload file/folder to remote
* For **Windows** users, `SFTP: Upload Folder` to upload folder to remote
* For **Windows** users, `SFTP: Upload File` to upload file to remote
* `SFTP: Remove Configuration` to remove SSH credential information stored in VS Code
* `SFTP: Add SSH Config File` to add an SSH config file whose `Host` entries are offered for connection
* `SFTP: Remove SSH Config File` to remove a previously added SSH config file
* `SFTP: Help` to show this help document

## SSH credential configuration

SSH credential configuration could be required during processing, with the following json format:

```json
{
    "host": "Host Name / IP Address",
    "port": 22,
    "username": "User Name",
    "password": "Password",
    "passphrase": "Passphrase",
    "privateKeyFile": "/path/to/privateKeyFile",
    "serverAliveInterval": 0,
    "serverAliveCountMax": 3,
    "tcpKeepAlive": true
}
```

* `"port"`: use 22 as default
* `"privateKeyFile"`: please use absolute path
* `"port"`, `"username"` and one of [`"password"`, `"privateKeyFile"`, `"agent"`] are necessary.
* `"passphrase"` is also necessary if your `"privateKeyFile"` needs it.
* `"agent": "pageant"` uses the Windows Pageant SSH agent (default on Windows when adding a configuration), so no password or key file has to be entered.
* `"serverAliveInterval"` is the number of seconds between keepalive probes on an idle connection. `0` (default) disables them. `"serverAliveCountMax"` (default `3`) is how many unanswered probes are allowed before the connection is treated as dead. Both match OpenSSH `ServerAliveInterval` and `ServerAliveCountMax`, and SSH config entries use those keywords.
* `"tcpKeepAlive"` (default `true`) enables TCP keepalive on the socket, matching OpenSSH `TCPKeepAlive`. SSH config entries use the `TCPKeepAlive` keyword.
* `"watch"` controls remote file watching (see below). Omitted values use the defaults.

### Remote file watching

Watching keeps the explorer and open editors in sync with changes made on the server.

* `"watch": { "enable": false }` turns watching off. `"watch": { "mechanism": "off" | "poll" | "inotify" }` selects how changes are detected.
  * `poll` (default) runs a script on the remote host and compares modification times. The delay between runs starts at `"pollInterval"` (default `500` ms, minimum `100`) and doubles while the folder is idle, up to 10 s.
  * `inotify` runs `inotifywait -m` on the remote host, which needs `inotify-tools` installed there. If it is missing, the extension warns and falls back to `poll`.
* `"concurrency"` (default `2`, range 1–4) is the number of poll runs allowed at the same time for one host.
* `"patterns"` is an ordered list of gitignore-style patterns relative to the watched folder, for example `["node_modules", "*.log", "!important.log"]`. The last matching pattern wins. A `!` pattern cannot re-include a path inside a directory that an earlier pattern already excludes, as with git. Patterns filter the change events the extension reacts to; they do not reduce the work done on the remote host.


> **Security**
>
> * `"password"`, `"passphrase"` and private key contents are stored in VS Code's SecretStorage (encrypted by the OS keychain). Other fields such as `"host"`, `"port"` and `"username"` are stored in plain VS Code global state. Plaintext values from earlier versions are migrated automatically.
> * Host keys are pinned on first connection (trust-on-first-use). You are asked to confirm the fingerprint once; if it changes later, the connection is refused. The fingerprint is the SHA256 digest in hex, which is not the same format as the base64 `SHA256:` display of `ssh-keygen`.
> * Use `SFTP: Remove Configuration` to remove a configuration, including its stored secrets and pinned host key.

## SSH config files

Hosts defined in OpenSSH config files are offered in the connection list next to the JSON configurations. Each entry shows its source (`SFTP JSON profile` or `SSH config: <file>`).

* The default user config (`~/.ssh/config`, or `%USERPROFILE%\.ssh\config` on Windows) and the system config are read automatically. Use `SFTP: Add SSH Config File` to add more files and `SFTP: Remove SSH Config File` to remove them again.
* `Include` directives are followed, including glob patterns. Relative include paths are resolved against the directory of the config file that contains them, like ssh does.
* Only concrete `Host` aliases are listed. Patterns with `*`, `?` or `!` are used for matching, not shown.
* Options are resolved like ssh does for the chosen alias: the first value wins, `IdentityFile` values accumulate, and `Hostname` tokens and `CanonicalizeHostname` are applied.
* Missing `Port`, `User` and `IdentityFile` fall back to the ssh defaults: port 22, the local user name, and the default keys in `~/.ssh` (`id_rsa`, `id_ecdsa`, `id_ed25519`, `id_dsa`).
* SSH config entries use `agent` mode `auto`: the OpenSSH agent is used if it is running (named pipe on Windows, `SSH_AUTH_SOCK` elsewhere), otherwise Pageant on Windows.
* Hosts that rely on unsupported directives are not listed: `ProxyCommand`, `ProxyJump`, `ProxyUseFdpass`, `LocalForward`, `RemoteForward`, `DynamicForward` and `Tunnel`. `Match` blocks are ignored.
* Identity files protected by a passphrase cannot be read; load the key into the SSH agent instead.
* Watching can be configured per host with custom keywords. They are not known to ssh, so add `IgnoreUnknown VsCodeSftpWatchEnable, VsCodeSftpWatchMechanism, VsCodeSftpWatchPollInterval, VsCodeSftpWatchConcurrency, VsCodeSftpWatchPatterns` (or a matching wildcard) to keep the ssh command line working:
  * `VsCodeSftpWatchEnable yes|no`
  * `VsCodeSftpWatchMechanism off|poll|inotify`
  * `VsCodeSftpWatchPollInterval <ms>`
  * `VsCodeSftpWatchConcurrency <1-4>`
  * `VsCodeSftpWatchPatterns <pattern>,<pattern>,...` (comma-separated, order matters, `!` re-includes)
* A host that is also saved as a JSON configuration uses the JSON `"watch"` settings, not the SSH keywords.

## Quick Start

### 1. Trigger command

Trigger related command by `Command Palette`, `Explore Context Menu` or `Editor Context Menu`.

### 2. Input SSH Credential

After choosing the `Add New SFTP Configuration` option, the credential information is required by asking user to edit a temporary json file.

### 3. Select Remote File/Folder

Remote resource is selected by showing user a popup quick-pick widget. Only file, folder and symbolic link to a file/folder are showed in the widget.

* Pick `. (Confirm Current Folder)` option to confirm selecting current folder.
* Pick `Create New Folder` to create a new folder.
* Pick folder name to browse into the folder.
* Pick file name to select the file.

### 4. Open Folder Example

![Open Folder][1]

## Known Issues

### 1. Failed to create symbolic link on Windows

Symbolic links are ignored on Windows when in a downloading folder, since Windows need Admin permisstion to create them.

See https://github.com/nodejs/node-v0.x-archive/issues/2274.

### 2. Failed to handle remote files when file name contains `\`

Linux file name could contain `\`, but it would be treated as path seperator in VS Code.

## Thanks

Sincerenly thanks to these people who have contributed to this extension.

* `gsun4`

## Origin

This extension is a fork of [liximomo/vscode-sftp](https://github.com/liximomo/vscode-sftp) (MIT), originally created by [liximomo](https://github.com/liximomo). Earlier development was done by [suntobright](https://github.com/suntobright), and it is now hosted at [anno73/vscode-sftp](https://github.com/anno73/vscode-sftp).

**Enjoy!**

[1]: https://raw.githubusercontent.com/anno73/vscode-sftp/master/media/OpenFolder.gif
