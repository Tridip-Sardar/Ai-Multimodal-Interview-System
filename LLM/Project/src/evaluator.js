import dotenv from "dotenv";
dotenv.config();
import { GoogleGenAI } from "@google/genai";
import { retrieveSimilar } from "./retriever.js";

const ai = new GoogleGenAI({ apiKey: process.env.GENAI_API_KEY });

function buildPrompt(retrievedDocs, candidateAnswer, topic = "aptitude") {
    const examples = (retrievedDocs || []).map((d, i) => {
        const answerKey = d.answer_key ?? d.answer ?? "";
        const steps = (d.steps || []).join("; ");
        return `Example ${i + 1}:
Q: ${d.question}
A_key: ${answerKey}
Steps: ${steps}
`;
    }).join("\n");

    const context = examples.length 
        ? `Context: Here are related example Q&A pairs:\n${examples}`
        : `Context: No examples available. Use your knowledge to evaluate.`;

    return `
System: You are an expert ${topic} interviewer and evaluator.

${context}

Candidate's Answer:
"${candidateAnswer}"

Task:
1) Give a numeric "score" 0-5 for correctness & completeness.
2) Provide a one-sentence "gap" summary describing missing/incorrect points.
3) If score < 3, set "action" to "follow_up" and produce one concise probing follow-up question in "question".
4) If score >= 3, set "action" to "next_question" and produce a new question (same topic, same or higher difficulty) in "question".

Return ONLY a JSON object EXACTLY in this format:
{"score": <int>, "gap":"...", "action":"follow_up"|"next_question", "question":"..."}
`.trim();
}

export async function evaluateCandidate(candidateAnswer, { topic = "aptitude", difficulty = "easy" } = {}) {
    if (!candidateAnswer || typeof candidateAnswer !== "string") {
        throw new Error("candidateAnswer must be a non-empty string");
    }

    console.log("Retrieving similar documents...");
    let retrieved = [];
    
    try {
        retrieved = await retrieveSimilar(candidateAnswer, { k: 3, topic, difficulty });
        console.log(`Retrieved ${retrieved.length} similar documents`);
    } catch (retrieveError) {
        console.warn("Failed to retrieve similar docs:", retrieveError.message);
    }

    const prompt = buildPrompt(retrieved, candidateAnswer, topic);
    console.log("Generated prompt, calling AI...");

    let rawText;
    try {
        const response = await ai.models.generateContent({
            model: "gemini-2.0-flash-lite",
            contents: { parts: [{ text: prompt }] }
        });

        rawText = response.text;
        console.log("AI response received, length:", rawText?.length);
        
    } catch (err) {
        console.error("AI API Error:", err);
        
        if (err.message?.toLowerCase()?.includes("auth") || err.message?.toLowerCase()?.includes("api_key")) {
            throw new Error("Invalid or missing GENAI_API_KEY in environment variables");
        }
        if (err.message?.toLowerCase()?.includes("quota") || err.message?.toLowerCase()?.includes("rate")) {
            throw new Error("API quota exceeded or rate limited. Please try again later.");
        }
        if (err.message?.toLowerCase()?.includes("model")) {
            throw new Error("Model not found or unavailable. Check model name.");
        }
        throw new Error("GenAI call failed: " + (err.message || String(err)));
    }

    let parsed;
    try {
        parsed = JSON.parse(rawText);
        console.log("Successfully parsed JSON response");
    } catch (parseErr) {
        console.warn("Initial JSON parse failed, trying extraction...");

        let cleanedText = rawText
            .replace(/```json\s*/gi, '')
            .replace(/```\s*/gi, '')
            .replace(/^[^{]*/, '')
            .replace(/[^}]*$/, '')
            .trim();
        
        if (!cleanedText.startsWith('{')) {
            const jsonMatch = rawText.match(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/);
            if (jsonMatch) {
                cleanedText = jsonMatch[0];
            }
        }
        
        try {
            parsed = JSON.parse(cleanedText);
            console.log("Successfully extracted and parsed JSON");
        } catch (e2) {
            console.error("JSON extraction also failed");
            console.error("Raw response:", rawText);
            throw new Error(`Failed to parse LLM JSON output. Raw: ${rawText.slice(0, 200)}...`);
        }
    }

    const score = Number.isInteger(parsed.score) && parsed.score >= 0 && parsed.score <= 5 
        ? parsed.score 
        : 0;
    
    const action = parsed.action === "follow_up" || parsed.action === "next_question" 
        ? parsed.action 
        : (score < 3 ? "follow_up" : "next_question");
    
    const gap = typeof parsed.gap === "string" && parsed.gap.trim() 
        ? parsed.gap.slice(0, 500) 
        : "Assessment unavailable";
    
    const question = typeof parsed.question === "string" && parsed.question.trim() 
        ? parsed.question.trim().slice(0, 500)
        : (action === "follow_up" 
            ? "Can you explain your reasoning in more detail?" 
            : "Let's move to the next question.");

    console.log("✅ Evaluation complete:", { score, action });

    return {
        score,
        action,
        gap,
        question,
        raw_text: rawText,
        retrieved
    };
}