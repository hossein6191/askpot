// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Test} from "forge-std/Test.sol";
import {PrimusZKTLS} from "@primuslabs/zktls-contracts/src/PrimusZKTLS.sol";
import {
    IPrimusZKTLS,
    Attestation,
    AttNetworkRequest,
    AttNetworkResponseResolve,
    Attestor
} from "@primuslabs/zktls-contracts/src/IPrimusZKTLS.sol";
import {Askpot, IHandleRegistry} from "../src/Askpot.sol";
import {DevHandleRegistry} from "../src/DevHandleRegistry.sol";

contract Refuser {
    // Rejects plain transfers, to test the credit fallback.
    function open(Askpot p, uint64 q) external payable returns (uint256) {
        return p.ask{value: msg.value}("creator_x", q, 1 days);
    }

    function withdraw(Askpot p) external {
        p.withdraw();
    }
}

contract AskpotTest is Test {
    uint256 constant ATTESTOR_KEY = 0xA77E57;
    uint256 constant WINDOW = 1 hours;
    uint256 constant EPOCH = 1288834974657;
    string constant URL = "https://x.com/i/api/graphql/abc123/TweetDetail?variables=%7B%7D";

    PrimusZKTLS verifier;
    DevHandleRegistry registry;
    Askpot pot;
    address attestor;
    address asker = makeAddr("asker");
    address fan = makeAddr("fan");
    address creator = makeAddr("creator");
    address other = makeAddr("other");
    uint64 question;

    function setUp() public {
        vm.warp(1_790_000_000);
        attestor = vm.addr(ATTESTOR_KEY);
        verifier = new PrimusZKTLS();
        verifier.initialize(attestor);
        registry = new DevHandleRegistry();
        registry.setHandle(creator, "Creator_X");
        registry.setHandle(other, "other_x");
        pot = new Askpot(IPrimusZKTLS(address(verifier)), IHandleRegistry(address(registry)), WINDOW, _source());
        vm.deal(asker, 10 ether);
        vm.deal(fan, 10 ether);
        question = _tweetId(block.timestamp - 60, 7);
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    function _source() internal pure returns (Askpot.Source memory) {
        return Askpot.Source({
            urlPrefix: "https://x.com/i/api/graphql/",
            urlMarker: "/TweetDetail?",
            authorKey: "author",
            authorPath: "$.entries[1].author",
            replyToKey: "reply_to",
            replyToPath: "$.entries[1].reply_to",
            tweetIdKey: "tweet_id",
            tweetIdPath: "$.entries[1].id"
        });
    }

    /// A Snowflake id for a tweet posted at `tSec`.
    function _tweetId(uint256 tSec, uint256 seq) internal pure returns (uint64) {
        return uint64(((tSec * 1000 - EPOCH) << 22) | seq);
    }

    function _att(address recipient, string memory data) internal view returns (Attestation memory a) {
        a.recipient = recipient;
        a.request = AttNetworkRequest({url: URL, header: "", method: "GET", body: ""});
        Askpot.Source memory s = _source();
        a.reponseResolve = new AttNetworkResponseResolve[](3);
        a.reponseResolve[0] = AttNetworkResponseResolve(s.authorKey, "", s.authorPath);
        a.reponseResolve[1] = AttNetworkResponseResolve(s.replyToKey, "", s.replyToPath);
        a.reponseResolve[2] = AttNetworkResponseResolve(s.tweetIdKey, "", s.tweetIdPath);
        a.data = data;
        a.timestamp = uint64(block.timestamp * 1000);
        a.attestors = new Attestor[](1);
        a.attestors[0] = Attestor({attestorAddr: attestor, url: "https://primuslabs.xyz"});
    }

    function _sign(Attestation memory a) internal view returns (Attestation memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ATTESTOR_KEY, verifier.encodeAttestation(a));
        a.signatures = new bytes[](1);
        a.signatures[0] = abi.encodePacked(r, s, v);
        return a;
    }

    function _proof(address who, string memory author, uint64 replyTo, uint64 answerId)
        internal
        view
        returns (Attestation memory)
    {
        string memory data = string.concat(
            '{"author":"', author, '","reply_to":"', vm.toString(replyTo), '","tweet_id":"', vm.toString(answerId), '"}'
        );
        return _sign(_att(who, data));
    }

    function _open(uint256 amount) internal returns (uint256 id) {
        vm.prank(asker);
        id = pot.ask{value: amount}("creator_x", question, 1 days);
    }

    function _answerNow() internal view returns (uint64) {
        return _tweetId(block.timestamp, 1);
    }

    // ------------------------------------------------------------------
    // Happy paths
    // ------------------------------------------------------------------

    function test_ReplyTakesThePot() public {
        uint256 id = _open(1 ether);
        vm.prank(fan);
        pot.back{value: 0.5 ether}(id);

        vm.warp(block.timestamp + 2 hours);
        uint64 answer = _answerNow();
        Attestation memory a = _proof(creator, "CREATOR_x", question, answer);
        uint256 before = creator.balance;
        vm.prank(creator);
        pot.claim(id, a);

        Askpot.Ask memory k = pot.getAsk(id);
        assertEq(uint8(k.status), uint8(Askpot.Status.Answered));
        assertEq(k.paidTo, creator);
        assertEq(k.answerId, answer);
        assertEq(k.pot, 1.5 ether);
        assertEq(k.backers, 2);
        assertEq(creator.balance - before, 1.5 ether);
        assertEq(address(pot).balance, 0);
    }

    function test_ProofAfterDeadlineForAReplyPostedInTime() public {
        uint256 id = _open(1 ether);
        uint64 answer = _tweetId(block.timestamp + 1 days - 10, 1);
        vm.warp(block.timestamp + 1 days + 50 minutes);
        Attestation memory a = _proof(creator, "creator_x", question, answer);
        vm.prank(creator);
        pot.claim(id, a);
        assertEq(pot.getAsk(id).paidTo, creator);
    }

    function test_NoReplyRefundsEachBacker() public {
        uint256 id = _open(1 ether);
        vm.prank(fan);
        pot.back{value: 0.25 ether}(id);
        vm.prank(asker);
        pot.back{value: 0.5 ether}(id);
        assertEq(pot.backed(id, asker), 1.5 ether);
        assertEq(pot.getAsk(id).backers, 2);

        vm.warp(block.timestamp + 1 days + WINDOW);
        vm.expectRevert(Askpot.TooEarly.selector);
        pot.refund(id, asker);

        vm.warp(block.timestamp + 1);
        uint256 a0 = asker.balance;
        uint256 f0 = fan.balance;
        pot.refund(id, asker); // anyone can trigger it
        pot.refund(id, fan);
        assertEq(asker.balance - a0, 1.5 ether);
        assertEq(fan.balance - f0, 0.25 ether);
        assertEq(address(pot).balance, 0);

        vm.expectRevert(Askpot.NothingToRefund.selector);
        pot.refund(id, fan);

        // Too late to claim now.
        Attestation memory late = _proof(creator, "creator_x", question, _tweetId(block.timestamp - 2 days + 100, 1));
        vm.prank(creator);
        vm.expectRevert(Askpot.TooLate.selector);
        pot.claim(id, late);
    }

    function test_RecentAsksNewestFirst() public {
        _open(1 ether);
        _open(2 ether);
        _open(3 ether);
        (uint256[] memory ids, Askpot.Ask[] memory list) = pot.recentAsks(0, 2);
        assertEq(ids.length, 2);
        assertEq(ids[0], 2);
        assertEq(list[0].pot, 3 ether);
        assertEq(ids[1], 1);
        (ids,) = pot.recentAsks(2, 10);
        assertEq(ids.length, 1);
        assertEq(ids[0], 0);
        (ids,) = pot.recentAsks(5, 10);
        assertEq(ids.length, 0);
        assertEq(pot.askCount(), 3);
    }

    function test_TweetTimeReadsTheSnowflake() public view {
        // X id 1585841080431321088 decodes to 2022-10-28 03:49:11 UTC.
        assertEq(pot.tweetTime(1585841080431321088), 1666928951);
        assertEq(pot.tweetTime(_tweetId(1_790_000_000, 99)), 1_790_000_000);
    }

    // ------------------------------------------------------------------
    // Claim checks
    // ------------------------------------------------------------------

    function test_OnlyTheSealedWalletOfTheHandleCanClaim() public {
        uint256 id = _open(1 ether);
        // `other` has a different handle, `fan` has none.
        Attestation memory a = _proof(other, "creator_x", question, _answerNow());
        vm.prank(other);
        vm.expectRevert(Askpot.NotTheHandle.selector);
        pot.claim(id, a);

        a = _proof(fan, "creator_x", question, _answerNow());
        vm.prank(fan);
        vm.expectRevert(Askpot.NotTheHandle.selector);
        pot.claim(id, a);
    }

    function test_RejectsAReplyByAnotherAccount() public {
        uint256 id = _open(1 ether);
        Attestation memory a = _proof(creator, "other_x", question, _answerNow());
        vm.prank(creator);
        vm.expectRevert(Askpot.WrongAuthor.selector);
        pot.claim(id, a);
    }

    function test_RejectsAReplyToAnotherTweet() public {
        uint256 id = _open(1 ether);
        Attestation memory a = _proof(creator, "creator_x", question + 1, _answerNow());
        vm.prank(creator);
        vm.expectRevert(Askpot.WrongTweet.selector);
        pot.claim(id, a);
    }

    function test_RejectsAReplyPostedAfterTheDeadline() public {
        uint256 id = _open(1 ether);
        vm.warp(block.timestamp + 1 days + 10 minutes);
        Attestation memory a = _proof(creator, "creator_x", question, _answerNow());
        vm.prank(creator);
        vm.expectRevert(Askpot.AnswerTooLate.selector);
        pot.claim(id, a);
    }

    function test_RejectsAReplyPostedBeforeThePotOpened() public {
        uint64 old = _tweetId(block.timestamp - 1 hours, 1);
        uint256 id = _open(1 ether);
        Attestation memory a = _proof(creator, "creator_x", question, old);
        vm.prank(creator);
        vm.expectRevert(Askpot.AnswerBeforeAsk.selector);
        pot.claim(id, a);
    }

    function test_RejectsProofMadeForAnotherWallet() public {
        uint256 id = _open(1 ether);
        Attestation memory a = _proof(other, "creator_x", question, _answerNow());
        vm.prank(creator);
        vm.expectRevert(Askpot.WrongRecipient.selector);
        pot.claim(id, a);
    }

    function test_RejectsUntrustedAttestor() public {
        uint256 id = _open(1 ether);
        Attestation memory a = _proof(creator, "creator_x", question, _answerNow());
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, verifier.encodeAttestation(a));
        a.signatures[0] = abi.encodePacked(r, s, v);
        a.attestors[0].attestorAddr = vm.addr(0xBAD);
        vm.prank(creator);
        vm.expectRevert();
        pot.claim(id, a);
    }

    function test_RejectsChangedDataAfterSigning() public {
        uint256 id = _open(1 ether);
        Attestation memory a = _proof(creator, "other_x", question, _answerNow());
        a.data = string.concat(
            '{"author":"creator_x","reply_to":"', vm.toString(question), '","tweet_id":"', vm.toString(_answerNow()), '"}'
        );
        vm.prank(creator);
        vm.expectRevert();
        pot.claim(id, a);
    }

    function test_RejectsProofFromTheFuture() public {
        uint256 id = _open(1 ether);
        Attestation memory a = _att(creator, "");
        a.data = string.concat(
            '{"author":"creator_x","reply_to":"', vm.toString(question), '","tweet_id":"', vm.toString(_answerNow()), '"}'
        );
        a.timestamp = uint64((block.timestamp + 1 hours) * 1000);
        a = _sign(a);
        vm.prank(creator);
        vm.expectRevert(Askpot.ProofFromFuture.selector);
        pot.claim(id, a);
    }

    function test_RejectsWrongRequest() public {
        uint256 id = _open(1 ether);
        Attestation memory a = _att(creator, "");
        a.data = string.concat(
            '{"author":"creator_x","reply_to":"', vm.toString(question), '","tweet_id":"', vm.toString(_answerNow()), '"}'
        );
        a.request.url = "https://x.com/i/api/graphql/abc123/UserByScreenName?variables=%7B%7D";
        a = _sign(a);
        vm.prank(creator);
        vm.expectRevert(Askpot.WrongDataSource.selector);
        pot.claim(id, a);

        a.request.url = "https://evil.example/i/api/graphql/x/TweetDetail?";
        a = _sign(a);
        vm.prank(creator);
        vm.expectRevert(Askpot.WrongDataSource.selector);
        pot.claim(id, a);
    }

    function test_RejectsWrongFields() public {
        uint256 id = _open(1 ether);
        Attestation memory a = _att(creator, "");
        a.data = string.concat(
            '{"author":"creator_x","reply_to":"', vm.toString(question), '","tweet_id":"', vm.toString(_answerNow()), '"}'
        );
        // Same key, but read from the first tweet of the thread (the question itself).
        a.reponseResolve[0].parsePath = "$.entries[0].author";
        a = _sign(a);
        vm.prank(creator);
        vm.expectRevert(Askpot.WrongDataField.selector);
        pot.claim(id, a);
    }

    function test_RejectsEscapedAuthor() public {
        uint256 id = _open(1 ether);
        Attestation memory a = _att(creator, "");
        a.data = string.concat(
            '{"author":"creator_x\\"","reply_to":"', vm.toString(question), '","tweet_id":"', vm.toString(_answerNow()), '"}'
        );
        a = _sign(a);
        vm.prank(creator);
        vm.expectRevert(Askpot.BadData.selector);
        pot.claim(id, a);
    }

    function test_CannotClaimTwice() public {
        uint256 id = _open(1 ether);
        Attestation memory a = _proof(creator, "creator_x", question, _answerNow());
        vm.prank(creator);
        pot.claim(id, a);
        vm.prank(creator);
        vm.expectRevert(Askpot.NotOpen.selector);
        pot.claim(id, a);
        vm.warp(block.timestamp + 3 days);
        vm.expectRevert(Askpot.NotOpen.selector);
        pot.refund(id, asker);
    }

    function test_OneReplyCanAnswerSeveralPotsOnTheSameQuestion() public {
        uint256 a1 = _open(1 ether);
        vm.prank(fan);
        uint256 a2 = pot.ask{value: 1 ether}("creator_x", question, 2 days);
        Attestation memory a = _proof(creator, "creator_x", question, _answerNow());
        vm.startPrank(creator);
        pot.claim(a1, a);
        pot.claim(a2, a);
        vm.stopPrank();
        assertEq(pot.getAsk(a2).paidTo, creator);
    }

    // ------------------------------------------------------------------
    // Opening and backing
    // ------------------------------------------------------------------

    function test_AskInputChecks() public {
        vm.startPrank(asker);
        vm.expectRevert(Askpot.BadAmount.selector);
        pot.ask("creator_x", question, 1 days);
        vm.expectRevert(Askpot.BadHandle.selector);
        pot.ask{value: 1}("", question, 1 days);
        vm.expectRevert(Askpot.BadHandle.selector);
        pot.ask{value: 1}("this_is_too_long_", question, 1 days);
        vm.expectRevert(Askpot.BadHandle.selector);
        pot.ask{value: 1}("bad-handle", question, 1 days);
        vm.expectRevert(Askpot.BadQuestion.selector);
        pot.ask{value: 1}("creator_x", 0, 1 days);
        vm.expectRevert(Askpot.BadDuration.selector);
        pot.ask{value: 1}("creator_x", question, 5 minutes);
        vm.expectRevert(Askpot.BadDuration.selector);
        pot.ask{value: 1}("creator_x", question, 31 days);
        vm.stopPrank();
    }

    function test_CannotBackAfterDeadlineOrAnswer() public {
        uint256 id = _open(1 ether);
        vm.prank(fan);
        vm.expectRevert(Askpot.BadAmount.selector);
        pot.back(id);

        Attestation memory a = _proof(creator, "creator_x", question, _answerNow());
        vm.prank(creator);
        pot.claim(id, a);
        vm.prank(fan);
        vm.expectRevert(Askpot.NotOpen.selector);
        pot.back{value: 1}(id);

        uint256 id2 = _open(1 ether);
        vm.warp(block.timestamp + 1 days);
        vm.prank(fan);
        vm.expectRevert(Askpot.Closed.selector);
        pot.back{value: 1}(id2);
    }

    function test_NeedsARegistry() public {
        vm.expectRevert(Askpot.NoRegistry.selector);
        new Askpot(IPrimusZKTLS(address(verifier)), IHandleRegistry(address(0)), WINDOW, _source());
    }

    // ------------------------------------------------------------------
    // Payouts
    // ------------------------------------------------------------------

    function test_RefusedRefundBecomesCredit() public {
        Refuser r = new Refuser();
        vm.deal(address(r), 1 ether);
        uint256 id = r.open{value: 1 ether}(pot, question);
        vm.warp(block.timestamp + 1 days + WINDOW + 1);
        pot.refund(id, address(r));
        assertEq(pot.credit(address(r)), 1 ether);
        vm.expectRevert(Askpot.TransferFailed.selector);
        r.withdraw(pot);
    }

    function test_CreditCanBeWithdrawn() public {
        // A contract wallet with an expensive receive() gets a credit, then withdraws it.
        ExpensiveReceiver e = new ExpensiveReceiver();
        registry.setHandle(address(e), "creator_x");
        uint256 id = _open(1 ether);
        Attestation memory a = _proof(address(e), "creator_x", question, _answerNow());
        vm.prank(address(e));
        pot.claim(id, a);
        assertEq(pot.credit(address(e)), 1 ether);
        e.withdraw(pot);
        assertEq(address(e).balance, 1 ether);
        assertEq(pot.credit(address(e)), 0);
        vm.expectRevert(Askpot.NothingToWithdraw.selector);
        e.withdraw(pot);
    }
}

contract ExpensiveReceiver {
    uint256[] private sink;

    receive() external payable {
        // Burns more than the 50k gas a push gets, but works with a full-gas withdraw.
        if (gasleft() < 100_000) {
            for (uint256 i; i < 10; ++i) sink.push(i);
        }
    }

    function withdraw(Askpot p) external {
        p.withdraw();
    }
}
