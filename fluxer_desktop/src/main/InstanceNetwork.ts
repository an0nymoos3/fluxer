// SPDX-License-Identifier: AGPL-3.0-or-later

import {CANARY_APP_URL, STABLE_APP_URL} from '@electron/common/Constants';
import {createChildLogger} from '@electron/common/Logger';
import {getMainWindow} from '@electron/main/Window';
import {net, session} from 'electron';

const logger = createChildLogger('InstanceNetwork');

const SHELL_ORIGINS = new Set(
	[STABLE_APP_URL, CANARY_APP_URL, 'http://localhost:8088', 'http://127.0.0.1:8088']
		.map((url) => {
			try {
				return new URL(url).origin;
			} catch {
				return null;
			}
		})
		.filter((value): value is string => value != null),
);

/** Hostnames (and optionally ports) whose API/gateway/media responses get CORS rewritten for the shell. */
const corsAllowedHosts = new Set<string>();
let corsRewriteInstalled = false;

export interface DiscoverInstanceOptions {
	instanceUrl: string;
}

export interface ElectronNetFetchRequest {
	url: string;
	method?: string;
	headers?: Record<string, string>;
	/** UTF-8 body, or base64 when `bodyEncoding` is `base64`. */
	body?: string | null;
	bodyEncoding?: 'utf8' | 'base64';
	timeoutMs?: number;
}

export interface ElectronNetFetchResponse {
	ok: boolean;
	status: number;
	statusText: string;
	headers: Record<string, string>;
	body: string;
	bodyEncoding: 'utf8' | 'base64';
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === 'object';
}

export function normalizeInstanceOrigin(rawUrl: string): string {
	const trimmed = rawUrl.trim();
	if (!trimmed) {
		throw new Error('Instance URL is required');
	}
	let candidate = trimmed;
	if (!/^[a-zA-Z][a-zA-Z0-9+\-.]*:\/\//.test(candidate)) {
		candidate = `https://${candidate}`;
	}
	let url: URL;
	try {
		url = new URL(candidate);
	} catch {
		throw new Error('Invalid instance URL');
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		throw new Error('Instance URL must use http or https');
	}
	return url.origin;
}

function isValidWellKnownPayload(payload: unknown): boolean {
	if (!isRecord(payload)) {
		return false;
	}
	if (!('endpoints' in payload) || !('api_code_version' in payload)) {
		return false;
	}
	const endpoints = payload.endpoints;
	if (!endpoints || typeof endpoints !== 'object') {
		return false;
	}
	const api = (endpoints as {api?: unknown}).api;
	const gateway = (endpoints as {gateway?: unknown}).gateway;
	return typeof api === 'string' && typeof gateway === 'string' && typeof payload.api_code_version === 'number';
}

function buildWellKnownUrl(instanceOrigin: string): string {
	const url = new URL(instanceOrigin);
	const isOfficialWebApp = url.hostname === 'web.fluxer.app' || url.hostname === 'web.canary.fluxer.app';
	url.pathname = isOfficialWebApp ? '/api/.well-known/fluxer' : '/.well-known/fluxer';
	return url.toString();
}

function hostKeyFromUrl(raw: string): string | null {
	try {
		const url = new URL(raw);
		return url.port ? `${url.hostname}:${url.port}` : url.hostname;
	} catch {
		return null;
	}
}

function collectHostsFromDiscovery(payload: Record<string, unknown>): Array<string> {
	const hosts = new Set<string>();
	const endpoints = payload.endpoints;
	if (!endpoints || typeof endpoints !== 'object') {
		return [];
	}
	for (const value of Object.values(endpoints as Record<string, unknown>)) {
		if (typeof value !== 'string' || !value) continue;
		const key = hostKeyFromUrl(value);
		if (key) hosts.add(key);
	}
	return Array.from(hosts);
}

function getShellOrigin(): string {
	const mainWindow = getMainWindow();
	if (mainWindow && !mainWindow.isDestroyed()) {
		try {
			const origin = new URL(mainWindow.webContents.getURL()).origin;
			if (origin && origin !== 'null') {
				return origin;
			}
		} catch {
			// fall through
		}
	}
	return CANARY_APP_URL;
}

function ensureCorsRewriteInstalled(): void {
	if (corsRewriteInstalled) return;
	corsRewriteInstalled = true;
	const electronSession = session.defaultSession;
	electronSession.webRequest.onHeadersReceived((details, callback) => {
		const host = hostKeyFromUrl(details.url);
		if (!host || !corsAllowedHosts.has(host)) {
			callback({responseHeaders: details.responseHeaders});
			return;
		}
		const shellOrigin = getShellOrigin();
		const headers: Record<string, Array<string>> = {};
		for (const [name, value] of Object.entries(details.responseHeaders ?? {})) {
			const lower = name.toLowerCase();
			if (
				lower === 'access-control-allow-origin' ||
				lower === 'access-control-allow-credentials' ||
				lower === 'access-control-allow-headers' ||
				lower === 'access-control-allow-methods' ||
				lower === 'access-control-expose-headers'
			) {
				continue;
			}
			headers[name] = Array.isArray(value) ? value : [String(value)];
		}
		headers['Access-Control-Allow-Origin'] = [shellOrigin];
		headers['Access-Control-Allow-Credentials'] = ['true'];
		headers['Access-Control-Allow-Headers'] = [
			'Authorization, Content-Type, X-Fluxer-Sudo-Mode-Jwt, X-Fingerprint, X-Super-Properties, Accept, Accept-Language',
		];
		headers['Access-Control-Allow-Methods'] = ['GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD'];
		headers['Access-Control-Expose-Headers'] = ['X-Fluxer-Version, X-Fluxer-Sudo-Mode-Jwt'];
		callback({responseHeaders: headers});
	});
	logger.info('Installed instance CORS rewrite handler');
}

export function registerInstanceCorsHosts(hosts: ReadonlyArray<string>): void {
	ensureCorsRewriteInstalled();
	for (const host of hosts) {
		const trimmed = host.trim().toLowerCase();
		if (trimmed) {
			corsAllowedHosts.add(trimmed);
		}
	}
}

export function registerInstanceCorsFromDiscovery(payload: unknown): void {
	if (!isRecord(payload)) return;
	registerInstanceCorsHosts(collectHostsFromDiscovery(payload));
}

export async function discoverInstance(options: DiscoverInstanceOptions): Promise<unknown> {
	const instanceOrigin = normalizeInstanceOrigin(options.instanceUrl);
	if (SHELL_ORIGINS.has(instanceOrigin)) {
		// Official shell origins still need discovery against their well-known.
	}
	const url = buildWellKnownUrl(instanceOrigin);
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 8000);
	try {
		const response = await net.fetch(url, {
			method: 'GET',
			headers: {Accept: 'application/json'},
			signal: controller.signal,
		});
		if (!response.ok) {
			throw new Error(`HTTP ${response.status}`);
		}
		const payload = (await response.json()) as unknown;
		if (!isValidWellKnownPayload(payload)) {
			throw new Error('Malformed discovery document');
		}
		registerInstanceCorsFromDiscovery(payload);
		const originHost = hostKeyFromUrl(instanceOrigin);
		if (originHost) {
			registerInstanceCorsHosts([originHost]);
		}
		return payload;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Not a valid Fluxer instance (${message})`);
	} finally {
		clearTimeout(timeout);
	}
}

export async function assertValidFluxerInstance(instanceOrigin: string): Promise<void> {
	await discoverInstance({instanceUrl: instanceOrigin});
}

function encodeBody(request: ElectronNetFetchRequest): BodyInit | undefined {
	if (request.body == null || request.body === '') {
		return undefined;
	}
	if (request.bodyEncoding === 'base64') {
		return Buffer.from(request.body, 'base64');
	}
	return request.body;
}

function shouldTreatAsBinary(contentType: string | null): boolean {
	if (!contentType) return false;
	const lower = contentType.toLowerCase();
	if (lower.includes('application/json') || lower.startsWith('text/') || lower.includes('application/javascript')) {
		return false;
	}
	return (
		lower.includes('octet-stream') ||
		lower.includes('image/') ||
		lower.includes('audio/') ||
		lower.includes('video/') ||
		lower.includes('multipart/')
	);
}

export async function electronNetFetch(request: ElectronNetFetchRequest): Promise<ElectronNetFetchResponse> {
	if (!request.url || typeof request.url !== 'string') {
		throw new Error('Request URL is required');
	}
	const method = (request.method ?? 'GET').toUpperCase();
	const headers = {...(request.headers ?? {})};
	const controller = new AbortController();
	const timeoutMs = typeof request.timeoutMs === 'number' && request.timeoutMs > 0 ? request.timeoutMs : 30_000;
	const timeout = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const response = await net.fetch(request.url, {
			method,
			headers,
			body: method === 'GET' || method === 'HEAD' ? undefined : encodeBody(request),
			signal: controller.signal,
		});
		const responseHeaders: Record<string, string> = {};
		response.headers.forEach((value, key) => {
			responseHeaders[key.toLowerCase()] = value;
		});
		const contentType = responseHeaders['content-type'] ?? null;
		if (shouldTreatAsBinary(contentType)) {
			const buffer = Buffer.from(await response.arrayBuffer());
			return {
				ok: response.ok,
				status: response.status,
				statusText: response.statusText,
				headers: responseHeaders,
				body: buffer.toString('base64'),
				bodyEncoding: 'base64',
			};
		}
		return {
			ok: response.ok,
			status: response.status,
			statusText: response.statusText,
			headers: responseHeaders,
			body: await response.text(),
			bodyEncoding: 'utf8',
		};
	} finally {
		clearTimeout(timeout);
	}
}
