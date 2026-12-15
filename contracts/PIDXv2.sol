// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Burnable} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Burnable.sol";

/// @title PIDX v2
/// @notice Fixed-supply ERC-20. The constructor mints once to a distribution
///         address; there is no mint function, no owner, and no balance-changing
///         power after deployment. Holders may burn their own tokens.
contract PIDXv2 is ERC20, ERC20Burnable {
    uint256 public constant MAX_SUPPLY = 1_000_000_000 * 1e18;

    constructor(address distribution) ERC20("PIDX", "PIDX") {
        require(distribution != address(0), "distribution");
        _mint(distribution, MAX_SUPPLY);
    }
}
