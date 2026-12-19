export interface CuratedSourceRoot {
  id: string;
  name: string;
  publisher: string;
  baseUrl: string;
  hostname: string;
  pathPrefix: string;
  categories: readonly ("cs_fundamentals" | "cs_applied" | "discovery")[];
  licenseNote: string;
}

/**
 * Curated starter source catalog from docs/PIPELINE.md.
 * These are candidate allowlisted roots; specific pages must still be verified before citation.
 */
export const CURATED_SOURCE_CATALOG: readonly CuratedSourceRoot[] = [
  {
    id: "ostep",
    name: "Operating Systems: Three Easy Pieces",
    publisher: "University of Wisconsin-Madison",
    baseUrl: "https://pages.cs.wisc.edu/~remzi/OSTEP/",
    hostname: "pages.cs.wisc.edu",
    pathPrefix: "/~remzi/OSTEP/",
    categories: ["cs_fundamentals", "cs_applied"],
    licenseNote: "Reference excerpt only; link to authoritative chapter",
  },
  {
    id: "linux_docs",
    name: "Linux Kernel Documentation",
    publisher: "kernel.org",
    baseUrl: "https://docs.kernel.org/",
    hostname: "docs.kernel.org",
    pathPrefix: "/",
    categories: ["cs_fundamentals", "cs_applied"],
    licenseNote: "GPL-2.0 documentation; cite exact page and section",
  },
  {
    id: "man7",
    name: "Linux man-pages",
    publisher: "man7.org",
    baseUrl: "https://man7.org/linux/man-pages/",
    hostname: "man7.org",
    pathPrefix: "/linux/man-pages/",
    categories: ["cs_fundamentals", "cs_applied"],
    licenseNote: "Linux man-pages project; cite exact manual section",
  },
  {
    id: "rfc",
    name: "IETF RFC Editor",
    publisher: "IETF",
    baseUrl: "https://www.rfc-editor.org/",
    hostname: "www.rfc-editor.org",
    pathPrefix: "/",
    categories: ["cs_fundamentals", "cs_applied"],
    licenseNote: "IETF RFC public specification",
  },
  {
    id: "mit_systems",
    name: "MIT PDOS Systems",
    publisher: "MIT CSAIL",
    baseUrl: "https://pdos.csail.mit.edu/",
    hostname: "pdos.csail.mit.edu",
    pathPrefix: "/",
    categories: ["cs_fundamentals", "cs_applied"],
    licenseNote: "Academic course & paper material; minimal citation excerpt",
  },
  {
    id: "cppreference",
    name: "cppreference",
    publisher: "cppreference.com",
    baseUrl: "https://en.cppreference.com/",
    hostname: "en.cppreference.com",
    pathPrefix: "/",
    categories: ["cs_fundamentals", "cs_applied"],
    licenseNote: "CC BY-SA 3.0 / GFDL",
  },
  {
    id: "google_sre",
    name: "Google SRE Books",
    publisher: "Google",
    baseUrl: "https://sre.google/books/",
    hostname: "sre.google",
    pathPrefix: "/books/",
    categories: ["cs_applied"],
    licenseNote: "CC BY-NC-ND 4.0; minimal factual attribution only",
  },
  {
    id: "aws_builders",
    name: "Amazon Builders' Library",
    publisher: "AWS",
    baseUrl: "https://aws.amazon.com/builders-library/",
    hostname: "aws.amazon.com",
    pathPrefix: "/builders-library/",
    categories: ["cs_applied"],
    licenseNote: "Reference citation only; minimal excerpt",
  },
  {
    id: "cmu_db",
    name: "CMU 15-445 Database Systems",
    publisher: "Carnegie Mellon University",
    baseUrl: "https://15445.courses.cs.cmu.edu/",
    hostname: "15445.courses.cs.cmu.edu",
    pathPrefix: "/",
    categories: ["cs_fundamentals", "cs_applied"],
    licenseNote: "Academic course material; minimal excerpt",
  },
  {
    id: "arxiv",
    name: "arXiv",
    publisher: "Cornell University / arXiv",
    baseUrl: "https://arxiv.org/",
    hostname: "arxiv.org",
    pathPrefix: "/",
    categories: ["cs_fundamentals", "cs_applied", "discovery"],
    licenseNote: "Preprint; check per-paper license and mark evidence_status=preprint",
  },
  {
    id: "nasa_science",
    name: "NASA Science",
    publisher: "NASA",
    baseUrl: "https://science.nasa.gov/",
    hostname: "science.nasa.gov",
    pathPrefix: "/",
    categories: ["discovery"],
    licenseNote: "US Government public domain unless third-party noted",
  },
  {
    id: "crossref",
    name: "Crossref",
    publisher: "Crossref",
    baseUrl: "https://www.crossref.org/",
    hostname: "www.crossref.org",
    pathPrefix: "/",
    categories: ["discovery"],
    licenseNote: "Bibliographic metadata CC0",
  },
  {
    id: "openalex",
    name: "OpenAlex",
    publisher: "OurResearch",
    baseUrl: "https://openalex.org/",
    hostname: "openalex.org",
    pathPrefix: "/",
    categories: ["discovery"],
    licenseNote: "CC0 bibliographic index",
  },
  {
    id: "pubmed",
    name: "PubMed",
    publisher: "NIH / NLM",
    baseUrl: "https://pubmed.ncbi.nlm.nih.gov/",
    hostname: "pubmed.ncbi.nlm.nih.gov",
    pathPrefix: "/",
    categories: ["discovery"],
    licenseNote: "NIH/NLM bibliographic abstract index",
  },
  {
    id: "owid",
    name: "Our World in Data",
    publisher: "Our World in Data",
    baseUrl: "https://ourworldindata.org/",
    hostname: "ourworldindata.org",
    pathPrefix: "/",
    categories: ["discovery"],
    licenseNote: "CC BY 4.0",
  },
] as const;

export function getCuratedSourceCatalog(): readonly CuratedSourceRoot[] {
  return CURATED_SOURCE_CATALOG;
}

export function matchCuratedSource(
  rawUrl: string,
  catalog: readonly CuratedSourceRoot[] = CURATED_SOURCE_CATALOG,
): CuratedSourceRoot | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:") {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  for (const entry of catalog) {
    if (
      host === entry.hostname.toLowerCase().replace(/\.+$/, "") &&
      parsed.pathname.startsWith(entry.pathPrefix)
    ) {
      return entry;
    }
  }
  return null;
}

export function isAllowlistedSourceUrl(
  rawUrl: string,
  catalog: readonly CuratedSourceRoot[] = CURATED_SOURCE_CATALOG,
): boolean {
  return matchCuratedSource(rawUrl, catalog) !== null;
}
