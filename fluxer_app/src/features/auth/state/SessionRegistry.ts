// SPDX-License-Identifier: AGPL-3.0-or-later

import type {RuntimeConfigSnapshot} from '@app/features/app/state/RuntimeConfig';
import type {UserData} from '@app/features/auth/state/AccountStorage';
import {
	type AccountKey,
	makeAccountKeyFromParts,
	parseAccountKey,
} from '@app/features/auth/utils/AccountKey';
import UnifiedClientSettings from '@app/features/auth/state/UnifiedClientSettings';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {action, computed, makeAutoObservable, observable} from 'mobx';

const logger = new Logger('SessionRegistry');

export interface SessionAccountMeta {
	accountKey: AccountKey;
	userId: string;
	instanceId: string;
	token: string;
	userData?: UserData;
	instance?: RuntimeConfigSnapshot;
	isValid: boolean;
	/** True while this session's gateway is the one feeding the classic singleton stores. */
	isFocused: boolean;
	connectionState: 'idle' | 'connecting' | 'connected' | 'error' | 'disconnected';
}

/**
 * Tracks concurrent account sessions for unified client mode.
 * Classic mode keeps a single focused session; unified mode may have many connected.
 */
class SessionRegistryStore {
	private readonly sessions = observable.map<AccountKey, SessionAccountMeta>();
	private focusedKey: AccountKey | null = null;

	constructor() {
		makeAutoObservable(
			this,
			{
				orderedSessions: computed,
				focusedSession: computed,
				isUnifiedActive: computed,
				register: action.bound,
				unregister: action.bound,
				setFocused: action.bound,
				setConnectionState: action.bound,
				clear: action.bound,
			},
			{autoBind: true},
		);
	}

	get isUnifiedActive(): boolean {
		return UnifiedClientSettings.enabled && this.sessions.size > 1;
	}

	get orderedSessions(): Array<SessionAccountMeta> {
		return Array.from(this.sessions.values()).sort((a, b) => {
			if (a.isFocused !== b.isFocused) return a.isFocused ? -1 : 1;
			return a.accountKey.localeCompare(b.accountKey);
		});
	}

	get focusedSession(): SessionAccountMeta | null {
		if (this.focusedKey) {
			return this.sessions.get(this.focusedKey) ?? null;
		}
		return this.orderedSessions[0] ?? null;
	}

	get(accountKey: AccountKey): SessionAccountMeta | undefined {
		return this.sessions.get(accountKey);
	}

	register(input: {
		userId: string;
		token: string;
		userData?: UserData;
		instance?: RuntimeConfigSnapshot;
		isValid?: boolean;
		focus?: boolean;
	}): AccountKey {
		const accountKey = makeAccountKeyFromParts({
			userId: input.userId,
			instance: input.instance,
		});
		const {instanceId, userId} = parseAccountKey(accountKey);
		const existing = this.sessions.get(accountKey);
		const meta: SessionAccountMeta = {
			accountKey,
			userId,
			instanceId,
			token: input.token,
			userData: input.userData ?? existing?.userData,
			instance: input.instance ?? existing?.instance,
			isValid: input.isValid ?? existing?.isValid ?? true,
			isFocused: false,
			connectionState: existing?.connectionState ?? 'idle',
		};
		this.sessions.set(accountKey, meta);
		if (input.focus || this.focusedKey == null) {
			this.setFocused(accountKey);
		}
		logger.debug('Registered session', {accountKey, focused: this.focusedKey});
		return accountKey;
	}

	unregister(accountKey: AccountKey): void {
		this.sessions.delete(accountKey);
		if (this.focusedKey === accountKey) {
			const next = this.orderedSessions[0];
			this.focusedKey = next?.accountKey ?? null;
			if (next) {
				next.isFocused = true;
			}
		}
	}

	setFocused(accountKey: AccountKey): void {
		for (const session of this.sessions.values()) {
			session.isFocused = session.accountKey === accountKey;
		}
		this.focusedKey = this.sessions.has(accountKey) ? accountKey : null;
	}

	setConnectionState(accountKey: AccountKey, connectionState: SessionAccountMeta['connectionState']): void {
		const session = this.sessions.get(accountKey);
		if (!session) return;
		session.connectionState = connectionState;
	}

	clear(): void {
		this.sessions.clear();
		this.focusedKey = null;
	}
}

export const SessionRegistry = new SessionRegistryStore();
export default SessionRegistry;
