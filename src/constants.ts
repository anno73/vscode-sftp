'use strict';

import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';

export const configMapKey: string = 'configMap';
export const hostKeysKey: string = 'hostKeys';
export const sshConfigFilesKey: string = 'sshConfigFiles';
export const maxConnCount: number = 4;
export const localTempFolder: string = path.join(os.tmpdir(), 'vscode-sftp');
export const remoteTempFolder: string = path.posix.join(
    '/tmp',
    'vscode-sftp',
    crypto.randomBytes(16).toString('hex')
);
export const configFileName: string = 'sftpConfig.json';
export const defaultPort: number = 22;
// Keepalive probe interval in seconds (0 disables) and unanswered probes allowed before the connection is dropped.
// Same defaults as OpenSSH ServerAliveInterval and ServerAliveCountMax.
export const defaultServerAliveInterval: number = 0;
export const defaultServerAliveCountMax: number = 3;
export const defaultTcpKeepAlive: boolean = true;
export const scheme: string = 'sftp';
export const helpDocument: string = 'README.md';
export const watchMinInterval: number = 500;
export const watchMaxInterval: number = 10000;
export const watchFloorInterval: number = 100;
export const defaultWatchConcurrency: number = 2;
export const ok: number = 0;
