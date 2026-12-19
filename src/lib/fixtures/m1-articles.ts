import type { CuratedPath, FixtureArticleRecord } from "@/lib/ui/types";

/**
 * Deterministic reviewed static fixtures for Milestone M1.
 * Covers all 3 categories (cs_fundamentals, cs_applied, discovery) and
 * all 11 schema visual templates so the PWA works 100% standalone without any AI provider (F09).
 */
export const M1_FIXTURE_ARTICLES: readonly FixtureArticleRecord[] = [
  {
    id: "11111111-1111-4111-8111-111111111101",
    revisionId: "rev-page-faults-v2",
    revisionNumber: 2,
    reviewStatus: "reviewed_fixture",
    publishedAt: "2026-12-18T14:00:00Z",
    revisionNotice:
      "Updated to revision 2: clarified minor vs. major page fault latency and added interactive page-table trace.",
    reasonCodes: [
      { code: "knowledge_gap", label: "Core memory gap", weight: 0.25 },
      { code: "interview_priority", label: "High interview relevance", weight: 0.2 },
    ],
    whyThisPost:
      "Selected for your Operating Systems & Memory fundamentals quota because virtual memory page faults have high interview relevance.",
    payload: {
      schema_version: 1,
      title: "Why do page faults happen—and how does the OS recover?",
      category: "cs_fundamentals",
      domain: "memory",
      primary_concept: "memory.page_tables",
      related_concepts: ["memory.virtual_memory", "memory.tlb", "os.context_switch"],
      format: "simulation",
      difficulty: 2,
      depth_level: 2,
      estimated_read_seconds: 180,
      evergreen: true,
      learning_objectives: [
        "Distinguish virtual address translation from physical frame residency",
        "Trace what the MMU and OS kernel do during a minor vs. major page fault",
      ],
      slides: [
        {
          type: "hook",
          heading: "Virtual memory is a promise, not pre-allocated RAM",
          body: "When a process allocates memory, the OS maps virtual pages lazily. Physical frames are often assigned only on first touch, triggering a page fault trap into the kernel.",
          source_ids: ["ostep-vm"],
          visual: {
            template: "memory_layout",
            parameters: {
              title: "Process virtual address space",
              regions: [
                { label: "Stack", range: "0x7fff_f000 – 0x7fff_ffff", detail: "Grows downward; guard page below", accent: "cs" },
                { label: "Mapped / Shared Libs", range: "0x7f00_0000 – 0x7f10_0000", detail: "Lazy file-backed pages", accent: "neutral" },
                { label: "Heap", range: "0x5555_6000 – 0x5558_0000", detail: "Demand-zeroed on first write", accent: "cs" },
                { label: "Text (Code)", range: "0x5555_4000 – 0x5555_5fff", detail: "Read-only executable pages", accent: "discovery" },
              ],
            },
            alt: "Stacked virtual memory layout showing Stack, Mapped libraries, Heap, and Text segments with address ranges.",
          },
        },
        {
          type: "mechanism",
          heading: "The MMU checks the TLB, then walks the page table",
          body: "On every memory access, the CPU splits the virtual address into a Virtual Page Number (VPN) and offset. A TLB miss forces a hardware page-table walk; if the present bit is 0, the CPU raises a page-fault exception.",
          source_ids: ["ostep-vm"],
          visual: {
            template: "licensed_image",
            parameters: {
              src: "/images/tlb-diagram-cc0.svg",
              caption: "Virtual address translation via TLB hit path vs. page table walk miss path.",
              license: "CC0-1.0 (xcura local diagram asset)",
            },
            alt: "Diagram showing Virtual Address flowing into TLB Cache, taking the fast hit path to Physical Frame or the miss path through Page Table Walk in RAM.",
          },
        },
        {
          type: "simulation",
          heading: "Try it: step through a 3-access page table trace",
          body: "Step through three memory accesses on a 2-frame RAM system. Watch how accessing an unmapped page triggers a fault, evicts or allocates a frame, and retries the instruction.",
          source_ids: ["ostep-vm"],
          visual: {
            template: "simulation",
            parameters: {
              title: "Page fault stepper",
              steps: [
                {
                  label: "Access 0x0010 (VPN 0x0)",
                  status: "hit",
                  summary: "VPN 0x0 is already mapped to Physical Frame 0. Translation succeeds in ~1 cycle via TLB.",
                  metrics: [
                    { name: "VPN", value: "0x0" },
                    { name: "Frame", value: "Frame 0" },
                    { name: "Outcome", value: "TLB Hit" },
                  ],
                },
                {
                  label: "Access 0x1040 (VPN 0x1)",
                  status: "hit",
                  summary: "VPN 0x1 maps to Physical Frame 1. Present bit is 1, so no OS trap is needed.",
                  metrics: [
                    { name: "VPN", value: "0x1" },
                    { name: "Frame", value: "Frame 1" },
                    { name: "Outcome", value: "Page Table Hit" },
                  ],
                },
                {
                  label: "Access 0x2008 (VPN 0x2)",
                  status: "fault",
                  summary: "Present bit for VPN 0x2 is 0! CPU traps to OS page-fault handler, loads page from disk into Frame 2, updates PTE, and restarts the instruction.",
                  metrics: [
                    { name: "VPN", value: "0x2" },
                    { name: "Frame", value: "Unmapped -> Frame 2" },
                    { name: "Outcome", value: "Major Page Fault" },
                  ],
                },
              ],
            },
            alt: "Interactive 3-step page fault simulation: VPN 0x0 hits Frame 0, VPN 0x1 hits Frame 1, and VPN 0x2 triggers a major page fault and loads into Frame 2.",
          },
        },
        {
          type: "tradeoff",
          heading: "Minor vs. major faults have 1,000x latency difference",
          body: "A minor fault only wires up an already-resident page (microseconds). A major fault blocks the thread for storage I/O (hundreds of microseconds to milliseconds), dominating tail latency under memory pressure.",
          source_ids: ["ostep-vm"],
          visual: {
            template: "comparison",
            parameters: {
              columns: ["Dimension", "Minor Page Fault", "Major Page Fault"],
              rows: [
                ["Page in RAM?", "Yes (page cache or zero page)", "No (must read from disk/swap)"],
                ["Typical latency", "1–10 µs", "100 µs – 10 ms"],
                ["Thread state", "Stays runnable", "Blocks on I/O wait queue"],
              ],
            },
            alt: "Comparison table contrasting minor page faults (1 to 10 microseconds, stays runnable) with major page faults (100 microseconds to 10 milliseconds, blocks on I/O).",
          },
        },
      ],
      takeaway:
        "Page faults are normal lazy-allocation traps—not always errors—but major faults require disk I/O and can stall latency-sensitive services.",
      sources: [
        {
          id: "ostep-vm",
          url: "https://pages.cs.wisc.edu/~remzi/OSTEP/",
          title: "Operating Systems: Three Easy Pieces",
          section: "Chapters 18–22: Paging, TLBs, and Beyond Physical Memory",
          evidence_id: "ev-ostep-vm-01",
        },
      ],
      evidence_status: "established",
      deep_dive:
        "In Linux, `handle_mm_fault()` walks the 4- or 5-level page table (PGD → P4D → PUD → PMD → PTE). Anonymous demand-zero pages first map to a shared read-only zero page and trigger a copy-on-write (CoW) minor fault on the first write. In interviews, highlight how `mlock()` or pre-touching buffers avoids page-fault jitter in real-time or low-latency systems.",
      assessment: {
        question: "Why can a major page fault spike tail latency far more than a minor page fault?",
        options: [
          "A major fault requires fetching the missing page from backing storage and blocking the thread",
          "A major fault always terminates the process with SIGSEGV",
          "A minor fault bypasses the kernel completely",
        ],
        correct_option: 0,
        explanation:
          "Minor faults resolve from pages already in RAM (or zero pages), whereas major faults require storage I/O and context switching.",
      },
    },
  },
  {
    id: "11111111-1111-4111-8111-111111111102",
    revisionId: "rev-lost-update-v1",
    revisionNumber: 1,
    reviewStatus: "reviewed_fixture",
    publishedAt: "2026-12-18T15:00:00Z",
    reasonCodes: [
      { code: "due_review", label: "Due reinforcement review", weight: 0.3 },
      { code: "prerequisite_ready", label: "Prerequisites met", weight: 0.2 },
    ],
    whyThisPost:
      "Scheduled as a reinforcement check in Concurrency to strengthen race-condition and synchronization recall.",
    isReinforcement: true,
    payload: {
      schema_version: 1,
      title: "Why can two threads lose an update?",
      category: "cs_fundamentals",
      domain: "concurrency",
      primary_concept: "concurrency.race_conditions",
      related_concepts: ["concurrency.mutexes", "concurrency.critical_sections"],
      format: "visual_explainer",
      difficulty: 2,
      depth_level: 2,
      estimated_read_seconds: 120,
      evergreen: true,
      learning_objectives: [
        "Explain a lost update in a read-modify-write interleaving",
        "Distinguish mutex mutual exclusion from atomic fetch-add",
      ],
      slides: [
        {
          type: "hook",
          heading: "Two increments, one result",
          body: "Imagine two threads each adding 1 to a shared counter starting at 0. Because `counter++` is three separate steps—load, add, store—an interleaved schedule can leave the final value at 1.",
          source_ids: ["ostep-conc"],
          visual: {
            template: "sequence",
            parameters: {
              actors: ["Thread A", "Thread B"],
              events: [
                { actor: "Thread A", label: "load counter -> 0" },
                { actor: "Thread B", label: "load counter -> 0" },
                { actor: "Thread A", label: "store 1" },
                { actor: "Thread B", label: "store 1 (overwrites A)" },
              ],
            },
            alt: "Sequence diagram where Thread A and Thread B both load 0, then both store 1, losing one increment.",
          },
        },
        {
          type: "mechanism",
          heading: "Protect the full read-modify-write unit",
          body: "Synchronizing only the load or only the store is insufficient. You must serialize the entire read-modify-write section with a mutex or use a hardware atomic instruction such as `fetch_add`.",
          source_ids: ["ostep-conc"],
          visual: {
            template: "code",
            parameters: {
              language: "cpp",
              caption: "Atomic fetch_add avoids a data race without a full mutex lock",
              highlightLines: [2, 5],
              lines: [
                "// Safe: single indivisible read-modify-write",
                "std::atomic<int64_t> counter{0};",
                "",
                "void increment() {",
                "  counter.fetch_add(1, std::memory_order_relaxed);",
                "}",
              ],
            },
            alt: "C++ code snippet showing std::atomic<int64_t> counter incremented with fetch_add.",
          },
        },
        {
          type: "example",
          heading: "False sharing can still throttle contended atomics",
          body: "Even when two threads update different variables, if those variables sit on the same 64-byte CPU cache line, MESI coherence bounces the line between cores.",
          source_ids: ["ostep-conc"],
          visual: {
            template: "cache_line",
            parameters: {
              lineSizeBytes: 64,
              caption: "64-byte cache line shared by two adjacent thread counters (false sharing)",
              slots: [
                { offset: "0..7", label: "counter_A (Core 0)", state: "modified" },
                { offset: "8..15", label: "counter_B (Core 1)", state: "invalidated" },
                { offset: "16..31", label: "padding / unused", state: "shared" },
                { offset: "32..63", label: "padding / unused", state: "shared" },
              ],
            },
            alt: "Cache line diagram showing counter_A and counter_B occupying the first 16 bytes of the same 64-byte line, causing coherence invalidations.",
          },
        },
        {
          type: "takeaway",
          heading: "Correctness first, then reduce contention",
          body: "Fix data races with atomics or locks; when profiling shows cache-line bouncing, shard counters per thread with 64-byte alignment and aggregate on read.",
          source_ids: ["ostep-conc"],
        },
      ],
      takeaway:
        "Protect the entire read-modify-write sequence for correctness, and pad or shard hot counters to avoid cache-line contention.",
      sources: [
        {
          id: "ostep-conc",
          url: "https://pages.cs.wisc.edu/~remzi/OSTEP/",
          title: "Operating Systems: Three Easy Pieces",
          section: "Chapters 26–29: Concurrency, Locks, and Lock-based Data Structures",
          evidence_id: "ev-ostep-conc-01",
        },
      ],
      evidence_status: "established",
      deep_dive:
        "In C and C++, an unsynchronized non-atomic write racing with another read or write is Undefined Behavior—not merely a stale read. The compiler may hoist the load out of a loop entirely. Use `std::atomic` or a mutex so both hardware and compiler honor the happens-before edge.",
      assessment: {
        question: "Why does `counter++` lose updates when run concurrently without synchronization?",
        options: [
          "Both threads can read the same value before either writes back the incremented result",
          "The CPU rejects simultaneous instructions on different cores",
          "Each thread automatically gets a private copy of global variables",
        ],
        correct_option: 0,
        explanation:
          "Load, increment, and store are separate operations; interleaved reads see the same base value and the second write overwrites the first.",
      },
    },
  },
  {
    id: "11111111-1111-4111-8111-111111111103",
    revisionId: "rev-circuit-breaker-v1",
    revisionNumber: 1,
    reviewStatus: "reviewed_fixture",
    publishedAt: "2026-12-18T16:00:00Z",
    reasonCodes: [
      { code: "domain_weight", label: "Applied systems quota", weight: 0.25 },
      { code: "interview_priority", label: "System design staple", weight: 0.2 },
    ],
    whyThisPost:
      "Included in your CS Applied allocation because circuit breakers and backpressure are core reliability patterns in distributed system design.",
    payload: {
      schema_version: 1,
      title: "Circuit breakers: stopping retry storms before they cascade",
      category: "cs_applied",
      domain: "reliability",
      primary_concept: "reliability.circuit_breakers",
      related_concepts: ["reliability.retries", "reliability.timeouts", "reliability.backpressure"],
      format: "engineering_case_study",
      difficulty: 3,
      depth_level: 3,
      estimated_read_seconds: 150,
      evergreen: true,
      learning_objectives: [
        "Explain the Closed, Open, and Half-Open circuit breaker state transitions",
        "Connect bounded timeouts and jittered retries to cascading failure prevention",
      ],
      slides: [
        {
          type: "hook",
          heading: "Blind retries turn a brownout into a total outage",
          body: "When a downstream service slows down, callers retry immediately. If three retries amplify traffic 4x, thread pools saturate upstream and the entire call graph collapses.",
          source_ids: ["sre-cascading"],
          visual: {
            template: "architecture",
            parameters: {
              title: "Failure containment boundary",
              layers: [
                { name: "Edge API", nodes: ["Request Router", "Concurrency Limiter"] },
                { name: "Call Client", nodes: ["Timeout Budget", "Circuit Breaker"] },
                { name: "Downstream Dependency", nodes: ["Storage Shard (Degraded)"] },
              ],
            },
            alt: "Three-layer architecture diagram placing Timeout Budget and Circuit Breaker between Edge API and a degraded Storage Shard.",
          },
        },
        {
          type: "mechanism",
          heading: "Three states bound blast radius",
          body: "A circuit breaker tracks recent failure rates. Above threshold it trips Open and fails fast locally; after a cooldown window it enters Half-Open to probe recovery with a small traffic slice.",
          source_ids: ["sre-cascading"],
          visual: {
            template: "state_machine",
            parameters: {
              initial: "Closed",
              states: [
                { id: "Closed", description: "Normal traffic; counts errors in sliding window" },
                { id: "Open", description: "Fail fast immediately; protects downstream recovery" },
                { id: "Half-Open", description: "Allows limited probe requests to test health" },
              ],
              transitions: [
                { from: "Closed", to: "Open", trigger: "Error rate > threshold" },
                { from: "Open", to: "Half-Open", trigger: "Cooldown timer expires" },
                { from: "Half-Open", to: "Closed", trigger: "Probes succeed" },
                { from: "Half-Open", to: "Open", trigger: "Probe fails" },
              ],
            },
            alt: "State machine showing transitions between Closed, Open, and Half-Open circuit breaker states.",
          },
        },
        {
          type: "evidence",
          heading: "Latency impact under 10x retry amplification",
          body: "Measured p99 latency stays bounded when failing fast via an open breaker, whereas unbounded retries exhaust worker queues and push p99 above timeout ceilings.",
          source_ids: ["sre-cascading"],
          visual: {
            template: "chart",
            parameters: {
              title: "Caller p99 latency under downstream brownout (ms)",
              unit: "ms",
              series: [
                { label: "No protection", value: 4800, accent: "warn" },
                { label: "Timeout only", value: 1200, accent: "neutral" },
                { label: "Breaker + jitter", value: 180, accent: "cs" },
              ],
            },
            alt: "Bar chart comparing caller p99 latency: 4800ms with no protection, 1200ms with timeout only, and 180ms with circuit breaker plus jitter.",
          },
        },
        {
          type: "tradeoff",
          heading: "Beware false trips on low-QPS endpoints",
          body: "Always require a minimum request volume before tripping Open, and pair client-side circuit breakers with server-side adaptive load shedding so healthy callers aren't needlessly blocked.",
          source_ids: ["sre-cascading"],
        },
      ],
      takeaway:
        "Fail fast when a dependency is unhealthy so callers preserve threads and downstream services get breathing room to recover.",
      sources: [
        {
          id: "sre-cascading",
          url: "https://sre.google/sre-book/addressing-cascading-failures/",
          title: "Site Reliability Engineering — Addressing Cascading Failures",
          section: "Preventing Server Overload & Retry Budgets",
          evidence_id: "ev-sre-cascading-01",
        },
      ],
      evidence_status: "established",
      deep_dive:
        "In production fleets, per-instance circuit breakers can oscillate if every host probes simultaneously. Pair a per-client retry budget (e.g., max 10% extra requests across all callers) with jittered half-open probes and server-side queue-depth shedding.",
      assessment: {
        question: "What is the purpose of the Half-Open state in a circuit breaker?",
        options: [
          "To send a bounded number of probe requests and verify whether the dependency has recovered",
          "To permanently drop 50% of all user requests",
          "To double the retry count during peak traffic",
        ],
        correct_option: 0,
        explanation:
          "Half-Open tests whether the downstream service is healthy again using limited probes before restoring full traffic.",
      },
    },
  },
  {
    id: "11111111-1111-4111-8111-111111111104",
    revisionId: "rev-crispr-base-v1",
    revisionNumber: 1,
    reviewStatus: "reviewed_fixture",
    publishedAt: "2026-12-18T17:00:00Z",
    reasonCodes: [
      { code: "frontier_freshness", label: "Frontier discovery", weight: 0.25 },
      { code: "adjacent_discovery", label: "Discovery 25% quota", weight: 0.15 },
    ],
    whyThisPost:
      "Selected for your General Discovery bucket to explain a causal biological mechanism with peer-reviewed evidence and clear limitations.",
    payload: {
      schema_version: 1,
      title: "Base editing vs. prime editing: rewriting DNA without double-strand breaks",
      category: "discovery",
      domain: "biology",
      primary_concept: null,
      related_concepts: [],
      format: "frontier_discovery",
      difficulty: 3,
      depth_level: 2,
      estimated_read_seconds: 160,
      evergreen: false,
      learning_objectives: [
        "Explain why avoiding double-strand DNA breaks reduces unintended indels",
        "Compare the edit scope of base editors and prime editors",
      ],
      slides: [
        {
          type: "context",
          heading: "Cutting both DNA strands invites messy repair",
          body: "Classic CRISPR-Cas9 cuts both strands of the DNA helix. Cells frequently patch the break via non-homologous end joining, introducing small random insertions or deletions (indels).",
          source_ids: ["nature-prime"],
          visual: {
            template: "timeline",
            parameters: {
              title: "Evolution of programmable genome editors",
              events: [
                { year: "2012", title: "CRISPR-Cas9", detail: "Programmable double-strand breaks; high indel risk" },
                { year: "2016", title: "Base Editors", detail: "Chemically convert C→T or A→G without double-strand cuts" },
                { year: "2019", title: "Prime Editing", detail: "Reverse transcriptase writes targeted edits from pegRNA template" },
              ],
            },
            alt: "Timeline from 2012 CRISPR-Cas9 to 2016 Base Editors and 2019 Prime Editing showing progression toward fewer double-strand breaks.",
          },
        },
        {
          type: "mechanism",
          heading: "Nick one strand, rewrite directly",
          body: "Base editors tether a deaminase enzyme to a Cas9 nickase to chemically convert one base into another. Prime editors go further by fusing a reverse transcriptase that copies a custom RNA template directly into the nicked DNA strand.",
          source_ids: ["nature-prime"],
          visual: {
            template: "comparison",
            parameters: {
              columns: ["Editor", "Mechanism", "Supported Edits"],
              rows: [
                ["Cas9 Nuclease", "Double-strand cut", "Gene knockout / HDR"],
                ["Base Editor", "Single-strand nick + deaminase", "4 transition point mutations"],
                ["Prime Editor", "Single-strand nick + reverse transcriptase", "All 12 base swaps + small indels"],
              ],
            },
            alt: "Comparison table of Cas9 Nuclease, Base Editor, and Prime Editor mechanisms and supported edit types.",
          },
        },
        {
          type: "evidence",
          heading: "Peer-reviewed precision gains in primary human cells",
          body: "Across multiple peer-reviewed benchmarks, prime editing achieved substantially lower bystander and off-target indel rates than Cas9 nuclease while supporting all 12 single-base substitutions.",
          source_ids: ["nature-prime"],
        },
        {
          type: "limitations",
          heading: "Delivery size remains the main clinical bottleneck",
          body: "Prime editor fusion proteins are large, exceeding the cargo limit of standard AAV viral vectors. Lipid nanoparticles and split-intein vectors are active research areas; this summary is educational and not medical advice.",
          source_ids: ["nature-prime"],
        },
      ],
      takeaway:
        "Base and prime editors trade double-strand breaks for targeted single-strand chemistry, improving precision while raising delivery-engineering challenges.",
      sources: [
        {
          id: "nature-prime",
          url: "https://www.nature.com/articles/s41586-019-1711-4",
          title: "Search-and-replace genome editing without double-strand breaks or donor DNA",
          section: "Anzalone et al., Nature 576 (2019)",
          evidence_id: "ev-nature-prime-01",
        },
      ],
      evidence_status: "peer_reviewed",
      deep_dive:
        "Later iterations (PE3, PE4/PE5 with MLH1dn mismatch-repair inhibition, and epegRNAs with structured 3′ motifs) significantly improved editing efficiency in mammalian cells. Delivery to extra-hepatic tissues in vivo remains an active frontier.",
      assessment: {
        question: "Why do base and prime editors produce fewer random indels than standard Cas9?",
        options: [
          "They avoid creating a full double-strand DNA break that triggers error-prone end joining",
          "They operate only on RNA and never modify DNA",
          "They shrink the genome before editing",
        ],
        correct_option: 0,
        explanation:
          "Avoiding double-strand breaks avoids non-homologous end joining, the primary source of random insertions and deletions.",
      },
    },
  },
  {
    id: "11111111-1111-4111-8111-111111111105",
    revisionId: "rev-lsm-compaction-v1",
    revisionNumber: 1,
    reviewStatus: "reviewed_fixture",
    publishedAt: "2026-12-18T18:00:00Z",
    reasonCodes: [
      { code: "domain_weight", label: "Storage & DB fundamentals", weight: 0.2 },
      { code: "interview_priority", label: "Write-heavy design classic", weight: 0.2 },
    ],
    whyThisPost:
      "Selected for CS Applied to contrast LSM-tree write amplification with B-tree read amplification in storage engines.",
    payload: {
      schema_version: 1,
      title: "Why LSM-trees turn random writes into sequential I/O",
      category: "cs_applied",
      domain: "storage",
      primary_concept: "storage.lsm_trees",
      related_concepts: ["storage.btrees", "storage.compaction", "storage.access_patterns"],
      format: "comparison",
      difficulty: 3,
      depth_level: 3,
      estimated_read_seconds: 150,
      evergreen: true,
      learning_objectives: [
        "Trace the write path through WAL, MemTable, and immutable SSTables",
        "Explain read, write, and space amplification trade-offs during compaction",
      ],
      slides: [
        {
          type: "hook",
          heading: "Append first, sort in the background",
          body: "In-place B-tree updates scatter random 4KB page writes across disk. Log-Structured Merge-trees instead append writes to a WAL and in-memory MemTable, flushing sorted immutable SSTables sequentially.",
          source_ids: ["rocksdb-arch"],
          visual: {
            template: "architecture",
            parameters: {
              title: "LSM-tree write & compaction path",
              layers: [
                { name: "Ingest", nodes: ["Write-Ahead Log (Sequential)", "MemTable (SkipList)"] },
                { name: "Disk L0–L1", nodes: ["Immutable SSTables", "Bloom Filters"] },
                { name: "Background", nodes: ["Leveled Compaction Worker"] },
              ],
            },
            alt: "Architecture diagram showing writes entering WAL and MemTable, flushing to immutable SSTables with Bloom Filters, and merging via Leveled Compaction.",
          },
        },
        {
          type: "mechanism",
          heading: "Bloom filters keep point reads fast",
          body: "Because a key may live in the MemTable or any SSTable level, naive reads check many files. Per-SSTable Bloom filters eliminate >99% of unnecessary disk reads for absent keys.",
          source_ids: ["rocksdb-arch"],
        },
        {
          type: "tradeoff",
          heading: "Compaction storms trade write throughput for tail latency",
          body: "Leveled compaction minimizes space and read amplification but rewrites data multiple times (higher write amplification). Size-tiered compaction lowers write amplification at the cost of temporary 2x disk space.",
          source_ids: ["rocksdb-arch"],
        },
        {
          type: "takeaway",
          heading: "Match the storage engine to your read/write ratio",
          body: "Choose LSM-trees for write-heavy time-series, telemetry, or messaging workloads; choose B-trees when predictable point-read latency and in-place updates dominate.",
          source_ids: ["rocksdb-arch"],
        },
      ],
      takeaway:
        "LSM-trees convert random writes into sequential flushes, shifting the cost to background compaction and Bloom-filtered multi-level reads.",
      sources: [
        {
          id: "rocksdb-arch",
          url: "https://github.com/facebook/rocksdb/wiki/RocksDB-Overview",
          title: "RocksDB Architecture Overview",
          section: "MemTable, SSTable, and Compaction",
          evidence_id: "ev-rocksdb-01",
        },
      ],
      evidence_status: "established",
      deep_dive:
        "The RUM Conjecture (Read, Update, Memory/Space overhead) states that optimizing two dimensions generally worsens the third. Tuning `max_background_compactions` and rate-limiting compaction I/O prevents foreground read p99 spikes.",
    },
  },
  {
    id: "11111111-1111-4111-8111-111111111106",
    revisionId: "rev-superconductors-v1",
    revisionNumber: 1,
    reviewStatus: "reviewed_fixture",
    publishedAt: "2026-12-18T19:00:00Z",
    reasonCodes: [
      { code: "frontier_freshness", label: "Contested frontier topic", weight: 0.25 },
      { code: "adjacent_discovery", label: "Materials & physics", weight: 0.15 },
    ],
    whyThisPost:
      "Included in Discovery to demonstrate how contested frontier claims are flagged with replication evidence and experimental caveats.",
    payload: {
      schema_version: 1,
      title: "Why ambient-pressure room-temperature superconductivity remains unproven",
      category: "discovery",
      domain: "materials",
      primary_concept: null,
      related_concepts: [],
      format: "frontier_discovery",
      difficulty: 2,
      depth_level: 2,
      estimated_read_seconds: 140,
      evergreen: false,
      learning_objectives: [
        "List the two experimental signatures required to verify superconductivity",
        "Explain why resistivity drops alone can be mimicked by structural phase transitions",
      ],
      slides: [
        {
          type: "hook",
          heading: "Zero resistance AND flux expulsion—both are mandatory",
          body: "True superconductivity requires both zero electrical resistance (below noise floor) and the Meissner effect (active expulsion of magnetic fields). Partial levitation alone can come from ordinary diamagnetism.",
          source_ids: ["nature-lk99"],
        },
        {
          type: "evidence",
          heading: "Why the 2023 LK-99 claim failed replication",
          body: "Independent labs reproduced sharp resistivity drops around 105 °C in copper-doped lead apatite, but traced them to a known copper-sulfide (Cu₂S) impurity phase transition rather than superconductivity.",
          source_ids: ["nature-lk99"],
        },
        {
          type: "limitations",
          heading: "High-pressure hydrides work, but require >100 GPa",
          body: "Confirmed high-Tc hydrides like LaH₁₀ superconduct near 250 K only inside diamond-anvil cells at megabar pressures. Ambient-pressure high-Tc remains an open materials frontier.",
          source_ids: ["nature-lk99"],
        },
        {
          type: "takeaway",
          heading: "Extraordinary materials claims require clean single-crystal replication",
          body: "Always check for four-probe zero-resistance curves, Meissner diamagnetic susceptibility, and impurity phase analysis before treating a preprint as established.",
          source_ids: ["nature-lk99"],
        },
      ],
      takeaway:
        "Superconductivity claims require both zero resistance and the Meissner effect in replicated, impurity-checked samples.",
      sources: [
        {
          id: "nature-lk99",
          url: "https://www.nature.com/articles/d41586-023-02585-7",
          title: "LK-99 isn't a superconductor — how science sleuths solved the mystery",
          section: "Nature News Feature (2023)",
          evidence_id: "ev-nature-lk99-01",
        },
      ],
      evidence_status: "replicated",
      deep_dive:
        "In experimental condensed-matter physics, specific-heat jumps at Tc provide a third bulk thermodynamic check that distinguishes genuine bulk superconductivity from filamentary or impurity-driven artifacts.",
    },
  },
  {
    id: "11111111-1111-4111-8111-111111111199",
    revisionId: "rev-withdrawn-v1",
    revisionNumber: 1,
    reviewStatus: "reviewed_fixture",
    publishedAt: "2026-12-10T12:00:00Z",
    withdrawn: true,
    withdrawalReason:
      "Withdrawn on 2026-12-17: underlying preprint failed independent replication and cited benchmark numbers were retracted.",
    reasonCodes: [
      { code: "frontier_freshness", label: "Archived fixture", weight: 0.1 },
    ],
    whyThisPost: "Withdrawn article preserved only for saved bookmark history (F08).",
    payload: {
      schema_version: 1,
      title: "Early preprint: Claimed 100x zero-overhead kernel bypass",
      category: "cs_applied",
      domain: "linux",
      primary_concept: "linux.syscall_path",
      related_concepts: ["os.system_calls"],
      format: "frontier_discovery",
      difficulty: 3,
      depth_level: 2,
      estimated_read_seconds: 90,
      evergreen: false,
      learning_objectives: ["Historical bookmark placeholder for withdrawal notice"],
      slides: [
        {
          type: "context",
          heading: "Content withdrawn",
          body: "This fixture represents a withdrawn article preserved in Saved bookmarks with a clear withdrawal notice.",
          source_ids: ["s-withdrawn"],
        },
      ],
      takeaway: "Withdrawn articles remain identifiable by stable ID in Saved with a notice and are excluded from the Feed.",
      sources: [
        {
          id: "s-withdrawn",
          url: "https://www.kernel.org/doc/html/latest/",
          title: "Linux Kernel Documentation",
          section: "System call interface reference",
          evidence_id: "ev-withdrawn-01",
        },
      ],
      evidence_status: "contested",
    },
  },
];

export const INITIAL_SAVED_BOOKMARK_IDS = [
  "11111111-1111-4111-8111-111111111101", // Revised v2 article (demonstrates revision notice)
  "11111111-1111-4111-8111-111111111199", // Withdrawn article (demonstrates F08 withdrawal notice)
] as const;

export const CURATED_PATHS: readonly CuratedPath[] = [
  {
    id: "path-os-fundamentals",
    title: "OS & Virtual Memory Fundamentals",
    subtitle: "Address spaces, page tables, TLBs, and context switches.",
    domain: "memory",
    estimatedMinutes: 35,
    conceptIds: [
      "memory.address_spaces",
      "memory.virtual_memory",
      "memory.page_tables",
      "memory.tlb",
      "os.context_switch",
    ],
  },
  {
    id: "path-concurrency",
    title: "Concurrency & Synchronization",
    subtitle: "Shared mutable state, race conditions, mutexes, and critical sections.",
    domain: "concurrency",
    estimatedMinutes: 40,
    conceptIds: [
      "concurrency.shared_mutable_state",
      "concurrency.race_conditions",
      "concurrency.data_races",
      "concurrency.critical_sections",
      "concurrency.mutexes",
    ],
  },
  {
    id: "path-distributed-reliability",
    title: "Distributed Reliability & Storage",
    subtitle: "Partial failure, circuit breakers, retries, and LSM-tree storage.",
    domain: "reliability",
    estimatedMinutes: 45,
    conceptIds: [
      "distributed.partial_failure",
      "reliability.timeouts",
      "reliability.retries",
      "reliability.circuit_breakers",
      "storage.lsm_trees",
    ],
  },
];

/**
 * Active feed articles (excludes withdrawn articles per F08 / hard filter rules).
 */
export function getActiveM1FeedArticles(): FixtureArticleRecord[] {
  return M1_FIXTURE_ARTICLES.filter((a) => !a.withdrawn);
}
