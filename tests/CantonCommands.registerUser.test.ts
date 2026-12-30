import { expect, test } from "bun:test";
import { ValidationError } from "../src/core/errors";
import { CantonCommands } from "../src/modules/canton/commands";
import type {
	CantonGatewayClient,
	CantonGatewayContractsResponse,
	GetContractsParams,
} from "../src/modules/canton/gateway";
import type { CantonConfig } from "../src/modules/canton/types";

const PLATFORM = "ekiden-platform::1220aa";
const PARTY = "ekiden-alice::1220bb";

const config = {
	packageId: "pkg",
	packageName: "#ekiden-daml-contracts",
	userContractCid: "user-cid",
	userContractEventBlob: "blob",
	synchronizerId: "sync",
	adminPartyId: PLATFORM,
	instrumentAdmin: "admin",
	instrumentId: "USDCx",
	utilityRegistryBaseUrl: "https://registry.invalid",
	quoteAssetOperator: "operator",
	transferPreapprovalTemplateId: "#pkg:Preapproval:Preapproval",
} as CantonConfig;

const ekidenUser = (user: string, platform: string) => ({
	createdEvent: {
		contractId: `cid-${user}`,
		templateId: "#ekiden-daml-contracts:User:EkidenUser",
		createArgument: { user, platform, rootUserAddrHex: "00", displayName: "x", nextSubId: "2" },
		createdEventBlob: "",
	},
});

const gatewayWith = (contracts: ReturnType<typeof ekidenUser>[]) => {
	const calls: GetContractsParams[] = [];
	const gateway = {
		getContracts: async (
			params: GetContractsParams
		): Promise<CantonGatewayContractsResponse> => {
			calls.push(params);
			return { contracts };
		},
	} as unknown as CantonGatewayClient;
	return { gateway, calls };
};

test("registerUser refuses a party that is already registered with this platform", async () => {
	const { gateway, calls } = gatewayWith([ekidenUser(PARTY, PLATFORM)]);
	const commands = new CantonCommands(config, undefined, gateway);

	await expect(commands.registerUser({ partyId: PARTY })).rejects.toBeInstanceOf(ValidationError);
	expect(calls).toEqual([
		{ partyId: PARTY, templateId: "#ekiden-daml-contracts:User:EkidenUser" },
	]);
});

test("an EkidenUser with another platform or for another party does not block registration", async () => {
	const { gateway } = gatewayWith([
		ekidenUser(PARTY, "someone-else::1220cc"),
		ekidenUser("ekiden-bob::1220dd", PLATFORM),
	]);
	const commands = new CantonCommands(config, undefined, gateway);

	const batch = await commands.registerUser({ partyId: PARTY });
	expect(batch.commands[0]?.ExerciseCommand?.choice).toBe("CreateEkidenUser");
});

test("the registration command id is the same for every submission of a party", async () => {
	const { gateway } = gatewayWith([]);
	const commands = new CantonCommands(config, undefined, gateway);

	const first = await commands.registerUser({ partyId: PARTY });
	const second = await commands.registerUser({ partyId: PARTY });
	expect(first.commandId).toBe(`create-ekiden-user-${PARTY}`);
	expect(second.commandId).toBe(first.commandId);
});
