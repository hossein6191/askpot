// ABI of contracts/src/Askpot.sol (only what the web app uses).
const ATTESTATION =
  "tuple(address recipient, tuple(string url, string header, string method, string body) request, " +
  "tuple(string keyName, string parseType, string parsePath)[] reponseResolve, string data, string attConditions, " +
  "uint64 timestamp, string additionParams, tuple(address attestorAddr, string url)[] attestors, bytes[] signatures)";

const ASK =
  "tuple(address asker, string handle, uint64 questionId, uint64 createdAt, uint64 deadline, uint128 pot, uint32 backers, " +
  "uint8 status, uint64 answerId, address paidTo)";

export const ASKPOT_ABI = [
  "function ask(string handle, uint64 questionId, uint64 duration) payable returns (uint256)",
  "function back(uint256 id) payable",
  `function claim(uint256 id, ${ATTESTATION} attestation)`,
  "function refund(uint256 id, address backer)",
  "function withdraw()",
  "function credit(address) view returns (uint256)",
  "function backed(uint256, address) view returns (uint256)",
  "function askCount() view returns (uint256)",
  `function getAsk(uint256 id) view returns (${ASK})`,
  `function recentAsks(uint256 offset, uint256 count) view returns (uint256[] ids, ${ASK}[] list)`,
  "function proofWindow() view returns (uint256)",
  "event Asked(uint256 indexed id, address indexed asker, string handle, uint64 questionId, uint64 deadline, uint256 amount)",
  "error BadAmount()",
  "error BadHandle()",
  "error BadQuestion()",
  "error BadDuration()",
  "error NotOpen()",
  "error Closed()",
  "error TooLate()",
  "error TooEarly()",
  "error NotTheHandle()",
  "error WrongRecipient()",
  "error ProofFromFuture()",
  "error WrongDataSource()",
  "error WrongDataField()",
  "error BadData()",
  "error WrongAuthor()",
  "error WrongTweet()",
  "error AnswerTooLate()",
  "error AnswerBeforeAsk()",
  "error NothingToRefund()",
  "error NothingToWithdraw()",
  "error TransferFailed()",
];

export const REGISTRY_ABI = ["function handleOf(address wallet) view returns (string)"];

/// Plain-English reasons for contract errors.
export const ERROR_TEXT = {
  BadAmount: "Enter an amount above zero",
  BadHandle: "That X handle does not look right",
  BadQuestion: "Paste the link of the question tweet",
  BadDuration: "Pick a deadline between 10 minutes and 30 days",
  NotOpen: "This pot is already closed",
  Closed: "The deadline has passed, so this pot takes no more money",
  TooLate: "Too late: the proof window after the deadline is over",
  TooEarly: "Refunds open one hour after the deadline",
  NotTheHandle: "This wallet is not sealed to the asked handle on HandleSeal",
  WrongRecipient: "The proof was made for another wallet",
  ProofFromFuture: "The proof time is ahead of the chain. Try again in a minute",
  WrongDataSource: "The proof came from an unexpected X request",
  WrongDataField: "The proof does not carry the expected fields",
  BadData: "The proof data could not be read",
  WrongAuthor: "The proven tweet was written by another account. Open your own reply in the X tab",
  WrongTweet: "The proven tweet does not reply to this question. Open your reply to it in the X tab",
  AnswerTooLate: "This reply was posted after the deadline",
  AnswerBeforeAsk: "This reply was posted before the pot opened",
  NothingToRefund: "Nothing to refund for this wallet",
  NothingToWithdraw: "Nothing to withdraw",
  TransferFailed: "The transfer failed",
};

// Copy only the fields the contract expects, in the shape ethers needs.
export function toAttestationStruct(a) {
  return {
    recipient: a.recipient,
    request: { url: a.request.url, header: a.request.header, method: a.request.method, body: a.request.body },
    reponseResolve: a.reponseResolve.map((r) => ({ keyName: r.keyName, parseType: r.parseType, parsePath: r.parsePath })),
    data: a.data,
    attConditions: a.attConditions,
    timestamp: a.timestamp,
    additionParams: a.additionParams,
    attestors: a.attestors.map((x) => ({ attestorAddr: x.attestorAddr, url: x.url })),
    signatures: a.signatures,
  };
}
