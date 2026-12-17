const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");

const { createEmbedding } = require("./embeddingService");

const ROOT_DIRECTORY = path.join(__dirname, "..");
const KNOWLEDGE_PATH = path.join(ROOT_DIRECTORY, "knowledge.txt");
const INDEX_PATH = path.join(ROOT_DIRECTORY, "data", "knowledge-index.json");
const DEFAULT_EMBEDDING_MODEL = "Xenova/all-MiniLM-L6-v2";

let cachedIndex;
let cachedSourceMtimeMs;
let cachedSourceSize;
let loadingPromise;

const ragError = (message, code, cause) => {
  const error = new Error(message);
  error.code = code;
  error.cause = cause;
  return error;
};

const getPositiveInteger = (name, defaultValue) => {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isInteger(value) && value > 0 ? value : defaultValue;
};

const getChunkConfig = () => {
  const chunkSize = getPositiveInteger("CHUNK_SIZE", 1000);
  const chunkOverlap = getPositiveInteger("CHUNK_OVERLAP", 150);
  if (chunkOverlap >= chunkSize) {
    throw ragError("CHUNK_OVERLAP must be smaller than CHUNK_SIZE.", "RAG_CONFIG_INVALID");
  }
  const embeddingModel = process.env.EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL;
  return { chunkSize, chunkOverlap, embeddingModel };
};

const cleanText = (text) => text.replace(/[\u0000\uFEFF]/g, "").replace(/\s+/g, " ").trim();

const splitIntoChunks = (text, chunkSize, chunkOverlap) => {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = Math.min(start + chunkSize, text.length);
    if (end < text.length) {
      const boundary = Math.max(
        text.lastIndexOf(". ", end),
        text.lastIndexOf("? ", end),
        text.lastIndexOf("! ", end),
        text.lastIndexOf(" ", end),
      );
      if (boundary > start + Math.floor(chunkSize * 0.5)) end = boundary + 1;
    }
    const chunk = text.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    if (end >= text.length) break;
    start = Math.max(end - chunkOverlap, start + 1);
  }
  return chunks;
};

const statKnowledgeSource = async () => {
  try {
    const stats = await fs.stat(KNOWLEDGE_PATH);
    if (!stats.isFile()) {
      throw ragError("knowledge.txt is not a readable file.", "RAG_SOURCE_UNREADABLE");
    }
    return stats;
  } catch (error) {
    if (error.code === "ENOENT") {
      throw ragError("knowledge.txt was not found in the backend root.", "RAG_SOURCE_NOT_FOUND", error);
    }
    if (error.code && error.code.startsWith("RAG_")) throw error;
    throw ragError("Unable to access knowledge.txt.", "RAG_SOURCE_UNREADABLE", error);
  }
};

const readKnowledgeSource = async (stats) => {
  let rawText;
  try {
    rawText = await fs.readFile(KNOWLEDGE_PATH, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      throw ragError("knowledge.txt was not found in the backend root.", "RAG_SOURCE_NOT_FOUND", error);
    }
    throw ragError("Unable to read knowledge.txt.", "RAG_SOURCE_UNREADABLE", error);
  }

  const text = cleanText(rawText);
  if (!text) {
    throw ragError("knowledge.txt contains no usable text.", "RAG_SOURCE_EMPTY");
  }

  const sha256 = crypto.createHash("sha256").update(rawText, "utf8").digest("hex");
  return { text, sha256, stats };
};

const persistIndex = async (index, { required = false } = {}) => {
  try {
    await fs.mkdir(path.dirname(INDEX_PATH), { recursive: true });
    const temporaryPath = `${INDEX_PATH}.tmp`;
    await fs.writeFile(temporaryPath, JSON.stringify(index), "utf8");
    await fs.rename(temporaryPath, INDEX_PATH);
  } catch (error) {
    if (required) {
      throw ragError(`Unable to save the knowledge index: ${error.message}`, "RAG_INDEX_WRITE_FAILED", error);
    }
    console.warn(`Warning: unable to cache knowledge index on disk (${error.message}). Serving from memory.`);
  }
};

const buildIndexFromSource = async ({ text, sha256, stats }, config, { persistRequired = false, logProgress = false } = {}) => {
  const rawChunks = splitIntoChunks(text, config.chunkSize, config.chunkOverlap);
  if (!rawChunks.length) {
    throw ragError("No chunks could be created from knowledge.txt.", "RAG_SOURCE_EMPTY");
  }

  if (logProgress) {
    console.log(`knowledge.txt loaded successfully (${text.length} characters).`);
    console.log(`Created ${rawChunks.length} chunk(s). Generating embeddings...`);
  }

  const chunks = [];
  try {
    for (let index = 0; index < rawChunks.length; index += 1) {
      chunks.push({
        id: index + 1,
        text: rawChunks[index],
        embedding: await createEmbedding(rawChunks[index]),
      });
    }
  } catch (error) {
    throw ragError("Unable to generate embeddings for knowledge.txt.", "RAG_EMBEDDING_FAILED", error);
  }

  if (logProgress) {
    console.log(`Generated ${chunks.length} embedding(s).`);
  }

  const knowledgeIndex = {
    version: 1,
    createdAt: new Date().toISOString(),
    source: {
      file: "knowledge.txt",
      sha256,
      mtimeMs: stats.mtimeMs,
      size: stats.size,
    },
    embeddingModel: config.embeddingModel,
    chunkSize: config.chunkSize,
    chunkOverlap: config.chunkOverlap,
    chunks,
  };

  await persistIndex(knowledgeIndex, { required: persistRequired });

  cachedIndex = knowledgeIndex;
  cachedSourceMtimeMs = stats.mtimeMs;
  cachedSourceSize = stats.size;
  return knowledgeIndex;
};

const isIndexUpToDate = (index, sha256, config) =>
  index &&
  Array.isArray(index.chunks) &&
  index.chunks.length > 0 &&
  index.source?.file === "knowledge.txt" &&
  index.source?.sha256 === sha256 &&
  (index.embeddingModel || DEFAULT_EMBEDDING_MODEL) === config.embeddingModel &&
  index.chunkSize === config.chunkSize &&
  index.chunkOverlap === config.chunkOverlap;

const tryReadExistingIndex = async () => {
  try {
    return JSON.parse(await fs.readFile(INDEX_PATH, "utf8"));
  } catch {
    return null;
  }
};

/** Builds and persists the vector index from knowledge.txt. */
const ingestKnowledge = async ({ logProgress = true } = {}) => {
  const config = getChunkConfig();
  const stats = await statKnowledgeSource();
  const source = await readKnowledgeSource(stats);
  return buildIndexFromSource(source, config, { persistRequired: true, logProgress });
};

const loadIndex = async () => {
  const stats = await statKnowledgeSource().catch((error) => {
    cachedIndex = undefined;
    cachedSourceMtimeMs = undefined;
    cachedSourceSize = undefined;
    throw error;
  });

  if (cachedIndex && cachedSourceMtimeMs === stats.mtimeMs && cachedSourceSize === stats.size) {
    return cachedIndex;
  }

  if (loadingPromise) {
    return loadingPromise;
  }

  loadingPromise = (async () => {
    const config = getChunkConfig();
    const source = await readKnowledgeSource(stats);
    const existingIndex = await tryReadExistingIndex();

    if (isIndexUpToDate(existingIndex, source.sha256, config)) {
      cachedIndex = existingIndex;
      cachedSourceMtimeMs = stats.mtimeMs;
      cachedSourceSize = stats.size;
      return existingIndex;
    }

    console.log("Building knowledge index from knowledge.txt...");
    return buildIndexFromSource(source, config, { persistRequired: false, logProgress: true });
  })().finally(() => {
    loadingPromise = undefined;
  });

  return loadingPromise;
};

/** Pre-loads the knowledge.txt index once at server startup. */
const initializeKnowledgeBase = async () => {
  const index = await loadIndex();
  console.log(`Knowledge base ready (${index.chunks.length} chunk(s) from knowledge.txt).`);
  return index;
};

const cosineSimilarity = (first, second) => {
  if (!Array.isArray(first) || !Array.isArray(second) || first.length !== second.length) return -1;

  let dotProduct = 0;
  let firstMagnitude = 0;
  let secondMagnitude = 0;
  for (let index = 0; index < first.length; index += 1) {
    dotProduct += first[index] * second[index];
    firstMagnitude += first[index] ** 2;
    secondMagnitude += second[index] ** 2;
  }
  if (!firstMagnitude || !secondMagnitude) return -1;
  return dotProduct / Math.sqrt(firstMagnitude * secondMagnitude);
};

/** Retrieves only the most relevant knowledge chunks for one chat message. */
const getRelevantKnowledge = async (question) => {
  const index = await loadIndex();
  let questionEmbedding;
  try {
    questionEmbedding = await createEmbedding(question);
  } catch (error) {
    throw ragError("Unable to create an embedding for this question.", "RAG_EMBEDDING_FAILED", error);
  }

  const topK = getPositiveInteger("TOP_K", 5);
  const matches = index.chunks
    .map((chunk) => ({ ...chunk, score: cosineSimilarity(questionEmbedding, chunk.embedding) }))
    .filter((chunk) => chunk.score >= 0)
    .sort((first, second) => second.score - first.score)
    .slice(0, topK);

  console.log(`RAG retrieved ${matches.length} relevant chunk(s).`);
  return matches;
};

module.exports = {
  KNOWLEDGE_PATH,
  INDEX_PATH,
  getRelevantKnowledge,
  ingestKnowledge,
  initializeKnowledgeBase,
};
