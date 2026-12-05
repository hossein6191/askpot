// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @notice Local development and tests only: a handle registry anyone can write to.
///         On BNB testnet Askpot reads HandleSeal instead, where a handle needs a zkTLS proof.
contract DevHandleRegistry {
    mapping(address => string) public handleOf;

    function setHandle(address wallet, string calldata handle) external {
        handleOf[wallet] = handle;
    }
}
