// SPDX-License-Identifier: AGPL-3.0-or-later

import * as Modal from '@app/features/app/components/dialogs/Modal';
import {EXAMPLE_DOMAIN, EXAMPLE_URL, PRODUCT_NAME} from '@app/features/app/config/I18nDisplayConstants';
import RuntimeConfig, {type RuntimeConfigSnapshot} from '@app/features/app/state/RuntimeConfig';
import * as AuthenticationCommands from '@app/features/auth/commands/AuthenticationCommands';
import styles from '@app/features/auth/flow/BrowserLoginHandoffModal.module.css';
import {HandoffCodeDisplay} from '@app/features/auth/flow/HandoffCodeDisplay';
import AccountManager from '@app/features/auth/state/AccountManager';
import type {LoginSuccessPayload} from '@app/features/auth/state/AuthFlow';
import {Button} from '@app/features/ui/button/Button';
import * as ModalCommands from '@app/features/ui/commands/ModalCommands';
import {modal} from '@app/features/ui/commands/ModalCommands';
import {Input} from '@app/features/ui/components/form/FormInput';
import {getElectronAPI, openExternalUrl} from '@app/features/ui/utils/NativeUtils';
import * as FormUtils from '@app/lib/forms';
import {msg} from '@lingui/core/macro';
import {Trans, useLingui} from '@lingui/react/macro';
import {ArrowSquareOutIcon} from '@phosphor-icons/react';
import {observer} from 'mobx-react-lite';
import type React from 'react';
import {useCallback, useEffect, useMemo, useRef, useState} from 'react';

const THE_URL_OF_THE_INSTANCE_YOU_WANT_TO_DESCRIPTOR = msg({
	message: 'The URL of the {productName} instance you want to sign in to.',
	comment: 'Browser login handoff modal field hint for the instance URL input. Product name is interpolated.',
});
const INVALID_INSTANCE_URL_TRY_SOMETHING_LIKE_OR_DESCRIPTOR = msg({
	message: 'Invalid instance URL. Try something like "{exampleDomain}" or "{exampleUrl}".',
	comment:
		'Browser login handoff modal form validation error for an unparseable instance URL. Example domain and URL are interpolated.',
});
const ADD_ACCOUNT_DESCRIPTOR = msg({
	message: 'Add account',
	comment: 'Short label in the authentication browser login handoff modal. Keep the tone plain and specific.',
});
const INSTANCE_URL_DESCRIPTOR = msg({
	message: 'Instance URL',
	comment: 'Short label in the authentication browser login handoff modal. Keep the tone plain and specific.',
});
const DESKTOP_SHELL_OUTDATED_DESCRIPTOR = msg({
	message:
		'This desktop build cannot talk to other instances without reloading. Rebuild or update the desktop app, then try again.',
	comment: 'Shown when Electron is missing discoverInstance IPC needed for multi-backend login.',
});

interface BrowserLoginHandoffModalProps {
	onSuccess: (payload: LoginSuccessPayload) => Promise<void>;
	targetWebAppUrl?: string;
	prefillEmail?: string;
}

const POLL_INTERVAL_MS = 2000;

function normalizeInstanceOrigin(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) {
		throw new Error('Instance URL is required');
	}
	const candidate = /^[a-zA-Z][a-zA-Z0-9+\-.]*:\/\//.test(trimmed) ? trimmed : `https://${trimmed}`;
	const url = new URL(candidate);
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		throw new Error('Instance URL must use http or https');
	}
	return url.origin;
}

const BrowserLoginHandoffModal = observer(
	({onSuccess, targetWebAppUrl, prefillEmail}: BrowserLoginHandoffModalProps) => {
		const {i18n} = useLingui();
		const electronApi = getElectronAPI();
		const canDiscoverRemotely = typeof electronApi?.discoverInstance === 'function';
		const canSelectInstance = canDiscoverRemotely || isElectronShell();
		const currentWebAppUrl = RuntimeConfig.webAppBaseUrl;
		const [instanceUrl, setInstanceUrl] = useState(() => targetWebAppUrl ?? currentWebAppUrl);
		const [instanceUrlError, setInstanceUrlError] = useState<string | null>(null);
		const [handoffCode, setHandoffCode] = useState<string | null>(null);
		const [handoffExpiresAt, setHandoffExpiresAt] = useState<string | null>(null);
		const [isGenerating, setIsGenerating] = useState(false);
		const [isConnectingInstance, setIsConnectingInstance] = useState(false);
		const [error, setError] = useState<string | null>(null);
		const pollingRef = useRef(false);
		const completedRef = useRef(false);
		const previousSnapshotRef = useRef<RuntimeConfigSnapshot | null>(null);
		const switchedInstanceRef = useRef(false);
		const instanceUrlHelper = useMemo(
			() =>
				canSelectInstance
					? i18n._(THE_URL_OF_THE_INSTANCE_YOU_WANT_TO_DESCRIPTOR, {productName: PRODUCT_NAME})
					: null,
			[canSelectInstance, i18n.locale],
		);
		const restorePreviousInstanceIfNeeded = useCallback(() => {
			if (!switchedInstanceRef.current || !previousSnapshotRef.current) {
				return;
			}
			RuntimeConfig.applySnapshot(previousSnapshotRef.current);
			switchedInstanceRef.current = false;
			previousSnapshotRef.current = null;
		}, []);
		const generateCode = useCallback(async () => {
			setIsGenerating(true);
			setError(null);
			setHandoffCode(null);
			setHandoffExpiresAt(null);
			try {
				const result = await AuthenticationCommands.initiateDesktopHandoff();
				setHandoffCode(result.code);
				setHandoffExpiresAt(result.expires_at);
			} catch (e) {
				setError(FormUtils.extractErrorMessage(i18n, e));
			} finally {
				setIsGenerating(false);
			}
		}, [i18n]);
		useEffect(() => {
			void generateCode();
		}, [generateCode]);
		useEffect(() => {
			return () => {
				if (!completedRef.current) {
					restorePreviousInstanceIfNeeded();
				}
			};
		}, [restorePreviousInstanceIfNeeded]);
		useEffect(() => {
			if (!handoffCode || completedRef.current) return;
			pollingRef.current = true;
			const timer = setInterval(async () => {
				if (!pollingRef.current) return;
				try {
					const result = await AuthenticationCommands.pollDesktopHandoffStatus(handoffCode);
					if (result.status === 'completed' && result.token && result.user_id) {
						pollingRef.current = false;
						completedRef.current = true;
						const userData = AuthenticationCommands.authResponseUserToUserData(result.user);
						// Keep the target instance snapshot — do not restore the previous one.
						switchedInstanceRef.current = false;
						previousSnapshotRef.current = null;
						await onSuccess({
							token: result.token,
							userId: result.user_id,
							...(userData ? {userData} : {}),
						});
						ModalCommands.pop();
					} else if (result.status === 'expired') {
						pollingRef.current = false;
					}
				} catch {
					pollingRef.current = false;
				}
			}, POLL_INTERVAL_MS);
			return () => {
				pollingRef.current = false;
				clearInterval(timer);
			};
		}, [handoffCode, onSuccess]);
		const handleInstanceUrlChange = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
			setInstanceUrl(e.target.value);
			setInstanceUrlError(null);
		}, []);
		const connectToSelectedInstance = useCallback(async (origin: string): Promise<string> => {
			if (isElectronShell() && typeof getElectronAPI()?.discoverInstance !== 'function') {
				throw new Error(i18n._(DESKTOP_SHELL_OUTDATED_DESCRIPTOR));
			}
			// Preserve the currently signed-in account against its real instance before we retarget APIs.
			await AccountManager.stashCurrentAccount();
			if (!previousSnapshotRef.current) {
				previousSnapshotRef.current = RuntimeConfig.getSnapshot();
			}
			await RuntimeConfig.connectToEndpoint(origin);
			switchedInstanceRef.current = true;
			return RuntimeConfig.webAppBaseUrl || origin;
		}, [i18n]);
		const handleClose = useCallback(() => {
			if (!completedRef.current) {
				restorePreviousInstanceIfNeeded();
			}
			ModalCommands.pop();
		}, [restorePreviousInstanceIfNeeded]);
		const handleOpenBrowser = useCallback(async () => {
			const fallbackUrl = targetWebAppUrl || currentWebAppUrl;
			let baseUrl = fallbackUrl;
			let codeForLogin = handoffCode;
			if (canSelectInstance && instanceUrl.trim()) {
				try {
					const selectedOrigin = normalizeInstanceOrigin(instanceUrl);
					if (selectedOrigin !== window.location.origin) {
						setIsConnectingInstance(true);
						setInstanceUrlError(null);
						try {
							baseUrl = await connectToSelectedInstance(selectedOrigin);
							// Handoff must be issued by the target instance API after connect.
							pollingRef.current = false;
							completedRef.current = false;
							const result = await AuthenticationCommands.initiateDesktopHandoff();
							codeForLogin = result.code;
							setHandoffCode(result.code);
							setHandoffExpiresAt(result.expires_at);
						} catch (connectError) {
							restorePreviousInstanceIfNeeded();
							const detail = connectError instanceof Error ? connectError.message : String(connectError);
							setInstanceUrlError(detail);
							return;
						} finally {
							setIsConnectingInstance(false);
						}
					} else {
						baseUrl = selectedOrigin;
					}
				} catch {
					setInstanceUrlError(
						i18n._(INVALID_INSTANCE_URL_TRY_SOMETHING_LIKE_OR_DESCRIPTOR, {
							exampleDomain: EXAMPLE_DOMAIN,
							exampleUrl: EXAMPLE_URL,
						}),
					);
					return;
				}
			}
			const loginUrl = new URL('/login', baseUrl);
			loginUrl.searchParams.set('handoff', '1');
			if (codeForLogin) {
				loginUrl.searchParams.set('code', codeForLogin);
			}
			if (prefillEmail) {
				loginUrl.searchParams.set('email', prefillEmail);
			}
			await openExternalUrl(loginUrl.toString());
		}, [
			canSelectInstance,
			connectToSelectedInstance,
			currentWebAppUrl,
			handoffCode,
			i18n,
			instanceUrl,
			prefillEmail,
			restorePreviousInstanceIfNeeded,
			targetWebAppUrl,
		]);
		const busy = isGenerating || isConnectingInstance;
		return (
			<Modal.Root
				size="small"
				centered
				onClose={handleClose}
				data-flx="auth.flow.browser-login-handoff-modal.modal-root"
			>
				<Modal.Header
					title={i18n._(ADD_ACCOUNT_DESCRIPTOR)}
					data-flx="auth.flow.browser-login-handoff-modal.modal-header"
				/>
				<Modal.Content data-flx="auth.flow.browser-login-handoff-modal.modal-content">
					<Modal.ContentLayout className={styles.content} data-flx="auth.flow.browser-login-handoff-modal.content">
						<Modal.Description data-flx="auth.flow.browser-login-handoff-modal.description">
							<Trans>Open your browser, sign in, then enter the code below to link your account.</Trans>
						</Modal.Description>
						{canSelectInstance ? (
							<div
								className={styles.codeInputSection}
								data-flx="auth.flow.browser-login-handoff-modal.code-input-section"
							>
								<Input
									label={i18n._(INSTANCE_URL_DESCRIPTOR)}
									value={instanceUrl}
									onChange={handleInstanceUrlChange}
									error={instanceUrlError ?? undefined}
									disabled={busy}
									autoComplete="url"
									placeholder={EXAMPLE_DOMAIN}
									footer={
										instanceUrlHelper && !instanceUrlError ? (
											<p className={styles.inputHelper} data-flx="auth.flow.browser-login-handoff-modal.input-helper">
												{instanceUrlHelper}
											</p>
										) : null
									}
									data-flx="auth.flow.browser-login-handoff-modal.input.instance-url-change"
								/>
							</div>
						) : null}
						<HandoffCodeDisplay
							code={handoffCode}
							expiresAt={handoffExpiresAt}
							isGenerating={busy}
							error={error}
							onRetry={generateCode}
							data-flx="auth.flow.browser-login-handoff-modal.handoff-code-display"
						/>
						{prefillEmail ? (
							<Modal.Description
								className={styles.prefillHint}
								data-flx="auth.flow.browser-login-handoff-modal.prefill-hint"
							>
								<Trans>We will prefill {prefillEmail} once browser sign-in opens.</Trans>
							</Modal.Description>
						) : null}
					</Modal.ContentLayout>
				</Modal.Content>
				<Modal.Footer data-flx="auth.flow.browser-login-handoff-modal.modal-footer">
					<Button
						variant="secondary"
						onClick={handleClose}
						disabled={busy}
						data-flx="auth.flow.browser-login-handoff-modal.button.pop"
					>
						<Trans>Cancel</Trans>
					</Button>
					<Button
						variant="primary"
						onClick={handleOpenBrowser}
						submitting={busy}
						data-flx="auth.flow.browser-login-handoff-modal.button.open-browser"
					>
						<ArrowSquareOutIcon
							size={16}
							weight="bold"
							data-flx="auth.flow.browser-login-handoff-modal.arrow-square-out-icon"
						/>
						<Trans>Open browser</Trans>
					</Button>
				</Modal.Footer>
			</Modal.Root>
		);
	},
);

function isElectronShell(): boolean {
	return typeof window !== 'undefined' && window.electron != null;
}

export function showBrowserLoginHandoffModal(
	onSuccess: (payload: LoginSuccessPayload) => Promise<void>,
	targetWebAppUrl?: string,
	prefillEmail?: string,
): void {
	ModalCommands.push(
		modal(() => (
			<BrowserLoginHandoffModal
				onSuccess={async (payload) => {
					await onSuccess(payload);
				}}
				targetWebAppUrl={targetWebAppUrl}
				prefillEmail={prefillEmail}
				data-flx="auth.flow.browser-login-handoff-modal.show-browser-login-handoff-modal.browser-login-handoff-modal"
			/>
		)),
	);
}

export default BrowserLoginHandoffModal;
