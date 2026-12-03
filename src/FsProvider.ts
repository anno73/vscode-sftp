'use strict';

import { isEmpty, isNil } from 'lodash';
import * as match from 'multimatch';
import * as path from 'path';
import { Stats } from 'ssh2-streams';
import { Readable, Transform, Writable } from 'stream';
import * as vscode from 'vscode';
import * as nls from 'vscode-nls';

import { BufferReadableStream, BufferWritableStream } from './BufferStream';
import { Conn, ConnPool } from './ConnPool';
import * as consts from './constants';
import { SpeedSummary } from './SpeedSummary';
import * as utils from './utils';
import { createPathFilter, WatchSettings } from './watchOptions';

const localize: nls.LocalizeFunc = nls.loadMessageBundle();

function getFileChangeType(desc: string): vscode.FileChangeType {
    switch (desc) {
        case 'deleted':
            return vscode.FileChangeType.Deleted;
        case 'created':
            return vscode.FileChangeType.Created;
        case 'changed':
            return vscode.FileChangeType.Changed;
        default:
            throw new Error(localize('error.fileChangeType.unknown', "Unknown FileChangeType"));
    }
}

interface PollResult {
    timestamp: string;
    changed: boolean;
}

type PathExcluded = (fullPath: string) => boolean;

// Exit status used by the inotify command when inotify-tools is not installed on the remote host.
const inotifyMissingExitCode: number = 3;

function sleep(delay: number): Promise<void> {
    return new Promise<void>((resolve: () => void): void => {
        setTimeout(resolve, delay);
    });
}

function filterEvents(
    events: vscode.FileChangeEvent[],
    excludes: string[],
    isPatternExcluded: PathExcluded
): vscode.FileChangeEvent[] {
    let result: vscode.FileChangeEvent[] = events;
    if (!isEmpty(result) && !isNil(excludes) && !isEmpty(excludes)) {
        const excludeFiles: string[] = match(result.map((f: vscode.FileChangeEvent) => f.uri.path), excludes);
        if (!isEmpty(excludeFiles)) {
            result = result.filter((f: vscode.FileChangeEvent) => excludeFiles.indexOf(f.uri.path) < 0);
        }
    }

    return result.filter((f: vscode.FileChangeEvent) => !isPatternExcluded(f.uri.path));
}

// Parses a line produced by inotifywait with the format '%e|%w%f'.
function parseInotifyLine(line: string, authority: string): vscode.FileChangeEvent | undefined {
    const separator: number = line.indexOf('|');
    if (separator < 0) {
        return undefined;
    }

    const events: string[] = line.substring(0, separator).split(',');
    let type: vscode.FileChangeType | undefined;
    if (events.indexOf('DELETE') >= 0 || events.indexOf('MOVED_FROM') >= 0) {
        type = vscode.FileChangeType.Deleted;
    } else if (events.indexOf('CREATE') >= 0 || events.indexOf('MOVED_TO') >= 0) {
        type = vscode.FileChangeType.Created;
    } else if (events.indexOf('CLOSE_WRITE') >= 0) {
        type = vscode.FileChangeType.Changed;
    }
    if (isNil(type)) {
        return undefined;
    }

    return {
        uri: vscode.Uri.parse(`${consts.scheme}://${authority}${line.substring(separator + 1)}`),
        type
    };
}

// Run on the remote host as: bash vscode-sftp-watch.sh <timestamp> <path> <max depth or empty>
const watchScript: string[] = [
    'set -euo pipefail',
    'timestamp=$(date --rfc-3339=ns)',
    'echo $timestamp',
    '> created',
    'find -L "$2" ${3:+-maxdepth "$3"} -type d -newermt "$1" ! -newermt "$timestamp" -fprint dir || true',
    'cat dir |',
    'while read -r dir; do',
    '    old=${dir//\\//\\\\}',
    '    if [ -e "$old" ]; then',
    '        echo $dir//changed',
    '        find -L "$dir" -maxdepth 1 -fprint new || true',
    '        sort "$old" new new | uniq -u |',
    '        while read -r deleted; do',
    '            echo $deleted//deleted',
    '            rm -f "${deleted//\\//\\\\}"*',
    '        done',
    '        sort "$old" "$old" new | uniq -u >> created',
    '        mv new "$old"',
    '    else',
    '        find -L "$dir" -maxdepth 1 -fprint new || true',
    '        grep -vxF "$dir" new >> created || true',
    '        mv new "$old"',
    '    fi',
    'done',
    'find -L "$2" ${3:+-maxdepth "$3"} ! -type d -newermt "$1" ! -newermt "$timestamp" -fprint changed || true',
    'sort created created changed | uniq -u |',
    'while read -r file; do',
    '    dir=${file%/*}',
    '    if [ -e "${dir//\\//\\\\}" ]; then',
    '        echo $file//changed',
    '    fi',
    'done',
    "cat created | sed 's/$/\\/\\/created/'"
];

export class FsProvider implements vscode.FileSystemProvider {

    private readonly _connPool: ConnPool;
    private readonly _emitter: vscode.EventEmitter<vscode.FileChangeEvent[]>;
    private readonly _watchedFolders: string[];
    private readonly _pollSemaphores: { [authority: string]: utils.Semaphore };
    private async _watchInit(
        uri: vscode.Uri,
        recursive: boolean,
        errorHandler: (e: Error) => Promise<void>
    ): Promise<string> {
        return this._connPool.withConn<string>(
            uri.authority,
            async (conn: Conn): Promise<string> => {
                const tempDir: string = path.posix.join(consts.remoteTempFolder, uri.path.replace(/\//g, '\\'));
                const findDirs: string = `find -L ${utils.shellQuote(uri.path)} `
                    + `${recursive ? '' : '-maxdepth 1'} -type d -print0`;

                return utils.exec(
                    conn.client,
                    [
                        'set -euo pipefail',
                        'date --rfc-3339=ns',
                        `mkdir -p -m 700 ${utils.shellQuote(tempDir)}`,
                        `cd ${utils.shellQuote(tempDir)}`,
                        'rm -f *',
                        // Snapshot every watched directory; snapshot file names use backslashes instead of slashes.
                        `${findDirs} | while IFS= read -r -d '' dir; do`,
                        '    find -L "$dir" -maxdepth 1 -fprint "\${dir//\\//\\\\}"',
                        'done || true',
                        "cat > vscode-sftp-watch.sh << 'EOF'",
                        ...watchScript,
                        'EOF'
                    ].join('\n')
                );
            },
            errorHandler
        );
    }

    private async _watchInternal(
        uri: vscode.Uri,
        timestamp: string,
        recursive: boolean,
        excludes: string[],
        isPatternExcluded: (fullPath: string) => boolean,
        errorHandler: (e: Error) => Promise<void>
    ): Promise<PollResult> {
        return this._connPool.withConn<PollResult>(
            uri.authority,
            async (conn: Conn): Promise<PollResult> => {
                const tempDir: string = path.posix.join(consts.remoteTempFolder, uri.path.replace(/\//g, '\\'));
                const maxDepth: string = recursive ? '' : '1';
                const output: string = await utils.exec(
                    conn.client,
                    `set -euo pipefail
                    cd ${utils.shellQuote(tempDir)}
                    bash vscode-sftp-watch.sh ${utils.shellQuote(timestamp)} ${utils.shellQuote(uri.path)} ${utils.shellQuote(maxDepth)}`
                );

                let newTimestamp: string = '';
                const fileChangeEventList: vscode.FileChangeEvent[] = [];
                for (const line of output.split('\n')) {
                    if (isEmpty(newTimestamp)) {
                        newTimestamp = line;
                        continue;
                    }
                    const tokens: string[] = line.split('//');
                    fileChangeEventList.push({
                        uri: vscode.Uri.parse(`${consts.scheme}://${uri.authority}${tokens[0]}`),
                        type: getFileChangeType(tokens[1])
                    });
                }

                const events: vscode.FileChangeEvent[] = filterEvents(fileChangeEventList, excludes, isPatternExcluded);
                if (!isEmpty(events)) {
                    this._emitter.fire(events);
                }

                return { timestamp: newTimestamp, changed: !isEmpty(events) };
            },
            async (e: Error) => {
                if (!e.message.includes('No such file or directory') || !e.message.includes(uri.path)) {
                    void errorHandler(e);
                }
            }
        );
    }

    public constructor(connPool: ConnPool) {
        this._connPool = connPool;
        this._emitter = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
        this._watchedFolders = [];
        this._pollSemaphores = {};
    }

    // Limits the poll runs of all watched folders on one host. The first watch on a host sets its concurrency.
    private _getPollSemaphore(authority: string, concurrency: number): utils.Semaphore {
        let semaphore: utils.Semaphore | undefined = this._pollSemaphores[authority];
        if (isNil(semaphore)) {
            this._pollSemaphores[authority] = semaphore = new utils.Semaphore(concurrency);
        }

        return semaphore;
    }

    public get onDidChangeFile(): vscode.Event<vscode.FileChangeEvent[]> {
        return this._emitter.event;
    }

    public async createDirectory(uri: vscode.Uri): Promise<void> {
        await this._connPool.withConn(
            uri.authority,
            async (conn: Conn) => utils.promisify(conn.client, conn.sftp.mkdir.bind(conn.sftp), uri.path),
            async (e: Error) => {
                void vscode.window.showErrorMessage(
                    localize(
                        'info.createDirectory.failed',
                        "Creating directory {0}:{1} failed, {2}",
                        uri.authority,
                        uri.path,
                        e.toString()
                    )
                );
            }
        );
    }

    public async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
        await this._connPool.withConn(
            uri.authority,
            async (conn: Conn) =>
                utils.exec(conn.client, `rm -f${options.recursive ? 'r' : ''} ${utils.shellQuote(uri.path)}`),
            async (e: Error) => {
                void vscode.window.showErrorMessage(
                    localize(
                        'info.delete.failed',
                        "Deleting file {0}:{1} failed, {2}",
                        uri.authority,
                        uri.path,
                        e.toString()
                    )
                );
            }
        );
    }

    public async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
        return this._connPool.withConn<[string, vscode.FileType][]>(
            uri.authority,
            async (conn: Conn): Promise<[string, vscode.FileType][]> => {
                const extraCmd: string = this._watchedFolders.filter(
                    (folder: string) => uri.path.startsWith(folder)
                ).map(
                    (folder: string) =>
                        `cd ${utils.shellQuote(path.posix.join(consts.remoteTempFolder, folder.replace(/\//g, '\\')))} && `
                        + `find -L ${utils.shellQuote(uri.path)} -maxdepth 1 `
                        + `-fprint ${utils.shellQuote(uri.path.replace(/\//g, '\\'))}`
                ).join('\n');

                const output: string = await utils.exec(
                    conn.client,
                    `${extraCmd}
                    set -euo pipefail
                    output=$(ls -AHLo --time-style=+%s ${utils.shellQuote(uri.path)}) || true
                    echo "$output" |
                    while read -r type refCount user size mtime file
                    do
                        if [ $type != total ]
                        then
                            if [ -L ${utils.shellQuote(uri.path + '/')}"$file" ]
                            then
                                echo $type/$file/symbolicLink
                            else
                                echo $type/$file
                            fi
                        fi
                    done`
                );
                if (isEmpty(output)) {
                    return [];
                }

                const results: [string, vscode.FileType][] = [];
                for (const line of output.split('\n')) {
                    const tokens: string[] = line.split('/');
                    let fileType: vscode.FileType = utils.getFileType(tokens[0]);
                    if (fileType !== vscode.FileType.Unknown && tokens[2] === 'symbolicLink') {
                        fileType |= vscode.FileType.SymbolicLink;
                    }

                    results.push([tokens[1], fileType]);
                }

                return results;
            },
            async (e: Error) => {
                void vscode.window.showErrorMessage(
                    localize(
                        'info.readDirectory.failed',
                        "Reading directory {0}:{1} failed, {2}",
                        uri.authority,
                        uri.path,
                        e.toString()
                    )
                );
            }
        );
    }

    public async readFile(uri: vscode.Uri): Promise<Uint8Array> {
        return vscode.window.withProgress<Uint8Array>(
            {
                cancellable: true,
                location: vscode.ProgressLocation.Notification,
                title: localize('info.readFile', "Reading file {0}:{1}", uri.authority, uri.path)
            },
            async (
                progress: vscode.Progress<{ increment: number; message: string }>,
                token: vscode.CancellationToken
            ): Promise<Uint8Array> => {
                return this._connPool.withConn<Uint8Array>(
                    uri.authority,
                    async (conn: Conn): Promise<Uint8Array> => {
                        const stats: Stats = await utils.promisify<Stats>(
                            conn.client,
                            conn.sftp.stat.bind(conn.sftp),
                            uri.path
                        );

                        const speedSummary: SpeedSummary = new SpeedSummary(stats.size, progress);
                        const transform: Transform = new Transform(speedSummary);

                        const remote: Readable = conn.sftp.createReadStream(uri.path);
                        const local: BufferWritableStream = new BufferWritableStream();

                        conn.client.once('close', () => {
                            remote.emit('error', new Error(localize('error.conn.closed', "Connection Closed")));
                        });

                        await utils.transmit(remote, transform, local, token);

                        return local.getData();
                    },
                    async (e: Error) => {
                        if (e.message.includes('No such file')) {
                            throw vscode.FileSystemError.FileNotFound(uri);
                        }
                        void vscode.window.showErrorMessage(
                            localize(
                                'info.readFile.failed',
                                "Reading file {0}:{1} failed, {2}",
                                uri.authority,
                                uri.path,
                                e.toString()
                            )
                        );
                    }
                );
            }
        );
    }

    public async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
        if (oldUri.path === newUri.path) {
            return;
        }

        try {
            if (oldUri.authority !== newUri.authority) {
                throw new Error(localize('error.authority.different', "Authorities different"));
            }

            await this._connPool.withConn(
                oldUri.authority,
                async (conn: Conn) => {
                    if (options.overwrite) {
                        await this.delete(newUri, { recursive: true });
                    }

                    await utils.promisify(conn.client, conn.sftp.rename.bind(conn.sftp), oldUri.path, newUri.path);
                },
                undefined
            );
        } catch (e) {
            void vscode.window.showErrorMessage(
                localize(
                    'info.rename.failed',
                    "Renaming file {0}:{1} to {2}:{3} failed, {4}",
                    oldUri.authority,
                    oldUri.path,
                    newUri.authority,
                    newUri.path,
                    e.toString()
                )
            );
            throw e;
        }
    }

    public async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
        return this._connPool.withConn<vscode.FileStat>(
            uri.authority,
            async (conn: Conn): Promise<vscode.FileStat> => {
                const output: string = await utils.exec(
                    conn.client,
                    `set -euo pipefail
                    stat -L --printf='%A %s %Y %Z ' ${utils.shellQuote(uri.path)}
                    if [ -L ${utils.shellQuote(uri.path)} ]
                    then
                        echo symbolicLink
                    fi`
                );

                const tokens: string[] = output.split(' ');
                let fileType: vscode.FileType = utils.getFileType(tokens[0]);
                if (fileType !== vscode.FileType.Unknown && tokens[4] === 'symbolicLink') {
                    fileType |= vscode.FileType.SymbolicLink;
                }

                return {
                    ctime: parseFloat(tokens[3]) * 1000,
                    mtime: parseFloat(tokens[2]) * 1000,
                    size: parseFloat(tokens[1]),
                    type: fileType
                };
            },
            async (e: Error) => {
                if (e.message.includes('No such file')) {
                    throw vscode.FileSystemError.FileNotFound(uri);
                }
                void vscode.window.showErrorMessage(
                    localize(
                        'info.stat.failed',
                        "Stating {0}:{1} failed, {2}",
                        uri.authority,
                        uri.path,
                        e.toString()
                    )
                );
            }
        );
    }

    public watch(uri: vscode.Uri, options: { excludes: string[]; recursive: boolean }): vscode.Disposable {
        async function errorHandler(e: Error): Promise<void> {
            void vscode.window.showWarningMessage(
                localize('info.watch.warning', "Watching {0}:{1} failed, {2}", uri.authority, uri.path, e.toString())
            );
        }

        let disposed: boolean = false;
        let timeoutId: NodeJS.Timer | undefined;
        let closeStream: (() => void) | undefined;

        const runPoll: (settings: WatchSettings, isPatternExcluded: PathExcluded) => void =
            (settings: WatchSettings, isPatternExcluded: PathExcluded): void => {
            this._watchedFolders.push(uri.path);
            const semaphore: utils.Semaphore = this._getPollSemaphore(uri.authority, settings.concurrency);
            const maxDelay: number = Math.max(consts.watchMaxInterval, settings.pollInterval);
            let delay: number = settings.pollInterval;
            let timestamp: string = '';

            const pollOnce: () => Promise<void> = async (): Promise<void> => {
                if (disposed) {
                    return;
                }
                let changed: boolean = false;
                const release: () => void = await semaphore.acquire();
                try {
                    if (isEmpty(timestamp)) {
                        timestamp = await this._watchInit(uri, options.recursive, errorHandler);
                    } else {
                        const result: PollResult = await this._watchInternal(
                            uri,
                            timestamp,
                            options.recursive,
                            options.excludes,
                            isPatternExcluded,
                            errorHandler
                        );
                        timestamp = result.timestamp;
                        changed = result.changed;
                    }
                    // Poll quickly while changes happen, back off while the folder is idle.
                    delay = changed ? settings.pollInterval : Math.min(delay * 2, maxDelay);
                } catch (e) {
                    delay = Math.min(delay * 2, maxDelay);
                    if (e.message.includes('No such file') && e.message.includes(consts.remoteTempFolder)) {
                        try {
                            await this._watchInit(uri, options.recursive, errorHandler);
                            await vscode.commands.executeCommand('workbench.files.action.refreshFilesExplorer');
                        } catch (initError) {
                            void errorHandler(initError);
                        }
                    }
                } finally {
                    release();
                }

                if (!disposed) {
                    timeoutId = setTimeout(pollOnce, delay);
                }
            };
            timeoutId = setTimeout(pollOnce, 0);
        };

        // Resolves to true when inotify-tools is missing on the remote host, so the caller falls back to polling.
        const runInotify: (settings: WatchSettings, isPatternExcluded: PathExcluded) => Promise<boolean> =
            async (settings: WatchSettings, isPatternExcluded: PathExcluded): Promise<boolean> => {
            const command: string = [
                `command -v inotifywait >/dev/null 2>&1 || exit ${inotifyMissingExitCode}`,
                `exec inotifywait -m -q ${options.recursive ? '-r ' : ''}--format '%e|%w%f' `
                + `-e create,delete,moved_from,moved_to,close_write ${utils.shellQuote(uri.path)}`
            ].join('\n');
            const maxDelay: number = Math.max(consts.watchMaxInterval, settings.pollInterval);
            let delay: number = settings.pollInterval;

            while (!disposed) {
                let conn: Conn | undefined;
                try {
                    conn = await this._connPool.openConn(uri.authority);
                    if (disposed) {
                        break;
                    }

                    const onLine: (line: string) => void = (line: string): void => {
                        const event: vscode.FileChangeEvent | undefined = parseInotifyLine(line, uri.authority);
                        if (!isNil(event)) {
                            const events: vscode.FileChangeEvent[] = filterEvents(
                                [event],
                                options.excludes,
                                isPatternExcluded
                            );
                            if (!isEmpty(events)) {
                                this._emitter.fire(events);
                            }
                        }
                    };
                    const stream: utils.LineStream = await utils.execLines(conn.client, command, onLine);
                    if (disposed) {
                        stream.close();
                        break;
                    }
                    closeStream = (): void => stream.close();
                    delay = settings.pollInterval;

                    const code: number | undefined = await stream.done;
                    closeStream = undefined;
                    if (code === inotifyMissingExitCode) {
                        void vscode.window.showWarningMessage(
                            localize(
                                'info.watch.inotifyMissing',
                                "inotify-tools is not installed on {0}, watching {1} by polling instead",
                                uri.authority,
                                uri.path
                            )
                        );

                        return true;
                    }
                    if (typeof code === 'number' && code !== 0 && !disposed) {
                        const exitMessage: string = localize(
                            'info.watch.inotifyExited',
                            "inotifywait exited with code {0}",
                            `${code}`
                        );
                        void errorHandler(new Error(exitMessage));
                    }
                } catch (e) {
                    void errorHandler(e);
                } finally {
                    closeStream = undefined;
                    if (!isNil(conn)) {
                        conn.client.end();
                    }
                }

                if (!disposed) {
                    await sleep(delay);
                    delay = Math.min(delay * 2, maxDelay);
                }
            }

            return false;
        };

        const start: () => Promise<void> = async (): Promise<void> => {
            let settings: WatchSettings;
            try {
                settings = await this._connPool.getWatchSettings(uri.authority);
            } catch (e) {
                void errorHandler(e);

                return;
            }
            if (disposed || settings.mechanism === 'off') {
                return;
            }

            const patternFilter: ((fullPath: string, root: string) => boolean) | undefined =
                createPathFilter(settings.patterns);
            const isPatternExcluded: PathExcluded = (fullPath: string): boolean =>
                !isNil(patternFilter) && patternFilter(fullPath, uri.path);

            if (settings.mechanism === 'inotify') {
                const fallbackToPoll: boolean = await runInotify(settings, isPatternExcluded);
                if (!fallbackToPoll) {
                    return;
                }
            }

            if (!disposed) {
                runPoll(settings, isPatternExcluded);
            }
        };
        void start();

        return new vscode.Disposable((): void => {
            disposed = true;
            if (!isNil(timeoutId)) {
                clearTimeout(timeoutId);
            }
            if (!isNil(closeStream)) {
                closeStream();
            }
            const index: number = this._watchedFolders.indexOf(uri.path);
            if (index >= 0) {
                this._watchedFolders.splice(index, 1);
            }
        });
    }

    public async writeFile(
        uri: vscode.Uri,
        content: Uint8Array,
        options: { create: boolean; overwrite: boolean }
    ): Promise<void> {
        await vscode.window.withProgress(
            {
                cancellable: true,
                location: vscode.ProgressLocation.Notification,
                title: localize('info.writeFile', "Writing file {0}:{1}", uri.authority, uri.path)
            },
            async (
                progress: vscode.Progress<{ increment: number; message: string }>,
                token: vscode.CancellationToken
            ) => {
                await this._connPool.withConn(
                    uri.authority,
                    async (conn: Conn) => {
                        let openFlags: string = 'w';
                        if (!options.create) {
                            openFlags = 'r+';
                        } else if (!options.overwrite) {
                            openFlags = 'wx';
                        }
                        const remote: Writable = conn.sftp.createWriteStream(uri.path, { flags: openFlags });
                        const local: BufferReadableStream = new BufferReadableStream(content);

                        const speedSummary: SpeedSummary = new SpeedSummary(content.length, progress);
                        const transform: Transform = new Transform(speedSummary);

                        conn.client.once('close', () => {
                            remote.emit('error', new Error(localize('error.conn.closed', "Connection Closed")));
                        });

                        await utils.transmit(local, transform, remote, token);
                    },
                    async (e: Error) => {
                        void vscode.window.showErrorMessage(
                            localize(
                                'info.writeFile.failed',
                                "Writing file {0}:{1} failed, {2}",
                                uri.authority,
                                uri.path,
                                e.toString()
                            )
                        );
                    }
                );
            }
        );
    }
}
