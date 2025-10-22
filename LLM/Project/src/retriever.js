import { generateEmbeddings } from "./batchUpload.js";
import { connect } from "./db.js";

export async function retrieveSimilar(
  candidateText,
  { k = 3, topic, difficulty, round, question_type, autoClose = false, expectedDim = 3072 } = {}
) {
  if (!candidateText || typeof candidateText !== "string") {
    throw new Error("candidateText must be a non-empty string");
  }

  if (!Number.isInteger(k) || k <= 0 || k > 50) {
    throw new Error("k must be an integer between 1 and 50");
  }

  if (topic !== undefined && typeof topic !== "string") {
    throw new Error("topic must be a string if provided");
  }

  if (difficulty !== undefined && typeof difficulty !== "string") {
    throw new Error("difficulty must be a string if provided");
  }

  if (round !== undefined && typeof round !== "string") {
    throw new Error("round must be a string if provided");
  }

  if (question_type !== undefined && typeof question_type !== "string") {
    throw new Error("question_type must be a string if provided");
  }

  const db = await connect();
  const collection = db.collection("aptitude_questions");

  let qEmbedding;
  try {
    qEmbedding = await generateEmbeddings(candidateText);
  } catch (err) {
    console.error("Error generating embedding:", err);
    throw err;
  }

  if (ArrayBuffer.isView(qEmbedding) && !Array.isArray(qEmbedding)) {
    qEmbedding = Array.from(qEmbedding);
  }
  if (!Array.isArray(qEmbedding) || qEmbedding.length === 0) {
    throw new Error("generateEmbeddings did not return a valid numeric array");
  }
  if (expectedDim && qEmbedding.length !== expectedDim) {
    console.warn(
      `Warning: embedding dimension (${qEmbedding.length}) !== expectedDim (${expectedDim}). ` +
      "Make sure your vector index dimension matches the embedding model."
    );
  }

  const filter = {};
  if (topic) filter.topic = topic;
  if (difficulty) filter.difficulty = difficulty;
  if (round) filter.round = round;
  if (question_type) filter.question_type = question_type;

  const pipeline = [];

  const vectorSearchStage = {
    $vectorSearch: {
      queryVector: qEmbedding,
      path: "embedding",
      numCandidates: Math.max(k * 10, 100),
      limit: k * 5,
      index: "interview_assistant"
    }
  };

  if (Object.keys(filter).length > 0) {
    vectorSearchStage.$vectorSearch.filter = filter;
  }

  pipeline.push(vectorSearchStage);

  if (Object.keys(filter).length > 0) {
    pipeline.push({ $match: filter });
  }

  pipeline.push({ $limit: k });

  pipeline.push({
    $project: {
      _id: 1,
      question: 1,
      options: 1,
      correct_option: 1,
      answer_key: 1,
      steps: 1,
      topic: 1,
      difficulty: 1,
      round: 1,
      question_type: 1,
      source: 1,
      created_at: 1,
      score: { $meta: "vectorSearchScore" }
    }
  });

  try {
    const results = await collection.aggregate(pipeline, { maxTimeMS: 10000 }).toArray();
    return Array.isArray(results) ? results : [];
  } catch (err) {
    console.error("Error in retrieveSimilar:", {
      message: err.message,
      topic,
      difficulty,
      round,
      question_type,
      k
    });

    console.log("Falling back to local cosine similarity search...");
    try {
      return await retrieveSimilarFallback(candidateText, { k, topic, difficulty, round, question_type });
    } catch (fallbackErr) {
      console.error("Fallback also failed:", fallbackErr);
      throw err;
    }
  } finally {
    if (autoClose) {
      const { close } = await import("./db.js");
      await close();
    }
  }
}

export async function retrieveSimilarFallback(candidateText, { k = 3, topic, difficulty, round, question_type } = {}) {
  console.log("Using fallback cosine similarity search...");
  const db = await connect();
  const collection = db.collection("aptitude_questions");

  const filter = {};
  if (topic) filter.topic = topic;
  if (difficulty) filter.difficulty = difficulty;
  if (round) filter.round = round;
  if (question_type) filter.question_type = question_type;

  const cursor = collection.find(filter, {
    projection: {
      embedding: 1,
      question: 1,
      correct_option: 1,
      answer_key: 1,
      steps: 1,
      topic: 1,
      difficulty: 1,
      round: 1,
      question_type: 1,
      options: 1
    }
  });

  let qEmbedding = await generateEmbeddings(candidateText);
  if (ArrayBuffer.isView(qEmbedding) && !Array.isArray(qEmbedding)) {
    qEmbedding = Array.from(qEmbedding);
  }
  if (!Array.isArray(qEmbedding)) {
    throw new Error("generateEmbeddings returned invalid embedding");
  }

  const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
  const norm = a => Math.sqrt(a.reduce((s, v) => s + v * v, 0));
  const qNorm = norm(qEmbedding);

  const scored = [];

  try {
    while (await cursor.hasNext()) {
      const doc = await cursor.next();

      if (!Array.isArray(doc.embedding) || doc.embedding.length !== qEmbedding.length) {
        continue;
      }

      const score = dot(qEmbedding, doc.embedding) / (qNorm * norm(doc.embedding) + 1e-12);
      scored.push({ score, doc });
    }
  } finally {
    try {
      await cursor.close();
    } catch (e) {
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const results = scored.slice(0, k).map(x => ({ ...x.doc, score: x.score }));

  return results;
}