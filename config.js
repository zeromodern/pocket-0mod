// Central runtime configuration for Pocket 0mod.
// Every tunable threshold, window size, timeout, and model default lives here.

export const CONFIG = {
  // --- Router & decision engine (System 0) ---
  routerModelId: "Xenova/all-MiniLM-L6-v2", // WASM embedding model (~23 MB q8) for tool routing & topic shifts
  toolMinScore: 0.35,        // Minimum cosine similarity for a tool prototype to qualify
  toolMinMargin: 0.18,       // Minimum gap over plain-chat similarity to avoid false triggers
  topicShiftThreshold: 0.28, // Previous-vs-current user message similarity below which older history is pruned

  // --- Context window & memory hygiene ---
  historyOnTopic: 8,         // Max recent messages sent when staying on the same topic
  historyNewTopic: 2,        // Max recent messages sent when topic shifted (keeps latest user turn + prior reply)
  maxHistoryReplyChars: 420, // Truncation cap on older assistant replies inside active history
  maxMemoryItems: 5,         // Top BM25 durable memories injected per turn
  maxRecallItems: 3,         // Top BM25 <past-chat> snippet anchors recalled from older turns
  recallWindowRadius: 0,     // Messages before/after each recall hit to include for multi-turn context
  maxRecallSnippetChars: 220,// Character cap per recalled <past-chat> snippet
  memoryMergeOverlap: 0.7,   // Token Jaccard overlap at which a new memory updates an existing one instead of duplicating
  maxToolSteps: 2,           // Hard cap on extra bounded [[CALC:]] / [[SEARCH:]] follow-up rounds
  enableToolTags: false,      // Inject [[CALC:]] / [[SEARCH:]] DSL instructions in Turn 0 system prompt
  reflectEvery: 4,           // New messages between automatic background reflection/journaling runs (2 exchanges)

  // --- Inference defaults (System 1) ---
  temperature: 0.7,
  topP: 0.9,
  repetitionPenalty: 1.1,
  enableAutoExplore: false,          // Sampling temperature for conversational replies
  maxTokens: 256,            // Output cap when thinking mode is off (snappy texting length)
  maxTokensThinking: 512,    // Output cap when thinking mode is on (room for <think> + reply)

  // --- Storage & network timeouts ---
  dbName: "pocket_0mod_db",   // IndexedDB database name
  dbVersion: 2,              // IndexedDB schema version
  idbTimeoutMs: 2500,        // Fallback to localStorage if IndexedDB stays wedged longer than this
  fetchTimeoutMs: 5000,      // Timeout for keyless CORS API calls (weather, news, wiki, TV)
  weatherCacheMs: 1800000,   // Cache ambient weather for 30 minutes (ms)
  reflexTimeoutMs: 1500,     // Timeout for optional remote clef-flash / remote reflex endpoint
};

// Prototypes representing ordinary conversation (used to gate tools against chat).
export const CHAT_PROTOTYPES = [
  "hey how are you feeling today",
  "I am bored just wanted to talk",
  "haha that is funny tell me more",
  "good morning just waking up",
];
