// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IPrimusZKTLS, Attestation} from "@primuslabs/zktls-contracts/src/IPrimusZKTLS.sol";

/// @notice Anything that maps a wallet to a proven X handle, such as HandleSeal.
interface IHandleRegistry {
    function handleOf(address wallet) external view returns (string memory);
}

/// @title Askpot
/// @notice Put money on a question to someone on X. The money goes to them only if they reply to
///         that exact tweet before the deadline, proven with a Primus zkTLS attestation of the reply.
///         Otherwise everyone who put money in gets it back.
///
///  - Anyone can open a pot on a question tweet for an X handle, and anyone can add to it.
///  - The person asked claims the whole pot with a zkTLS proof of their reply, from a wallet
///    that has their handle on the handle registry (HandleSeal).
///  - After the deadline (plus the proof window) without a claim, each backer can take back
///    what they put in.
contract Askpot {
    // ---------------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------------

    enum Status {
        Open,
        Answered
    }

    /// @notice Where an answer proof must come from: the request URL and the three template fields.
    struct Source {
        string urlPrefix; // the request URL must start with this
        string urlMarker; // and contain this (empty = no check)
        string authorKey; // screen name of the reply's author
        string authorPath;
        string replyToKey; // id of the tweet it replies to
        string replyToPath;
        string tweetIdKey; // id of the reply itself (its creation time is inside the id)
        string tweetIdPath;
    }

    struct Ask {
        address asker; // who opened the pot
        string handle; // the X handle being asked
        uint64 questionId; // the tweet that must get a reply
        uint64 createdAt;
        uint64 deadline; // the reply must be posted by then
        uint128 pot;
        uint32 backers;
        Status status;
        uint64 answerId; // the reply that won the pot
        address paidTo;
    }

    // ---------------------------------------------------------------------
    // Constants and state
    // ---------------------------------------------------------------------

    uint256 public constant DRIFT = 5 minutes; // clock difference allowed between X, the attestor and the chain
    uint256 public constant MIN_DURATION = 10 minutes;
    uint256 public constant MAX_DURATION = 30 days;
    uint256 public constant MAX_PAGE = 50;
    /// @dev X tweet ids are Snowflake ids: the creation time in ms, minus this epoch, shifted left by 22 bits.
    uint256 public constant TWITTER_EPOCH_MS = 1288834974657;

    IPrimusZKTLS public immutable primus;
    IHandleRegistry public immutable handles;
    /// @notice Time after the deadline in which an answer that was posted in time can still be proven.
    uint256 public immutable proofWindow;

    Source private _source;
    Ask[] private _asks;
    /// @notice How much each wallet put into each pot (zeroed when refunded).
    mapping(uint256 => mapping(address => uint256)) public backed;
    /// @notice Payouts that could not be pushed, to take with withdraw().
    mapping(address => uint256) public credit;

    // ---------------------------------------------------------------------
    // Events and errors
    // ---------------------------------------------------------------------

    event Asked(uint256 indexed id, address indexed asker, string handle, uint64 questionId, uint64 deadline, uint256 amount);
    event Backed(uint256 indexed id, address indexed backer, uint256 amount);
    event Answered(uint256 indexed id, address indexed to, uint64 answerId, uint256 pot);
    event Refunded(uint256 indexed id, address indexed backer, uint256 amount);
    event Paid(address indexed to, uint256 amount, bool credited);

    error BadAmount();
    error BadHandle();
    error BadQuestion();
    error BadDuration();
    error NoRegistry();
    error NotOpen();
    error Closed();
    error TooLate();
    error TooEarly();
    error NotTheHandle();
    error WrongRecipient();
    error ProofFromFuture();
    error WrongDataSource();
    error WrongDataField();
    error BadData();
    error WrongAuthor();
    error WrongTweet();
    error AnswerTooLate();
    error AnswerBeforeAsk();
    error NothingToRefund();
    error NothingToWithdraw();
    error TransferFailed();

    constructor(IPrimusZKTLS primus_, IHandleRegistry handles_, uint256 proofWindow_, Source memory source_) {
        // Without a registry anyone could prove someone else's public reply and take the pot.
        if (address(handles_) == address(0)) revert NoRegistry();
        primus = primus_;
        handles = handles_;
        proofWindow = proofWindow_;
        _source = source_;
    }

    // ---------------------------------------------------------------------
    // Asking and backing
    // ---------------------------------------------------------------------

    /// @notice Open a pot for `handle` to reply to tweet `questionId` within `duration` seconds.
    /// @dev The question must be a new tweet, not a reply, because the proof reads the second tweet of the thread.
    function ask(string calldata handle, uint64 questionId, uint64 duration) external payable returns (uint256 id) {
        if (msg.value == 0 || msg.value > type(uint128).max) revert BadAmount();
        if (!_validHandle(bytes(handle))) revert BadHandle();
        if (questionId == 0) revert BadQuestion();
        if (duration < MIN_DURATION || duration > MAX_DURATION) revert BadDuration();

        id = _asks.length;
        Ask storage a = _asks.push();
        a.asker = msg.sender;
        a.handle = handle;
        a.questionId = questionId;
        a.createdAt = uint64(block.timestamp);
        a.deadline = uint64(block.timestamp + duration);
        a.pot = uint128(msg.value);
        a.backers = 1;
        backed[id][msg.sender] = msg.value;
        emit Asked(id, msg.sender, handle, questionId, a.deadline, msg.value);
    }

    /// @notice Add to an open pot before its deadline.
    function back(uint256 id) external payable {
        Ask storage a = _get(id);
        if (msg.value == 0 || uint256(a.pot) + msg.value > type(uint128).max) revert BadAmount();
        if (a.status != Status.Open) revert NotOpen();
        if (block.timestamp >= a.deadline) revert Closed();
        if (backed[id][msg.sender] == 0) a.backers += 1;
        backed[id][msg.sender] += msg.value;
        a.pot += uint128(msg.value);
        emit Backed(id, msg.sender, msg.value);
    }

    // ---------------------------------------------------------------------
    // Claiming and refunds
    // ---------------------------------------------------------------------

    /// @notice The person asked takes the pot with a zkTLS proof of their reply to the question.
    ///         The reply must be posted between the opening of the pot and the deadline; the proof
    ///         can be made up to `proofWindow` after the deadline.
    function claim(uint256 id, Attestation calldata att) external {
        Ask storage a = _get(id);
        if (a.status != Status.Open) revert NotOpen();
        if (block.timestamp > uint256(a.deadline) + proofWindow) revert TooLate();

        // The wallet must be the one sealed to the handle that was asked.
        if (_handleKey(bytes(handles.handleOf(msg.sender))) != _handleKey(bytes(a.handle))) revert NotTheHandle();

        if (att.recipient != msg.sender) revert WrongRecipient();
        // Reverts unless an attestor the verifier trusts signed it.
        primus.verifyAttestation(att);
        if (att.timestamp / 1000 > block.timestamp + DRIFT) revert ProofFromFuture();

        Source storage s = _source;
        _checkSource(att, s);

        bytes calldata data = bytes(att.data);
        bytes calldata author = _stringField(data, s.authorKey);
        if (!_validHandle(author)) revert BadData();
        if (_handleKey(author) != _handleKey(bytes(a.handle))) revert WrongAuthor();
        if (_uintField(data, s.replyToKey) != a.questionId) revert WrongTweet();

        uint64 answerId = _uintField(data, s.tweetIdKey);
        uint256 postedAt = ((uint256(answerId) >> 22) + TWITTER_EPOCH_MS) / 1000;
        if (postedAt > a.deadline) revert AnswerTooLate();
        if (postedAt + DRIFT < a.createdAt) revert AnswerBeforeAsk();

        a.status = Status.Answered;
        a.answerId = answerId;
        a.paidTo = msg.sender;
        uint256 pot = a.pot;
        emit Answered(id, msg.sender, answerId, pot);
        _pay(msg.sender, pot);
    }

    /// @notice After the deadline and the proof window, give a backer their money back. Anyone can call it.
    function refund(uint256 id, address backer) external {
        Ask storage a = _get(id);
        if (a.status != Status.Open) revert NotOpen();
        if (block.timestamp <= uint256(a.deadline) + proofWindow) revert TooEarly();
        uint256 amount = backed[id][backer];
        if (amount == 0) revert NothingToRefund();
        backed[id][backer] = 0;
        emit Refunded(id, backer, amount);
        _pay(backer, amount);
    }

    /// @notice Withdraw payouts that could not be sent directly.
    function withdraw() external {
        uint256 amount = credit[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        credit[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    // ---------------------------------------------------------------------
    // Views
    // ---------------------------------------------------------------------

    function askCount() external view returns (uint256) {
        return _asks.length;
    }

    function getAsk(uint256 id) external view returns (Ask memory) {
        return _get(id);
    }

    /// @notice Up to `count` pots (max `MAX_PAGE`), newest first, skipping the `offset` newest.
    function recentAsks(uint256 offset, uint256 count) external view returns (uint256[] memory ids, Ask[] memory list) {
        uint256 total = _asks.length;
        if (offset >= total) return (ids, list);
        if (count > MAX_PAGE) count = MAX_PAGE;
        if (count > total - offset) count = total - offset;
        ids = new uint256[](count);
        list = new Ask[](count);
        for (uint256 i; i < count; ++i) {
            uint256 id = total - 1 - offset - i;
            ids[i] = id;
            list[i] = _asks[id];
        }
    }

    function source() external view returns (Source memory) {
        return _source;
    }

    /// @notice Creation time (seconds) of a tweet, read from its id.
    function tweetTime(uint64 tweetId) external pure returns (uint256) {
        return ((uint256(tweetId) >> 22) + TWITTER_EPOCH_MS) / 1000;
    }

    // ---------------------------------------------------------------------
    // Internals
    // ---------------------------------------------------------------------

    function _get(uint256 id) private view returns (Ask storage) {
        return _asks[id]; // reverts with a panic for unknown ids
    }

    function _checkSource(Attestation calldata att, Source storage s) private view {
        bytes calldata url = bytes(att.request.url);
        bytes memory prefix = bytes(s.urlPrefix);
        if (url.length < prefix.length || keccak256(url[:prefix.length]) != keccak256(prefix)) revert WrongDataSource();
        if (bytes(s.urlMarker).length != 0 && _indexOf(url, bytes(s.urlMarker)) == type(uint256).max) {
            revert WrongDataSource();
        }

        if (att.reponseResolve.length != 3) revert WrongDataField();
        bool au;
        bool re;
        bool tw;
        for (uint256 i; i < 3; ++i) {
            bytes32 k = keccak256(bytes(att.reponseResolve[i].keyName));
            bytes32 path = keccak256(bytes(att.reponseResolve[i].parsePath));
            if (k == keccak256(bytes(s.authorKey)) && path == keccak256(bytes(s.authorPath))) au = true;
            else if (k == keccak256(bytes(s.replyToKey)) && path == keccak256(bytes(s.replyToPath))) re = true;
            else if (k == keccak256(bytes(s.tweetIdKey)) && path == keccak256(bytes(s.tweetIdPath))) tw = true;
        }
        if (!(au && re && tw)) revert WrongDataField();
    }

    /// @dev Pushes tBNB, or keeps it as a credit if the receiver refuses it, so nobody can block a payout.
    function _pay(address to, uint256 amount) private {
        (bool ok,) = to.call{value: amount, gas: 50_000}("");
        if (!ok) credit[to] += amount;
        emit Paid(to, amount, !ok);
    }

    // ---------------------------------------------------------------------
    // JSON and byte helpers
    // ---------------------------------------------------------------------

    function _validHandle(bytes memory h) private pure returns (bool) {
        if (h.length == 0 || h.length > 15) return false;
        for (uint256 i; i < h.length; ++i) {
            bytes1 ch = h[i];
            if (!((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch == "_")) {
                return false;
            }
        }
        return true;
    }

    /// @dev Finds `"key"` followed by `:` and returns the start of the value.
    function _valueStart(bytes calldata d, string storage key) private pure returns (uint256 i) {
        bytes memory field = bytes(string.concat('"', key, '"'));
        i = _indexOf(d, field);
        if (i == type(uint256).max) revert BadData();
        i = _skipSpaces(d, i + field.length);
        if (i >= d.length || d[i] != ":") revert BadData();
        i = _skipSpaces(d, i + 1);
        if (i >= d.length) revert BadData();
    }

    /// @dev A plain string value without escapes.
    function _stringField(bytes calldata d, string storage key) private pure returns (bytes calldata) {
        uint256 i = _valueStart(d, key);
        if (d[i] != '"') revert BadData();
        uint256 start = ++i;
        while (i < d.length && d[i] != '"') {
            if (d[i] == "\\") revert BadData();
            ++i;
        }
        if (i >= d.length) revert BadData();
        return d[start:i];
    }

    /// @dev A non-negative integer, quoted or not: 123 or "123".
    function _uintField(bytes calldata d, string storage key) private pure returns (uint64 value) {
        uint256 i = _valueStart(d, key);
        bool quoted = d[i] == '"';
        if (quoted) ++i;
        uint256 start = i;
        uint256 v;
        while (i < d.length && d[i] >= "0" && d[i] <= "9") {
            v = v * 10 + (uint8(d[i]) - 48);
            if (v > type(uint64).max) revert BadData();
            ++i;
        }
        if (i == start) revert BadData();
        if (quoted && (i >= d.length || d[i] != '"')) revert BadData();
        value = uint64(v);
    }

    /// @dev Lowercased hash, so "Primus_Labs" and "primus_labs" are the same handle.
    function _handleKey(bytes memory handle) private pure returns (bytes32) {
        bytes memory lower = new bytes(handle.length);
        for (uint256 i; i < handle.length; ++i) {
            bytes1 ch = handle[i];
            lower[i] = (ch >= "A" && ch <= "Z") ? bytes1(uint8(ch) + 32) : ch;
        }
        return keccak256(lower);
    }

    function _skipSpaces(bytes calldata d, uint256 i) private pure returns (uint256) {
        while (i < d.length && (d[i] == " " || d[i] == "\n" || d[i] == "\r" || d[i] == "\t")) ++i;
        return i;
    }

    function _indexOf(bytes calldata haystack, bytes memory needle) private pure returns (uint256) {
        if (needle.length > haystack.length) return type(uint256).max;
        for (uint256 i; i <= haystack.length - needle.length; ++i) {
            uint256 j;
            while (j < needle.length && haystack[i + j] == needle[j]) ++j;
            if (j == needle.length) return i;
        }
        return type(uint256).max;
    }
}
