'use strict';

import * as dns from 'dns';
import * as fs from 'fs-extra';
import { isNil } from 'lodash';
import * as os from 'os';
import * as path from 'path';
import * as ssh from 'ssh2';
import * as vscode from 'vscode';
import * as nls from 'vscode-nls';

import { Config, WatchConfig, WatchMechanism } from './ConfigMap';
import * as consts from './constants';
import { parseWatchPatterns } from './watchOptions';

const localize: nls.LocalizeFunc = nls.loadMessageBundle();

export interface SshHost {
    alias: string;
    source: string;
}

interface ConfigFile {
    path: string;
    baseDir: string;
}

interface Directive {
    keyword: string;
    value: string;
    source: string;
}

interface HostDefinition {
    source: string;
    options: Map<string, string[]>;
}

const maxIncludeDepth: number = 16;
const unsupportedKeywords: string[] = [
    'proxycommand',
    'proxyjump',
    'proxyusefdpass',
    'localforward',
    'remoteforward',
    'dynamicforward',
    'tunnel'
];
const defaultIdentityFiles: string[] = ['id_rsa', 'id_ecdsa', 'id_ed25519', 'id_dsa'];

function getSeparatorRegExp(): RegExp {
    return process.platform === 'win32' ? /[\\/]/ : /\//;
}

function getSystemConfigFile(): string {
    return process.platform === 'win32'
        ? path.join(isNil(process.env.ProgramData) ? 'C:\\ProgramData' : process.env.ProgramData, 'ssh', 'ssh_config')
        : '/etc/ssh/ssh_config';
}

function toRegExp(pattern: string): RegExp {
    const source: string = pattern
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');

    return new RegExp(`^${source}$`, 'i');
}

function sameHost(a: string, b: string): boolean {
    return a.toLowerCase() === b.toLowerCase();
}

function splitArgs(value: string): string[] {
    const matches: RegExpMatchArray | null = value.match(/"[^"]*"|\S+/g);
    const args: string[] = isNil(matches) ? [] : matches;

    return args.map((arg: string) => arg.replace(/^"(.*)"$/, '$1'));
}

function expandPath(value: string, baseDir: string): string {
    let expanded: string = value;
    if (expanded === '~' || expanded.startsWith('~/') || expanded.startsWith('~\\')) {
        expanded = path.join(os.homedir(), expanded.slice(1));
    }

    return path.isAbsolute(expanded) ? expanded : path.join(baseDir, expanded);
}

function expandTokens(value: string, tokens: { [token: string]: string }): string {
    return value.replace(/%(.)/g, (match: string, token: string) => {
        if (token === '%') {
            return '%';
        }

        return isNil(tokens[token]) ? match : tokens[token];
    });
}

async function isFile(file: string): Promise<boolean> {
    try {
        return (await fs.stat(file)).isFile();
    } catch (e) {
        return false;
    }
}

// Expands an absolute glob pattern; wildcards are supported in every path segment.
async function expandGlob(pattern: string): Promise<string[]> {
    const root: string = path.parse(pattern).root;
    const segments: string[] = pattern
        .slice(root.length)
        .split(getSeparatorRegExp())
        .filter((segment: string) => segment.length > 0);

    let current: string[] = [root];
    for (const segment of segments) {
        const next: string[] = [];
        for (const dir of current) {
            if (!/[*?]/.test(segment)) {
                next.push(path.join(dir, segment));
                continue;
            }

            let names: string[] = [];
            try {
                names = await fs.readdir(dir);
            } catch (e) {
                continue;
            }
            const matcher: RegExp = toRegExp(segment);
            for (const name of names) {
                if (matcher.test(name)) {
                    next.push(path.join(dir, name));
                }
            }
        }
        current = next;
    }

    const files: string[] = [];
    for (const candidate of current) {
        if (await isFile(candidate)) {
            files.push(candidate);
        }
    }

    return files.sort();
}

function parseLine(line: string): { keyword: string; value: string } | undefined {
    const trimmed: string = line.trim();
    if (trimmed.startsWith('#')) {
        return undefined;
    }

    const match: RegExpMatchArray | null = trimmed.match(/^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.*)$/);
    if (isNil(match)) {
        return undefined;
    }

    return { keyword: match[1].toLowerCase(), value: match[2].trim() };
}

// Flattens the file and its Include directives in the order ssh reads them, so first-match-wins holds.
async function readDirectives(file: ConfigFile, depth: number, directives: Directive[]): Promise<void> {
    if (depth > maxIncludeDepth) {
        return;
    }

    let content: string;
    try {
        content = (await fs.readFile(file.path)).toString();
    } catch (e) {
        return;
    }

    for (const line of content.split(/\r?\n/)) {
        const parsed: { keyword: string; value: string } | undefined = parseLine(line);
        if (isNil(parsed)) {
            continue;
        }

        if (parsed.keyword === 'include') {
            for (const pattern of splitArgs(parsed.value)) {
                for (const included of await expandGlob(expandPath(pattern, file.baseDir))) {
                    await readDirectives({ path: included, baseDir: file.baseDir }, depth + 1, directives);
                }
            }
        } else {
            directives.push({ keyword: parsed.keyword, value: parsed.value, source: file.path });
        }
    }
}

// Concrete entries are the Host patterns without wildcards or negation; they are the only hosts offered.
function getConcreteAliases(hostValue: string): string[] {
    const aliases: string[] = [];
    for (const arg of splitArgs(hostValue)) {
        for (const pattern of arg.split(',')) {
            if (pattern.length > 0 && !/[*?!]/.test(pattern)) {
                aliases.push(pattern);
            }
        }
    }

    return aliases;
}

function matchesHost(hostValue: string, alias: string): boolean {
    let matched: boolean = false;
    for (const arg of splitArgs(hostValue)) {
        for (const pattern of arg.split(',')) {
            const negated: boolean = pattern.startsWith('!');
            if (toRegExp(negated ? pattern.slice(1) : pattern).test(alias)) {
                if (negated) {
                    return false;
                }
                matched = true;
            }
        }
    }

    return matched;
}

function getOption(options: Map<string, string[]>, keyword: string, fallback: string): string {
    const values: string[] | undefined = options.get(keyword);

    return isNil(values) || values.length === 0 ? fallback : values[0];
}

function parseOptionalInt(value: string): number | undefined {
    const parsed: number = parseInt(value, 10);

    return isNaN(parsed) || parsed < 0 ? undefined : parsed;
}

function getHostDefinition(directives: Directive[], alias: string): HostDefinition | undefined {
    const definition: Directive | undefined = directives.find((directive: Directive) =>
        directive.keyword === 'host'
        && getConcreteAliases(directive.value).some((name: string) => sameHost(name, alias))
    );
    if (isNil(definition)) {
        return undefined;
    }

    // Like ssh, options are taken from every matching Host block; the first value wins except IdentityFile.
    const options: Map<string, string[]> = new Map<string, string[]>();
    let active: boolean = false;
    for (const directive of directives) {
        if (directive.keyword === 'host') {
            active = matchesHost(directive.value, alias);
        } else if (directive.keyword === 'match') {
            // Match blocks are not supported, so their options are ignored.
            active = false;
        } else if (active) {
            if (directive.keyword === 'identityfile') {
                const previous: string[] | undefined = options.get(directive.keyword);
                options.set(directive.keyword, [...(isNil(previous) ? [] : previous), directive.value]);
            } else if (!options.has(directive.keyword)) {
                options.set(directive.keyword, [directive.value]);
            }
        }
    }

    if (unsupportedKeywords.some((keyword: string) => options.has(keyword))) {
        return undefined;
    }

    return { source: definition.source, options };
}

async function isResolvable(name: string): Promise<boolean> {
    return new Promise<boolean>((resolve: (valid: boolean) => void): void => {
        dns.lookup(name, (err: Error | null) => resolve(isNil(err)));
    });
}

async function canonicalizeHostName(hostName: string, options: Map<string, string[]>): Promise<string> {
    const mode: string = getOption(options, 'canonicalizehostname', 'no').toLowerCase();
    if (mode !== 'yes' && mode !== 'always') {
        return hostName;
    }

    const maxDots: number = parseInt(getOption(options, 'canonicalizemaxdots', '1'), 10);
    const dots: number = hostName.split('.').length - 1;
    if (hostName.endsWith('.') || dots > (isNaN(maxDots) ? 1 : maxDots)) {
        return hostName;
    }

    for (const domain of splitArgs(getOption(options, 'canonicaldomains', ''))) {
        const candidate: string = `${hostName}.${domain}`;
        if (await isResolvable(candidate)) {
            return candidate;
        }
    }

    const fallbackLocal: boolean = getOption(options, 'canonicalizefallbacklocal', 'yes').toLowerCase() !== 'no';
    if (fallbackLocal) {
        return hostName;
    }

    throw new Error(localize('error.sshConfig.canonicalize', "Hostname {0} could not be canonicalized", hostName));
}

interface SshKeyUtils {
    parseKey(content: string): object | Error;
}

// @types/ssh2 does not declare parseKey. Without a passphrase, ssh2 returns an Error for an encrypted key.
function isUsableWithoutPassphrase(content: string): boolean {
    return !((ssh.utils as unknown as SshKeyUtils).parseKey(content) instanceof Error);
}

async function readIdentityFile(
    options: Map<string, string[]>,
    tokens: { [token: string]: string }
): Promise<string | undefined> {
    const sshDir: string = path.join(os.homedir(), '.ssh');
    const configuredFiles: string[] | undefined = options.get('identityfile');
    const configured: string[] = isNil(configuredFiles) ? [] : configuredFiles;
    const candidates: string[] = configured.length > 0
        ? configured.map((value: string) => expandPath(expandTokens(value, tokens), sshDir))
        : defaultIdentityFiles.map((name: string) => path.join(sshDir, name));

    for (const file of candidates) {
        if (await isFile(file)) {
            try {
                const content: string = (await fs.readFile(file)).toString();
                // Skip keys that need a passphrase, so authentication falls back to the agent as ssh does.
                if (isUsableWithoutPassphrase(content)) {
                    return content;
                }
            } catch (e) {
                // Try the next identity file, as ssh does.
            }
        }
    }

    return undefined;
}

export class SshConfigStore {
    private readonly _globalState: vscode.Memento;

    private _getAddedFiles(): string[] {
        return this._globalState.get<string[]>(consts.sshConfigFilesKey, []);
    }

    private _getConfigFiles(): ConfigFile[] {
        const userSshDir: string = path.join(os.homedir(), '.ssh');
        const userConfig: string = path.join(userSshDir, 'config');
        const systemConfig: string = getSystemConfigFile();

        const files: ConfigFile[] = [{ path: userConfig, baseDir: userSshDir }];
        for (const added of this._getAddedFiles()) {
            if (added !== userConfig) {
                files.push({ path: added, baseDir: userSshDir });
            }
        }
        files.push({ path: systemConfig, baseDir: path.dirname(systemConfig) });

        return files;
    }

    private async _loadDirectives(): Promise<Directive[]> {
        const directives: Directive[] = [];
        for (const file of this._getConfigFiles()) {
            await readDirectives(file, 0, directives);
        }

        return directives;
    }

    public constructor(globalState: vscode.Memento) {
        this._globalState = globalState;
    }

    public getAddedFiles(): string[] {
        return [...this._getAddedFiles()];
    }

    public async addFile(file: string): Promise<void> {
        const normalized: string = path.resolve(file);
        const files: string[] = this._getAddedFiles();
        if (files.indexOf(normalized) < 0) {
            await this._globalState.update(consts.sshConfigFilesKey, [...files, normalized]);
        }
    }

    public async removeFile(file: string): Promise<void> {
        await this._globalState.update(
            consts.sshConfigFilesKey,
            this._getAddedFiles().filter((added: string) => added !== file)
        );
    }

    public async listHosts(): Promise<SshHost[]> {
        const directives: Directive[] = await this._loadDirectives();
        const hosts: SshHost[] = [];
        for (const directive of directives) {
            if (directive.keyword !== 'host') {
                continue;
            }

            for (const alias of getConcreteAliases(directive.value)) {
                if (hosts.some((host: SshHost) => sameHost(host.alias, alias))) {
                    continue;
                }

                const definition: HostDefinition | undefined = getHostDefinition(directives, alias);
                if (!isNil(definition)) {
                    hosts.push({ alias, source: definition.source });
                }
            }
        }

        return hosts;
    }

    public async resolve(alias: string): Promise<Config | undefined> {
        const definition: HostDefinition | undefined = getHostDefinition(await this._loadDirectives(), alias);
        if (isNil(definition)) {
            return undefined;
        }

        const localUser: string = os.userInfo().username;
        const parsedPort: number = parseInt(getOption(definition.options, 'port', ''), 10);
        const port: number = isNaN(parsedPort) ? consts.defaultPort : parsedPort;
        const username: string = getOption(definition.options, 'user', localUser);
        const tokens: { [token: string]: string } = {
            h: alias,
            p: `${port}`,
            r: username,
            u: localUser,
            d: os.homedir()
        };
        const hostName: string = expandTokens(getOption(definition.options, 'hostname', alias), tokens);
        const serverAliveInterval: number | undefined = parseOptionalInt(
            getOption(definition.options, 'serveraliveinterval', '')
        );
        const serverAliveCountMax: number | undefined = parseOptionalInt(
            getOption(definition.options, 'serveralivecountmax', '')
        );
        const tcpKeepAliveValue: string = getOption(definition.options, 'tcpkeepalive', '').toLowerCase();
        const watch: WatchConfig = {};
        const watchEnableValue: string = getOption(definition.options, 'vscodesftpwatchenable', '').toLowerCase();
        if (watchEnableValue !== '') {
            watch.enable = watchEnableValue === 'yes';
        }
        const watchMechanism: string = getOption(definition.options, 'vscodesftpwatchmechanism', '').toLowerCase();
        if (watchMechanism !== '') {
            watch.mechanism = watchMechanism as WatchMechanism;
        }
        watch.pollInterval = parseOptionalInt(getOption(definition.options, 'vscodesftpwatchpollinterval', ''));
        watch.concurrency = parseOptionalInt(getOption(definition.options, 'vscodesftpwatchconcurrency', ''));
        const watchPatternsValue: string = getOption(definition.options, 'vscodesftpwatchpatterns', '');
        if (watchPatternsValue !== '') {
            watch.patterns = parseWatchPatterns(watchPatternsValue);
        }

        return {
            comment: definition.source,
            host: await canonicalizeHostName(hostName, definition.options),
            port,
            username,
            agent: 'auto',
            privateKey: await readIdentityFile(definition.options, tokens),
            serverAliveInterval,
            serverAliveCountMax,
            tcpKeepAlive: tcpKeepAliveValue === '' ? undefined : tcpKeepAliveValue === 'yes',
            watch
        };
    }
}
