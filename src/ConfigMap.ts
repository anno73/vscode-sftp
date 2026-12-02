'use strict';

import { isNil } from 'lodash';
import * as vscode from 'vscode';
import * as nls from 'vscode-nls';

import * as consts from './constants';

const localize: nls.LocalizeFunc = nls.loadMessageBundle();

export type WatchMechanism = 'off' | 'poll' | 'inotify';

export interface WatchConfig {
    enable?: boolean;
    mechanism?: WatchMechanism;
    pollInterval?: number;
    concurrency?: number;
    patterns?: string[];
}

export interface Config {
    comment: string;
    host: string;
    port?: number;
    username: string;
    agent?: string;
    password?: string;
    passphrase?: string;
    privateKey?: string;
    privateKeyFile?: string;
    serverAliveInterval?: number;
    serverAliveCountMax?: number;
    tcpKeepAlive?: boolean;
    watch?: WatchConfig;
}

interface Configs {
    [authority: string]: Config;
}

interface HostKeys {
    [hostPort: string]: string;
}

type SecretField = 'password' | 'passphrase' | 'privateKey';
const secretFields: SecretField[] = ['password', 'passphrase', 'privateKey'];

function getHostPort(config: Config): string {
    return `${config.host}:${isNil(config.port) ? consts.defaultPort : config.port}`;
}

export class ConfigMap {

    private readonly _globalState: vscode.Memento;
    private readonly _secrets: vscode.SecretStorage;

    private _getConfigs(): Configs {
        return this._globalState.get<Configs>(consts.configMapKey, {});
    }

    private async _setConfigs(configs: Configs): Promise<void> {
        await this._globalState.update(consts.configMapKey, configs);
    }

    private _getHostKeys(): HostKeys {
        return this._globalState.get<HostKeys>(consts.hostKeysKey, {});
    }

    private _getSecretKey(authority: string, field: SecretField): string {
        return `${consts.scheme}:${authority}:${field}`;
    }

    private async _removeSecrets(authority: string): Promise<void> {
        for (const field of secretFields) {
            await this._secrets.delete(this._getSecretKey(authority, field));
        }
    }

    public constructor(globalState: vscode.Memento, secrets: vscode.SecretStorage) {
        this._globalState = globalState;
        this._secrets = secrets;
    }

    public async clear(): Promise<void> {
        for (const authority of this.getAuthorities()) {
            await this.remove(authority);
        }
        await this._setConfigs({});
    }

    public async get(authority: string): Promise<Config | undefined> {
        const configs: Configs = this._getConfigs();
        const stored: Config | undefined = configs[authority];
        if (isNil(stored)) {
            return undefined;
        }

        const config: Config = { ...stored };
        let hasLegacySecrets: boolean = false;
        for (const field of secretFields) {
            // Older versions kept secrets in plain text in globalState; they are moved to SecretStorage below.
            if (isNil(stored[field])) {
                config[field] = await this._secrets.get(this._getSecretKey(authority, field));
            } else {
                hasLegacySecrets = true;
            }
        }
        if (hasLegacySecrets) {
            await this.set(authority, config);
        }

        return config;
    }

    public getAuthorities(): string[] {
        return Object.keys(this._getConfigs());
    }

    public async remove(authority: string): Promise<void> {
        const configs: Configs = this._getConfigs();
        const config: Config | undefined = configs[authority];
        // tslint:disable-next-line:no-dynamic-delete
        delete configs[authority];

        await this._removeSecrets(authority);
        if (!isNil(config)) {
            const hostKeys: HostKeys = this._getHostKeys();
            // tslint:disable-next-line:no-dynamic-delete
            delete hostKeys[getHostPort(config)];
            await this._globalState.update(consts.hostKeysKey, hostKeys);
        }
        await this._setConfigs(configs);
    }

    public async set(authority: string, config: Config): Promise<void> {
        const configs: Configs = this._getConfigs();
        const stored: Config = { ...config };
        for (const field of secretFields) {
            const value: string | undefined = config[field];
            const key: string = this._getSecretKey(authority, field);
            if (isNil(value)) {
                await this._secrets.delete(key);
            } else {
                await this._secrets.store(key, value);
            }
            stored[field] = undefined;
        }
        configs[authority] = stored;

        await this._setConfigs(configs);
    }

    public async verifyHostKey(config: Config, fingerprint: string): Promise<boolean> {
        const hostPort: string = getHostPort(config);
        const hostKeys: HostKeys = this._getHostKeys();
        const pinned: string | undefined = hostKeys[hostPort];

        if (pinned === fingerprint) {
            return true;
        }

        if (!isNil(pinned)) {
            void vscode.window.showErrorMessage(
                localize(
                    'error.hostKey.changed',
                    "Host key of {0} has changed (expected {1}, got {2}). Connection refused. "
                        + "If the server was intentionally reinstalled, remove the configuration and add it again.",
                    hostPort,
                    pinned,
                    fingerprint
                )
            );

            return false;
        }

        const trust: string = localize('action.trust', "Trust");
        const choice: string | undefined = await vscode.window.showWarningMessage(
            localize(
                'info.hostKey.confirm',
                "The authenticity of host {0} cannot be established. "
                    + "Its SHA256 key fingerprint is {1}. Trust this host and continue?",
                hostPort,
                fingerprint
            ),
            { modal: true },
            trust
        );
        if (choice !== trust) {
            return false;
        }

        hostKeys[hostPort] = fingerprint;
        await this._globalState.update(consts.hostKeysKey, hostKeys);

        return true;
    }
}
