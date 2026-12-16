/**
 * Token-free credential inventory shared by `omp usage accounts --json` and `omp auth remove`: live stored
 * credentials with their row ids and identity keys, plus the actionable disabled tombstones account lists show.
 */
import { type AuthStorage, type DisabledCredentialSummary, resolveCredentialIdentityKey } from "@oh-my-pi/pi-ai";
import { isManagedMCPOAuthCredentialId } from "../mcp/oauth-flow";
import type { UsageAccountIdentity } from "../slash-commands/helpers/usage-accounts";

/** One stored credential as the account inventory lists it. Identity and state only; tokens never leave the store. */
export interface UsageAccountRow {
	provider: string;
	/** Stored credential row id (the id `/logout` and `usage reset` take). */
	credentialId: number;
	type: "oauth" | "api_key";
	/** `null` when the credential carries no account identity (an API key or an identity-less OAuth login). */
	identityKey: string | null;
	email?: string;
	accountId?: string;
	projectId?: string;
	enterpriseUrl?: string;
	orgId?: string;
	orgName?: string;
	/** Present on a disabled tombstone: a controlled reason code (never raw provider diagnostics) and when the row was disabled. */
	disabled?: { cause: DisabledCauseCode; atMs?: number };
	/** Epoch ms the latest active block lifts, while the credential is blocked. */
	blockedUntilMs?: number;
}

export type DisabledCauseCode =
	| "oauth_refresh_failed"
	| "oauth_token_invalidated"
	| "duplicate_credential"
	| "disabled";

/** Controlled reason code for a disabled tombstone; raw provider diagnostics may echo credential material. */
function disabledCauseCode(cause: string): DisabledCauseCode {
	const normalized = cause.trim().toLowerCase();
	if (normalized.startsWith("oauth refresh failed")) return "oauth_refresh_failed";
	if (normalized.startsWith("upstream reported invalidated oauth token")) return "oauth_token_invalidated";
	if (normalized.startsWith("deduplicated duplicate credential")) return "duplicate_credential";
	return "disabled";
}

/**
 * Tombstones worth a row in `omp usage`: OAuth credentials torn down
 * automatically (refresh failure, upstream invalidation) and not since
 * restored. Rows the user replaced or deleted deliberately are lifecycle
 * noise, not lost capacity.
 *
 * `activeAccounts` MUST be every active stored credential, not only the
 * usage-reportable ones: a re-login restores a tombstone whether or not its
 * provider has a usage endpoint (e.g. `mcp_oauth:*` servers).
 */
export function actionableDisables(
	disabled: DisabledCredentialSummary[],
	activeAccounts: UsageAccountIdentity[],
): DisabledCredentialSummary[] {
	return disabled.filter(summary => isActionableDisable(summary, activeAccounts));
}

/** Canonical identity without requiring token material; empty tokens make the resolver use the stored fields alone. */
function storedUsageIdentityKey(identity: DisabledCredentialSummary | UsageAccountIdentity): string | null {
	return (
		identity.identityKey ??
		resolveCredentialIdentityKey(identity.provider, {
			type: "oauth",
			access: "",
			refresh: "",
			expires: 0,
			email: identity.email,
			accountId: identity.accountId,
			projectId: "projectId" in identity ? identity.projectId : undefined,
			orgId: identity.orgId,
		})
	);
}

function isActionableDisable(summary: DisabledCredentialSummary, activeAccounts: UsageAccountIdentity[]): boolean {
	if (summary.type !== "oauth") return false;
	if (/^(replaced by|deleted by user)/i.test(summary.cause)) return false;

	// Do not display a tombstone when an active account has the same canonical
	// stored identity. In particular, org-scoped identity prefers email + org over
	// legacy account ids, exactly as duplicate pruning does.
	const summaryEmail = summary.email?.toLowerCase();
	const summaryAccountId = summary.accountId?.toLowerCase();
	const summaryOrgId = summary.orgId?.toLowerCase();
	const summaryIdentityKey = storedUsageIdentityKey(summary);
	// A managed MCP OAuth provider id names one server login, so an identity-less
	// tombstone there is restored by any identity-less login of that provider.
	// Elsewhere identity-less logins can coexist (e.g. two Devin browser logins)
	// and a sibling is not a re-login.
	const anonymousRestorable =
		!summaryEmail && !summaryAccountId && !summaryOrgId && isManagedMCPOAuthCredentialId(summary.provider);

	const matchesActive = activeAccounts.some(account => {
		if (account.provider !== summary.provider || account.type !== "oauth") return false;
		const accountIdentityKey = storedUsageIdentityKey(account);
		if (summaryIdentityKey !== null && accountIdentityKey !== null) {
			if (summaryIdentityKey === accountIdentityKey) return true;
			// An older broker omits identityKey, so the summary's key is rebuilt from
			// stored fields alone (without JWT claims). A mismatch against a live
			// token-backed key is not authoritative: fall back to stored identifiers.
			if (summary.identityKey != null) return false;
		}

		const accountEmail = account.email?.toLowerCase();
		const accountAccountId = account.accountId?.toLowerCase();
		const accountOrgId = account.orgId?.toLowerCase();

		if (anonymousRestorable && !accountEmail && !accountAccountId && !accountOrgId) return true;

		// Conflicting stored identifiers are different credentials, not a restored row.
		if (summaryAccountId && accountAccountId && summaryAccountId !== accountAccountId) return false;
		if (summaryOrgId && accountOrgId && summaryOrgId !== accountOrgId) return false;
		if (summaryAccountId && accountAccountId && summaryAccountId === accountAccountId) return true;
		if (summaryEmail && accountEmail) return summaryEmail === accountEmail;

		// Fallback: if orgId matches and neither email nor accountId contradicts
		if (summaryOrgId && accountOrgId && summaryOrgId === accountOrgId) return true;

		return false;
	});

	return !matchesActive;
}

/** Active stored credentials this process sees, with their token-free identity fields. */
export function collectLiveUsageAccounts(authStorage: AuthStorage, provider: string | undefined): UsageAccountRow[] {
	const rows: UsageAccountRow[] = [];
	for (const { id, provider: rowProvider, credential } of authStorage.credentials.list(provider)) {
		const row: UsageAccountRow = {
			provider: rowProvider,
			credentialId: id,
			type: credential.type,
			identityKey: resolveCredentialIdentityKey(rowProvider, credential),
		};
		if (credential.type === "oauth") {
			if (credential.email) row.email = credential.email;
			if (credential.accountId) row.accountId = credential.accountId;
			if (credential.projectId) row.projectId = credential.projectId;
			if (credential.enterpriseUrl) row.enterpriseUrl = credential.enterpriseUrl;
			if (credential.orgId) row.orgId = credential.orgId;
			if (credential.orgName) row.orgName = credential.orgName;
		}
		rows.push(row);
	}
	return rows;
}

/** Add the latest active block lift per live account; only the JSON inventory reports blocks. */
function annotateBlockedUntil(authStorage: AuthStorage, rows: UsageAccountRow[]): void {
	const blockedUntil = new Map<number, number>();
	for (const block of authStorage.blocks.list(rows.map(row => row.credentialId))) {
		const current = blockedUntil.get(block.credentialId);
		if (current === undefined || block.blockedUntilMs > current) {
			blockedUntil.set(block.credentialId, block.blockedUntilMs);
		}
	}
	for (const row of rows) {
		const until = blockedUntil.get(row.credentialId);
		if (until !== undefined) row.blockedUntilMs = until;
	}
}

/**
 * Every stored credential this process sees: live rows plus actionable disabled tombstones.
 * Unlike {@link collectUsageInventory} it reads no block state, so commands that only need
 * targets (`omp auth remove`) do not wait on it.
 */
export async function collectCredentialInventory(
	authStorage: AuthStorage,
	provider?: string,
): Promise<UsageAccountRow[]> {
	const rows = collectLiveUsageAccounts(authStorage, provider);
	// An old broker maps its 404 to []; unexpected read failures must fail the
	// inventory instead of silently presenting it as complete.
	const disabled = await authStorage.credentials.listDisabled(provider);
	for (const summary of actionableDisables(disabled, rows)) {
		const row: UsageAccountRow = {
			provider: summary.provider,
			credentialId: summary.id,
			type: summary.type,
			identityKey: summary.identityKey ?? null,
			disabled: {
				cause: disabledCauseCode(summary.cause),
				...(summary.disabledAtMs !== undefined ? { atMs: summary.disabledAtMs } : {}),
			},
		};
		if (summary.email) row.email = summary.email;
		if (summary.accountId) row.accountId = summary.accountId;
		if (summary.orgId) row.orgId = summary.orgId;
		if (summary.orgName) row.orgName = summary.orgName;
		rows.push(row);
	}
	return rows;
}

/** Every stored credential with block state, as `omp usage accounts --json` lists it. */
export async function collectUsageInventory(
	authStorage: AuthStorage,
	provider: string | undefined,
): Promise<UsageAccountRow[]> {
	const rows = await collectCredentialInventory(authStorage, provider);
	annotateBlockedUntil(authStorage, rows);
	return rows;
}
