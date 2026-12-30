import { ValidationError } from "@/core/errors";
import { readPartyLike } from "./contracts";
import { readCreateArgument, resolveEcosystemRewardsHook } from "./ecosystemRewards";
import { resolveFundingFeeConfig } from "./fundingFee";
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
	 * Current flat deposit/withdraw fees for UI display.
	 * Same source as command builders (`FundingTransferFeeConfig` on gateway ACS).
	 */
	async getFundingFees(): Promise<FundingFees> {
		const config = await this.resolveFundingFeeConfig();
		return {
			depositFee: config.depositFee,
			withdrawFee: config.withdrawFee,
			depositFeeCents: config.depositFeeCents,
			withdrawFeeCents: config.withdrawFeeCents,
		};
	}

	/**
	 * Resolve live funding deposit/withdraw fee config from gateway ACS.
	 * Use `depositFee` / `withdrawFee` when sizing CIP-56 transfer amounts and holdings.
	 */
	async resolveFundingFeeConfig(): Promise<FundingTransferFeeConfig> {
		const { config } = await resolveFundingFeeConfig({
			config: this.config,
			gateway: this.gateway,
		});
		return config;
	}

	private async attachFundingFeeConfig(): Promise<{
		fundingFeeConfigCid: string;
		feeConfig: FundingTransferFeeConfig;
		disclosedContracts: CantonDisclosedContract[];
	}> {
		const { config, disclosedContracts } = await resolveFundingFeeConfig({
			config: this.config,
			gateway: this.gateway,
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

	/**
	 * `CreateEkidenUser` has no on-ledger uniqueness (Daml has no contract keys), and a second
	 * registration creates a second Funding and Cross vault at the same derived addresses. Each
	 * counts transfer request ids from 0, so the user's transfers collide and get stuck. This
	 * refuses a party that already has an `EkidenUser` with this platform, and keys the command
	 * id on the party so the participant deduplicates a resubmission that races the check.
	 */
	async registerUser({
		partyId,
		displayName = "Ekiden User",
	}: RegisterUserParams): Promise<CantonCommandBatch> {
		if (await this.isRegistered(partyId)) {
			throw new ValidationError(`Party ${partyId} is already registered`, "partyId");
		}
		const rewards = await this.attachEcosystemRewards("RewardAction_CreateUser");
		const batch = this.exerciseUserChoice(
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
		return { ...batch, commandId: `create-ekiden-user-${partyId}` };
	}

	/** Whether `partyId` already has an `EkidenUser` with this platform. Needs the gateway. */
	async isRegistered(partyId: string): Promise<boolean> {
		if (!this.gateway) return false;
		const { contracts } = await this.gateway.getContracts({
			partyId,
			templateId: this.ekidenUserTemplateId,
		});
		return contracts.some((contract) => {
			const fields = readCreateArgument(contract.createdEvent.createArgument);
			return (
				readPartyLike(fields.user) === partyId &&
				readPartyLike(fields.platform) === this.config.adminPartyId
			);
		});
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
	}: WithdrawFromFundingParams): Promise<CantonCommandBatch> {
		if (!bankHoldings.length) {
			throw new Error("No bank holdings provided for withdrawal");
		}
		if (transferFactory.transferKind !== "direct") {
			throw new Error(
				"Direct transfer is required for withdrawal; enable transfer preapproval first"
			);
		}

		const [rewards, fee] = await Promise.all([
			this.attachEcosystemRewards("RewardAction_WithdrawFromFunding"),
			this.attachFundingFeeConfig(),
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

	createPreapproveTransfers({ partyId }: { partyId: string }): CantonCommandBatch {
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
							instrumentAdmin: this.config.instrumentAdmin,
							instrumentAllowances: [{ id: this.config.instrumentId }],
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
