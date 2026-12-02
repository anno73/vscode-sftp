import { isNil } from 'lodash';
import * as path from 'path';
import { WatchConfig, WatchMechanism } from './ConfigMap';
import * as consts from './constants';

// ignore's typings declare a default export, but the CommonJS build exports the factory itself.
// tslint:disable-next-line:no-var-requires no-require-imports
const ignore: typeof import('ignore').default = require('ignore');

export interface WatchSettings {
    mechanism: WatchMechanism;
    pollInterval: number;
    concurrency: number;
    patterns: string[];
}

const mechanisms: WatchMechanism[] = ['off', 'poll', 'inotify'];

export function normalizeWatchConfig(watch?: WatchConfig): WatchSettings {
    const cfg: WatchConfig = isNil(watch) ? {} : watch;

    let mechanism: WatchMechanism = 'poll';
    if (cfg.enable === false) {
        mechanism = 'off';
    } else if (!isNil(cfg.mechanism) && mechanisms.indexOf(cfg.mechanism) >= 0) {
        mechanism = cfg.mechanism;
    }

    let pollInterval: number = consts.watchMinInterval;
    if (typeof cfg.pollInterval === 'number' && isFinite(cfg.pollInterval)) {
        pollInterval = Math.max(consts.watchFloorInterval, Math.round(cfg.pollInterval));
    }

    let concurrency: number = consts.defaultWatchConcurrency;
    if (typeof cfg.concurrency === 'number' && isFinite(cfg.concurrency)) {
        concurrency = Math.min(consts.maxConnCount, Math.max(1, Math.round(cfg.concurrency)));
    }

    const patterns: string[] = Array.isArray(cfg.patterns)
        ? cfg.patterns.map((p: string): string => String(p).trim()).filter((p: string): boolean => p.length > 0)
        : [];

    return { mechanism, pollInterval, concurrency, patterns };
}

export function parseWatchPatterns(value: string): string[] {
    return value
        .split(',')
        .map((p: string): string => p.trim())
        .filter((p: string): boolean => p.length > 0);
}

// Returns a predicate that is true when a path (relative to the watched folder)
// is excluded. Patterns are gitignore rules evaluated in order; the last match wins.
export function createPathFilter(patterns: string[]): ((fullPath: string, root: string) => boolean) | undefined {
    if (patterns.length === 0) {
        return undefined;
    }

    const matcher: ReturnType<typeof ignore> = ignore().add(patterns);

    return (fullPath: string, root: string): boolean => {
        const rel: string = path.posix.relative(root, fullPath);
        if (rel.length === 0 || rel === '..' || rel.startsWith('../')) {
            return false;
        }

        return matcher.ignores(rel);
    };
}
