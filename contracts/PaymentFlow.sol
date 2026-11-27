// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "./IERC20.sol";

/// @title PaymentFlow
/// @notice Flujo de pago en tres pasos: el comprador deposita, un autorizador aprueba y el
///         receptor cobra. Si se rechaza o vence el plazo, el comprador recupera su dinero.
///         El pago puede ser en ETH nativo (token = address(0)) o en un ERC20.
contract PaymentFlow {
    enum Status {
        Pending,
        Approved,
        Paid,
        Rejected,
        Refunded
    }

    struct Order {
        address buyer;
        address beneficiary;
        uint96 amount;
        uint64 createdAt;
        uint64 deadline;
        Status status;
    }

    IERC20 public immutable token;

    address public owner;
    address public pendingOwner;
    address public authorizer;
    bool public paused;
    uint64 public approvalWindow = 3 days;

    uint256 public orderCount;
    uint256 public totalEscrowed;
    uint256 public totalApproved;
    uint256 public totalPaid;
    uint256 public totalRefunded;

    mapping(uint256 orderId => Order) public orders;
    mapping(uint256 orderId => string) public conceptOf;
    mapping(uint256 orderId => string) public reasonOf;

    uint256 private _entered;

    error NotOwner();
    error NotPendingOwner();
    error NotAuthorizer();
    error NotBuyer();
    error NotBeneficiary();
    error ZeroAddress();
    error UnknownOrder();
    error ZeroAmount();
    error InvalidConcept();
    error InvalidReason();
    error InvalidWindow();
    error WrongStatus();
    error DeadlinePassed();
    error NotRefundable();
    error ContractPaused();
    error WrongPayment();
    error TokenMismatch();
    error TransferFailed();
    error Reentrancy();

    event OrderCreated(
        uint256 indexed orderId,
        address indexed buyer,
        address indexed beneficiary,
        uint96 amount,
        string concept,
        uint64 deadline
    );
    event OrderApproved(uint256 indexed orderId, address indexed authorizer);
    event OrderRejected(uint256 indexed orderId, address indexed authorizer, string reason);
    event OrderClaimed(uint256 indexed orderId, address indexed beneficiary, uint96 amount);
    event OrderRefunded(uint256 indexed orderId, address indexed buyer, uint96 amount);
    event AuthorizerChanged(address indexed authorizer);
    event ApprovalWindowChanged(uint64 window);
    event PausedSet(bool paused);
    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_entered == 1) revert Reentrancy();
        _entered = 1;
        _;
        _entered = 0;
    }

    constructor(address token_, address owner_, address authorizer_, uint64 approvalWindow_) {
        if (owner_ == address(0) || authorizer_ == address(0)) revert ZeroAddress();
        if (approvalWindow_ < 1 hours || approvalWindow_ > 30 days) revert InvalidWindow();
        token = IERC20(token_);
        owner = owner_;
        authorizer = authorizer_;
        approvalWindow = approvalWindow_;
        emit OwnershipTransferred(address(0), owner_);
        emit AuthorizerChanged(authorizer_);
        emit ApprovalWindowChanged(approvalWindow_);
    }

    receive() external payable {
        revert WrongPayment();
    }

    function createOrder(
        address beneficiary,
        uint96 amount,
        string calldata concept
    ) external payable nonReentrant returns (uint256 orderId) {
        if (paused) revert ContractPaused();
        if (beneficiary == address(0)) revert ZeroAddress();
        if (amount == 0) revert ZeroAmount();
        if (bytes(concept).length == 0 || bytes(concept).length > 120) revert InvalidConcept();

        if (address(token) == address(0)) {
            if (msg.value != amount) revert WrongPayment();
        } else {
            if (msg.value != 0) revert WrongPayment();
            uint256 balanceBefore = token.balanceOf(address(this));
            _safeTransferFrom(msg.sender, address(this), amount);
            if (token.balanceOf(address(this)) - balanceBefore != amount) revert TokenMismatch();
        }

        uint64 deadline = uint64(block.timestamp) + approvalWindow;
        orderId = ++orderCount;
        orders[orderId] = Order({
            buyer: msg.sender,
            beneficiary: beneficiary,
            amount: amount,
            createdAt: uint64(block.timestamp),
            deadline: deadline,
            status: Status.Pending
        });
        conceptOf[orderId] = concept;
        totalEscrowed += amount;

        emit OrderCreated(orderId, msg.sender, beneficiary, amount, concept, deadline);
    }

    function approve(uint256 orderId) external nonReentrant {
        if (msg.sender != authorizer) revert NotAuthorizer();
        Order storage order = _pending(orderId);
        if (block.timestamp > order.deadline) revert DeadlinePassed();

        order.status = Status.Approved;
        totalEscrowed -= order.amount;
        totalApproved += order.amount;

        emit OrderApproved(orderId, msg.sender);
    }

    function reject(uint256 orderId, string calldata reason) external {
        if (msg.sender != authorizer) revert NotAuthorizer();
        Order storage order = _pending(orderId);
        if (bytes(reason).length > 160) revert InvalidReason();

        order.status = Status.Rejected;
        reasonOf[orderId] = reason;
        totalEscrowed -= order.amount;

        emit OrderRejected(orderId, msg.sender, reason);
    }

    function claim(uint256 orderId) external nonReentrant {
        Order storage order = _known(orderId);
        if (msg.sender != order.beneficiary) revert NotBeneficiary();
        if (order.status != Status.Approved) revert WrongStatus();

        order.status = Status.Paid;
        totalApproved -= order.amount;
        totalPaid += order.amount;

        _safeTransfer(order.beneficiary, order.amount);
        emit OrderClaimed(orderId, order.beneficiary, order.amount);
    }

    function refund(uint256 orderId) external nonReentrant {
        Order storage order = _known(orderId);
        if (msg.sender != order.buyer) revert NotBuyer();

        bool rejected = order.status == Status.Rejected;
        bool expired = order.status == Status.Pending && block.timestamp > order.deadline;
        if (!rejected && !expired) revert NotRefundable();

        order.status = Status.Refunded;
        if (expired) totalEscrowed -= order.amount;
        totalRefunded += order.amount;

        _safeTransfer(order.buyer, order.amount);
        emit OrderRefunded(orderId, order.buyer, order.amount);
    }

    function setAuthorizer(address authorizer_) external onlyOwner {
        if (authorizer_ == address(0)) revert ZeroAddress();
        authorizer = authorizer_;
        emit AuthorizerChanged(authorizer_);
    }

    function setApprovalWindow(uint64 window) external onlyOwner {
        if (window < 1 hours || window > 30 days) revert InvalidWindow();
        approvalWindow = window;
        emit ApprovalWindowChanged(window);
    }

    function setPaused(bool paused_) external onlyOwner {
        paused = paused_;
        emit PausedSet(paused_);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        if (newOwner == address(0)) revert ZeroAddress();
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotPendingOwner();
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
    }

    function orderInfo(
        uint256 orderId
    ) external view returns (Order memory order, string memory concept, string memory reason) {
        order = orders[orderId];
        if (order.buyer == address(0)) revert UnknownOrder();
        concept = conceptOf[orderId];
        reason = reasonOf[orderId];
    }

    function _pending(uint256 orderId) private view returns (Order storage order) {
        order = _known(orderId);
        if (order.status != Status.Pending) revert WrongStatus();
    }

    function _known(uint256 orderId) private view returns (Order storage order) {
        order = orders[orderId];
        if (order.buyer == address(0)) revert UnknownOrder();
    }

    function _safeTransfer(address to, uint256 amount) private {
        if (address(token) == address(0)) {
            (bool sent, ) = payable(to).call{value: amount}("");
            if (!sent) revert TransferFailed();
            return;
        }
        (bool ok, bytes memory data) = address(token).call(abi.encodeCall(IERC20.transfer, (to, amount)));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }

    function _safeTransferFrom(address from, address to, uint256 amount) private {
        (bool ok, bytes memory data) =
            address(token).call(abi.encodeCall(IERC20.transferFrom, (from, to, amount)));
        if (!ok || (data.length != 0 && !abi.decode(data, (bool)))) revert TransferFailed();
    }
}
