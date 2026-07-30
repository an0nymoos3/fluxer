// SPDX-License-Identifier: AGPL-3.0-or-later

import RuntimeConfig from '@app/features/app/state/RuntimeConfig';
import SessionRegistry from '@app/features/auth/state/SessionRegistry';
import UnifiedClientSettings from '@app/features/auth/state/UnifiedClientSettings';
import {type AccountKey, makeAccountKeyFromParts, parseAccountKey} from '@app/features/auth/utils/AccountKey';
import {Channel} from '@app/features/channel/models/Channel';
import Channels from '@app/features/channel/state/Channels';
import {GatewaySocket} from '@app/features/gateway/transport/GatewaySocket';
import {getPreferredCompression} from '@app/features/gateway/transport/GatewayCompression';
import type {Account} from '@app/features/platform/state/auth_session/AuthSessionStateMachine';
import SessionManager from '@app/features/platform/state/AuthSession';
import {Logger} from '@app/features/platform/utils/AppLogger';
import {getGatewayClientProperties} from '@app/features/platform/utils/ClientInfo';
import LocalPresence from '@app/features/presence/state/LocalPresence';
import {DEFAULT_API_VERSION} from '@fluxer/constants/src/AppConstants';
import {ChannelTypes} from '@fluxer/constants/src/ChannelConstants';
import {GatewayIdentifyFlags} from '@fluxer/constants/src/GatewayConstants';
import type {Channel as WireChannel} from '@fluxer/schema/src/domains/channel/ChannelSchemas';
import {computed, makeAutoObservable, observable, reaction, runInAction} from 'mobx';

const logger = new Logger('UnifiedClientController');

export interface UnifiedDmEntry {
	accountKey: AccountKey;
	instanceId: string;
	channel: Channel;
}

interface BackgroundSession {
	accountKey: AccountKey;
	socket: GatewaySocket;
	channelsById: Map<string, Channel>;
	instanceId: string;
}

/**
 * When unified client mode is enabled, keeps secondary accounts connected and
 * exposes their DMs for the merged inbox UI. The focused account continues to
 * use the classic singleton stores + GatewayConnection.
 */
class UnifiedClientControllerStore {
	private readonly background = observable.map<AccountKey, BackgroundSession>();
	private syncRunning = false;

	constructor() {
		makeAutoObservable(
			this,
			{
				unifiedDmChannels: computed,
				backgroundAccountCount: computed,
			},
			{autoBind: true},
		);
		reaction(
			() => ({
				enabled: UnifiedClientSettings.enabled,
				accountCount: SessionManager.accounts.length,
				focusedUserId: SessionManager.userId,
			}),
			() => {
				void this.syncSessions();
			},
			{fireImmediately: false},
		);
	}

	get backgroundAccountCount(): number {
		return this.background.size;
	}

	get unifiedDmChannels(): ReadonlyArray<UnifiedDmEntry> {
		const focusedKey = this.focusedAccountKey();
		const focusedInstance = RuntimeConfig.localInstanceDomain;
		const entries: Array<UnifiedDmEntry> = Channels.dmChannels.map((channel) => ({
			accountKey: focusedKey ?? makeAccountKeyFromParts({userId: SessionManager.userId ?? 'unknown'}),
			instanceId: focusedInstance,
			channel,
		}));
		if (!UnifiedClientSettings.enabled) {
			return entries;
		}
		for (const session of this.background.values()) {
			for (const channel of session.channelsById.values()) {
				if (channel.type !== ChannelTypes.DM && channel.type !== ChannelTypes.GROUP_DM) continue;
				if (channel.guildId) continue;
				entries.push({
					accountKey: session.accountKey,
					instanceId: session.instanceId,
					channel,
				});
			}
		}
		return entries.sort((a, b) => {
			const aId = a.channel.lastMessageId ?? a.channel.id;
			const bId = b.channel.lastMessageId ?? b.channel.id;
			return bId < aId ? -1 : bId > aId ? 1 : 0;
		});
	}

	hydrate(): void {
		UnifiedClientSettings.hydrate();
		this.syncAccountRegistry();
		void this.syncSessions();
	}

	setEnabled(enabled: boolean): void {
		UnifiedClientSettings.setEnabled(enabled);
		void this.syncSessions();
	}

	private focusedAccountKey(): AccountKey | null {
		const userId = SessionManager.userId;
		if (!userId) return null;
		const account = SessionManager.currentAccount;
		return makeAccountKeyFromParts({userId, instance: account?.instance});
	}

	private syncAccountRegistry(): void {
		for (const account of SessionManager.accounts) {
			if (!account.token) continue;
			SessionRegistry.register({
				userId: account.userId,
				token: account.token,
				userData: account.userData,
				instance: account.instance,
				isValid: account.isValid,
				focus: account.userId === SessionManager.userId,
			});
		}
	}

	async syncSessions(): Promise<void> {
		if (this.syncRunning) return;
		this.syncRunning = true;
		try {
			this.syncAccountRegistry();
			if (!UnifiedClientSettings.enabled) {
				await this.teardownBackground();
				return;
			}
			const focusedKey = this.focusedAccountKey();
			const wanted = new Set<AccountKey>();
			for (const account of SessionManager.accounts) {
				if (!account.token || !account.isValid) continue;
				const key = makeAccountKeyFromParts({userId: account.userId, instance: account.instance});
				if (key === focusedKey) continue;
				wanted.add(key);
				if (!this.background.has(key)) {
					await this.startBackgroundSession(account, key);
				}
			}
			for (const key of Array.from(this.background.keys())) {
				if (!wanted.has(key)) {
					await this.stopBackgroundSession(key);
				}
			}
		} catch (error) {
			logger.warn('Failed to sync unified sessions', error);
		} finally {
			this.syncRunning = false;
		}
	}

	private async startBackgroundSession(account: Account, accountKey: AccountKey): Promise<void> {
		const snapshot = account.instance ?? RuntimeConfig.getSnapshot();
		const gatewayUrl = snapshot.gatewayEndpoint;
		if (!gatewayUrl) {
			logger.warn('Skipping background session without gateway', {accountKey});
			return;
		}
		RuntimeConfig.registerDesktopCorsForSnapshot(snapshot);
		let properties;
		try {
			properties = await getGatewayClientProperties({});
		} catch (error) {
			logger.warn('Failed to gather gateway properties for background session', {accountKey, error});
			return;
		}
		LocalPresence.updatePresence();
		const presence = LocalPresence.getGatewayPresence();
		const compression = getPreferredCompression();
		let identifyFlags = 0;
		identifyFlags |= GatewayIdentifyFlags.DEBOUNCE_MESSAGE_REACTIONS;
		const socket = new GatewaySocket(gatewayUrl, {
			apiVersion: DEFAULT_API_VERSION,
			token: account.token,
			properties,
			...(presence && {
				presence: {
					status: presence.status,
					afk: presence.afk,
					mobile: presence.mobile,
					custom_status: presence.custom_status,
				},
			}),
			compression,
			identifyFlags,
			initialGuildId: null,
		});
		const {instanceId} = parseAccountKey(accountKey);
		const session: BackgroundSession = {
			accountKey,
			socket,
			channelsById: new Map(),
			instanceId,
		};
		socket.on('dispatch', (eventType: string, data: unknown) => {
			this.handleBackgroundDispatch(accountKey, eventType, data);
		});
		socket.on('fatalError', (error: Error) => {
			logger.warn('Background gateway fatal error', {accountKey, error});
			SessionRegistry.setConnectionState(accountKey, 'error');
		});
		runInAction(() => {
			this.background.set(accountKey, session);
		});
		SessionRegistry.setConnectionState(accountKey, 'connecting');
		try {
			socket.connect();
			logger.info('Started background gateway session', {accountKey});
		} catch (error) {
			logger.warn('Failed to connect background gateway', {accountKey, error});
			runInAction(() => {
				this.background.delete(accountKey);
			});
			SessionRegistry.setConnectionState(accountKey, 'error');
		}
	}

	private handleBackgroundDispatch(accountKey: AccountKey, eventType: string, data: unknown): void {
		const session = this.background.get(accountKey);
		if (!session) return;
		if (eventType === 'READY') {
			SessionRegistry.setConnectionState(accountKey, 'connected');
			const ready = data as {private_channels?: Array<WireChannel>};
			runInAction(() => {
				session.channelsById.clear();
				for (const wire of ready.private_channels ?? []) {
					try {
						const channel = new Channel(wire);
						session.channelsById.set(channel.id, channel);
					} catch (error) {
						logger.warn('Failed to hydrate background DM channel', {accountKey, error});
					}
				}
			});
			return;
		}
		if (eventType === 'CHANNEL_CREATE' || eventType === 'CHANNEL_UPDATE') {
			const wire = data as WireChannel;
			if (wire.guild_id) return;
			if (wire.type !== ChannelTypes.DM && wire.type !== ChannelTypes.GROUP_DM) return;
			runInAction(() => {
				try {
					session.channelsById.set(wire.id, new Channel(wire));
				} catch {
					// ignore
				}
			});
			return;
		}
		if (eventType === 'CHANNEL_DELETE') {
			const payload = data as {id?: string};
			if (payload.id) {
				runInAction(() => {
					session.channelsById.delete(payload.id!);
				});
			}
		}
	}

	private async stopBackgroundSession(accountKey: AccountKey): Promise<void> {
		const session = this.background.get(accountKey);
		if (!session) return;
		try {
			session.socket.disconnect(1000, 'unified-client-stop', false);
		} catch (error) {
			logger.warn('Error disconnecting background gateway', {accountKey, error});
		}
		runInAction(() => {
			this.background.delete(accountKey);
		});
		SessionRegistry.setConnectionState(accountKey, 'disconnected');
	}

	private async teardownBackground(): Promise<void> {
		for (const key of Array.from(this.background.keys())) {
			await this.stopBackgroundSession(key);
		}
	}

	/**
	 * Focus another account's channel by classic account switch, then navigate.
	 * Full soft-focus without teardown lands in a later phase.
	 */
	async openUnifiedDm(entry: UnifiedDmEntry, openChannel: (channelId: string) => void): Promise<void> {
		const focused = this.focusedAccountKey();
		if (entry.accountKey === focused) {
			openChannel(entry.channel.id);
			return;
		}
		const {userId} = parseAccountKey(entry.accountKey);
		const AccountManager = (await import('@app/features/auth/state/AccountManager')).default;
		await AccountManager.switchToAccount(userId, null);
		openChannel(entry.channel.id);
		void this.syncSessions();
	}
}

export const UnifiedClientController = new UnifiedClientControllerStore();
export default UnifiedClientController;
