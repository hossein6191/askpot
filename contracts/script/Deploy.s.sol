// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Script, console} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {PrimusZKTLS} from "@primuslabs/zktls-contracts/src/PrimusZKTLS.sol";
import {IPrimusZKTLS, Attestor} from "@primuslabs/zktls-contracts/src/IPrimusZKTLS.sol";
import {Askpot, IHandleRegistry} from "../src/Askpot.sol";
import {DevHandleRegistry} from "../src/DevHandleRegistry.sol";

/// @notice Deploys Askpot and writes deployments/<chainId>.json for the web app.
///
/// Env:
///   DEPLOYER_PRIVATE_KEY  key that pays for the deployment
///   PRIMUS_VERIFIER       Primus verifier to use. Empty: deploy a copy that trusts ATTESTOR.
///   ATTESTOR              attestor trusted by a new verifier copy (default: the SDK 0.3.15 attestor)
///   HANDLE_REGISTRY       wallet -> X handle registry (HandleSeal). "dev": deploy a writable one (local only).
///   PROOF_WINDOW          seconds after the deadline in which an answer posted in time can still be proven (default 3600)
/// The template fields come from ../shared/source.json.
contract Deploy is Script {
    address constant SDK_ATTESTOR = 0x5Ed3176045F68617B0958a61ac1868875C98C14d;

    function run() external {
        uint256 deployerKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(deployerKey);
        address verifier = vm.envOr("PRIMUS_VERIFIER", address(0));
        address attestorAddr = vm.envOr("ATTESTOR", SDK_ATTESTOR);
        string memory registryEnv = vm.envOr("HANDLE_REGISTRY", string(""));
        uint256 window = vm.envOr("PROOF_WINDOW", uint256(1 hours));
        Askpot.Source memory source = _readSource();

        vm.startBroadcast(deployerKey);

        if (verifier == address(0)) {
            // Deploy and initialize in one transaction so nobody can initialize it first.
            PrimusZKTLS implementation = new PrimusZKTLS();
            PrimusZKTLS proxy = PrimusZKTLS(
                address(new ERC1967Proxy(address(implementation), abi.encodeCall(PrimusZKTLS.initialize, (deployer))))
            );
            proxy.setAttestor(Attestor({attestorAddr: attestorAddr, url: "https://primuslabs.xyz/"}));
            proxy.removeAttestor(deployer);
            verifier = address(proxy);
        }

        address registry;
        bool devRegistry = keccak256(bytes(registryEnv)) == keccak256("dev");
        if (devRegistry) registry = address(new DevHandleRegistry());
        else if (bytes(registryEnv).length != 0) registry = vm.parseAddress(registryEnv);

        Askpot askpot = new Askpot(IPrimusZKTLS(verifier), IHandleRegistry(registry), window, source);

        vm.stopBroadcast();

        string memory obj = "deployment";
        vm.serializeUint(obj, "chainId", block.chainid);
        vm.serializeAddress(obj, "verifier", verifier);
        vm.serializeAddress(obj, "handleRegistry", registry);
        vm.serializeBool(obj, "devRegistry", devRegistry);
        vm.serializeUint(obj, "proofWindow", window);
        vm.serializeUint(obj, "deployBlock", block.number);
        string memory json = vm.serializeAddress(obj, "askpot", address(askpot));
        string memory path = string.concat("deployments/", vm.toString(block.chainid), ".json");
        vm.writeJson(json, path);

        console.log("Askpot:", address(askpot));
        console.log("Verifier:", verifier);
        console.log("Handle registry:", registry);
    }

    function _readSource() internal view returns (Askpot.Source memory s) {
        string memory j = vm.readFile("../shared/source.json");
        s.urlPrefix = vm.parseJsonString(j, ".urlPrefix");
        s.urlMarker = vm.parseJsonString(j, ".urlMarker");
        s.authorKey = vm.parseJsonString(j, ".author.keyName");
        s.authorPath = vm.parseJsonString(j, ".author.parsePath");
        s.replyToKey = vm.parseJsonString(j, ".replyTo.keyName");
        s.replyToPath = vm.parseJsonString(j, ".replyTo.parsePath");
        s.tweetIdKey = vm.parseJsonString(j, ".tweetId.keyName");
        s.tweetIdPath = vm.parseJsonString(j, ".tweetId.parsePath");
    }
}
