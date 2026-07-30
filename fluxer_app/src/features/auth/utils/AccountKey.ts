// SPDX-License-Identifier: AGPL-3.0-or-later

import type {RuntimeConfigSnapshot} from '@app/features/app/state/RuntimeConfig';
import RuntimeConfig from '@app/features/app/state/RuntimeConfig';

/**
 * Stable identity for a logged-in account on a specific instance.
 * Snowflake userIds are only unique within an instance.
 */
export type AccountKey = string;

const ACCOUNT_KEY_SEPARATOR = '\u001f';

export function instanceIdFromSnapshot(snapshot: RuntimeConfigSnapshot | undefined | null): string {
	if (!snapshot) {
		return RuntimeConfig.localInstanceDomain;
	}
	for (const candidate of [snapshot.apiEndpoint, snapshot.apiPublicEndpoint, snapshot.webAppEndpoint]) {
		if (!candidate) continue;
		try {
			return new URL(candidate).hostname.toLowerCase();
		} catch {
			// continue
		}
	}
	return RuntimeConfig.localInstanceDomain;
}

export function makeAccountKey(instanceId: string, userId: string): AccountKey {
	const normalizedInstance = instanceId.trim().toLowerCase() || 'unknown';
	const normalizedUser = userId.trim();
	if (!normalizedUser) {
		throw new Error('userId is required for AccountKey');
	}
	return `${normalizedInstance}${ACCOUNT_KEY_SEPARATOR}${normalizedUser}`;
}

export function makeAccountKeyFromParts(parts: {
	userId: string;
	instance?: RuntimeConfigSnapshot | null;
	instanceId?: string | null;
}): AccountKey {
	const instanceId = parts.instanceId?.trim() || instanceIdFromSnapshot(parts.instance ?? null);
	return makeAccountKey(instanceId, parts.userId);
}

export function parseAccountKey(accountKey: AccountKey): {instanceId: string; userId: string} {
	const separator = accountKey.indexOf(ACCOUNT_KEY_SEPARATOR);
	if (separator <= 0 || separator === accountKey.length - 1) {
		// Legacy: bare userId (pre-migration)
		return {instanceId: RuntimeConfig.localInstanceDomain, userId: accountKey};
	}
	return {
		instanceId: accountKey.slice(0, separator),
		userId: accountKey.slice(separator + ACCOUNT_KEY_SEPARATOR.length),
	};
}

export function isAccountKeyEqual(a: AccountKey | null | undefined, b: AccountKey | null | undefined): boolean {
	if (!a || !b) return a === b;
	return a === b;
}
