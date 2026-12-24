import { afterEach, expect, test, vi } from "bun:test";
import { CantonCommands } from "../src/modules/canton/commands";
import type { CantonGatewayClient } from "../src/modules/canton/gateway";
import { CantonRegistryClient } from "../src/modules/canton/registry";
import type { CantonConfig } from "../src/modules/canton/types";

const USER = "alice::1220aa";
const config = {
	packageId: "pkg",
	packageName: "#ekiden",
	userContractCid: "00user",
	userContractEventBlob: "u",
	synchronizerId: "sync::1",
	instrumentAdmin: "usdcx-admin::1220",
	instrumentId: "USDCx",
	utilityRegistryBaseUrl:
		"https://registry.test/api/token-standard/v0/registrars/usdcx-admin%3A%3A1220",
} as CantonConfig;

const rejectContext = {
	extraArgs: { context: { values: { lock: "00lock" } }, meta: { values: {} } },
	disclosedContracts: [
		{
			templateId: "reg:Rules",
			contractId: "00rules",
			createdEventBlob: "r",
			synchronizerId: "sync::1",
		},
	],
};

afterEach(() => {
	vi.restoreAllMocks();
});

test("cancelPendingWithdrawal exercises CancelPendingWithdrawal with the reject context", () => {
	const batch = new CantonCommands(config).cancelPendingWithdrawal({
		partyId: USER,
		pendingWithdrawalCid: "00record",
		fundingVaultCid: "00vault",
		rejectContext,
	});

	const [command] = batch.commands;
	expect("ExerciseCommand" in command && command.ExerciseCommand).toMatchObject({
		contractId: "00user",
		choice: "CancelPendingWithdrawal",
		choiceArgument: {
			user: USER,
			pendingWithdrawal: "00record",
			fundingVault: "00vault",
			extraArgs: rejectContext.extraArgs,
		},
	});
	expect(batch.disclosedContracts?.map((contract) => contract.contractId)).toEqual([
		"00user",
		"00rules",
	]);
});

test("fetchTransferInstructionChoiceContext asks the instrument admin's registrar", async () => {
	const fetchMock = vi
		.spyOn(globalThis, "fetch")
		.mockResolvedValue(
			new Response(
				JSON.stringify({ choiceContextData: { values: { a: 1 } }, disclosedContracts: [] })
			)
		);

	const context = await new CantonRegistryClient(config).fetchTransferInstructionChoiceContext(
		"ember-gold::1220",
		"00instruction",
		"accept"
	);

	expect(String(fetchMock.mock.calls[0][0])).toBe(
		"https://registry.test/api/token-standard/v0/registrars/ember-gold%3A%3A1220/registry/transfer-instruction/v1/00instruction/choice-contexts/accept"
	);
	expect(context.extraArgs.context.values).toEqual({ a: 1 });
});

test("acceptTransferInstruction exercises TransferInstruction_Accept", () => {
	const batch = new CantonCommands(config).acceptTransferInstruction({
		partyId: USER,
		contractId: "00instruction",
		acceptContext: rejectContext,
	});

	const [command] = batch.commands;
	expect("ExerciseCommand" in command && command.ExerciseCommand.choice).toBe(
		"TransferInstruction_Accept"
	);
});

const EXAU = { admin: "ember-gold::1220ad", id: "eXAU" };

const feeConfig = (contractId: string, instrumentId: unknown) => ({
	synchronizerId: "sync::1",
	createdEvent: {
		contractId,
		templateId: "pkg:FundingFee:FundingTransferFeeConfig",
		createdEventBlob: `blob-${contractId}`,
		createArgument: {
			platform: "platform::1220",
			bank: "bank::1220",
			feeReceiver: "fees::1220",
			depositFeeCents: 100,
			withdrawFeeCents: 50,
			instrumentId,
		},
	},
});

const gateway = {
	getContracts: async () => ({
		contracts: [feeConfig("00quotecfg", null), feeConfig("00goldcfg", EXAU)],
	}),
} as unknown as CantonGatewayClient;

const withdrawParams = {
	partyId: USER,
	amount: "40",
	fundingVaultCid: "00vault",
	bankHoldings: [
		{
			contractId: "00bankholding",
			amount: "50",
			createdEventBlob: "h",
			templateId: "reg:Holding",
			provider: "",
		},
	],
	transferFactory: {
		factoryId: "00factory",
		transferKind: "offer" as const,
		transferExtraArgs: { context: { values: {} }, meta: { values: {} } },
		disclosedContracts: [],
	},
};

const withdrawCommands = () =>
	new CantonCommands(
		{ ...config, gatewayBaseUrl: "https://gateway.test" } as CantonConfig,
		undefined,
		gateway
	);

test("withdrawFromFunding with allowPending attaches the asset's own fee config", async () => {
	const batch = await withdrawCommands().withdrawFromFunding({
		...withdrawParams,
		instrumentId: EXAU,
		allowPending: true,
	});

	const [command] = batch.commands;
	expect("ExerciseCommand" in command && command.ExerciseCommand.choiceArgument).toMatchObject({
		fundingFeeConfigCid: "00goldcfg",
		allowPending: true,
	});
	expect(batch.disclosedContracts?.map((contract) => contract.contractId)).toContain("00goldcfg");
});

test("withdrawFromFunding refuses allowPending on the quote", async () => {
	expect(
		withdrawCommands().withdrawFromFunding({ ...withdrawParams, allowPending: true })
	).rejects.toThrow("allowPending is for non-quote assets");
});

test("withdrawFromFunding refuses allowPending on the quote's own id", async () => {
	expect(
		withdrawCommands().withdrawFromFunding({
			...withdrawParams,
			instrumentId: { admin: config.instrumentAdmin, id: config.instrumentId },
			allowPending: true,
		})
	).rejects.toThrow("allowPending is for non-quote assets");
});

test("withdrawFromFunding keeps the quote's fee config by default", async () => {
	const batch = await withdrawCommands().withdrawFromFunding({
		...withdrawParams,
		transferFactory: { ...withdrawParams.transferFactory, transferKind: "direct" },
	});

	const [command] = batch.commands;
	const args = "ExerciseCommand" in command ? command.ExerciseCommand.choiceArgument : {};
	expect(args.fundingFeeConfigCid).toBe("00quotecfg");
	expect("allowPending" in args).toBe(false);
});
