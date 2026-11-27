const assert = require("node:assert/strict");
const hre = require("hardhat");

const { ethers, network } = hre;

const eth = (value) => ethers.parseEther(value);
const usd = (value) => ethers.parseUnits(value, 6);

async function expectRevert(promise, name) {
  try {
    await promise;
  } catch (error) {
    const actual = error.revert?.name ?? error.shortMessage ?? error.message;
    assert.ok(String(actual).includes(name), `se esperaba "${name}", se obtuvo "${actual}"`);
    return;
  }
  assert.fail(`se esperaba el revert "${name}"`);
}

async function advance(seconds) {
  await network.provider.send("evm_increaseTime", [seconds]);
  await network.provider.send("evm_mine");
}

describe("PaymentFlow con ETH", function () {
  const WINDOW = 86400;

  let flow;
  let flowAddress;
  let owner;
  let authorizer;
  let buyer;
  let beneficiary;
  let stranger;

  beforeEach(async function () {
    [owner, authorizer, buyer, beneficiary, stranger] = await ethers.getSigners();
    flow = await ethers.deployContract("PaymentFlow", [
      ethers.ZeroAddress,
      owner.address,
      authorizer.address,
      WINDOW,
    ]);
    await flow.waitForDeployment();
    flowAddress = await flow.getAddress();
  });

  async function createOrder(amount = eth("0.5")) {
    return flow.connect(buyer).createOrder(beneficiary.address, amount, "Factura 001", { value: amount });
  }

  it("registra la orden y mueve los totales", async function () {
    await createOrder();

    const order = await flow.orders(1);
    assert.equal(order.buyer, buyer.address);
    assert.equal(order.beneficiary, beneficiary.address);
    assert.equal(order.amount, eth("0.5"));
    assert.equal(order.status, 0n);
    assert.equal(await flow.totalEscrowed(), eth("0.5"));
    assert.equal(await flow.orderCount(), 1n);
    assert.equal(await flow.conceptOf(1), "Factura 001");
  });

  it("exige el importe exacto y datos válidos", async function () {
    await expectRevert(
      flow.connect(buyer).createOrder(beneficiary.address, eth("0.5"), "Factura", { value: eth("0.4") }),
      "WrongPayment",
    );
    await expectRevert(
      flow.connect(buyer).createOrder(beneficiary.address, 0, "Factura", { value: 0 }),
      "ZeroAmount",
    );
    await expectRevert(
      flow.connect(buyer).createOrder(ethers.ZeroAddress, eth("0.5"), "Factura", { value: eth("0.5") }),
      "ZeroAddress",
    );
    await expectRevert(
      flow.connect(buyer).createOrder(beneficiary.address, eth("0.5"), "", { value: eth("0.5") }),
      "InvalidConcept",
    );
  });

  it("el autorizador aprueba y el receptor cobra", async function () {
    await createOrder();
    await flow.connect(authorizer).approve(1);

    assert.equal((await flow.orders(1)).status, 1n);
    assert.equal(await flow.totalEscrowed(), 0n);
    assert.equal(await flow.totalApproved(), eth("0.5"));

    const before = await ethers.provider.getBalance(beneficiary.address);
    const receipt = await (await flow.connect(beneficiary).claim(1)).wait();
    const gas = receipt.gasUsed * receipt.gasPrice;
    const after = await ethers.provider.getBalance(beneficiary.address);

    assert.equal(after + gas - before, eth("0.5"));
    assert.equal(await ethers.provider.getBalance(flowAddress), 0n);
    assert.equal((await flow.orders(1)).status, 2n);
    assert.equal(await flow.totalPaid(), eth("0.5"));
    assert.equal(await flow.totalApproved(), 0n);
  });

  it("solo el autorizador aprueba y solo antes del plazo", async function () {
    await createOrder();
    await expectRevert(flow.connect(stranger).approve(1), "NotAuthorizer");
    await expectRevert(flow.connect(buyer).approve(1), "NotAuthorizer");

    await advance(WINDOW + 1);
    await expectRevert(flow.connect(authorizer).approve(1), "DeadlinePassed");
  });

  it("no permite aprobar dos veces ni cobrar sin aprobación", async function () {
    await createOrder();
    await expectRevert(flow.connect(beneficiary).claim(1), "WrongStatus");

    await flow.connect(authorizer).approve(1);
    await expectRevert(flow.connect(authorizer).approve(1), "WrongStatus");

    await flow.connect(beneficiary).claim(1);
    await expectRevert(flow.connect(beneficiary).claim(1), "WrongStatus");
  });

  it("solo el receptor cobra", async function () {
    await createOrder();
    await flow.connect(authorizer).approve(1);

    await expectRevert(flow.connect(stranger).claim(1), "NotBeneficiary");
    await expectRevert(flow.connect(buyer).claim(1), "NotBeneficiary");
  });

  it("rechaza con motivo y devuelve el dinero al comprador", async function () {
    await createOrder();
    await expectRevert(flow.connect(stranger).reject(1, "no"), "NotAuthorizer");

    await flow.connect(authorizer).reject(1, "Monto incorrecto");
    assert.equal((await flow.orders(1)).status, 3n);
    assert.equal(await flow.reasonOf(1), "Monto incorrecto");
    assert.equal(await flow.totalEscrowed(), 0n);

    const before = await ethers.provider.getBalance(buyer.address);
    const receipt = await (await flow.connect(buyer).refund(1)).wait();
    const gas = receipt.gasUsed * receipt.gasPrice;
    const after = await ethers.provider.getBalance(buyer.address);

    assert.equal(after + gas - before, eth("0.5"));
    assert.equal((await flow.orders(1)).status, 4n);
    assert.equal(await flow.totalRefunded(), eth("0.5"));
  });

  it("permite reembolso por vencimiento, no antes", async function () {
    await createOrder();
    await expectRevert(flow.connect(buyer).refund(1), "NotRefundable");

    await advance(WINDOW + 1);
    await flow.connect(buyer).refund(1);

    assert.equal((await flow.orders(1)).status, 4n);
    assert.equal(await flow.totalEscrowed(), 0n);
    assert.equal(await ethers.provider.getBalance(flowAddress), 0n);
  });

  it("solo el comprador puede reclamar el reembolso", async function () {
    await createOrder();
    await flow.connect(authorizer).reject(1, "No");
    await expectRevert(flow.connect(stranger).refund(1), "NotBuyer");
    await expectRevert(flow.connect(beneficiary).refund(1), "NotBuyer");
  });

  it("no devuelve una orden ya cobrada", async function () {
    await createOrder();
    await flow.connect(authorizer).approve(1);
    await flow.connect(beneficiary).claim(1);
    await expectRevert(flow.connect(buyer).refund(1), "NotRefundable");
  });

  it("la pausa frena órdenes nuevas pero no cobros", async function () {
    await createOrder();
    await flow.connect(authorizer).approve(1);
    await flow.connect(owner).setPaused(true);

    await expectRevert(
      flow.connect(buyer).createOrder(beneficiary.address, eth("0.1"), "Otra", { value: eth("0.1") }),
      "ContractPaused",
    );

    await flow.connect(beneficiary).claim(1);
    assert.equal((await flow.orders(1)).status, 2n);
  });

  it("cambia el autorizador y la ventana de aprobación", async function () {
    await expectRevert(flow.connect(stranger).setAuthorizer(stranger.address), "NotOwner");

    await flow.connect(owner).setAuthorizer(stranger.address);
    assert.equal(await flow.authorizer(), stranger.address);

    await createOrder();
    await flow.connect(stranger).approve(1);
    assert.equal((await flow.orders(1)).status, 1n);

    await expectRevert(flow.connect(owner).setApprovalWindow(3599), "InvalidWindow");
    await expectRevert(flow.connect(owner).setApprovalWindow(30 * 86400 + 1), "InvalidWindow");
    await flow.connect(owner).setApprovalWindow(3600);
    assert.equal(await flow.approvalWindow(), 3600n);
  });

  it("expone la orden completa con concepto y motivo", async function () {
    await createOrder();
    const [order, concept, reason] = await flow.orderInfo(1);

    assert.equal(order.buyer, buyer.address);
    assert.equal(concept, "Factura 001");
    assert.equal(reason, "");
    await expectRevert(flow.orderInfo(99), "UnknownOrder");
  });

  it("transfiere la propiedad en dos pasos", async function () {
    await flow.transferOwnership(stranger.address);
    assert.equal(await flow.owner(), owner.address);

    await expectRevert(flow.connect(owner).acceptOwnership(), "NotPendingOwner");
    await flow.connect(stranger).acceptOwnership();
    assert.equal(await flow.owner(), stranger.address);
  });
});

describe("PaymentFlow con token ERC20", function () {
  let token;
  let tokenAddress;
  let flow;
  let flowAddress;
  let owner;
  let authorizer;
  let buyer;
  let beneficiary;

  beforeEach(async function () {
    [owner, authorizer, buyer, beneficiary] = await ethers.getSigners();

    token = await ethers.deployContract("MockUSD");
    await token.waitForDeployment();
    tokenAddress = await token.getAddress();

    flow = await ethers.deployContract("PaymentFlow", [
      tokenAddress,
      owner.address,
      authorizer.address,
      86400,
    ]);
    await flow.waitForDeployment();
    flowAddress = await flow.getAddress();

    await token.mint(buyer.address, usd("100"));
    await token.connect(buyer).approve(flowAddress, ethers.MaxUint256);
  });

  it("cobra en token y paga al receptor", async function () {
    await flow.connect(buyer).createOrder(beneficiary.address, usd("25"), "Servicio");

    assert.equal(await token.balanceOf(flowAddress), usd("25"));
    assert.equal(await flow.totalEscrowed(), usd("25"));

    await flow.connect(authorizer).approve(1);
    await flow.connect(beneficiary).claim(1);

    assert.equal(await token.balanceOf(beneficiary.address), usd("25"));
    assert.equal(await token.balanceOf(flowAddress), 0n);
    assert.equal(await flow.totalPaid(), usd("25"));
  });

  it("rechaza ETH cuando el flujo cobra en token", async function () {
    await expectRevert(
      flow.connect(buyer).createOrder(beneficiary.address, usd("25"), "Servicio", { value: 1 }),
      "WrongPayment",
    );
  });

  it("devuelve el token si se rechaza", async function () {
    await flow.connect(buyer).createOrder(beneficiary.address, usd("10"), "Servicio");
    await flow.connect(authorizer).reject(1, "Duplicado");
    await flow.connect(buyer).refund(1);

    assert.equal(await token.balanceOf(buyer.address), usd("100"));
    assert.equal(await token.balanceOf(flowAddress), 0n);
    assert.equal(await flow.totalRefunded(), usd("10"));
  });
});
