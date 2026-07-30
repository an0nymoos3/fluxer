// SPDX-License-Identifier: AGPL-3.0-or-later

import {getProtectedLocalStorage} from '@app/features/platform/state/ProtectedWebStorage';
import {isDesktop} from '@app/features/ui/utils/NativeUtils';
import {action, computed, makeAutoObservable} from 'mobx';

const STORAGE_KEY = 'fluxer.unifiedClient.enabled';

/**
 * Client-local preference for desktop unified multi-account mode.
 * Not synced per-account — lives in localStorage on this device only.
 */
class UnifiedClientSettingsStore {
	private _enabled = false;
	private _hydrated = false;

	constructor() {
		makeAutoObservable(
			this,
			{
				enabled: computed,
				isAvailable: computed,
				hydrated: computed,
				hydrate: action.bound,
				setEnabled: action.bound,
			},
			{autoBind: true},
		);
	}

	get hydrated(): boolean {
		return this._hydrated;
	}

	get isAvailable(): boolean {
		return isDesktop();
	}

	get enabled(): boolean {
		return this.isAvailable && this._enabled;
	}

	hydrate(): void {
		if (this._hydrated) return;
		try {
			const storage = getProtectedLocalStorage();
			const raw = storage?.getItem(STORAGE_KEY) ?? null;
			this._enabled = raw === '1' || raw === 'true';
		} catch {
			this._enabled = false;
		}
		this._hydrated = true;
	}

	setEnabled(enabled: boolean): void {
		if (!this.isAvailable) return;
		this._enabled = enabled;
		try {
			getProtectedLocalStorage()?.setItem(STORAGE_KEY, enabled ? '1' : '0');
		} catch {
			// ignore quota / private mode
		}
	}

	toggle(): void {
		this.setEnabled(!this._enabled);
	}
}

export const UnifiedClientSettings = new UnifiedClientSettingsStore();
export default UnifiedClientSettings;
