import { resolveEcosystemRewardsHook } from "./ecosystemRewards";
import { isQuoteInstrument, resolveFundingFeeConfig } from "./fundingFee";
import type { CantonGatewayClient } from "./gateway";
import type { CantonRegistryClient } from "./registry";
import type {
	CantonCommandBatch,
	CantonConfig,
	CantonDisclosedContract,
	CantonHolding,
	EcosystemRewardAction,
	EcosystemRewardsHook,
	FundingFees,
	FundingTransferFeeConfig,
	HoldingInstrumentId,
	TransferFactoryResult,
	TransferOfferAcceptContext,
} from "./types";

const DEFAULT_TRANSFER_INSTRUCTION_INTERFACE_TEMPLATE_ID =
	"#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferInstruction";
const DEFAULT_TRANSFER_FACTORY_INTERFACE_TEMPLATE_ID =
	"#splice-api-token-transfer-instruction-v1:Splice.Api.Token.TransferInstructionV1:TransferFactory";
const DEFAULT_BRIDGE_USER_AGREEMENT_REQUEST_TEMPLATE =
	"#utility-bridge-v0:Utility.Bridge.V0.Agreement.User:BridgeUserAgreementRequest";

const defaultExecuteBefore = (): string => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

const commandId = (name: string): string => `${name}-${Math.floor(Date.now() / 1000)}`;

export const mergeDisclosedContracts = (
	...groups: CantonDisclosedContract[][]
): CantonDisclosedContract[] => {
	const seen = new Set<string>();
	const merged: CantonDisclosedContract[] = [];

	for (const group of groups) {
		for (const contract of group) {
			if (seen.has(contract.contractId)) continue;
			seen.add(contract.contractId);
			merged.push(contract);
		}
	}

	return merged;
};

export type SubAccountType = "STFunding" | "STCrossTrading" | "STIsolatedTrading";

export interface RegisterUserParams {
	partyId: string;
	displayName?: string;
}

export interface CreateSubAccountWithVaultParams {
	partyId: string;
	/** `User:EkidenUser` contract id of this party (from gateway `/account` or `/getContracts`) */
	ekidenUserCid: string;
	subType?: SubAccountType;
}

export interface DepositIntoFundingParams {
	partyId: string;
	amount: string;
	/** Existing `User:FundingVault` contract id, if the party already has one */
	fundingVaultCid?: string;
	/** Client USDCx holding UTXO contract ids */
	holdingCids: string[];
	/** Result of a transfer-factory lookup (see `fetchTransferFactory`) */
	transferFactory: TransferFactoryResult;
}

export interface DepositIntoFundingWithTransferRequestParams {
	partyId: string;
	amount: string;
	fundingVaultCid: string;
	tradingVaultCid: string;
	holdingCids: string[];
	transferFactory: TransferFactoryResult;
}

export interface CreateTransferRequestParams {
	partyId: string;
	amount: string;
	fundingVaultCid: string;
	tradingVaultCid: string;
}

export interface CreateWithdrawalRequestParams {
	partyId: string;
	requestedAmount: string;
	fundingVaultCid: string;
	tradingVaultCid: string;
	withdrawAvailable?: boolean;
}

export interface WithdrawFromFundingParams {
	partyId: string;
	amount: string;
	fundingVaultCid: string;
	/** Platform (admin party) holdings, disclosed to the user for the payout */
	bankHoldings: CantonHolding[];
	transferFactory: TransferFactoryResult;
	/**
	 * The vault's asset; omitted or `null` is the quote. Selects the asset's own
	 * `FundingTransferFeeConfig`: the ledger aborts a withdrawal whose config is for another asset.
	 */
	instrumentId?: HoldingInstrumentId | null;
	/**
	 * Two-step withdrawal (non-quote assets only): when the user has no preapproval, let the payout
	 * settle as a CIP-56 offer the user accepts within 24h instead of aborting. The fee is charged
	 * only on accept; cancel or expiry refunds amount + fee.
	 */
	allowPending?: boolean;
}

export interface CancelPendingWithdrawalParams {
	partyId: string;
	/** `PendingFundingWithdrawal` contract id */
	pendingWithdrawalCid: string;
	/** The asset's current `FundingVault`, credited amount + fee */
	fundingVaultCid: string;
	/** Registry REJECT choice context of the withdrawal's transfer instruction */
	rejectContext: TransferOfferAcceptContext;
}

export interface ArchivePreapproveTransfersParams {
	partyId: string;
	contractId: string;
}

export interface AcceptTransferOfferParams {
	partyId: string;
	contractId: string;
	/** Result of an accept-context lookup (see `fetchTransferOfferAcceptContext`) */
	acceptContext: TransferOfferAcceptContext;
}

export interface RejectTransferOfferParams {
	partyId: string;
	contractId: string;
	/** Result of a reject-context lookup (see `fetchTransferOfferRejectContext`) */
	rejectContext: TransferOfferAcceptContext;
}

export interface WithdrawTransferOfferParams {
	partyId: string;
	contractId: string;
	/** Result of a withdraw-context lookup (see `fetchTransferOfferWithdrawContext`) */
	withdrawContext: TransferOfferAcceptContext;
}

export interface CreateTransferParams {
	partyId: string;
	receiver: string;
	amount: string;
	inputHoldingCids: string[];
	/** Result of a transfer-factory lookup (see `fetchTransferFactory`) */
	transferFactory: TransferFactoryResult;
	/** Must match the timestamps used when fetching the transfer factory */
	requestedAt?: string;
	executeBefore?: string;
	/** Optional CIP-56 reason metadata */
	reason?: string;
}

/**
 * Builders for Canton (DAML) command batches.
 *
 * Ledger state for deposits/withdrawals (vault/holding ids) must be provided by the
 * caller. Ecosystem rewards hooks and `FundingTransferFeeConfig` are resolved
 * internally from Canton Gateway ACS when configured.
 */
export class CantonCommands {
	constructor(
		private readonly config: CantonConfig,
		private readonly registry?: CantonRegistryClient,
		private readonly gateway?: CantonGatewayClient
	) {}

	private get userTemplateId(): string {
		return `${this.config.packageName || this.config.packageId}:User:User`;
	}

	get ekidenUserTemplateId(): string {
		return `${this.config.packageName || this.config.packageId}:User:EkidenUser`;
	}

	get fundingVaultTemplateId(): string {
		return `${this.config.packageName || this.config.packageId}:User:FundingVault`;
	}

	private get transferInstructionInterfaceTemplateId(): string {
		return (
			this.config.transferInstructionInterfaceTemplateId ||
			DEFAULT_TRANSFER_INSTRUCTION_INTERFACE_TEMPLATE_ID
		);
	}

	private get transferFactoryInterfaceTemplateId(): string {
		return (
			this.config.transferFactoryInterfaceTemplateId ||
			DEFAULT_TRANSFER_FACTORY_INTERFACE_TEMPLATE_ID
		);
	}

	/** Disclosure of the Ekiden `User:User` contract, required by most choices */
	buildUserDisclosedContract(): CantonDisclosedContract {
		return {
			templateId: `${this.config.packageId}:User:User`,
			contractId: this.config.userContractCid,
			createdEventBlob: this.config.userContractEventBlob,
			synchronizerId: this.config.synchronizerId,
		};
	}

	private async attachEcosystemRewards(action: EcosystemRewardAction): Promise<{
		ecosystemRewards: EcosystemRewardsHook | null;
		disclosedContracts: CantonDisclosedContract[];
	}> {
		if (!this.registry) {
			return { ecosystemRewards: null, disclosedContracts: [] };
		}

		const { hook, disclosedContracts } = await resolveEcosystemRewardsHook({
			config: this.config,
			gateway: this.gateway,
			registry: this.registry,
			action,
		});
		return {
			ecosystemRewards: hook,
			disclosedContracts,
		};
	}

	/**
	 * Current flat deposit/withdraw fees of one asset (the quote by default) for UI display.
	 * Same source as command builders (`FundingTransferFeeConfig` on gateway ACS).
	 */
	async getFundingFees(instrumentId: HoldingInstrumentId | null = null): Promise<FundingFees> {
		const config = await this.resolveFundingFeeConfig(instrumentId);
		return {
			depositFee: config.depositFee,
			withdrawFee: config.withdrawFee,
			depositFeeCents: config.depositFeeCents,
			withdrawFeeCents: config.withdrawFeeCents,
		};
	}

	/**
	 * Resolve the live funding deposit/withdraw fee config of one asset (the quote by default).
	 * Use `depositFee` / `withdrawFee` when sizing CIP-56 transfer amounts and holdings.
	 */
	async resolveFundingFeeConfig(
		instrumentId: HoldingInstrumentId | null = null
	): Promise<FundingTransferFeeConfig> {
		const { config } = await resolveFundingFeeConfig({
			config: this.config,
			gateway: this.gateway,
			instrumentId,
		});
		return config;
	}

	private async attachFundingFeeConfig(instrumentId: HoldingInstrumentId | null = null): Promise<{
		fundingFeeConfigCid: string;
		feeConfig: FundingTransferFeeConfig;
		disclosedContracts: CantonDisclosedContract[];
	}> {
		// The ledger checks the config's asset against the vault's; the deposit builders move the quote.
		const { config, disclosedContracts } = await resolveFundingFeeConfig({
			config: this.config,
			gateway: this.gateway,
			instrumentId,
		});
		return {
			fundingFeeConfigCid: config.contractId,
			feeConfig: config,
			disclosedContracts,
		};
	}

	private exerciseUserChoice(
		name: string,
		partyId: string,
		choice: string,
		choiceArgument: Record<string, unknown>,
		disclosedContracts?: CantonDisclosedContract[]
	): CantonCommandBatch {
		return {
			commandId: commandId(name),
			actAs: [partyId],
			commands: [
				{
					ExerciseCommand: {
						templateId: this.userTemplateId,
						contractId: this.config.userContractCid,
						choice,
						choiceArgument,
					},
				},
			],
			disclosedContracts: disclosedContracts ?? [this.buildUserDisclosedContract()],
		};
	}

	async registerUser({
		partyId,
		displayName = "Ekiden User",
	}: RegisterUserParams): Promise<CantonCommandBatch> {
		const rewards = await this.attachEcosystemRewards("RewardAction_CreateUser");
		return this.exerciseUserChoice(
			"create-ekiden-user",
			partyId,
			"CreateEkidenUser",
			{
				user: partyId,
				displayName,
				ecosystemRewards: rewards.ecosystemRewards,
			},
			mergeDisclosedContracts([this.buildUserDisclosedContract()], rewards.disclosedContracts)
		);
	}

	async createSubAccountWithVault({
		partyId,
		ekidenUserCid,
		subType = "STCrossTrading",
	}: CreateSubAccountWithVaultParams): Promise<CantonCommandBatch> {
		const rewards = await this.attachEcosystemRewards("RewardAction_CreateSubAccountWithVault");
		return this.exerciseUserChoice(
			"create-sub-account-with-vault",
			partyId,
			"CreateSubAccountWithVault",
			{
				user: partyId,
				ekidenUser: ekidenUserCid,
				subType: { tag: subType, value: {} },
				ecosystemRewards: rewards.ecosystemRewards,
			},
			mergeDisclosedContracts([this.buildUserDisclosedContract()], rewards.disclosedContracts)
		);
	}

	async depositIntoFunding({
		partyId,
		amount,
		fundingVaultCid,
		holdingCids,
		transferFactory,
	}: DepositIntoFundingParams): Promise<CantonCommandBatch> {
		if (!holdingCids.length) {
			throw new Error("At least one holding CID is required for a funding deposit");
		}
		if (transferFactory.transferKind !== "direct") {
			throw new Error(
				"Direct transfer is required for funding deposit; enable platform transfer preapproval"
			);
		}

		const [rewards, fee] = await Promise.all([
			this.attachEcosystemRewards("RewardAction_DepositIntoFunding"),
			this.attachFundingFeeConfig(),
		]);

		return this.exerciseUserChoice(
			"fund-funding-account",
			partyId,
			"DepositIntoFunding",
			{
				user: partyId,
				fundingVault: fundingVaultCid,
				amount,
				clientHoldings: holdingCids,
				transferFactoryCid: transferFactory.factoryId,
				transferExtraArgs: transferFactory.transferExtraArgs,
				transferMeta: { values: {} },
				ecosystemRewards: rewards.ecosystemRewards,
				fundingFeeConfigCid: fee.fundingFeeConfigCid,
			},
			mergeDisclosedContracts(
				[this.buildUserDisclosedContract()],
				transferFactory.disclosedContracts,
				fee.disclosedContracts,
				rewards.disclosedContracts
			)
		);
	}

	async depositIntoFundingWithTransferRequest({
		partyId,
		amount,
		fundingVaultCid,
		tradingVaultCid,
		holdingCids,
		transferFactory,
	}: DepositIntoFundingWithTransferRequestParams): Promise<CantonCommandBatch> {
		if (!holdingCids.length) {
			throw new Error("At least one holding CID is required for a deposit");
		}
		if (transferFactory.transferKind !== "direct") {
			throw new Error(
				"Direct transfer is required for deposit; enable platform transfer preapproval"
			);
		}

		const [rewards, fee] = await Promise.all([
			this.attachEcosystemRewards("RewardAction_DepositIntoFundingWithTransferRequest"),
			this.attachFundingFeeConfig(),
		]);

		return this.exerciseUserChoice(
			"deposit-into-funding-with-transfer-request",
			partyId,
			"DepositIntoFundingWithTransferRequest",
			{
				user: partyId,
				fundingVault: fundingVaultCid,
				tradingVault: tradingVaultCid,
				amount,
				clientHoldings: holdingCids,
				transferFactoryCid: transferFactory.factoryId,
				transferExtraArgs: transferFactory.transferExtraArgs,
				transferMeta: { values: {} },
				ecosystemRewards: rewards.ecosystemRewards,
				fundingFeeConfigCid: fee.fundingFeeConfigCid,
			},
			mergeDisclosedContracts(
				[this.buildUserDisclosedContract()],
				transferFactory.disclosedContracts,
				fee.disclosedContracts,
				rewards.disclosedContracts
			)
		);
	}

	/** Propose moving funds from the funding vault into a trading vault */
	async createTransferRequest({
		partyId,
		amount,
		fundingVaultCid,
		tradingVaultCid,
	}: CreateTransferRequestParams): Promise<CantonCommandBatch> {
		const rewards = await this.attachEcosystemRewards("RewardAction_CreateTransferRequest");
		return this.exerciseUserChoice(
			"propose-transfer-to-trading",
			partyId,
			"CreateTransferRequest",
			{
				user: partyId,
				fundingVault: fundingVaultCid,
				tradingVault: tradingVaultCid,
				amount,
				ecosystemRewards: rewards.ecosystemRewards,
			},
			mergeDisclosedContracts([this.buildUserDisclosedContract()], rewards.disclosedContracts)
		);
	}

	async createWithdrawalRequest({
		partyId,
		requestedAmount,
		fundingVaultCid,
		tradingVaultCid,
		withdrawAvailable = true,
	}: CreateWithdrawalRequestParams): Promise<CantonCommandBatch> {
		const rewards = await this.attachEcosystemRewards("RewardAction_CreateWithdrawalRequest");
		return this.exerciseUserChoice(
			"create-withdrawal-request",
			partyId,
			"CreateWithdrawalRequest",
			{
				user: partyId,
				fundingVault: fundingVaultCid,
				tradingVault: tradingVaultCid,
				requestedAmount,
				withdrawAvailable,
				ecosystemRewards: rewards.ecosystemRewards,
			},
			mergeDisclosedContracts([this.buildUserDisclosedContract()], rewards.disclosedContracts)
		);
	}

	async withdrawFromFunding({
		partyId,
		amount,
		fundingVaultCid,
		bankHoldings,
		transferFactory,
		instrumentId = null,
		allowPending = false,
	}: WithdrawFromFundingParams): Promise<CantonCommandBatch> {
		if (!bankHoldings.length) {
			throw new Error("No bank holdings provided for withdrawal");
		}
		if (allowPending && isQuoteInstrument(this.config, instrumentId)) {
			// WithdrawFromFunding aborts allowPending on the quote even when the transfer is direct.
			throw new Error("allowPending is for non-quote assets: pass the vault's instrumentId");
		}
		if (!allowPending && transferFactory.transferKind !== "direct") {
			throw new Error(
				"Direct transfer is required for withdrawal; enable transfer preapproval first"
			);
		}

		const [rewards, fee] = await Promise.all([
			this.attachEcosystemRewards("RewardAction_WithdrawFromFunding"),
			this.attachFundingFeeConfig(instrumentId),
		]);

		return this.exerciseUserChoice(
			"withdraw-from-funding",
			partyId,
			"WithdrawFromFunding",
			{
				user: partyId,
				fundingVault: fundingVaultCid,
				amount,
				bankHoldings: bankHoldings.map((holding) => holding.contractId),
				transferFactoryCid: transferFactory.factoryId,
				transferExtraArgs: transferFactory.transferExtraArgs,
				transferMeta: { values: {} },
				ecosystemRewards: rewards.ecosystemRewards,
				fundingFeeConfigCid: fee.fundingFeeConfigCid,
				// Optional Bool on-ledger: omitted (None) keeps a pending payout an error.
				...(allowPending ? { allowPending: true } : {}),
			},
			mergeDisclosedContracts(
				[this.buildUserDisclosedContract()],
				transferFactory.disclosedContracts,
				bankHoldings.map((holding) => ({
					templateId: holding.templateId,
					contractId: holding.contractId,
					createdEventBlob: holding.createdEventBlob,
					synchronizerId: this.config.synchronizerId,
				})),
				fee.disclosedContracts,
				rewards.disclosedContracts
			)
		);
	}

	/**
	 * Lets the party receive `instrument` (the configured quote by default) without accepting each
	 * transfer, which synchronous bank → user withdrawals require. A preapproval covers one
	 * instrument admin, so each token issuer needs its own.
	 */
	createPreapproveTransfers({
		partyId,
		instrument = { admin: this.config.instrumentAdmin, id: this.config.instrumentId },
	}: {
		partyId: string;
		instrument?: HoldingInstrumentId;
	}): CantonCommandBatch {
		return {
			commandId: commandId("preapprove-transfers"),
			actAs: [partyId],
			commands: [
				{
					CreateCommand: {
						templateId: this.config.transferPreapprovalTemplateId,
						createArguments: {
							operator: this.config.quoteAssetOperator,
							receiver: partyId,
							instrumentAdmin: instrument.admin,
							instrumentAllowances: [{ id: instrument.id }],
						},
					},
				},
			],
			synchronizerId: this.config.synchronizerId,
		};
	}

	archivePreapproveTransfers({
		partyId,
		contractId,
	}: ArchivePreapproveTransfersParams): CantonCommandBatch {
		return {
			commandId: commandId("archive-preapprove-transfers"),
			actAs: [partyId],
			commands: [
				{
					ExerciseCommand: {
						templateId: this.config.transferPreapprovalTemplateId,
						contractId,
						choice: "Archive",
						choiceArgument: {},
					},
				},
			],
			synchronizerId: this.config.synchronizerId,
		};
	}

	/**
	 * `CancelPendingWithdrawal`: rejects a two-step withdrawal's offer and refunds amount + fee to
	 * the funding vault. The user observes the record and the instruction and owns the vault, so
	 * only the registry's reject context needs disclosing besides the user registry.
	 */
	cancelPendingWithdrawal({
		partyId,
		pendingWithdrawalCid,
		fundingVaultCid,
		rejectContext,
	}: CancelPendingWithdrawalParams): CantonCommandBatch {
		return this.exerciseUserChoice(
			"cancel-pending-withdrawal",
			partyId,
			"CancelPendingWithdrawal",
			{
				user: partyId,
				pendingWithdrawal: pendingWithdrawalCid,
				fundingVault: fundingVaultCid,
				extraArgs: rejectContext.extraArgs,
			},
			mergeDisclosedContracts(
				[this.buildUserDisclosedContract()],
				rejectContext.disclosedContracts
			)
		);
	}

	/** Accepts any CIP-56 transfer instruction, e.g. a two-step withdrawal's offer. */
	acceptTransferInstruction(params: AcceptTransferOfferParams): CantonCommandBatch {
		return this.acceptTransferOffer(params);
	}

	acceptTransferOffer({
		partyId,
		contractId,
		acceptContext,
	}: AcceptTransferOfferParams): CantonCommandBatch {
		return {
			commandId: commandId("accept-transfer-offer"),
			actAs: [partyId],
			commands: [
				{
					ExerciseCommand: {
						templateId: this.transferInstructionInterfaceTemplateId,
						contractId,
						choice: "TransferInstruction_Accept",
						choiceArgument: {
							extraArgs: acceptContext.extraArgs,
						},
					},
				},
			],
			disclosedContracts: acceptContext.disclosedContracts,
			synchronizerId: this.config.synchronizerId,
		};
	}

	rejectTransferOffer({
		partyId,
		contractId,
		rejectContext,
	}: RejectTransferOfferParams): CantonCommandBatch {
		return {
			commandId: commandId("reject-transfer-offer"),
			actAs: [partyId],
			commands: [
				{
					ExerciseCommand: {
						templateId: this.transferInstructionInterfaceTemplateId,
						contractId,
						choice: "TransferInstruction_Reject",
						choiceArgument: {
							extraArgs: rejectContext.extraArgs,
						},
					},
				},
			],
			disclosedContracts: rejectContext.disclosedContracts,
			synchronizerId: this.config.synchronizerId,
		};
	}

	withdrawTransferOffer({
		partyId,
		contractId,
		withdrawContext,
	}: WithdrawTransferOfferParams): CantonCommandBatch {
		return {
			commandId: commandId("withdraw-transfer-offer"),
			actAs: [partyId],
			commands: [
				{
					ExerciseCommand: {
						templateId: this.transferInstructionInterfaceTemplateId,
						contractId,
						choice: "TransferInstruction_Withdraw",
						choiceArgument: {
							extraArgs: withdrawContext.extraArgs,
						},
					},
				},
			],
			disclosedContracts: withdrawContext.disclosedContracts,
			synchronizerId: this.config.synchronizerId,
		};
	}

	/**
	 * Peer-to-peer USDCx (or other CIP-56 instrument) transfer via TransferFactory_Transfer.
	 * Pass the same requestedAt/executeBefore used for `fetchTransferFactory`.
	 */
	createTransfer({
		partyId,
		receiver,
		amount,
		inputHoldingCids,
		transferFactory,
		requestedAt = new Date().toISOString(),
		executeBefore = defaultExecuteBefore(),
		reason,
	}: CreateTransferParams): CantonCommandBatch {
		if (!inputHoldingCids.length) {
			throw new Error("At least one holding CID is required for a transfer");
		}
		if (!transferFactory.factoryId) {
			throw new Error("Transfer factory id is required");
		}

		const metaValues: Record<string, unknown> = {};
		if (reason?.trim()) {
			metaValues["splice.lfdecentralizedtrust.org/reason"] = reason.trim();
		}

		return {
			commandId: commandId("create-transfer"),
			actAs: [partyId],
			commands: [
				{
					ExerciseCommand: {
						templateId: this.transferFactoryInterfaceTemplateId,
						contractId: transferFactory.factoryId,
						choice: "TransferFactory_Transfer",
						choiceArgument: {
							expectedAdmin: this.config.instrumentAdmin,
							transfer: {
								sender: partyId,
								receiver,
								amount,
								instrumentId: {
									admin: this.config.instrumentAdmin,
									id: this.config.instrumentId,
								},
								lock: null,
								requestedAt,
								executeBefore,
								inputHoldingCids,
								meta: { values: metaValues },
							},
							extraArgs: transferFactory.transferExtraArgs,
						},
					},
				},
			],
			disclosedContracts: transferFactory.disclosedContracts,
			synchronizerId: this.config.synchronizerId,
		};
	}

	createBridgeUserAgreementRequest({ partyId }: { partyId: string }): CantonCommandBatch {
		const bridge = this.config.bridge;
		if (!bridge) {
			throw new Error("Bridge config is required for bridge onboarding commands");
		}

		return {
			commandId: commandId("create-bridge-user-agreement-request"),
			actAs: [partyId],
			commands: [
				{
					CreateCommand: {
						templateId:
							bridge.userAgreementRequestTemplate ||
							DEFAULT_BRIDGE_USER_AGREEMENT_REQUEST_TEMPLATE,
						createArguments: {
							crossChainRepresentative: bridge.crossChainRepresentative,
							operator: bridge.operatorPartyId,
							bridgeOperator: bridge.bridgeOperatorPartyId,
							user: partyId,
							instrumentId: {
								admin: this.config.instrumentAdmin,
								id: this.config.instrumentId,
							},
							preApproval: true,
						},
					},
				},
			],
		};
	}
}
