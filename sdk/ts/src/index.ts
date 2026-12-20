// @voidwirexyz/msg-sdk: TypeScript client for Voidwire Msg (spec/voidwire-msg-spec.md, Draft v0.5).

export { VoidwireMsgClient, NoGatewayUrlError, SessionExpiredError, BundleTooLargeError, GatewayProofError } from './client.ts';
export type { VoidwireMsgClientOptions, SendInput, SendResult, SubscribeHandlers, WalrusItem } from './client.ts';
export { walrusItems } from './client.ts';

export {
  keypairWallet,
  createSessionDelegation,
  createSealSessionDelegation,
  sealAuthorityFromExport,
  delegationText,
  sealSessionMessage,
  verifyEnvelopeAuth,
  verifyRequestAuth,
  checkDelegation,
  delegationMessage,
  buildRequestAuth,
  walletSchemeOf,
  checkWalletScheme,
  assertSendableSession,
  sessionWalletSignature,
  UnsupportedWalletError,
} from './auth.ts';
export type { WalletSigner, SessionAuthority, SealSessionExport, AuthCheck, RequestAuthCheck, VerifyAuthOptions } from './auth.ts';
export { holdsZkLogin, zkLoginMaxEpoch, zkLoginSessionEndMs, suiGraphQLHistory, SUI_GRAPHQL_URLS } from './zklogin.ts';
export type { SuiHistory } from './zklogin.ts';

export type { QuiltMessage, MessageBody, MessageChecks, AttachmentInfo, SealMeta, MessagePlace, ThreadEntryValue } from './read.ts';
export { readMessageRecord, readThreadEntry, shortAddress } from './read.ts';

export { Outbox } from './outbox.ts';
export type { OutboxEntry, OutboxState, OutboxEvent } from './outbox.ts';

export { GatewayHttp, GatewayError, GatewayUnreachableError } from './gateway/http.ts';
export type { GatewayInfo, HistoryQuery, ThreadPage, ThreadPageItem, MessageStatus, SlotJson, SubmitResult } from './gateway/http.ts';
export { GatewayStream } from './gateway/stream.ts';
export type { StreamState, MessageFrame, SealedFrame, ThreadFrame } from './gateway/stream.ts';

export { NoAccessError, attachedOus, homeGateway, latestKeyVersion, memberAt } from './threads/types.ts';
export type {
  ThreadInfo,
  ThreadBackend,
  ThreadSource,
  KeyProvider,
  ThreadAdmin,
  Membership,
  MemberPeriod,
  CreateThreadInput,
  GatewayTerm,
  OuAttachment,
  OuCheck,
  ListedMember,
  OuStakeRoute,
  OuStakeStanding,
  SenderCheck,
  SenderCheckInput,
  SendPlan,
} from './threads/types.ts';
export { DevThreadRegistry, memoryStore } from './threads/dev.ts';
export type { KeyValueStore } from './threads/dev.ts';
export {
  suiThreads,
  keypairExecutor,
  fromDeployment,
  deriveThreadId,
  ouThreadNonce,
  sealIdentity,
  TESTNET_SEAL_SERVERS,
  TESTNET_SEAL_THRESHOLD,
  MOVE,
  ThreadAbort,
  MAX_THREAD_OUS,
  ARMATURE,
  MoveAbortError,
  BadKeyError,
  BelowProposerWeightError,
  ThreadLayout,
  ThreadShellLayout,
  ThreadV1Layout,
  MemberInfoLayout,
  KeyVersionLayout,
  KeyVersionLayoutV5,
  parseKeyVersion,
} from './threads/sui.ts';
export type { SuiThreadsOptions, TxExecutor, Deployment, SealServerConfig } from './threads/sui.ts';
export {
  OU_STAKE_SCOPE,
  EXT_VIA,
  HOP_DELEGATE,
  MAX_KEY_AGE_EPOCHS,
  STALE_GRACE_MS,
  OuStakeScopeLayout,
  ScopedThreadKeyLayout,
  HopLayout,
  ouStakeScopeData,
  parseOuStakeScope,
  ouStakeThreshold,
  deriveOuStakeThreadId,
  totalStakeId,
  delegateId,
  canonType,
  viaDelegate,
  viaOf,
  UnsupportedViaError,
  powerAt,
  historyCovers,
  gteBps,
  keyStaleness,
  inStaleGrace,
  DelegateLayout,
  TotalStakeLayout,
  BindingLayout,
  OuHeadLayout,
  parseStakedOu,
  parseDelegate,
  parseTotalStake,
} from './threads/ou-stake.ts';
export type { StakingIds, Checkpoint, KeyStamp, Stale, GraceClock, StakedOu, StakeObject } from './threads/ou-stake.ts';

export type { FileInput } from './attachments.ts';
export { prepareAttachments, decryptAttachment, AttachmentIntegrityError } from './attachments.ts';
export { parsePosition, formatPosition, comparePositions, findGaps } from './position.ts';
export type { Position } from './position.ts';
export { tag, buildBloom, bloomMayContain } from './filter.ts';
export type { ZstdCodec } from './zstd.ts';
export { fzstdCodec, nodeZstdCodec } from './zstd.ts';

// Protocol building blocks, for tools, tests and other implementations.
export * as bcs from './bcs.ts';
export * as names from './names.ts';
export { encodeRecord, decodeRecord, decodeMessageRecord, decodeStoredMessage, encodePack, decodePack, messageAt, packMessages, packName, chunkName, META_PATCH, dirPatchName, MIN_PACK_BYTES } from './record.ts';
export type { Slot } from './record.ts';
export { sealEnvelope, parseEnvelope, parseEnvelopePrefix, openEnvelope, envelopeVersion, envelopeDigest, newMsgId, MAX_CONTENT_BYTES, ContentTooLargeError } from './envelope.ts';
export { encodeTextContent, encodeContent, decodeContent, decodeText } from './content.ts';
export { blake2b256, domain } from './hash.ts';
export { toB64url, fromB64url, toHex, fromHex, normalizeId } from './bytes.ts';
export { signUrlProof, verifyUrlProof, urlProofDigest, canonicalGatewayUrl, isUnanchored, URL_PROOF_MAX_AGE_MS, type UrlProofJson, type UrlProofCheck } from './gateway/proof.ts';
export { readAnnouncements, decodeQuiltSealed, blobIdFromU256, QuiltSealedLayout, type Announcement } from './announcements.ts';
