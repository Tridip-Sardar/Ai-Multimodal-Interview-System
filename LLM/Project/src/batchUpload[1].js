import fs from "fs"
import dotenv from "dotenv"
import { close, connect } from "./db.js"
import { GoogleGenAI } from "@google/genai"

dotenv.config()

const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });

const embeddingCache = new Map();

export const generateEmbeddings = async (texts) => {
    if (embeddingCache.has(texts)) {
        console.log("Using cached embedding for text:", texts);
        return embeddingCache.get(texts);
    }

    let response;
    try {
        response = await ai.models.embedContent({
            model: "gemini-embedding-001",
            contents: { parts: [{ text: texts }] }
        });
    } catch (error) {
        console.error("Error generating embedding from API:", error);
        throw error;
    }

    if (!response || !response.embeddings || response.embeddings.length === 0) {
        console.error("API response did not contain the expected embeddings array.");
        throw new Error("Failed to retrieve embedding values from the API.");
    }
    
    const embeddingVector = response.embeddings[0].values;

    embeddingCache.set(texts, embeddingVector);
    
    return embeddingVector;
}

const run = async () => {
    const db = await connect()
    const collection = db.collection("aptitude_questions")
    const questions = JSON.parse(fs.readFileSync("../Dataset/deduped_aptitude.json", "utf8"));

    for (const q of questions) {
        const text = `Question: ${q.question}. Options: ${(q.options || []).join(" ")}. Answer: ${q.answer_key ?? q.answer ?? ""}. Steps: ${(q.steps || []).join(" ")}`;
        
        try {
            q.embedding = await generateEmbeddings(text);
            await collection.insertOne(q);
        } catch (error) {
            console.error(`Error processing question: ${q.question}`, error);
        }
    }
    console.log("All uploaded");
    close()
}

// try {
//     run()
// } catch (error) {
//     console.error("Error in the main run function:", error);
//     process.exit(1);
// }