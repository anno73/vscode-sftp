'use strict';

import { isNil } from 'lodash';
import * as ssh from 'ssh2';
import * as nls from 'vscode-nls';

import { Config, ConfigMap } from './ConfigMap';
import * as consts from './constants';
import { SshConfigStore } from './SshConfig';
import * as utils from './utils';
import { normalizeWatchConfig, WatchSettings } from './watchOptions';

export interface Conn {
    client: ssh.Client;
    sftp: ssh.SFTPWrapper;
}

interface ConnQueue {
    conns: Conn[];
    count: number;
}

const localize: nls.LocalizeFunc = nls.loadMessageBundle();

async function sleep(delay: number): Promise<void> {
    await new Promise<void>((resolve: () => void): void => {
        setTimeout(resolve, delay);
    });
}

const closedClients: WeakSet<ssh.Client> = new WeakSet<ssh.Client>();

export class ConnPool {

    private readonly _configMap: ConfigMap;
    private readonly _sshConfig: SshConfigStore;
    private readonly _connPool: { [authority: string]: ConnQueue };

    // Evicts a connection from the pool once it closes, whether it was idle or in use.
    private _track(authority: string, conn: Conn): void {
        conn.client.once('close', () => {
            closedClients.add(conn.client);
            const connQueue: ConnQueue = this._connPool[authority];
            connQueue.count --;
            const index: number = connQueue.conns.indexOf(conn);
            if (index >= 0) {
                connQueue.conns.splice(index, 1);
            }
        });
    }

    private async _resolveConfig(authority: string): Promise<Config> {
        let config: Config | undefined = await this._configMap.get(authority);
        if (isNil(config)) {
            config = await this._sshConfig.resolve(authority);
        }
        if (isNil(config)) {
            throw new Error(localize('error.config.notFound', "Configuration not found"));
        }

        return config;
    }

    private async _getConn(authority: string): Promise<Conn> {
        let connQueue: ConnQueue = this._connPool[authority];
        if (isNil(connQueue)) {
            this._connPool[authority] = connQueue = { conns: [], count: 0 };
        }
        let conn: Conn | undefined = connQueue.conns.pop();

        while (isNil(conn)) {
            if (connQueue.count < consts.maxConnCount) {
                const config: Config = await this._resolveConfig(authority);

                connQueue.count ++;
                try {
                    conn = await utils.getConn(config, this._configMap);
                } catch (e) {
                    connQueue.count --;
                    throw e;
                }
                this._track(authority, conn);
            } else {
                await sleep(0);
                conn = connQueue.conns.pop();
            }
        }

        return conn;
    }

    public async getWatchSettings(authority: string): Promise<WatchSettings> {
        const config: Config = await this._resolveConfig(authority);

        return normalizeWatchConfig(config.watch);
    }

    // Returns a connection outside the pool, for long-lived use that must not occupy a pooled slot.
    // The caller owns it and must end its client.
    public async openConn(authority: string): Promise<Conn> {
        const config: Config = await this._resolveConfig(authority);

        return utils.getConn(config, this._configMap);
    }

    public constructor(configMap: ConfigMap, sshConfig: SshConfigStore) {
        this._configMap = configMap;
        this._sshConfig = sshConfig;
        this._connPool = {};
    }

    public async withConn<T>(
        authority: string,
        callback: (conn: Conn) => Promise<T>,
        errorHandler: ((e: Error) => Promise<void>) | undefined
    ): Promise<T> {
        try {
            const conn: Conn = await this._getConn(authority);

            try {
                const value: T = await callback(conn);

                return value;
            } finally {
                // A connection that closed during the call has already been evicted by its 'close' listener.
                if (!closedClients.has(conn.client)) {
                    this._connPool[authority].conns.push(conn);
                }
            }
        } catch (e) {
            if (!isNil(errorHandler)) {
                await errorHandler(e);
            }
            throw e;
        }
    }

    public pushConn(authority: string, conn: Conn): void {
        let connQueue: ConnQueue = this._connPool[authority];
        if (isNil(connQueue)) {
            this._connPool[authority] = connQueue = { conns: [], count: 0 };
        }
        connQueue.count ++;
        connQueue.conns.push(conn);
        this._track(authority, conn);
    }

    public async dispose(): Promise<void> {
        Object.keys(this._connPool).forEach(async (authority: string) => {
            try {
                await this.withConn(
                    authority,
                    async (conn: Conn) =>
                        utils.exec(conn.client, `rm -fr ${utils.shellQuote(consts.remoteTempFolder)}`),
                    undefined
                );
            } catch (e) {
                // pass
            }

            this._connPool[authority].conns.forEach((conn: Conn) => conn.client.end());
        });
    }
}
