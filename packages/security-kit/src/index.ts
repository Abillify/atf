// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * @atf/security-kit
 *
 * Shared security primitives for the ATF platform: constant-time comparison,
 * base64url, the Egress Guard (SSRF), JWT/OIDC verification with multi-issuer
 * routing and discovery caching, a GCRA rate limiter (memory + Redis), and
 * Prod_Gate rule building blocks.
 *
 * Node-only. Browser code must import `@atf/security-kit/browser`, which
 * exposes only the base64url helpers.
 */

export {
	applySecrets,
	materializeSecrets,
	resolveSecret,
	SecretConfigError,
} from "./auth/resolve-secret.ts";
export { createStaticTokenMatcher } from "./auth/static-token.ts";
export {
	createTenantAuthorization,
	type TenantAuthorization,
	type TenantTokenConfig,
	TenantTokenError,
	tenantAuthorizationFor,
} from "./auth/tenant-token.ts";
export {
	type ActorClientCredentialsConfig,
	ActorTokenProvider,
	type ClientAuthMethod,
	createTokenEndpointResolver,
	EXCHANGE_EXPIRY_MARGIN_MS,
	type ExchangedToken,
	type ExchangeLogger,
	type ExchangeResult,
	type FetchLike,
	TOKEN_TYPE_ACCESS_TOKEN,
	TOKEN_TYPE_JWT,
	type TokenEndpointResolver,
	type TokenExchangeConfig,
	TokenExchanger,
} from "./auth/token-exchange.ts";
export {
	base64UrlDecode,
	base64UrlDecodeToString,
	base64UrlEncode,
	base64UrlEncodePadded,
	base64UrlEncodeString,
} from "./base64url.ts";
export {
	CborDecodeError,
	CborEncodeError,
	type CborMap,
	type CborTagged,
	type CborValue,
	cborDecode,
	cborEncode,
	cborMap,
	cborTagged,
} from "./cbor/index.ts";
export { safeEqual, safeEqualBytes } from "./compare.ts";
export {
	COSE_ALG_EDDSA,
	type CoseSign1,
	type CoseSign1Options,
	cborDecodeSign1,
	cborEncodeSign1,
	coseSign1,
	coseSign1Verify,
	decodeProtectedHeader,
  encodeSigStructure,
	ED25519_PUB_KEY_BYTES,
	ED25519_SIG_BYTES,
	type Ed25519PublicJwk,
	ed25519RawKeyToJwk,
	exportEd25519RawPublicKey,
	importEd25519PrivateKeySeed,
	jwkToEd25519RawKey,
} from "./cose/index.ts";
export {
	type AllowlistPartition,
	type CidrRange,
	FORBIDDEN_HOST_PATTERNS,
	isAddressInCidr,
	isAlwaysForbiddenAddress,
	isForbiddenAddress,
	isHostAllowed,
	parseCidr,
	parseIPv4,
	parseIPv6,
	partitionAllowlistEntries,
} from "./egress/addresses.ts";
export {
	createEgressGuard,
	EgressError,
	type EgressGuard,
	type EgressGuardOptions,
	type GuardedRequestInit,
	type GuardedResponse,
	type HostResolver,
	type ResolvedAddress,
} from "./egress/guard.ts";
export {
	decodeIfBase64,
	parseBooleanHeader,
	readHeader,
	readListHeader,
	sanitizeHeaderValue,
} from "./headers.ts";
export {
	ClientTlsConfigError,
	type ClientTlsConnect,
	type ClientTlsOptions,
	createClientTlsInit,
	readClientTlsConnect,
} from "./http/client-tls.ts";
export {
	type InjectionSignal,
	INJECTION_SIGNALS,
	INJECTION_SIGNAL_IDS,
	matchInjectionSignals,
	normalizeForScan,
} from "./injection-signals.ts";

export {
	createDiscoveryClient,
	DEFAULT_MAX_NEGATIVE_TTL_MS,
	DEFAULT_MIN_POSITIVE_TTL_MS,
	DEFAULT_NEGATIVE_TTL_MS,
	type DiscoveryClient,
	DiscoveryError,
	type DiscoveryOptions,
	type OidcDiscoveryDocument,
	parseMaxAgeMs,
	validateJwksUri,
} from "./jwt/discovery.ts";
export {
	createJwtVerifier,
	type IssuerConfig,
	type JwtRejectionReason,
	JwtVerificationError,
	type JwtVerifier,
	type JwtVerifierOptions,
	type VerifiedJwt,
} from "./jwt/verifier.ts";
export {
	hashIdentifier,
	isSensitiveLogKey,
	LOG_REDACTED,
	pinoLogRedaction,
	redactLogFields,
	redactLogString,
	withMaskedChildBindings,
} from "./log-redact.ts";
export {
	normalizeOperationalProfile,
	OPERATIONAL_PROFILE_ENV_VAR,
	OPERATIONAL_PROFILES,
	type OperationalProfile,
	profileShadowWarning,
	type ResolvedOperationalProfile,
	resolveOperationalProfile,
	UnknownOperationalProfileError,
} from "./prod-gate/profile.ts";
export {
	type ReportOutcome,
	type ReportSink,
	reportProdGate,
} from "./prod-gate/reporter.ts";
export {
	createProdGate,
	forbidSharedSecrets,
	forbidWildcardCors,
	type ProdGate,
	type ProdGateFinding,
	requireEnabled,
	requireExplicitAuthMode,
	requirePositiveTimeout,
	requireSecretLength,
	requireTicketSecret,
} from "./prod-gate/rules.ts";
export {
	type FailMode,
	type GcraConfig,
	type GcraDecision,
	type GcraState,
	gcraCheck,
	type RateLimitBackend,
	type RateLimitResult,
} from "./rate-limit/gcra.ts";
export {
	createMemoryRateLimitBackend,
	type MemoryBackendOptions,
} from "./rate-limit/memory.ts";
export {
	createRateLimitMiddleware,
	type RateLimitMiddleware,
	type RateLimitMiddlewareOptions,
	type RateLimitRequest,
	type RateLimitResponse,
} from "./rate-limit/middleware.ts";
export {
	createLazyRedisRateLimitBackend,
	createRedisRateLimitBackend,
	GCRA_LUA,
	type LazyRedisBackendOptions,
	type LazyRedisRateLimitBackend,
	type RedisBackendOptions,
	type RedisEvalClient,
} from "./rate-limit/redis.ts";
export {
	createServerFromTlsMaterial,
	createServerWithOptionalTls,
	readServerTlsMaterial,
	type RequestListener,
	type ServerTlsConfig,
	type ServerTlsMaterial,
	TlsServerConfigError,
} from "./server/tls-server.ts";
export {
	startNodeTlsReload,
	validateServerTlsMaterial,
	watchServerTlsFiles,
	type NodeTlsReloadOptions,
	type TlsFileWatchOptions,
} from "./server/tls-reload.ts";
export {
	SpiffeMtlsServer,
	type TlsListenerHandle,
} from "./server/spiffe-server.ts";
export {
	parseAllowedSpiffeIds,
	peerMatchesSpiffeAllowlist,
	peerSpiffeIds,
	type PeerIdentitySocket,
} from "./server/spiffe.ts";
export {
	certificateThumbprintS256,
	currentPeerCertificateThumbprintS256,
	peerCertificateThumbprintS256,
	runWithPeerCertificate,
	thumbprintsMatch,
	type PeerCertificateContext,
} from "./server/peer-certificate.ts";
export {
	buildPeerPostureReport,
	createPeerPostureHandler,
	parsePeerPostureReport,
	verifyBearerToken,
	worstPeerPostureStatus,
	type BearerVerification,
	type PeerPostureCheck,
	type PeerPostureReport,
	type PostureRequestLike,
	type PostureResponseLike,
} from "./server/posture-endpoint.ts";
export {
	createLazyRedisDpopReplayCache,
	createMemoryDpopReplayCache,
	createRedisDpopReplayCache,
	currentDpopRequest,
	DEFAULT_DPOP_ALGORITHMS,
	DpopVerificationError,
	dpopAtHash,
	normalizeDpopHtu,
	runWithDpopRequest,
	verifyDpopProof,
	type DpopRejectionReason,
	type DpopReplayCache,
	type DpopReplayCacheWithClose,
	type DpopRequestContext,
	type DpopVerifiedProof,
	type DpopVerifyOptions,
	type LazyRedisDpopReplayCacheOptions,
	type RedisDpopReplayCacheOptions,
	type RedisSetNxClient,
} from "./server/dpop-verifier.ts";
export {
	OPERATOR_READ_PURPOSE,
	OperatorReadError,
	peekOperatorReadToken,
	verifyOperatorReadToken,
	type OperatorReadErrorCode,
	type OperatorReadVerifyOptions,
	type VerifiedOperatorRead,
} from "./server/operator-read.ts";
export {
	buildTimestampRequest,
	DEFAULT_TSA_MAX_RESPONSE_BYTES,
	DEFAULT_TSA_TIMEOUT_MS,
	generateTsaNonce,
	isGrantedStatus,
	parseTimestampResponse,
	requestTimestamp,
	TSA_CONTENT_TYPE_QUERY,
	TSA_CONTENT_TYPE_REPLY,
	TsaError,
	timestampHash,
	type BuildRequestOptions,
	type TsaFailureReason,
	type TsaFetch,
	type TsaTransportOptions,
} from "./tsa/client.ts";
export {
	decodePkiFailureInfo,
	MessageImprint,
	OID_CT_TSTINFO,
	OID_EKU_TIME_STAMPING,
	OID_SHA256,
	PKI_FAILURE_INFO_BITS,
	PKI_STATUS,
	PKIStatusInfo,
	type PkiStatusValue,
	TimeStampReq,
	TimeStampResp,
} from "./tsa/schema.ts";
export {
	findSignedAttr,
	integerBytesToBigInt,
	parseTimestampToken,
	signedAttrsHashBytes,
	TsaTokenError,
	type TimestampToken,
	TSTInfo,
} from "./tsa/token.ts";
export {
	pemToDer,
	verifyTsaToken,
	type TsaVerifyOptions,
	type TsaVerifyReason,
	type TsaVerifyResult,
} from "./tsa/verify.ts";
export { trimTrailingSlashes } from "./url-trim.ts";
export {
  applyScriptNonce,
  baseSecurityHeaders,
  createCspNonce,
  htmlPageSecurityHeaders,
} from "./http/security-headers.ts";
