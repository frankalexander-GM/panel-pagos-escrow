const hre = require("hardhat");

async function main() {
  const { ethers } = hre;
  const [owner, authorizer] = await ethers.getSigners();
  const nativePayment = (process.env.PAYMENT ?? "eth").toLowerCase() !== "token";

  let token = null;
  let tokenAddress = ethers.ZeroAddress;

  if (!nativePayment) {
    token = await ethers.deployContract("MockUSD");
    await token.waitForDeployment();
    tokenAddress = await token.getAddress();
  }

  const flow = await ethers.deployContract("PaymentFlow", [
    tokenAddress,
    owner.address,
    process.env.AUTHORIZER_ADDRESS ?? authorizer.address,
    3 * 24 * 60 * 60,
  ]);
  await flow.waitForDeployment();

  const flowAddress = await flow.getAddress();
  const authorizerAddress = await flow.authorizer();

  console.log(`Modo de pago:  ${nativePayment ? "ETH nativo" : "MockUSD (ERC20)"}`);
  console.log("PaymentFlow:   ", flowAddress);
  console.log("Dueño:         ", owner.address);
  console.log("Autorizador:   ", authorizerAddress);
  if (token) console.log("MockUSD:       ", tokenAddress);
  console.log(`\nAbre web/index.html?contract=${flowAddress}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
