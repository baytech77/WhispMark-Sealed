// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title whispmark_sealed
/// @notice Records a SHA-256 digest of a finished Whispmark PNG plus the sender
///         address on ME Network. Notes, passwords and keys are never stored.
/// @dev Deploy with the official Meta Earth JS SDK (meta-earth-js-sdk):
///      sdk.contract.deployEvmContract({ sender, abi, bytecode, constructorArgs: [] })
///      Seal with: sdk.contract.executeEvmContract({ sender, contractAddress, abi, method: "seal", args: [pngHash] })
///      Verify with: sdk.contract.queryEvmContract({ contractAddress, abi, method: "verify", args: [pngHash] })
///      Testnet RPC: same-origin /evm-rpc proxy to https://beta-hub-8545.explorer-testnet.me (chain 400). Mainnet has no EVM RPC
///      configured in the SDK, so pass evmRpcUrl/evmChainId explicitly there.
///      Compile with `--evm-version paris`: the MEC EVM rejects the PUSH0 opcode
///      emitted by the default Shanghai/Cancun targets ("invalid opcode: PUSH0").
contract whispmark_sealed {
    struct Seal {
        address sender;
        uint256 sealedAt;
        bool exists;
    }

    mapping(bytes32 => Seal) private _seals;
    event Sealed(bytes32 indexed pngHash, address indexed sender, uint256 sealedAt);

    /// @notice Record the SHA-256 hash of a finished PNG. First writer wins:
    ///         re-sealing the same hash is rejected so the original
    ///         sender attestation cannot be overwritten.
    /// @param pngHash SHA-256 digest (32 bytes) of the finished PNG file.
    function seal(bytes32 pngHash) external {
        require(pngHash != bytes32(0), "zero hash");
        require(!_seals[pngHash].exists, "already sealed");
        _seals[pngHash] = Seal({ sender: msg.sender, sealedAt: block.timestamp, exists: true });
        emit Sealed(pngHash, msg.sender, block.timestamp);
    }

    /// @notice Look up who sealed a PNG hash and when.
    function verify(bytes32 pngHash) external view returns (address sender, uint256 sealedAt, bool exists) {
        Seal storage s = _seals[pngHash];
        return (s.sender, s.sealedAt, s.exists);
    }

    /// @notice True only when the hash was sealed by `expectedSender`.
    function verifySender(bytes32 pngHash, address expectedSender) external view returns (bool) {
        Seal storage s = _seals[pngHash];
        return s.exists && s.sender == expectedSender;
    }
}
