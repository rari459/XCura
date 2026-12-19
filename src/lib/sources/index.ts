export {
  CURATED_SOURCE_CATALOG,
  getCuratedSourceCatalog,
  isAllowlistedSourceUrl,
  matchCuratedSource,
  type CuratedSourceRoot,
} from "./catalog";

export {
  defaultDnsLookup,
  isPrivateOrReservedIp,
  safeFetchText,
  SsrfBlockedError,
  validateUrlForSsrf,
  type DnsAddressRecord,
  type DnsLookupFn,
  type FetchLike,
  type SafeFetchOptions,
  type SafeFetchResult,
} from "./ssrf";

export {
  extractPlainText,
  retrieveAndStoreSource,
  stripUntrustedInstructions,
  type RetrievedSourceRecord,
  type RetrieveSourceOptions,
} from "./retriever";
