#!/bin/sh
# Deploys Askpot. Usage: sh scripts/deploy.sh <local|bsc_testnet>
set -e
NETWORK=${1:-local}
cd "$(dirname "$0")/.."
if [ -f .env ]; then set -a; . ./.env; set +a; fi

case "$NETWORK" in
  local)
    # Public Anvil test keys, local chain only: #0 deploys, #9 is the mock attestor.
    DEPLOYER_PRIVATE_KEY=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
    ATTESTOR=0xa0Ee7A142d267C1f36714E4a8F75612F20a79720
    PRIMUS_VERIFIER=
    HANDLE_REGISTRY=dev
    PROOF_WINDOW=${LOCAL_PROOF_WINDOW:-600} ;;
  bsc_testnet)
    # HandleSeal's verifier copy, which trusts the attestor of the Primus JS SDK 0.3.15.
    PRIMUS_VERIFIER=${PRIMUS_VERIFIER:-0x980201a11a460bE5213d75b708200C9A79BEf35B}
    ;;
  *) echo "Unknown network: $NETWORK (use local or bsc_testnet)"; exit 1 ;;
esac

if [ -z "$DEPLOYER_PRIVATE_KEY" ]; then
  echo "DEPLOYER_PRIVATE_KEY is empty. Add it to .env first."
  exit 1
fi

export DEPLOYER_PRIVATE_KEY PRIMUS_VERIFIER ATTESTOR HANDLE_REGISTRY PROOF_WINDOW
exec sh scripts/forge.sh script script/Deploy.s.sol --rpc-url "$NETWORK" --broadcast
