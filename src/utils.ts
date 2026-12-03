'use strict';

import { isNil } from 'lodash';
import * as net from 'net';
import * as pEvent from 'p-event';
import * as path from 'path';
import * as ssh from 'ssh2';
import { Readable, Transform, Writable } from 'stream';
import * as vscode from 'vscode';
import * as nls from 'vscode-nls';

import { Config, ConfigMap } from './ConfigMap';
import { Conn } from './ConnPool';
import * as consts from './constants';

const localize: nls.LocalizeFunc = nls.loadMessageBundle();

export function shellQuote(str: string): string {
    return `'${str.replace(/'/g, `'\\''`)}'`;
}

export function getFileType(fileTypeDesc: string): vscode.FileType {
    switch (fileTypeDesc.charAt(0)) {
        case 'd':
            return vscode.FileType.Directory;
        case '-':
            return vscode.FileType.File;
        case 'l':
            return vscode.FileType.SymbolicLink;
        default:
            return vscode.FileType.Unknown;
    }
}

// Remote names are joined into local paths, so reject anything that could leave the target folder.
export function isSafeFileName(name: string): boolean {
    return name !== '' && name !== '.' && name !== '..' && !/[\/\\\0]/.test(name);
}

export function isPathInside(root: string, candidate: string): boolean {
    const relative: string = path.relative(root, candidate);

    return relative === '' || (
        relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
    );
}

const windowsOpenSshAgentPipe: string = '\\\\.\\pipe\\openssh-ssh-agent';

// Resolves 'auto' to the OpenSSH agent (Windows pipe or SSH_AUTH_SOCK) if it answers, else Pageant on Windows.
async function resolveAgent(agent: string | undefined): Promise<string | undefined> {
    if (agent !== 'auto') {
        return agent;
    }

    if (process.platform !== 'win32') {
        return process.env.SSH_AUTH_SOCK;
    }

    const pipeAvailable: boolean = await new Promise<boolean>((resolve: (ok: boolean) => void): void => {
        const socket: net.Socket = net.createConnection(windowsOpenSshAgentPipe);
        socket.once('connect', () => { socket.destroy(); resolve(true); });
        socket.once('error', () => resolve(false));
    });

    return pipeAvailable ? windowsOpenSshAgentPipe : 'pageant';
}

export async function getConn(config: Config, configMap: ConfigMap): Promise<Conn> {
    const client: ssh.Client = new ssh.Client();
    // 'error' is followed by 'close', which evicts the connection from the pool.
    // The listener keeps an unhandled 'error' from crashing the extension host.
    client.on('error', (): void => undefined);
    let socket: net.Socket | undefined;
    try {
        const serverAliveInterval: number = isNil(config.serverAliveInterval)
            ? consts.defaultServerAliveInterval
            : config.serverAliveInterval;
        const serverAliveCountMax: number = isNil(config.serverAliveCountMax)
            ? consts.defaultServerAliveCountMax
            : config.serverAliveCountMax;
        const tcpKeepAlive: boolean = isNil(config.tcpKeepAlive) ? consts.defaultTcpKeepAlive : config.tcpKeepAlive;

        socket = net.createConnection({
            host: config.host,
            port: isNil(config.port) ? consts.defaultPort : config.port
        });
        socket.setKeepAlive(tcpKeepAlive);
        const connected: net.Socket = socket;
        await new Promise<void>((resolve: () => void, reject: (e: Error) => void): void => {
            connected.once('connect', resolve);
            connected.once('error', reject);
        });

        // @types/ssh2 0.5 predates the sha256 hostHash and the async hostVerifier callback that ssh2 1.x supports.
        const connectOptions: object = {
            ...config,
            sock: socket,
            agent: await resolveAgent(config.agent),
            hostHash: 'sha256',
            keepaliveInterval: serverAliveInterval * 1000,
            keepaliveCountMax: serverAliveCountMax,
            hostVerifier: (fingerprint: string, callback: (valid: boolean) => void): void => {
                configMap.verifyHostKey(config, fingerprint).then(callback, () => callback(false));
            }
        };
        client.connect(connectOptions as ssh.ConnectConfig);
        await pEvent(client, 'ready');

        const sftp: ssh.SFTPWrapper = await promisify<ssh.SFTPWrapper>(client, client.sftp.bind(client));

        return { client, sftp };
    } catch (e) {
        if (!isNil(socket)) {
            socket.destroy();
        }
        client.end();
        throw new Error(localize('error.config.connectFailed', "Connecting failed, {0}", e.toString()));
    }
}

// tslint:disable-next-line:ban-types
export async function promisify<T>(client: ssh.Client, method: Function, ...args: string[]): Promise<T> {
    return new Promise<T>((resolve: (val: T) => void, reject: (e: Error) => void): void => {
        const shouldContinue: boolean | void = method(...args, async (e: Error, val: T) => {
            // ssh2 1.x methods return void; only wait for 'continue' on explicit backpressure (false).
            if (shouldContinue === false) {
                await pEvent(client, 'continue');
            }
            isNil(e) ? resolve(val) : reject(e);
        });
    });
}

export async function exec(client: ssh.Client, command: string): Promise<string> {
    const channel: ssh.ClientChannel = await promisify(client, client.exec.bind(client), command);

    return new Promise<string>((resolve: (output: string) => void, reject: (e: Error) => void): void => {
        const stdout: Buffer[] = [];
        const stderr: Buffer[] = [];

        channel.on('data', (chunk: Buffer) => { stdout.push(chunk); });
        channel.stderr.on('data', (chunk: Buffer) => { stderr.push(chunk); });
        channel.on('close', (status: number) => {
            if (status === consts.ok) {
                resolve(Buffer.concat(stdout).toString().slice(0, -1));
            } else {
                reject(new Error(Buffer.concat(stderr).toString()));
            }
        });

        channel.end();
    });
}

export interface LineStream {
    done: Promise<number | undefined>;
    close(): void;
}

// Runs a long-lived command and reports its output line by line. A pty is requested so that
// closing the channel hangs up the remote process.
export async function execLines(
    client: ssh.Client,
    command: string,
    onLine: (line: string) => void
): Promise<LineStream> {
    return new Promise<LineStream>((resolve: (stream: LineStream) => void, reject: (e: Error) => void): void => {
        client.exec(command, { pty: true }, (e: Error | undefined, channel: ssh.ClientChannel): void => {
            if (!isNil(e)) {
                reject(e);

                return;
            }

            let pending: string = '';
            channel.setEncoding('utf8');
            channel.on('data', (chunk: string): void => {
                const lines: string[] = (pending + chunk).split('\n');
                pending = lines.pop() as string;
                lines.forEach((line: string): void => onLine(line.replace(/\r$/, '')));
            });

            const done: Promise<number | undefined> = new Promise<number | undefined>(
                (res: (code: number | undefined) => void): void => {
                    channel.on('close', res);
                }
            );

            resolve({ close: (): void => { channel.close(); }, done });
        });
    });
}

export class Semaphore {
    private available: number;
    private readonly waiting: (() => void)[] = [];

    private release(): void {
        const next: (() => void) | undefined = this.waiting.shift();
        if (isNil(next)) {
            this.available++;
        } else {
            next();
        }
    }

    constructor(count: number) {
        this.available = count;
    }

    public async acquire(): Promise<() => void> {
        if (this.available > 0) {
            this.available--;
        } else {
            await new Promise<void>((resolve: () => void): void => { this.waiting.push(resolve); });
        }

        return (): void => this.release();
    }
}

export async function transmit(
    srcStream: Readable,
    transform: Transform,
    dstStream: Writable,
    token: vscode.CancellationToken
): Promise<void> {
    await new Promise<void>((resolve: () => void, reject: (e: Error) => void): void => {
        const cancelHandler: vscode.Disposable = token.onCancellationRequested(() => {
            cancelHandler.dispose();
            srcStream.destroy();
            transform.end();
        });

        srcStream.once('error', (e: Error) => {
            cancelHandler.dispose();
            srcStream.destroy();
            transform.end();
            reject(e);
        });
        dstStream.once('error', (e: Error) => {
            cancelHandler.dispose();
            srcStream.destroy();
            dstStream.destroy();
            reject(e);
        });

        dstStream.once('close', () => {
            resolve();
        });

        srcStream.pipe(transform).pipe(dstStream);
    });
}
